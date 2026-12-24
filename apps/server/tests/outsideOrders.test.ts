import { afterEach, expect, it, onTestFinished } from 'bun:test'
import { replacements } from '@tasty-desk/core/replaced'
import { limitBuy, rawOrder } from './fakeBroker'
import { cancelOrder, pairClient, startServer, waitFor, type Harness } from './helpers'

const accountNumber = '5WT00001'
const other = '5WT00002'
const live = `/accounts/${accountNumber}/orders/live`
let h: Harness
afterEach(async () => h.close())

async function start(readOnly = false) {
  h = await startServer({}, { forceReadOnly: readOnly })
  const { session, engine } = h.server
  await waitFor(() => session.brokerage && !session.brokerage.accountUnavailable(accountNumber) && !session.brokerage.accountUnavailable(other))
  const { client } = await pairClient(h, ['read', 'preview', 'trade', 'modify', 'admin'])
  onTestFinished(() => client.close())
  const sim = session.sim!
  sim.matching = false
  const broker = session.brokerage!
  const reads: Promise<unknown>[] = []
  const list = broker.api.liveOrders.bind(broker.api)
  broker.api.liveOrders = (acct) => {
    const read = list(acct)
    reads.push(read)
    return read
  }
  // Advance only the reconciler clock. Wait for any list it started to finish.
  let now = Date.now()
  const tick = async () => {
    now += 30_000 // two accounts
    engine.reconciler['tick'](now)
    await Promise.allSettled(reads.splice(0))
  }
  return { client, sim, broker, tick }
}

for (const stage of ['new order', 'outside change']) {
  for (const via of ['stream', 'scheduled read', 'today', 'live list']) {
    it(`read-only, no local orders: ${stage} reaches Working and get_orders via ${via}`, async () => {
      const { client, sim, broker, tick } = await start(true)
      await client.call('agent.update', { patch: { enabled: true, accounts: [accountNumber] } })
      const { token } = await client.call('agent.token')
      const body = {
        'order-type': 'Limit', 'time-in-force': 'Day', price: '6499', 'price-effect': 'Credit',
        legs: [{ 'instrument-type': 'Future', symbol: sim.market.futuresFor('ES')[0].symbol, action: 'Sell', quantity: '1' }]
      }
      const old = stage === 'outside change' && sim['createOrder'](accountNumber, { ...body, price: '6501' })
      if (old) {
        await waitFor(() => broker.store(accountNumber).order(String(old.id)))
        sim['setStatus'](old, 'Cancelled')
        await waitFor(() => broker.store(accountNumber).order(String(old.id))?.status === 'Cancelled')
      }
      const push = sim['push']
      if (via !== 'stream') sim['push'] = () => {}
      const order = sim['createOrder'](accountNumber, body, old ? { 'replaces-order-id': old.id } : {})
      sim['push'] = push
      const id = String(order.id)
      expect((await sim.request('GET', live)).data.items[0].id).toBe(order.id)
      expect(h.server.engine.reconciler.size).toBe(0)
      if (via === 'stream') await waitFor(() => broker.store(accountNumber).order(id))
      else {
        expect(broker.store(accountNumber).order(id)).toBeUndefined()
        if (via === 'scheduled read') await tick()
        if (via === 'today') await client.call('account.todayOrders', { accountNumber })
        if (via === 'live list') await broker.api.liveOrders(accountNumber)
      }
      const { orders } = await client.call('account.snapshot', { accountNumber })
      const working = orders.filter(replacements({ orders, intents: [] }).works)
      const res = await fetch(h.url + '/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: 'Bearer ' + token },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_orders', arguments: { accountNumber } } })
      })
      const seen = JSON.parse((await res.json()).result.content[0].text)
      expect([working, seen]).toMatchObject([[{ id }], [{ id }]])
      expect(sim.mutations).toHaveLength(0)
    })
  }
}

it('only three consecutive incomplete lists warn, only for this account, until the next complete read. Cancel still works', async () => {
  const { client, sim, broker, tick } = await start()
  const orderId = String(sim['createOrder'](accountNumber, rawOrder()).id)
  await waitFor(() => broker.store(accountNumber).order(orderId))
  const request = sim.request.bind(sim)
  let fail = true
  const paths: string[] = []
  sim.request = async (method, path, opts) => {
    if (path.endsWith('/orders/live')) paths.push(path)
    if (fail && path === live) {
      if (opts?.query?.['page-offset']) throw Error('second page unavailable')
      return { data: { items: sim.allOrders() }, pagination: { 'total-pages': 2 } } as any
    }
    return request(method, path, opts)
  }
  for (let n = 1; n <= 3; n++) {
    await tick()
    expect(paths.splice(0)).toEqual([live, live])
    if (n < 3) expect((await client.call('status')).account).toBe('connected')
    await tick()
    expect(paths.splice(0)).toEqual([`/accounts/${other}/orders/live`])
  }
  const status = await client.call('status')
  expect(status.account).toBe('error')
  expect(status.accountError).toContain(accountNumber)
  expect(status.staleOrders).toEqual({ [accountNumber]: expect.any(Number) })
  expect(broker.accountUnavailable(accountNumber)).toBeUndefined()
  await cancelOrder(client, { accountNumber, orderId, clientRequestId: 'cancel' })
  expect(sim.mutations.map((m) => m.method)).toEqual(['DELETE'])
  fail = false
  await tick()
  await waitFor(() => client.status?.account === 'connected')
  const recovered = await client.call('status')
  expect(recovered.account).toBe('connected')
  expect(recovered.staleOrders).toBeUndefined()
  expect(recovered.accountError).toBeUndefined()
})

it('a list behind a send leaves it working and unconfirmed only until the single read returns', async () => {
  const { client, sim, broker, tick } = await start()
  const intent = await client.preview({ accountNumber, order: limitBuy() })
  const sent = await client.submitIntent({ accountNumber, intentId: intent.id })
  const id = sent.broker!.orderId!
  const release = Promise.withResolvers<void>()
  const request = sim.request.bind(sim)
  let singles = 0
  sim.request = async (method, path, opts) => {
    if (path === live) return { data: { items: [] } } as any
    if (path === `/accounts/${accountNumber}/orders/${id}`) {
      singles++
      await release.promise
    }
    return request(method, path, opts)
  }
  const store = broker.store(accountNumber)
  const generation = store.generation
  await tick()
  const before = await client.call('account.snapshot', { accountNumber })
  expect(before.orders[0].uncertain).toBeTruthy()
  expect(store.workingOrders().map((o) => o.id)).toEqual([id])
  release.resolve()
  await waitFor(() => !store.order(id)?.uncertain, 1000)
  const after = await client.call('account.snapshot', { accountNumber })
  expect(after.orders).toMatchObject([{ id, status: 'Live' }])
  expect(after.orders[0].uncertain).toBeUndefined()
  expect(after.generation).toBe(generation)
  expect(singles).toBe(1)
})

it('skips accounts during a resync or another list read and does nothing after logout', async () => {
  const { broker, sim } = await start()
  const release = Promise.withResolvers<void>()
  const request = sim.request.bind(sim)
  let lists = 0
  sim.request = async (method, path, opts) => {
    if (path.endsWith('/orders/live')) {
      lists++
      await release.promise
    }
    return request(method, path, opts)
  }
  const busy = [broker.store(accountNumber).resync(), broker.scanOrders(other, '2026-01-01')]
  expect(lists).toBe(2)
  broker.pollLiveOrders(Date.now() + 31_000)
  broker.pollLiveOrders(Date.now() + 61_000)
  release.resolve()
  await Promise.all(busy)
  expect(lists).toBe(2)
  broker.stop()
  broker.pollLiveOrders(Date.now() + 121_000)
  expect(lists).toBe(2)
})
