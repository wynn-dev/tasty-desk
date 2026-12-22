import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Brokerage, mapOrder, orderStatusText, type Transport } from '@tasty-desk/core'
import type { AccountSnapshot, Order } from '@tasty-desk/core/types'
import { Store } from '../src/db'
import { OrderEngine } from '../src/orders/engine'
import { IntentStore, toView } from '../src/orders/intents'
import { device, limitBuy, rawOrder, until } from './fakeBroker'

// The order engine on the real Brokerage and AccountStore, over a scripted
// transport and account-stream socket: nothing goes out on account data from
// before a reconnect (S4) or on an order whose fills are in doubt (S5).

class Socket {
  readyState = 0
  onopen: ((e: unknown) => void) | null = null
  onmessage: ((e: { data: string }) => void) | null = null
  onerror: ((e: unknown) => void) | null = null
  onclose: ((e: unknown) => void) | null = null
  constructor() {
    setTimeout(() => {
      this.readyState = 1
      this.onopen?.({})
    }, 1)
  }
  send(t: string) {
    const m = JSON.parse(t)
    setTimeout(() => this.onmessage?.({ data: JSON.stringify({ action: m.action, status: 'ok', value: m.value, 'request-id': m['request-id'] }) }), 1)
  }
  close() {
    if (this.readyState === 3) return
    this.readyState = 3
    this.onclose?.({})
  }
  push(type: string, data: unknown) {
    this.onmessage?.({ data: JSON.stringify({ type, data }) })
  }
}

async function desk(orders: any[] = [], dir = mkdtempSync(join(tmpdir(), 'td-reconnect-'))) {
  const db = new Store(dir)
  const sent: string[] = []
  const calls: string[] = []
  /** every version of an order that arrived, in any answer or stream message */
  const heard: Order[] = []
  /** what GET .../orders/live waits for before it answers */
  const gate: { live: Promise<void> } = { live: Promise.resolve() }
  const broker = { orders, liveError: '', accounts: ['A1'] }
  const legOf = { 'instrument-type': 'Equity', symbol: 'AAPL', quantity: '1', 'remaining-quantity': '1', action: 'Buy to Open', fills: [] }
  const bpe = { 'change-in-buying-power': '1', 'change-in-buying-power-effect': 'Debit' }
  const transport: Transport = {
    async request(method: string, path: string, opts: { body?: any } = {}) {
      const [, account, p = path] = /^\/accounts\/(\w+)\/(.*)/.exec(path) ?? []
      calls.push(`${method} ${p}`)
      if (method === 'GET') {
        if (path === '/customers/me/accounts') return { data: { items: broker.accounts.map((a) => ({ account: { 'account-number': a }, 'authority-level': 'owner' })) } }
        if (path === '/instruments/equities') return { data: { items: [{ symbol: 'AAPL', 'instrument-type': 'Equity', 'streamer-symbol': 'AAPL' }] } }
        if (p === 'balances') return { data: {} }
        if (p === 'positions') return { data: { items: [] } }
        if (p === 'orders/live') {
          await gate.live
          if (broker.liveError) throw new Error(broker.liveError)
          return { data: { items: structuredClone(broker.orders.filter((o) => o['account-number'] === account)) } }
        }
        const o = broker.orders.find((x) => p === `orders/${x.id}`)
        await new Promise((r) => setTimeout(r, 1))
        if (o) return { data: structuredClone(o) }
      }
      const b = opts.body ?? {}
      if (p === 'complex-orders/dry-run')
        return { data: { 'complex-order': { type: b.type, 'trigger-order': rawOrder({ ...b['trigger-order'] }), orders: (b.orders ?? []).map((x: any) => rawOrder({ ...x })) }, 'buying-power-effect': bpe } }
      if (p.endsWith('/dry-run')) return { data: { order: rawOrder({ legs: [legOf], ...b }), 'buying-power-effect': bpe } }
      if (method !== 'GET') {
        sent.push(`${method} ${p}`)
        if (p === 'complex-orders') return { data: { 'complex-order': { id: 77, type: b.type, 'trigger-order': rawOrder({ ...b['trigger-order'], 'complex-order-id': 77 }), orders: [] } } }
        if (p === 'orders') return { data: { order: rawOrder({ ...b, legs: [legOf] }), 'buying-power-effect': bpe } }
        return { data: rawOrder({ legs: [legOf], ...b }) }
      }
      throw new Error(`no route ${method} ${path}`)
    },
    async accessToken() {
      return 't'
    },
    close() {}
  } as Transport
  const sockets: Socket[] = []
  /** what the devices were sent of an account */
  const published: AccountSnapshot[] = []
  // As ServerSession wires them: only the current one's news counts, except what an order executed.
  const connect = (): Brokerage => {
    const b: Brokerage = new Brokerage({
      env: 'mock',
      transport,
      streamerUrl: 'ws://fake',
      onStatus: () => {},
      onAccount: (s) => b === brokerage && published.push(s),
      onOrders: (acct, os) => {
        heard.push(...os)
        engine.onOrders(acct, os, b === brokerage)
      },
      onOrder: (acct, o) => b === brokerage && engine.onOrder(acct, o),
      knownFills: (acct, id) => engine.knownFills(acct, id),
      onResynced: (acct) => b === brokerage && engine.onResynced(acct),
      resyncRetryMs: 5,
      streamer: {
        createSocket: () => {
          const s = new Socket()
          sockets.push(s)
          return s as unknown as WebSocket
        }
      }
    })
    return b
  }
  let brokerage = connect()
  const synced = (acct = broker.accounts[0]) => until(() => !brokerage.accountUnavailable(acct) && !brokerage.store(acct).resyncInFlight, 4000, 'the first sync')
  const engine = new OrderEngine({
    intents: new IntentStore(db.db),
    env: 'mock',
    broker: () => ({ port: brokerage, gen: 1 }),
    quotes: { executable: () => ({ reason: 'missing' }), snapshotQuotes: async () => new Map() },
    guardTrading: () => {},
    publish: () => {},
    alarm: () => {},
    audit: () => {}
  })
  engine.start()
  await brokerage.start()
  await synced()
  return {
    dir,
    heard,
    published,
    get brokerage() {
      return brokerage
    },
    /** new credentials: another brokerage takes over, and requests of the one before may still be out */
    async newSession() {
      brokerage.stop()
      brokerage = connect()
      await brokerage.start()
      await synced()
    },
    transport,
    engine,
    broker,
    sent,
    calls,
    gate,
    socket: () => sockets.at(-1)!,
    /** answer GET orders/<id> only once released; `asked` resolves when the first one is out */
    hold(id: unknown) {
      const request = transport.request.bind(transport)
      const asked = Promise.withResolvers<void>()
      const held = Promise.withResolvers<void>()
      transport.request = async (m: any, path: string, ...rest: any[]) => {
        const res = await (request as any)(m, path, ...rest)
        if (m === 'GET' && path.endsWith(`/orders/${id}`)) {
          asked.resolve()
          await held.promise
        }
        return res
      }
      return { asked: asked.promise, release: () => held.resolve() }
    },
    /** drop the stream and wait until the new connection is acknowledged */
    async reconnect() {
      const before = calls.filter((c) => c === 'GET orders/live').length
      sockets.at(-1)!.close()
      await until(() => calls.filter((c) => c === 'GET orders/live').length > before, 4000, 'the resync after the ack')
    },
    close(keep = false) {
      engine.stop()
      brokerage.stop()
      db.close()
      if (!keep) rmSync(dir, { recursive: true, force: true })
    }
  }
}

let d: Awaited<ReturnType<typeof desk>> | undefined
afterEach(() => {
  d?.close()
  d = undefined
})

/** The server stops and starts again on the same database; tastytrade then lists `orders`. */
async function restart(orders: any[]) {
  const { dir } = d!
  d!.close(true)
  d = undefined
  d = await desk(orders, dir)
}

const bracket = {
  accountNumber: 'A1',
  operation: 'bracket' as const,
  bracket: { entry: { ...limitBuy('AAPL', 1, 100), priceEffect: 'Debit' as const }, takeProfit: 110, stopLoss: 95, exitTif: 'GTC' as const }
}
const change = (id: unknown) => ({ accountNumber: 'A1', operation: 'replace' as const, orderId: String(id), changes: { orderType: 'Limit' as const, timeInForce: 'Day' as const, price: 1.1 } })

describe('S4: nothing is sent between a reconnect and its fresh orders and positions', () => {
  it('a reviewed bracket is held back until the resync lands, then sees the order missed while away', async () => {
    d = await desk()
    const me = device()
    const i = await d.engine.preview(me, bracket)
    expect(i.review).toBe('reviewed')
    // a working order appears while the stream is down; its REST answer is slow
    d.broker.orders = [rawOrder()]
    let release!: () => void
    d.gate.live = new Promise((r) => (release = r))
    await d.reconnect()

    // dispatch and review both refuse, and say why
    await expect(d.engine.submit(me, { intentId: i.id, accountNumber: 'A1' })).rejects.toThrow(/A1 is still loading its orders and positions.*nothing was sent/)
    await expect(d.engine.preview(me, bracket)).rejects.toThrow(/still loading its orders and positions/)
    const place = await d.engine.preview(me, { accountNumber: 'A1', operation: 'place', order: limitBuy() })
    expect(place.warnings).toContainEqual(expect.objectContaining({ code: 'not_synchronized' }))
    expect(d.sent).toEqual([])

    release()
    await until(() => !d!.brokerage.accountUnavailable('A1'))
    const r = await d.engine.submit(me, { intentId: i.id, accountNumber: 'A1' })
    expect(r.outcome).toBe('refused')
    expect(r.error).toMatch(/working orders in AAPL/)
    expect(d.sent).toEqual([])
  })
})

describe('S4: the client repeats a held-back submit by itself', () => {
  it('those repeats do not use up the rate limit, and a missing permission is still named', async () => {
    d = await desk()
    let taken = 0
    const me = device('dev_a', { take: () => ++taken <= 1 })
    const i = await d.engine.preview(me, { accountNumber: 'A1', operation: 'place', order: limitBuy() })
    let release!: () => void
    d.gate.live = new Promise((r) => (release = r))
    await d.reconnect()

    for (let n = 0; n < 5; n++) await expect(d.engine.submit(me, { intentId: i.id, accountNumber: 'A1' })).rejects.toMatchObject({ code: 'not_connected' })
    expect(taken).toBe(0)
    const noTrade = device('dev_a', { can: () => false })
    await expect(d.engine.submit(noTrade, { intentId: i.id, accountNumber: 'A1' })).rejects.toMatchObject({ code: 'forbidden' })
    expect(d.sent).toEqual([])

    release()
    await until(() => !d!.brokerage.accountUnavailable('A1'))
    expect((await d.engine.submit(me, { intentId: i.id, accountNumber: 'A1' })).outcome).toBe('accepted')
    expect(taken).toBe(1)
    expect(d.sent).toEqual(['POST orders'])
  })

  it('a stream that drops during the final GET costs one slot, not a second one for the repeat', async () => {
    const o = rawOrder()
    d = await desk([o])
    let taken = 0
    const me = device('dev_a', { take: () => ++taken <= 1 })
    const i = await d.engine.preview(me, change(o.id))
    const { asked, release } = d.hold(o.id)
    const first = d.engine.submit(me, { intentId: i.id, accountNumber: 'A1' })
    await asked
    const back = d.reconnect()
    release()
    await expect(first).rejects.toMatchObject({ code: 'not_connected' })
    expect(d.sent).toEqual([])
    await back
    await until(() => !d!.brokerage.accountUnavailable('A1'))
    expect((await d.engine.submit(me, { intentId: i.id, accountNumber: 'A1' })).outcome).toBe('accepted')
    expect(taken).toBe(1)
    expect(d.sent).toEqual([`PUT orders/${o.id}`])
  })
})

describe('S5: a change is never sent over a known fill', () => {
  it('a final GET still showing the order unfilled, at the same updated-at, does not undo a streamed partial fill', async () => {
    const o = rawOrder()
    d = await desk([o])
    const me = device()
    const i = await d.engine.preview(me, change(o.id))
    expect(i.review).toBe('reviewed')
    d.socket().push('Order', { ...o, legs: [{ ...o.legs[0], 'remaining-quantity': '0.5', fills: [{ 'fill-price': '1', quantity: '0.5' }] }] })
    const r = await d.engine.submit(me, { intentId: i.id, accountNumber: 'A1' })
    expect(d.sent).toEqual([])
    expect(r.outcome).toBe('refused')
    expect(r.error).toMatch(/filled \(partly\)/)
    expect(d.brokerage.store('A1').order(String(o.id))?.legs[0].remainingQuantity).toBe(0.5)
  })

  it('an order in conflict blocks a change', async () => {
    const o = rawOrder({ status: 'In Flight' })
    d = await desk([o])
    const me = device()
    const i = await d.engine.preview(me, change(o.id))
    expect(i.review).toBe('reviewed')
    d.socket().push('Order', { ...o, status: 'Contingent' })
    d.broker.orders = [{ ...o, status: 'Contingent' }]
    await expect(d.engine.submit(me, { intentId: i.id, accountNumber: 'A1' })).rejects.toThrow(/both In Flight and Contingent.*nothing was sent/)
    expect(d.sent).toEqual([])
  })

  const half = (o: any, over: object = {}) => ({ ...o, legs: [{ ...o.legs[0], 'remaining-quantity': '0.5', fills: [{ 'fill-price': '1', quantity: '0.5' }] }], ...over })

  it('a GET from before the gap does not bring back an order without the fill seen before it left the live list', async () => {
    const o = rawOrder()
    d = await desk([o])
    const me = device()
    const i = await d.engine.preview(me, change(o.id))
    // the final GET is answered (unfilled) before the gap, but arrives after it
    const { asked, release } = d.hold(o.id)
    const submit = d.engine.submit(me, { intentId: i.id, accountNumber: 'A1' })
    await asked
    d.socket().push('Order', half(o))
    d.broker.orders = []
    await d.reconnect()
    await until(() => !d!.brokerage.accountUnavailable('A1'))
    expect(d.brokerage.store('A1').order(String(o.id))).toBeUndefined()
    release()
    // judged on facts from before the resync: held back, and the late answer does not list the order again
    await expect(submit).rejects.toMatchObject({ code: 'not_connected' })
    expect(d.brokerage.store('A1').order(String(o.id))).toBeUndefined()
    // asked again, tastytrade still has it, unfilled: the fill is not forgotten
    d.broker.orders = [o]
    const r = await d.engine.submit(me, { intentId: i.id, accountNumber: 'A1' })
    expect(d.sent).toEqual([])
    expect(r.outcome).toBe('refused')
    expect(r.error).toMatch(/filled \(partly\)/)
  })

  it('M7: an order that left the live list while its final GET was out is not brought back or changed', async () => {
    const o = rawOrder()
    d = await desk([o])
    const me = device()
    const i = await d.engine.preview(me, change(o.id))
    const { asked, release } = d.hold(o.id)
    const submit = d.engine.submit(me, { intentId: i.id, accountNumber: 'A1' })
    await asked
    d.broker.orders = []
    await d.reconnect()
    await until(() => !d!.brokerage.accountUnavailable('A1'))
    release()
    await expect(submit).rejects.toThrow(/A1 .*while this was being checked; nothing was sent/)
    expect(d.brokerage.store('A1').order(String(o.id))).toBeUndefined()
    expect(d.sent).toEqual([])
  })

  it('a resync that keeps the order also makes the final GET ask again, and then the change goes out once', async () => {
    const o = rawOrder()
    d = await desk([o])
    const me = device()
    const i = await d.engine.preview(me, change(o.id))
    const { asked, release } = d.hold(o.id)
    const submit = d.engine.submit(me, { intentId: i.id, accountNumber: 'A1' })
    await asked
    await d.brokerage.store('A1').resync()
    release()
    await expect(submit).rejects.toMatchObject({ code: 'not_connected' })
    expect(d.sent).toEqual([])
    expect((await d.engine.submit(me, { intentId: i.id, accountNumber: 'A1' })).outcome).toBe('accepted')
    expect(d.sent).toEqual([`PUT orders/${o.id}`])
  })

  it('M6, M8: an empty resync does not end a conflict, and the disputed order is not changed', async () => {
    const o = rawOrder({ status: 'In Flight', 'updated-at': 100 })
    d = await desk([o])
    const me = device()
    const i = await d.engine.preview(me, change(o.id))
    const { asked, release } = d.hold(o.id)
    const submit = d.engine.submit(me, { intentId: i.id, accountNumber: 'A1' })
    await asked
    d.socket().push('Order', { ...o, 'updated-at': 200 })
    d.socket().push('Order', { ...o, 'updated-at': 200, status: 'Contingent' })
    d.broker.orders = []
    await d.reconnect()
    await until(() => !d!.brokerage.store('A1').resyncInFlight)
    expect(d.brokerage.accountUnavailable('A1')).toMatch(/both In Flight and Contingent/)
    release()
    await expect(submit).rejects.toMatchObject({ code: 'not_connected' })
    expect(d.brokerage.accountUnavailable('A1')).toMatch(/both In Flight and Contingent/)
    expect(d.sent).toEqual([])
  })

  it('M9: reads older than another read do not settle a conflict, also when the order has no updated-at', async () => {
    const o = rawOrder({ status: 'In Flight', 'updated-at': undefined })
    d = await desk([o])
    const me = device()
    const i = await d.engine.preview(me, change(o.id))
    const request = d.transport.request.bind(d.transport)
    let reads = 0
    d.transport.request = async (m: any, path: string, ...rest: any[]) => {
      if (m === 'GET' && path.endsWith(`/orders/${o.id}`)) return { data: ++reads === 1 ? { ...o, status: 'Contingent', 'updated-at': 300 } : { ...o, 'updated-at': 200 } }
      return (request as any)(m, path, ...rest)
    }
    d.socket().push('Order', { ...o, status: 'Contingent', 'updated-at': 200 })
    await until(() => reads >= 4)
    await expect(d.engine.submit(me, { intentId: i.id, accountNumber: 'A1' })).rejects.toThrow(/both In Flight and Contingent/)
    expect(d.sent).toEqual([])
  })

  it('M10: a finished cancel hears that the conflict about its order settled as Filled', async () => {
    const o = rawOrder()
    d = await desk([o])
    const me = device()
    const i = await d.engine.prepareCancel(me, { accountNumber: 'A1', orderId: String(o.id) })
    const request = d.transport.request.bind(d.transport)
    const cancelled = { ...o, status: 'Cancelled', 'updated-at': o['updated-at'] + 1, legs: [{ ...o.legs[0], 'remaining-quantity': '0' }] }
    const filled = { ...cancelled, status: 'Filled', legs: [{ ...cancelled.legs[0], fills: [{ quantity: '1', 'fill-price': '1' }] }] }
    d.transport.request = async (m: any, path: string, ...rest: any[]) => (m === 'DELETE' ? { data: cancelled } : (request as any)(m, path, ...rest))
    expect((await d.engine.submit(me, { intentId: i.id, accountNumber: 'A1' })).broker?.cancelResult).toBe('cancelled')
    d.broker.orders = [filled]
    d.socket().push('Order', filled)
    expect(d.brokerage.accountUnavailable('A1')).toMatch(/both Cancelled and Filled/)
    await until(() => !d!.brokerage.accountUnavailable('A1'))
    const settled = () => d!.engine.row(i.id)?.broker
    expect(settled()?.cancelResult).toBe('filled')
    expect(settled()?.orders).toEqual([expect.objectContaining({ status: 'Filled', filledQuantity: 1 })])
    // a late copy of the version that lost changes nothing
    d.engine.onOrder('A1', mapOrder(cancelled))
    expect(settled()?.cancelResult).toBe('filled')
  })

  const done = (o: any, status: string, over: object = {}) => ({ ...o, status, editable: false, cancellable: false, legs: [{ ...o.legs[0], 'remaining-quantity': '0' }], ...over })

  it('M11: a change needs the final GET itself and the known version to agree the order can be changed, whatever their updated-at', async () => {
    const o = rawOrder({ 'updated-at': 200 })
    d = await desk([o])
    const me = device()
    const refused = async (answer: any) => {
      const i = await d!.engine.preview(me, change(o.id))
      d!.broker.orders = [answer]
      const r = await d!.engine.submit(me, { intentId: i.id, accountNumber: 'A1' })
      d!.broker.orders = [o]
      expect(d!.sent).toEqual([])
      expect(r.outcome).toBe('refused')
      return r.error
    }
    // the older answer is not what is shown, but it still counts
    expect(await refused(done(o, 'Cancelled', { 'updated-at': 100 }))).toMatch(/is now Cancelled/)
    expect(d.brokerage.store('A1').order(String(o.id))?.status).toBe('Live')
    await refused({ ...o, editable: false, 'updated-at': 100 })
    await refused({ ...o, status: 'Cancel Requested', 'updated-at': 100 })
    // and the other way round: the GET says Live, the stream knows better
    const i = await d.engine.preview(me, change(o.id))
    d.socket().push('Order', { ...o, editable: false, 'updated-at': 300 })
    expect((await d.engine.submit(me, { intentId: i.id, accountNumber: 'A1' })).outcome).toBe('refused')
    expect(d.sent).toEqual([])
  })

  it('M11: another cancel needs the final GET itself to show the order can still be cancelled', async () => {
    for (const over of [{ status: 'Filled' }, { cancellable: false }]) {
      const o = rawOrder({ 'updated-at': 200 })
      d = await desk([o])
      const me = device()
      const request = d.transport.request.bind(d.transport)
      d.transport.request = async (m: any, path: string, ...rest: any[]) => {
        if (m === 'DELETE') throw new Error('timeout')
        if (m === 'GET' && path === '/accounts/A1/orders') return { data: { items: [] } }
        return (request as any)(m, path, ...rest)
      }
      const first = await d.engine.cancel(me, { accountNumber: 'A1', orderId: String(o.id) })
      expect(first.outcome).toBe('unknown')
      await d.engine.recheck(first.id)
      const { id } = await d.engine.prepareCancelAgain(me, { accountNumber: 'A1', intentId: first.id, clientRequestId: crypto.randomUUID() })
      d.broker.orders = [{ ...o, 'updated-at': 100, ...over }]
      const r = await d.engine.submit(me, { intentId: id, accountNumber: 'A1' })
      expect(r.outcome).toBe('refused')
      expect(r.error).toMatch(/nothing was sent/i)
      d.close()
      d = undefined
    }
  })

  it('M11: a cancel is not sent for an order already known to be done', async () => {
    const o = rawOrder({ 'updated-at': 200 })
    d = await desk([o])
    const me = device()
    const i = await d.engine.prepareCancel(me, { accountNumber: 'A1', orderId: String(o.id) })
    d.socket().push('Order', done(o, 'Filled', { 'updated-at': 300 }))
    const r = await d.engine.submit(me, { intentId: i.id, accountNumber: 'A1' })
    expect(r.outcome).toBe('refused')
    expect(r.error).toMatch(/is now Filled.*nothing was sent/)
    expect(d.sent).toEqual([])
  })

  it('M11: a first cancel is not held back by a missing or false `cancellable`: tastytrade decides', async () => {
    for (const flag of [undefined, false]) {
      const o = rawOrder({ cancellable: flag })
      d = await desk([o])
      const r = await d.engine.cancel(device(), { accountNumber: 'A1', orderId: String(o.id) })
      expect(r.error).not.toMatch(/nothing was sent/)
      expect(d.sent).toEqual([`DELETE orders/${o.id}`])
      d.close()
      d = undefined
    }
  })

  /** Send an intent whose answer never arrives. */
  async function unanswered(params: any) {
    const me = device()
    const i = await d!.engine.preview(me, params)
    const request = d!.transport.request.bind(d!.transport)
    d!.transport.request = async (m: any, path: string, ...rest: any[]) => {
      if (m !== 'GET' && !path.endsWith('/dry-run')) throw new Error('timeout')
      return (request as any)(m, path, ...rest)
    }
    expect((await d!.engine.submit(me, { intentId: i.id, accountNumber: 'A1' })).outcome).toBe('unknown')
    return i
  }
  const filledUp = (o: any) => ({ ...o, status: 'Filled', 'reject-reason': undefined, legs: [{ ...o.legs[0], 'remaining-quantity': '0', fills: [{ quantity: '1', 'fill-price': '1' }] }] })
  /** Two versions of the same time, settled by tastytrade as `right`. */
  async function settleAs(wrong: any, right: any) {
    d!.socket().push('Order', wrong)
    d!.broker.orders = [right]
    d!.socket().push('Order', right)
    expect(d!.brokerage.accountUnavailable('A1')).toMatch(/was reported as both/)
    await until(() => !d!.brokerage.accountUnavailable('A1'))
  }

  it('M12: an unanswered order first seen Rejected, then settled as Filled, is not reported rejected; and back', async () => {
    d = await desk()
    const i = await unanswered({ accountNumber: 'A1', operation: 'place', order: limitBuy() })
    const rejected = rawOrder({ 'external-identifier': i.externalIdentifier, status: 'Rejected', 'reject-reason': 'Exchange closed' })
    d.socket().push('Order', rejected)
    expect(d.engine.view(i.id)).toMatchObject({ outcome: 'rejected', error: 'Exchange closed', broker: { rejectReason: 'Exchange closed' } })
    await settleAs(rejected, filledUp(rejected))
    const v = d.engine.view(i.id)!
    expect(v.outcome).toBe('accepted')
    expect(v.error).toBeUndefined()
    expect(v.broker).toMatchObject({ status: 'Filled' })
    expect(v.broker?.rejectReason).toBeUndefined()

    const j = await unanswered({ accountNumber: 'A1', operation: 'place', order: limitBuy() })
    const other = rawOrder({ 'external-identifier': j.externalIdentifier, status: 'Rejected', 'reject-reason': 'Exchange closed' })
    await settleAs(done(other, 'Cancelled', { 'reject-reason': undefined }), other)
    expect(d.engine.view(j.id)).toMatchObject({ outcome: 'rejected', error: 'Exchange closed', broker: { rejectReason: 'Exchange closed' } })
  })

  it('M12: a fill overrules a rejection tastytrade answered itself; an order that merely shows up does not', async () => {
    d = await desk()
    const me = device()
    const i = await d.engine.preview(me, { accountNumber: 'A1', operation: 'place', order: limitBuy() })
    d.brokerage.transmit = async () => ({ kind: 'rejected', status: 422, errors: [], message: 'Not allowed' })
    expect(await d.engine.submit(me, { intentId: i.id, accountNumber: 'A1' })).toMatchObject({ outcome: 'rejected', error: 'Not allowed' })
    const o = rawOrder({ 'external-identifier': i.externalIdentifier })
    d.socket().push('Order', o)
    expect(d.engine.view(i.id)).toMatchObject({ outcome: 'rejected', error: 'Not allowed' })
    d.socket().push('Order', { ...filledUp(o), 'updated-at': o['updated-at'] + 1 })
    const v = d.engine.view(i.id)!
    expect(v).toMatchObject({ outcome: 'accepted', broker: { status: 'Filled' } })
    expect(v.error).toBeUndefined()
  })

  it('M12: an unanswered cancel inferred from Cancelled, then settled as Filled, no longer counts as accepted', async () => {
    const o = rawOrder()
    d = await desk([o])
    const me = device()
    const request = d.transport.request.bind(d.transport)
    d.transport.request = async (m: any, path: string, ...rest: any[]) => {
      if (m === 'DELETE') throw new Error('timeout')
      return (request as any)(m, path, ...rest)
    }
    const c = await d.engine.cancel(me, { accountNumber: 'A1', orderId: String(o.id) })
    expect(c.outcome).toBe('unknown')
    const cancelled = done(o, 'Cancelled', { 'updated-at': o['updated-at'] + 1 })
    d.socket().push('Order', cancelled)
    expect(d.engine.view(c.id)).toMatchObject({ outcome: 'accepted', broker: { cancelResult: 'cancelled' } })
    await settleAs(cancelled, filledUp(cancelled))
    expect(d.engine.view(c.id)).toMatchObject({ outcome: 'settled', error: expect.stringMatching(/filled before the cancel/), broker: { cancelResult: 'filled' } })
  })

  it('M13: a GET from between two empty resyncs does not list a missing order again', async () => {
    const o = rawOrder()
    d = await desk([o])
    const me = device()
    const store = d.brokerage.store('A1')
    const i = await d.engine.preview(me, change(o.id))
    d.broker.orders = []
    await d.reconnect()
    await until(() => !d!.brokerage.accountUnavailable('A1'))
    d.broker.orders = [o]
    const { asked, release } = d.hold(o.id)
    const submit = d.engine.submit(me, { intentId: i.id, accountNumber: 'A1' })
    await asked
    d.broker.orders = []
    await d.reconnect()
    await until(() => !d!.brokerage.accountUnavailable('A1'))
    release()
    await expect(submit).rejects.toMatchObject({ code: 'not_connected' })
    expect(store.order(String(o.id))).toBeUndefined()
    expect(d.brokerage.snapshot('A1').orders).toEqual([])
    expect(d.sent).toEqual([])
  })

  /** A placement whose POST is held, and a reconnect whose empty list was asked for before the order existed. */
  async function placedDuringReconnect(lost = false) {
    d = await desk()
    const me = device()
    const { engine, transport, gate, brokerage } = d
    const b = await engine.preview(me, bracket)
    const prior = await unanswered({ accountNumber: 'A1', operation: 'place', order: limitBuy() })
    const i = await engine.preview(me, { accountNumber: 'A1', operation: 'place', order: limitBuy() })
    const live = rawOrder({ 'external-identifier': i.externalIdentifier })
    const rejected = rawOrder({ 'external-identifier': prior.externalIdentifier, status: 'Rejected' })
    const started = Promise.withResolvers<void>()
    const post = Promise.withResolvers<any>()
    const list = Promise.withResolvers<void>()
    const scan = Promise.withResolvers<void>()
    let scanning = false
    const request = transport.request.bind(transport)
    transport.request = async (m: any, path: string, ...rest: any[]) => {
      if (m === 'POST' && path === '/accounts/A1/orders') {
        started.resolve()
        return post.promise
      }
      if (m === 'POST' && path === '/accounts/A1/complex-orders') d!.sent.push('POST complex-orders')
      if (m === 'GET' && (path === '/accounts/A1/orders' || (scanning && path === '/accounts/A1/orders/live'))) {
        await scan.promise
        return { data: { items: path.endsWith('live') ? [live] : [live, rejected] } }
      }
      return (request as any)(m, path, ...rest)
    }
    const placing = engine.submit(me, { intentId: i.id, accountNumber: 'A1' })
    await started.promise
    gate.live = list.promise
    await d.reconnect()
    if (lost) {
      post.reject(new Error('timeout'))
      expect((await placing).outcome).toBe('unknown')
    }
    scanning = true
    const recheck = engine.recheck(prior.id)
    list.resolve()
    await until(() => !brokerage.accountUnavailable('A1'))
    scan.resolve()
    expect((await recheck).outcome).toBe('rejected')
    return { me, b, i, live, placing, post }
  }

  it('M14: a new order first seen by a read from before a resync is listed when its acknowledgement arrives', async () => {
    const { me, b, live, placing, post } = await placedDuringReconnect()
    post.resolve({ data: { order: live } })
    expect((await placing).outcome).toBe('accepted')
    expect(d!.brokerage.snapshot('A1').orders.map((o) => o.id)).toEqual([String(live.id)])
    const r = await d!.engine.submit(me, { intentId: b.id, accountNumber: 'A1' })
    expect(r.outcome).toBe('refused')
    expect(r.error).toContain(`working orders in AAPL (#${live.id})`)
    expect(d!.sent).toEqual([])
  })

  it('M14: a bracket also counts a working order that only an accepted intent knows', async () => {
    const { me, b, i, live } = await placedDuringReconnect(true)
    // found by the scan, which was asked for before the resync that does not list it
    expect(d!.engine.view(i.id)?.outcome).toBe('accepted')
    expect(d!.brokerage.store('A1').workingOrders()).toEqual([])
    const r = await d!.engine.submit(me, { intentId: b.id, accountNumber: 'A1' })
    expect(r.outcome).toBe('refused')
    expect(r.error).toContain(`working orders in AAPL (#${live.id})`)
    await expect(d!.engine.preview(me, bracket)).rejects.toThrow(`working orders in AAPL (#${live.id})`)
    expect(d!.sent).toEqual([])
    // once it is known to be finished it counts no more
    d!.socket().push('Order', done(live, 'Cancelled', { 'updated-at': live['updated-at'] + 1 }))
    expect((await d!.engine.preview(me, bracket)).review).toBe('reviewed')
  })

  it('M15: a restart between an inferred rejection and a fill of the same time does not leave the order rejected', async () => {
    d = await desk()
    const i = await unanswered({ accountNumber: 'A1', operation: 'place', order: limitBuy() })
    const rejected = rawOrder({ 'external-identifier': i.externalIdentifier, status: 'Rejected', 'reject-reason': 'Exchange closed' })
    d.socket().push('Order', rejected)
    expect(d.engine.view(i.id)?.outcome).toBe('rejected')
    await restart([filledUp(rejected)])
    const v = d.engine.view(i.id)!
    expect(v).toMatchObject({ outcome: 'accepted', broker: { status: 'Filled', orders: [{ status: 'Filled', filledQuantity: 1 }] } })
    expect(v.error).toBeUndefined()
    expect(JSON.stringify(v.broker)).not.toContain('Exchange closed')
  })

  it('M15: a recorded fill beats any later rejection, also after a restart, and a partial fill too', async () => {
    d = await desk()
    const i = await unanswered({ accountNumber: 'A1', operation: 'place', order: limitBuy() })
    const o = rawOrder({ 'external-identifier': i.externalIdentifier })
    d.socket().push('Order', half(o))
    const rejected = done(o, 'Rejected', { 'reject-reason': 'Exchange closed', 'updated-at': o['updated-at'] + 1 })
    await restart([])
    d.socket().push('Order', rejected)
    const v = d.engine.view(i.id)!
    expect(v).toMatchObject({ outcome: 'accepted', broker: { status: 'Rejected, 0.5 of 1 filled', orders: [{ status: 'Rejected', filledQuantity: 0.5, quantity: 1 }] } })
    expect(v.error).toBeUndefined()
    expect(JSON.stringify(v.broker)).not.toContain('Exchange closed')
  })

  it('M15: a rejection answered after a fill was already seen is not reported as one', async () => {
    d = await desk()
    const me = device()
    const i = await d.engine.preview(me, { accountNumber: 'A1', operation: 'place', order: limitBuy() })
    const o = rawOrder({ 'external-identifier': i.externalIdentifier })
    d.brokerage.transmit = async () => {
      d!.socket().push('Order', half(o))
      d!.socket().push('Order', done(o, 'Rejected', { 'reject-reason': 'Exchange closed', 'updated-at': o['updated-at'] + 1 }))
      return { kind: 'rejected', status: 422, errors: [], message: 'Not allowed' }
    }
    const r = await d.engine.submit(me, { intentId: i.id, accountNumber: 'A1' })
    expect(r.outcome).toBe('accepted')
    expect(r.error).toBeUndefined()
  })

  /** An order for two shares, `n` of them filled. */
  const two = (o: any, n: number, over: object = {}) => ({
    ...o,
    legs: [{ ...o.legs[0], quantity: '2', 'remaining-quantity': String(2 - n), fills: n ? [{ quantity: String(n), 'fill-price': '1' }] : [] }],
    ...over
  })
  const view = (id: string) => {
    const { outcome, error, broker } = d!.engine.view(id)!
    return { outcome, error, status: broker?.status, order: broker?.orders[0].status, reason: broker?.rejectReason ?? broker?.orders[0].rejectReason, filled: broker?.orders[0].filledQuantity }
  }
  const placeTwo = () => unanswered({ accountNumber: 'A1', operation: 'place', order: limitBuy('AAPL', 2) })
  const allFilled = { outcome: 'accepted' as const, error: undefined, status: 'Filled', order: 'Filled', reason: undefined, filled: 2 }
  const oneFilled = { outcome: 'accepted' as const, error: undefined, status: 'Rejected, 1 of 2 filled', order: 'Rejected', reason: undefined, filled: 1 }

  it('M16: one share filled, then a rejection, then both filled at the same time: Filled, with or without a restart', async () => {
    for (const again of [true, false]) {
      d = await desk()
      const i = await placeTwo()
      const o = rawOrder({ 'external-identifier': i.externalIdentifier })
      d.socket().push('Order', two(o, 1))
      const later = { 'updated-at': o['updated-at'] + 1, editable: false, cancellable: false }
      d.socket().push('Order', { ...done(two(o, 0), 'Rejected', { ...later, 'reject-reason': 'Exchange closed' }) })
      expect(view(i.id)).toEqual(oneFilled)
      const filled = two(o, 2, { ...later, status: 'Filled' })
      if (again) await restart([filled])
      else {
        d.broker.orders = [filled]
        d.socket().push('Order', filled)
        expect(view(i.id)).toEqual(allFilled)
        await until(() => !d!.brokerage.accountUnavailable('A1'))
      }
      await d.brokerage.store('A1').resync()
      await d.engine.recheck(i.id)
      expect(view(i.id)).toEqual(allFilled)
      expect(d.brokerage.snapshot('A1').orders[0].status).toBe('Filled')
      d.close()
      d = undefined
    }
  })

  it('M16: a fill then a rejection and a rejection then a fill read the same, in the intent and in the order list', async () => {
    for (const n of [1, 2])
      for (const fillFirst of [true, false]) {
        d = await desk()
        const i = await placeTwo()
        const o = rawOrder({ 'external-identifier': i.externalIdentifier })
        const fill = two(o, n, n === 2 ? { status: 'Filled', editable: false, cancellable: false } : {})
        const rejected = done(two(o, 0), 'Rejected', { 'reject-reason': 'Exchange closed', 'updated-at': o['updated-at'] + 1 })
        for (const v of fillFirst ? [fill, rejected] : [rejected, fill]) d.socket().push('Order', v)
        expect(view(i.id)).toEqual(n === 2 ? allFilled : oneFilled)
        expect(d.brokerage.snapshot('A1').orders[0].status).toBe(n === 2 ? 'Filled' : 'Rejected')
        // What is saved is what tastytrade reported last, not what it was worked out to mean.
        expect(d.engine.row(i.id)?.broker?.orders[0]).toMatchObject({ status: 'Rejected', rejectReason: 'Exchange closed', filledQuantity: n })
        d.close()
        d = undefined
      }
  })

  it('M16: two legs that filled differently are not Filled until both are', async () => {
    d = await desk()
    const i = await placeTwo()
    const o = rawOrder({ 'external-identifier': i.externalIdentifier })
    const legs = (a: number, b: number) => [[2, a, 'AAPL'], [1, b, 'MSFT']].map(([q, n, symbol]) => ({ ...o.legs[0], symbol, quantity: String(q), 'remaining-quantity': String(+q - +n), fills: n ? [{ quantity: String(n), 'fill-price': '1' }] : [] }))
    const seen = () => [d!.engine.view(i.id)?.broker?.status, orderStatusText(d!.brokerage.snapshot('A1').orders[0])]
    d.socket().push('Order', { ...o, legs: legs(2, 0) })
    expect(seen()).toEqual(['Live', 'Live'])
    d.socket().push('Order', done({ ...o, legs: legs(0, 0) }, 'Rejected', { legs: legs(0, 0), 'updated-at': o['updated-at'] + 2 }))
    expect(seen()).toEqual(['Rejected, 2 of 3 filled', 'Rejected, 2 of 3 filled'])
    d.socket().push('Order', { ...o, 'updated-at': o['updated-at'] + 1, legs: legs(1, 1) })
    expect(seen()).toEqual(['Filled', 'Filled'])
  })

  it('M16: after a restart the order list and a change still know a fill tastytrade no longer shows', async () => {
    d = await desk()
    const o = rawOrder()
    d.socket().push('Order', half(o))
    await restart([o])
    await expect(d.engine.preview(device(), change(o.id))).rejects.toThrow(/partially filled/)
    expect(d.sent).toEqual([])
    d.socket().push('Order', done(o, 'Rejected', { 'updated-at': o['updated-at'] + 1 }))
    expect(orderStatusText(d.brokerage.snapshot('A1').orders[0])).toBe('Rejected, 0.5 of 1 filled')
  })

  /** Everything that shows an order, each made to show `raw`. */
  const answer = (path: string, data: unknown) => {
    const request = d!.transport.request.bind(d!.transport)
    d!.transport.request = async (m: any, p: string, ...rest: any[]) => (p === `/accounts/A1/${path}` ? { data: structuredClone(data) } : (request as any)(m, p, ...rest))
  }
  const sources: Record<string, (raw: any) => unknown> = {
    stream: (raw) => d!.socket().push('Order', raw),
    'today’s orders': async (raw) => {
      answer('orders', { items: [raw] })
      expect(orderStatusText((await d!.brokerage.todayOrders('A1'))[0])).toBe('Filled')
    },
    'live list': async (raw) => {
      d!.broker.orders = [raw]
      await d!.brokerage.store('A1').resync()
    },
    reconnect: async (raw) => {
      d!.broker.orders = [raw]
      ;(d!.brokerage as any).acctStream.attempt = -6 // the first retry after 8 ms instead of 500
      await d!.reconnect()
      await until(() => !d!.brokerage.store('A1').resyncInFlight)
    },
    start: (raw) => restart([raw]),
    'single read': async (raw) => {
      answer(`orders/${raw.id}`, raw)
      await d!.brokerage.getOrder('A1', String(raw.id))
    },
    'group read': async (raw) => {
      answer('complex-orders/88', { id: 88, orders: [raw] })
      await d!.brokerage.getComplexOrder('A1', '88')
    },
    acknowledgement: async (raw) => {
      answer(`orders/${raw.id}`, raw)
      await Brokerage.prototype.transmit.call(d!.brokerage, { kind: 'cancel', account: 'A1', orderId: String(raw.id) })
    }
  }

  for (const [full, showFull] of Object.entries(sources))
    it(`M17: a full fill only the ${full} showed stays everywhere, whatever shows an older rejection next, also after a restart`, async () => {
      for (const [next, showNext] of Object.entries(sources))
        for (const later of [0, 1]) // the reviewer's: both at the same time
          for (const again of [false, true]) {
            d = await desk()
            const i = await placeTwo()
            const o = rawOrder({ 'external-identifier': i.externalIdentifier })
            const at = o['updated-at'] + 1
            d.socket().push('Order', two(o, 1))
            const rejected = done(two(o, 0), 'Rejected', { 'reject-reason': 'Exchange closed', 'updated-at': at })
            d.socket().push('Order', rejected)
            const listed = () => d!.brokerage.snapshot('A1').orders.map((x) => [orderStatusText(x), x.rejectReason])
            const known = () => ({ intent: view(i.id), saved: d!.engine.knownFills('A1', String(o.id)).map((f) => f.filled) })
            const all = { intent: allFilled, saved: [2] }
            const where = `${full}, then ${next}, ${later} later${again ? ', restarted' : ''}`
            await showFull(two(o, 2, { status: 'Filled', editable: false, cancellable: false, 'updated-at': at + later }))
            expect({ where, ...known(), listed: listed() }).toEqual({ where, ...all, listed: [['Filled', undefined]] })
            if (again) await restart([])
            await showNext(rejected)
            expect({ where, ...known() }).toEqual({ where, ...all })
            for (const x of listed()) expect({ where, x }).toEqual({ where, x: ['Filled', undefined] })
            // The history that shows the rejection is a source too, and lists the order again.
            await sources['today’s orders'](rejected)
            expect({ where, ...known(), listed: listed() }).toEqual({ where, ...all, listed: [['Filled', undefined]] })
            d.close()
            d = undefined
          }
    }, 60_000)

  /** Every request an earlier session can still have out, and its answer when that shows `raw`. */
  const lateReads: Record<string, { path: (id: unknown) => string; ask: (b: Brokerage, id: string) => Promise<unknown>; data: (raw: any) => unknown }> = {
    'today’s orders': { path: () => 'orders', ask: (b) => b.todayOrders('A1'), data: (raw) => ({ items: [raw] }) },
    'live list': { path: () => 'orders/live', ask: (b) => b.store('A1').resync(), data: (raw) => ({ items: [raw] }) },
    recheck: { path: () => 'orders', ask: (b) => b.scanOrders('A1', '2026-01-01'), data: (raw) => ({ items: [raw] }) },
    'single read': { path: (id) => `orders/${id}`, ask: (b, id) => b.getOrder('A1', id), data: (raw) => raw },
    'group read': { path: () => 'complex-orders/88', ask: (b) => b.getComplexOrder('A1', '88'), data: (raw) => ({ id: 88, orders: [raw] }) },
    acknowledgement: {
      path: (id) => `orders/${id}`,
      ask: (b, id) => b.transmit({ kind: 'cancel', account: 'A1', orderId: id }),
      data: (raw) => raw
    }
  }
  /** Ask on this session, start the next one, and answer the old question with `raw` only then. */
  const answeredLate = async (kind: string, id: unknown, raw: any, next: () => void) => {
    const { path, ask, data } = lateReads[kind]
    const request = d!.transport.request
    const asked = Promise.withResolvers<void>()
    const held = Promise.withResolvers<void>()
    d!.transport.request = async (m: any, p: string, ...rest: any[]) => {
      if (p !== `/accounts/A1/${path(id)}`) return (request as any)(m, p, ...rest)
      asked.resolve()
      await held.promise
      return { data: structuredClone(data(raw)) }
    }
    const old = ask(d!.brokerage, String(id)).catch(() => {})
    await asked.promise
    d!.transport.request = request
    next()
    await d!.newSession()
    await new Promise((r) => setTimeout(r, 80))
    d!.published.length = 0
    held.resolve()
    await old
    await new Promise((r) => setTimeout(r, 80))
  }

  for (const kind of Object.keys(lateReads))
    it(`M18: a full fill in an answer (${kind}) to the session before shows everywhere at once, published once`, async () => {
      for (const later of [-1, 0, 1]) {
        d = await desk()
        const i = await placeTwo()
        const o = rawOrder({ 'external-identifier': i.externalIdentifier })
        const at = o['updated-at'] + 2
        d.socket().push('Order', two(o, 1))
        const rejected = done(two(o, 1), 'Rejected', { 'reject-reason': 'Exchange closed', 'updated-at': at })
        d.socket().push('Order', rejected)
        await answeredLate(kind, o.id, two(o, 2, { status: 'Filled', editable: false, cancellable: false, 'updated-at': at + later }), () => (d!.broker.orders = [rejected]))
        const where = `${kind}, ${later} later`
        expect({ where, published: d.published.map((s) => s.orders.map(orderStatusText)) }).toEqual({ where, published: [['Filled']] })
        const seen = { intent: view(i.id), saved: d.engine.knownFills('A1', String(o.id)).map((f) => f.filled), listed: d.brokerage.snapshot('A1').orders.map(orderStatusText) }
        expect({ where, ...seen }).toEqual({ where, intent: allFilled, saved: [2], listed: ['Filled'] })
        await sources['today’s orders'](rejected) // also Filled
        d.close()
        d = undefined
      }
    }, 30_000)

  it('M18: such an answer adds what filled, never its status, and a change checks the fill', async () => {
    for (const kind of Object.keys(lateReads)) {
      const o = two(rawOrder(), 0)
      d = await desk([o])
      await answeredLate(kind, o.id, done(two(o, 1), 'Cancelled', { 'updated-at': o['updated-at'] + 5 }), () => {})
      const [x] = d.brokerage.snapshot('A1').orders
      expect({ kind, status: x.status, left: x.legs[0].remainingQuantity }).toEqual({ kind, status: 'Live', left: 1 })
      expect(d.brokerage.store('A1').order(x.id)?.legs[0].remainingQuantity).toBe(1)
      await expect(d.engine.preview(device(), change(o.id))).rejects.toThrow(/partially filled/)
      expect(d.sent.filter((s) => s.startsWith('PUT'))).toEqual([])
      d.close()
      d = undefined
    }
  })

  it('M18: another login or account never gets them, also for an order with the same id', async () => {
    const o = two(rawOrder(), 0)
    const theirs = { ...o, 'account-number': 'B2' }
    d = await desk([o, theirs])
    await answeredLate('today’s orders', o.id, two(o, 2, { status: 'Filled' }), () => (d!.broker.accounts = ['B2']))
    expect(d.published).toEqual([])
    expect(d.brokerage.snapshots().map((s) => [s.accountNumber, s.orders.map(orderStatusText)])).toEqual([['B2', ['Live']]])
    expect(d.engine.knownFills('B2', String(o.id))).toEqual([])
    expect(d.engine.knownFills('A1', String(o.id))).toEqual([{ leg: 'Buy to Open AAPL', filled: 2 }])
  })

  it('M17: today’s orders and the order list show the same newest status, whichever read had it', async () => {
    d = await desk()
    const o = two(rawOrder(), 0)
    d.socket().push('Order', o)
    const shown = async (raw: any) => {
      answer('orders', { items: [raw] })
      const today = await d!.brokerage.todayOrders('A1')
      expect(today.map(orderStatusText)).toEqual(d!.brokerage.snapshot('A1').orders.map(orderStatusText))
      return orderStatusText(today[0])
    }
    const cancelled = done(two(o, 1), 'Cancelled', { 'updated-at': o['updated-at'] + 2 })
    expect(await shown(cancelled)).toBe('Cancelled, 1 of 2 filled')
    expect(await shown(o)).toBe('Cancelled, 1 of 2 filled')
  })

  it('M16: a cancel whose order filled completely is `filled`, whatever status it ended with', async () => {
    for (const status of ['Cancelled', 'Rejected']) {
      const o = rawOrder()
      d = await desk([two(o, 0)])
      const c = await d.engine.cancel(device(), { accountNumber: 'A1', orderId: String(o.id) })
      d.socket().push('Order', two(o, 1, { 'updated-at': o['updated-at'] + 1 }))
      d.socket().push('Order', done(two(o, 0), status, { 'updated-at': o['updated-at'] + 2 }))
      expect(d.engine.view(c.id)?.broker).toMatchObject({ cancelResult: 'partial', status: `${status}, 1 of 2 filled` })
      d.socket().push('Order', two(o, 2, { 'updated-at': o['updated-at'] + 1 }))
      expect(d.engine.view(c.id)?.broker).toMatchObject({ cancelResult: 'filled', status: 'Filled' })
      d.close()
      d = undefined
    }
  })

  it('M16: rows saved with a status that had been worked out read right too', async () => {
    d = await desk()
    const i = await placeTwo()
    const row = d.engine.row(i.id)!
    const save = (dispatch: 'acknowledged' | 'rejected', status: string, filledQuantity: number, error?: string) => {
      const order = { id: '1', status, role: 'order' as const, filledQuantity, quantity: 2, rejectReason: error }
      return toView({ ...row, dispatch, error, broker: { orderId: '1', status, rejectReason: error, orders: [order] } })
    }
    expect(save('acknowledged', 'Partially Removed', 2)).toMatchObject({ outcome: 'accepted', broker: { status: 'Filled', orders: [{ status: 'Filled' }] } })
    for (const [n, status] of [[2, 'Filled'], [1, 'Rejected, 1 of 2 filled']] as const) {
      const v = save('rejected', 'Rejected', n, 'Exchange closed')
      expect(v).toMatchObject({ outcome: 'accepted', broker: { status } })
      expect(JSON.stringify(v)).not.toContain('Exchange closed')
    }
    expect(save('rejected', 'Rejected', 0, 'Exchange closed')).toMatchObject({ outcome: 'rejected', error: 'Exchange closed', broker: { status: 'Rejected', rejectReason: 'Exchange closed' } })
  })

  it('a read older than the conflicting versions does not settle the conflict', async () => {
    const o = rawOrder({ status: 'In Flight', 'updated-at': 200 })
    d = await desk([o])
    const me = device()
    const i = await d.engine.preview(me, change(o.id))
    d.broker.orders = [{ ...o, 'updated-at': 100 }]
    const reads = () => d!.calls.filter((c) => c === `GET orders/${o.id}`).length
    const before = reads()
    d.socket().push('Order', { ...o, status: 'Contingent' })
    await until(() => reads() >= before + 4, 4000, 'four reads')
    await expect(d.engine.submit(me, { intentId: i.id, accountNumber: 'A1' })).rejects.toThrow(/both In Flight and Contingent.*nothing was sent/)
    expect(d.sent).toEqual([])
  })

  it('a snapshot does not clear a conflict, however many newer finished orders there are', async () => {
    const at = Date.now() - 10_000
    const o = rawOrder({ status: 'Cancelled', 'updated-at': at })
    d = await desk([])
    const me = device()
    const i = await d.engine.preview(me, { accountNumber: 'A1', operation: 'place', order: limitBuy() })
    for (let n = 1; n <= 500; n++) d.socket().push('Order', rawOrder({ status: 'Cancelled', 'updated-at': at + n }))
    d.socket().push('Order', o)
    d.socket().push('Order', half(o, { status: 'Filled' }))
    d.brokerage.snapshot('A1')
    await expect(d.engine.submit(me, { intentId: i.id, accountNumber: 'A1' })).rejects.toThrow(/both Cancelled and Filled.*nothing was sent/)
    expect(d.sent).toEqual([])
  })

  it('a partial fill that only the history of a scan shows still stops a change', async () => {
    const o = rawOrder()
    d = await desk([o])
    const me = device()
    const i = await d.engine.preview(me, change(o.id))
    const p = await d.engine.preview(me, { accountNumber: 'A1', operation: 'place', order: limitBuy() })
    const placed = await d.engine.submit(me, { intentId: p.id, accountNumber: 'A1' })
    const request = d.transport.request.bind(d.transport)
    let scanned = 0
    d.transport.request = async (m: any, path: string, ...rest: any[]) => {
      if (m === 'GET' && path === '/accounts/A1/orders') {
        scanned++
        return { data: { items: [half(o, { 'updated-at': o['updated-at'] - 1 })] } }
      }
      return (request as any)(m, path, ...rest)
    }
    await d.engine.recheck(placed.id)
    expect(scanned).toBeGreaterThan(0)
    const r = await d.engine.submit(me, { intentId: i.id, accountNumber: 'A1' })
    expect(d.sent).toEqual(['POST orders'])
    expect(r.outcome).toBe('refused')
    expect(r.error).toMatch(/filled \(partly\)/)
  })

  it('a cancel reports a fill known only from the remaining quantity', async () => {
    const o = rawOrder()
    d = await desk([o])
    const me = device()
    const i = await d.engine.prepareCancel(me, { accountNumber: 'A1', orderId: String(o.id) })
    d.socket().push('Order', { ...o, legs: [{ ...o.legs[0], 'remaining-quantity': '0.5' }] })
    const request = d.transport.request.bind(d.transport)
    d.transport.request = async (m: any, path: string, ...rest: any[]) =>
      m === 'DELETE'
        ? { data: { ...o, status: 'Cancelled', 'updated-at': o['updated-at'] + 1, legs: [{ ...o.legs[0], 'remaining-quantity': '0' }] } }
        : (request as any)(m, path, ...rest)
    const r = await d.engine.submit(me, { intentId: i.id, accountNumber: 'A1' })
    expect(r.broker?.cancelResult).toBe('partial')
    expect(r.broker?.orders[0].filledQuantity).toBe(0.5)
  })

  it('an explicit recheck can end a conflict while the reads of the order fail', async () => {
    d = await desk([])
    const me = device()
    const p = await d.engine.preview(me, { accountNumber: 'A1', operation: 'place', order: limitBuy() })
    const placed = await d.engine.submit(me, { intentId: p.id, accountNumber: 'A1' })
    const o = rawOrder({ status: 'Cancelled', 'updated-at': Date.now() })
    const filled = half(o, { status: 'Filled' })
    const request = d.transport.request.bind(d.transport)
    let reads = 0
    d.transport.request = async (m: any, path: string, ...rest: any[]) => {
      if (m === 'GET' && path === '/accounts/A1/orders') return { data: { items: [filled] } }
      if (m === 'GET' && path.endsWith(`/orders/${o.id}`)) {
        reads++
        throw new Error('HTTP 503')
      }
      return (request as any)(m, path, ...rest)
    }
    d.socket().push('Order', o)
    d.socket().push('Order', filled)
    await until(() => reads >= 3, 4000, 'three failed reads')
    expect(d.brokerage.accountUnavailable('A1')).toMatch(/both Cancelled and Filled/)
    d.broker.orders = [filled]
    await d.engine.recheck(placed.id)
    expect(d.brokerage.accountUnavailable('A1')).toBeUndefined()
    expect(d.brokerage.store('A1').order(String(o.id))?.status).toBe('Filled')
  })
})

describe('S4 and S5 together: any interleaving', () => {
  type Status = 'In Flight' | 'Contingent' | 'Cancelled'
  interface Version {
    status: Status
    at?: number
  }

  /** What tastytrade has said about one order, judged apart from the store's own rules. */
  class Witness {
    newest = 0
    status?: Status
    /** two versions of the same time disagree: when that was last heard, and the reads asked for since */
    open?: { since: number; first: Status; reads: Status[] }
    clock = 0

    hear(v: Version, askedAt?: number) {
      if (v.at !== undefined && v.at < this.newest) return
      if (v.at !== undefined && v.at > this.newest) {
        this.newest = v.at
        this.open = undefined
        this.status = v.status
        return
      }
      if (!this.open) {
        if (this.status !== v.status) this.open = { since: ++this.clock, first: this.status!, reads: [] }
        return
      }
      const last = this.open.reads.at(-1)
      if (askedAt === undefined) {
        if (last !== v.status) this.open = { ...this.open, since: ++this.clock, reads: [] }
      } else if (askedAt >= this.open.since) {
        const confirmsFirst = last === undefined && v.status === this.open.first
        if (last !== undefined && last !== v.status) this.open.reads = []
        this.open.reads.push(v.status)
        if (confirmsFirst || this.open.reads.length > 1) {
          this.open = undefined
          this.status = v.status
        }
      }
    }
  }

  const random = (x: number) => () => {
    x = (x + 0x6d2b79f5) | 0
    let t = Math.imul(x ^ (x >>> 15), 1 | x)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }

  /** One random run; returns how many changes went out, or throws with what went wrong. */
  async function run(seed: number) {
    const rnd = random(seed)
    const pick = <T>(...xs: T[]) => xs[Math.floor(rnd() * xs.length)]
    const o = rawOrder({ status: 'In Flight', 'updated-at': 100 })
    const id = String(o.id)
    const w = new Witness()
    w.hear({ status: 'In Flight', at: 100 })
    d = await desk([o])
    const { brokerage, engine, transport } = d
    const store = brokerage.store('A1')
    const me = device()
    const ready: string[] = []
    for (let n = 0; n < 20; n++) ready.push((await engine.preview(me, change(id))).id)

    const trace: string[] = []
    const wrong: string[] = []
    let now = 100
    // Either newer versions arrive, or some lack a timestamp. With both, which one
    // came first depends on the store's own bookkeeping (M9 has its own tests).
    const dated = seed % 2 === 0
    const version = (): Version => {
      if (dated && rnd() < 0.15) now += 10
      const at = pick(now, now, now, now - 10, dated ? now : undefined)
      // an older version may contradict what is shown: finished, so not to be changed
      if (at !== undefined && at < w.newest && rnd() < 0.3) return { status: 'Cancelled', at }
      return { status: rnd() < 0.7 ? 'In Flight' : 'Contingent', at }
    }
    const raw = (v: Version) => ({ ...o, status: v.status, 'updated-at': v.at, ...(v.status === 'Cancelled' ? { editable: false, cancellable: false } : {}) })
    /** answers on their way, released in any order */
    const out: (() => void)[] = []
    const settle = () => new Promise((r) => setTimeout(r, 1))
    /** the resync generation at which each answered GET of the order was asked for */
    let freshest = -1
    let sends = 0
    /** the last answer the engine itself got about the order, as it came */
    let answer: Status | undefined
    const getOrder = brokerage.getOrder.bind(brokerage)
    brokerage.getOrder = async (acct, id) => {
      const got = await getOrder(acct, id)
      answer = got.status as Status
      return got
    }
    /** the last live list (when it was asked for, and whether it had the order), and the order's last news */
    let list = { at: 0, has: true }
    let completed = { at: 0, has: true, generation: store.generation, step: 0 }
    let heardAt = 0
    let readStep = -1
    let step = 0
    const request = transport.request.bind(transport)
    transport.request = async (m: any, path: string, ...rest: any[]) => {
      const single = m === 'GET' && path.endsWith(`/orders/${id}`)
      const isList = m === 'GET' && path.endsWith('/orders/live')
      if (m === 'PUT' && !path.endsWith('/dry-run')) {
        sends++
        trace.push('PUT')
        if (w.open) wrong.push('sent while versions disagree')
        if (freshest !== store.generation) wrong.push('sent on facts older than the last resync')
        if (!store.order(id)) wrong.push('sent for an order that left the list')
        if (answer === 'Cancelled') wrong.push('sent although the final GET said Cancelled')
      }
      if (!single && !isList) return (request as any)(m, path, ...rest)
      const asked = w.clock
      const generation = store.generation
      const askedAt = Date.now()
      const askedIn = step
      const v = rnd() < (isList ? 0.35 : 0.1) ? undefined : version()
      await new Promise<void>((r) => out.push(r))
      trace.push(`${isList ? 'list' : 'read'} ${v ? `${v.status}@${v.at}` : 'nothing'}`)
      if (v) w.hear(v, asked)
      if (single) {
        if (!v) throw new Error('HTTP 503')
        freshest = Math.max(freshest, generation)
        if (generation === store.generation) readStep = Math.max(readStep, askedIn)
        return { data: raw(v) }
      }
      list = { at: askedAt, has: !!v }
      return { data: { items: v ? [raw(v)] : [] } }
    }
    let submitting: Promise<unknown> | undefined
    const submit = () => {
      if (submitting || !ready.length) return
      trace.push('submit')
      submitting = engine
        .submit(me, { intentId: ready[0], accountNumber: 'A1' })
        .then(() => ready.shift(), () => {})
        .finally(() => (submitting = undefined))
    }
    for (step = 1; step <= 250; step++) {
      const what = rnd()
      if (what < 0.2) submit()
      else if (what < 0.78) out.splice(Math.floor(rnd() * out.length), 1)[0]?.()
      else if (what < 0.9) {
        const v = version()
        if (d.socket().readyState !== 1 || !brokerage.isReady) continue
        trace.push(`stream ${v.status}@${v.at}`)
        if (v.at === undefined || v.at >= w.newest) heardAt = Date.now()
        w.hear(v)
        d.socket().push('Order', raw(v))
      } else if (what < 0.993) {
        trace.push('resync')
        void store.resync().catch(() => {})
      } else {
        trace.push('disconnect')
        d.socket().close()
      }
      await settle()
      if (store.generation !== completed.generation) completed = { ...list, generation: store.generation, step }
      // Left out by the last complete resync: only the stream since it was asked for, or a read since it completed, lists it.
      if (store.order(id) && !completed.has && heardAt < completed.at - 1 && readStep < completed.step) wrong.push(`step ${step}: listed on an answer from before the last resync`)
    }
    if (wrong.length) throw new Error(`seed ${seed}: ${wrong.join(', ')}\n${trace.join('\n')}`)
    for (const r of out.splice(0)) r()
    d.close()
    d = undefined
    return sends
  }

  it('nothing is sent while versions disagree, on facts older than the last resync, or for an order that left the list', async () => {
    let sends = 0
    for (let seed = 1; seed <= 25; seed++) sends += await run(seed)
    // the runs must also reach the send, or they prove nothing
    expect(sends).toBeGreaterThan(40)
  }, 60_000)

  /** One random run of an order or cancel whose answer never came: what it reports must follow the order. */
  async function follow(seed: number) {
    const rnd = random(seed)
    const pick = <T>(...xs: T[]) => xs[Math.floor(rnd() * xs.length)]
    const cancel = seed % 2 === 0
    const me = device()
    d = await desk([])
    let o = rawOrder({ 'updated-at': 100 })
    d.broker.orders = [o]
    const mute = () => {
      const request = d!.transport.request.bind(d!.transport)
      d!.transport.request = async (m: any, path: string, ...rest: any[]) => {
        if (m !== 'GET' && !path.endsWith('/dry-run')) throw new Error('timeout')
        return (request as any)(m, path, ...rest)
      }
    }
    mute()
    const i = await d.engine[cancel ? 'prepareCancel' : 'preview'](me, (cancel ? { accountNumber: 'A1', orderId: String(o.id) } : { accountNumber: 'A1', operation: 'place', order: limitBuy() }) as any)
    expect((await d.engine.submit(me, { intentId: i.id, accountNumber: 'A1' })).outcome).toBe('unknown')
    if (!cancel) o = { ...o, 'external-identifier': i.externalIdentifier } as any
    const leg = (over: object) => [{ ...o.legs[0], 'remaining-quantity': '0', ...over }]
    let clock = 100
    const version = () => {
      if (rnd() < 0.1) clock += 10
      const over = { 'updated-at': pick(clock, clock, clock, clock - 10), editable: false, cancellable: false }
      const status = pick('Filled', 'Cancelled', cancel ? 'Cancelled' : 'Rejected')
      return { ...o, ...over, status, 'reject-reason': status === 'Rejected' ? 'Exchange closed' : undefined, legs: leg(status === 'Filled' ? { fills: [{ quantity: '1', 'fill-price': '1' }] } : {}) }
    }
    let settled = 0
    let fill = false
    let restarted = false
    const trace: string[] = []
    for (let n = 0; n < 60; n++) {
      const v = version()
      const what = rnd()
      if (seed % 3 === 0 && rnd() < 0.05) {
        trace.push('restart')
        fill ||= d.heard.some((x) => x.status === 'Filled')
        restarted = true
        await restart(d.broker.orders)
        mute()
      }
      trace.push(`${what < 0.4 ? 'stream' : what < 0.9 ? 'broker' : 'resync'} ${v.status}@${v['updated-at']}`)
      if (what < 0.4) d.socket().push('Order', v)
      else if (what < 0.9) d.broker.orders = [v]
      else void d.brokerage.store('A1').resync().catch(() => {})
      await new Promise((r) => setTimeout(r, 2))
      fill ||= d.heard.some((x) => x.status === 'Filled')
      const now = d.engine.view(i.id)!
      // A fill beats a rejection at every moment, also over a restart and while versions disagree.
      if (fill && (cancel ? now.broker?.cancelResult !== 'filled' && now.broker?.orders.every((x) => ['Filled', 'Cancelled'].includes(x.status)) : now.outcome !== 'accepted' || now.error || now.broker?.rejectReason || now.broker?.status === 'Rejected'))
        throw new Error(`seed ${seed}: filled, but reported as ${JSON.stringify(now.broker)} ${now.outcome} ${now.error}\n${trace.join('\n')}`)
      // A new process no longer knows which versions disagreed, so below holds within one run only.
      if (restarted) continue
      const shown = d.brokerage.store('A1').order(String(o.id))
      if (!shown || !['Filled', 'Cancelled', 'Rejected'].includes(shown.status) || d.brokerage.accountUnavailable('A1')) continue
      settled++
      const { outcome, error, broker } = now
      const got = { outcome, error: error ?? null, reason: broker?.rejectReason ?? null, status: broker?.status }
      // The whole order filled once: that is how it ended, whatever was reported last.
      const status = fill ? 'Filled' : shown.status
      const want = cancel
        ? { outcome: status === 'Filled' ? 'settled' : 'accepted', error: status === 'Filled' ? expect.stringMatching(/filled before the cancel/) : null, reason: null, status }
        : status === 'Rejected'
          ? { outcome: 'rejected', error: 'Exchange closed', reason: 'Exchange closed', status }
          : { outcome: 'accepted', error: null, reason: null, status }
      try {
        expect(got).toEqual(want as any)
      } catch (e) {
        throw new Error(`seed ${seed}: ${(e as Error).message}\n${trace.join('\n')}`)
      }
    }
    d.close()
    d = undefined
    return settled
  }

  it('an outcome worked out from the order follows it, with its error and reject reason, however versions arrive', async () => {
    let settled = 0
    for (let seed = 1; seed <= 24; seed++) settled += await follow(seed)
    expect(settled).toBeGreaterThan(200)
  }, 60_000)

  /**
   * One random run of a placement whose POST is pending (its answer may never
   * come) while lists, scans, streams, reconnects and restarts interleave. The
   * order never finishes, so from the moment the POST starts no bracket in its
   * symbol may go out. Returns how often one was refused because of the order.
   */
  async function pending(seed: number) {
    const rnd = random(seed)
    const me = device()
    // Another symbol's order, under a cancel nobody answered: lets a scan be asked for at any time.
    const other = rawOrder({ 'underlying-symbol': 'MSFT', legs: [{ 'instrument-type': 'Equity', symbol: 'MSFT', quantity: '1', 'remaining-quantity': '1', action: 'Buy to Open', fills: [] }] })
    d = await desk([other])
    const trace: string[] = []
    let bracketSent = false
    /** tastytrade's side: the order exists once the POST got there */
    let live: any
    const lost = rnd() < 0.4
    let held = false
    let out: (() => void)[] = []
    const script = () => {
      const request = d!.transport.request.bind(d!.transport)
      d!.transport.request = async (m: any, path: string, ...rest: any[]) => {
        if (m === 'DELETE') throw new Error('timeout')
        if (m === 'POST' && path === '/accounts/A1/complex-orders') bracketSent = true
        const post = m === 'POST' && path === '/accounts/A1/orders'
        const list = m === 'GET' && (path === '/accounts/A1/orders' || path === '/accounts/A1/orders/live')
        const wait = () => (held ? new Promise<void>((r) => out.push(r)) : Promise.resolve())
        const content = () => ({ data: { items: [other, ...(live ? [{ ...live, 'updated-at': live['updated-at'] + (rnd() < 0.3 ? 1 : 0) }] : [])] } })
        if (post) {
          await wait()
          live = rawOrder({ ...rest[0].body, id: 900_000 + seed, legs: [{ ...other.legs[0], symbol: 'AAPL' }] })
          trace.push('created')
          await wait()
          trace.push(lost ? 'answer lost' : 'acknowledged')
          if (lost) throw new Error('timeout')
          return { data: { order: live } }
        }
        if (list) {
          // tastytrade reads its orders somewhere between the request and the answer
          const early = rnd() < 0.5 ? content() : undefined
          await wait()
          const res = early ?? content()
          trace.push(`${path.endsWith('live') ? 'live' : 'history'} ${res.data.items.length > 1 ? 'with' : 'without'}`)
          return res
        }
        return (request as any)(m, path, ...rest)
      }
    }
    script()
    const c = await d.engine.cancel(me, { accountNumber: 'A1', orderId: String(other.id) })
    const brackets: string[] = []
    for (let n = 0; n < 40; n++) brackets.push((await d.engine.preview(me, bracket)).id)
    const i = await d.engine.preview(me, { accountNumber: 'A1', operation: 'place', order: limitBuy() })
    held = true
    void d.engine.submit(me, { intentId: i.id, accountNumber: 'A1' }).catch(() => {})
    await until(() => out.length > 0)
    // a list and a scan asked for before the order existed are the ones that can miss it
    void d.brokerage.store('A1').resync().catch(() => {})
    void d.engine.recheck(c.id).catch(() => {})
    let refused = 0
    for (let step = 0; step < 40; step++) {
      const what = rnd()
      if (what < 0.8) out.splice(Math.floor(rnd() * out.length), 1)[0]?.()
      else if (what < 0.88) {
        trace.push('scan')
        void d.engine.recheck(c.id).catch(() => {})
      } else if (what < 0.93) {
        trace.push('resync')
        void d.brokerage.store('A1').resync().catch(() => {})
      } else if (what < 0.95) {
        if (live && d.brokerage.isReady && d.socket().readyState === 1) {
          trace.push('stream')
          d.socket().push('Order', live)
        }
      } else if (what < 0.98) {
        trace.push('disconnect')
        d.socket().close()
      } else if (live) {
        trace.push('restart')
        for (const r of out.splice(0)) r()
        await new Promise((r) => setTimeout(r, 1))
        held = false
        await restart([other, live])
        out = []
        script()
        held = true
      }
      await new Promise((r) => setTimeout(r, 1))
      // at every moment a bracket could go out, try one
      if (!d.brokerage.accountUnavailable('A1')) {
        const r = await d.engine.submit(me, { intentId: brackets[0], accountNumber: 'A1' }).catch(() => undefined)
        if (r) brackets.shift()
        if (/working orders in AAPL/.test(r?.error ?? '')) refused++
      }
      if (bracketSent) throw new Error(`seed ${seed}: a bracket went out over the order\n${trace.join('\n')}`)
    }
    held = false
    for (const r of out.splice(0)) r()
    d.close()
    d = undefined
    return refused
  }

  it('no bracket goes out over an order whose POST is pending, acknowledged or unanswered, however answers interleave', async () => {
    let refused = 0
    for (let seed = 1; seed <= 25; seed++) refused += await pending(seed)
    // the runs must also reach that refusal, or they prove nothing
    expect(refused).toBeGreaterThan(200)
  }, 60_000)
})

/**
 * A position used to review or send a bracket includes every execution the
 * server knows of in that symbol and account, or the bracket is refused.
 */
describe('a bracket never goes out on a position without a known fill', () => {
  const channels = ['history', 'stream', 'recheck', "the order's own answer"] as const
  const moments = ['before the review', 'during the review', 'after the review', 'during the send'] as const
  const agent = { ...device('agent'), ref: { kind: 'agent' as const, id: 'agent', name: 'Agent' }, owns: (r: { principal: { id: string } }) => r.principal.id === 'agent' }
  const leg = { 'instrument-type': 'Equity', symbol: 'AAPL', quantity: '1', 'remaining-quantity': '0', action: 'Buy to Open', fills: [{ quantity: '1', 'fill-price': '1' }] }
  const position = { 'account-number': 'A1', symbol: 'AAPL', 'instrument-type': 'Equity', quantity: '1', 'quantity-direction': 'Long' }

  /** `tell` lets the server know of a fill one way; the position on tastytrade has it from then on, the stream has not said so. */
  async function scene(channel: (typeof channels)[number]) {
    const other = rawOrder({ 'underlying-symbol': 'MSFT', legs: [{ ...leg, symbol: 'MSFT', 'remaining-quantity': '1', fills: [] }] })
    d = await desk([other])
    d.engine.reconciler.stop()
    const filled = rawOrder({ status: 'Filled', legs: [leg] })
    let history: any[] = [other]
    let positions: any[] = []
    /** the next GET positions waits: `asked` once it is out */
    let gate: { asked: ReturnType<typeof Promise.withResolvers<void>>; answer: ReturnType<typeof Promise.withResolvers<void>>; late: boolean } | undefined
    const request = d.transport.request.bind(d.transport)
    d.transport.request = async (m: any, path: string, ...rest: any[]) => {
      if (m === 'DELETE') throw new Error('timeout')
      if (m === 'GET' && path === '/accounts/A1/orders') return { data: { items: structuredClone(history) } }
      if (m === 'POST' && path === '/accounts/A1/orders') return { data: { order: { ...filled, 'external-identifier': rest[0].body['external-identifier'] } } }
      if (m === 'GET' && path === '/accounts/A1/positions') {
        const early = structuredClone(positions)
        const g = gate
        gate = undefined
        g?.asked.resolve()
        await g?.answer.promise
        return { data: { items: g && !g.late ? early : structuredClone(positions) } }
      }
      return (request as any)(m, path, ...rest)
    }
    const me = device()
    const unknown = await d.engine.cancel(me, { accountNumber: 'A1', orderId: String(other.id) })
    expect(unknown.outcome).toBe('unknown')
    const order = channel === "the order's own answer" ? await d.engine.preview(me, { accountNumber: 'A1', order: limitBuy() }) : undefined
    return {
      async tell() {
        positions = [position]
        if (channel === 'stream') d!.socket().push('Order', filled)
        else if (order) expect((await d!.engine.submit(me, { intentId: order.id, accountNumber: 'A1' })).outcome).toBe('accepted')
        else {
          history = [other, filled]
          if (channel === 'history') await d!.brokerage.todayOrders('A1')
          else await d!.engine.recheck(unknown.id)
        }
        expect(d!.engine.knownFills('A1', String(filled.id))).toEqual([{ leg: 'Buy to Open AAPL', filled: 1 }])
      },
      /** Run `op`, and `during` while it waits for the positions; `late`: they are read after that. */
      async whileReading<T>(op: () => Promise<T>, during: () => Promise<void>, late: boolean): Promise<T> {
        const g = (gate = { asked: Promise.withResolvers<void>(), answer: Promise.withResolvers<void>(), late })
        const run = op()
        run.catch(() => {})
        await Promise.race([g.asked.promise, run.catch(() => {})])
        await during()
        g.answer.resolve()
        return run
      },
      catchUp: () => d!.socket().push('CurrentPosition', position)
    }
  }
  const review = (who: typeof agent | ReturnType<typeof device>) => d!.engine.preview(who, bracket)
  const send = (who: typeof agent | ReturnType<typeof device>, i: { id: string }) => d!.engine.submit(who, { intentId: i.id, accountNumber: 'A1' })
  const brackets = () => d!.sent.filter((s) => s === 'POST complex-orders').length

  for (const channel of channels)
    for (const moment of moments)
      for (const late of moment.startsWith('during') ? [false, true] : [false])
        for (const who of [device(), agent])
          it(`${who.ref.kind}: told by ${channel} ${moment}${late ? ', and the read has it' : ''}`, async () => {
            const x = await scene(channel)
            if (moment === 'before the review') {
              await x.tell()
              await expect(review(who)).rejects.toThrow(/AAPL position .* catching up/)
            } else if (moment === 'during the review') {
              await expect(x.whileReading(() => review(who), x.tell, late)).rejects.toThrow(/AAPL filled while/)
            } else {
              const i = await review(who)
              expect(i.review).toBe('reviewed')
              if (moment === 'after the review') await x.tell()
              const r = await (moment === 'after the review' ? send(who, i) : x.whileReading(() => send(who, i), x.tell, late))
              expect(r.outcome).toBe('refused')
              expect(r.error).toMatch(/AAPL filled since the review/)
            }
            expect(brackets()).toBe(0)
            // once the position shows the fill, a new review goes out
            x.catchUp()
            expect((await send(who, await review(who))).outcome).toBe('accepted')
            expect(brackets()).toBe(1)
          })

  it('a fill heard of while the send waits for the write lock refuses it', async () => {
    const x = await scene('stream')
    const i = await review(device())
    const claim = d!.engine.intents.claim.bind(d!.engine.intents)
    d!.engine.intents.claim = (id, ok) => {
      void x.tell()
      return claim(id, ok)
    }
    const r = await send(device(), i)
    expect(r.outcome).toBe('refused')
    expect(r.error).toMatch(/AAPL filled since the review/)
    expect(brackets()).toBe(0)
  })

  it('a fill that could not be saved counts too', async () => {
    const x = await scene('stream')
    const i = await review(device())
    d!.engine.intents.raiseFill = () => {
      throw new Error('disk full')
    }
    await x.tell()
    const r = await send(device(), i)
    expect(r.outcome).toBe('refused')
    expect(r.error).toMatch(/AAPL filled since the review/)
  })

  it('a position that changed with no order heard of, at the send', async () => {
    const x = await scene('stream')
    const i = await review(device())
    // tastytrade shows the position, the stream has said nothing at all
    const request = d!.transport.request.bind(d!.transport)
    d!.transport.request = async (m: any, path: string, ...rest: any[]) => (path === '/accounts/A1/positions' ? { data: { items: [position] } } : (request as any)(m, path, ...rest))
    const r = await send(device(), i)
    expect(r.outcome).toBe('refused')
    expect(r.error).toMatch(/AAPL position changed since review \(0 → 1\)/)
    x.catchUp()
    expect((await send(device(), await review(device()))).outcome).toBe('accepted')
  })

  it('positions that cannot be read, or are of another account, refuse the review and the send', async () => {
    await scene('stream')
    const i = await review(device())
    const j = await review(device())
    const request = d!.transport.request.bind(d!.transport)
    let answer: () => unknown = () => {
      throw new Error('HTTP 503')
    }
    d!.transport.request = async (m: any, path: string, ...rest: any[]) => (path === '/accounts/A1/positions' ? (answer() as any) : (request as any)(m, path, ...rest))
    await expect(review(device())).rejects.toThrow(/Could not read the positions of account A1.*HTTP 503/)
    expect(await send(device(), i)).toMatchObject({ outcome: 'refused', error: expect.stringMatching(/Could not read the positions of account A1.*HTTP 503/) })
    answer = () => ({ data: { items: [{ ...position, 'account-number': 'B2' }] } })
    await expect(review(device())).rejects.toThrow(/another account/)
    expect((await send(device(), j)).outcome).toBe('refused')
    expect(brackets()).toBe(0)
  })

  it('a fill in another symbol or of an earlier review holds back nothing', async () => {
    await scene('stream')
    const i = await review(device())
    d!.socket().push('Order', rawOrder({ status: 'Filled', legs: [{ ...leg, symbol: 'AAPL  300118C00100000', 'instrument-type': 'Equity Option' }] }))
    expect((await send(device(), i)).outcome).toBe('accepted')
  })
})
