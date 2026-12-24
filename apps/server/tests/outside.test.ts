import { afterEach, describe, expect, it } from 'bun:test'
import type { BracketRequest, OrderIntent, OrderRequest } from '@tasty-desk/core/types'
import type { PreviewParams } from '@tasty-desk/protocol'
import { until } from './fakeBroker'
import { pairClient, startServer } from './helpers'

// An order placed or changed outside Tasty Desk whose first report never came:
// whatever depends on the other orders asks tastytrade for the list of live
// ones before its review and again right before its send. Simulator only.

const A1 = '5WT00001'
let stop: (() => Promise<void>) | undefined
afterEach(async () => {
  await stop?.()
  stop = undefined
})

type Request = (method: string, path: string, ...rest: unknown[]) => Promise<any>

async function boot() {
  const h = await startServer()
  const { session } = h.server
  await new Promise<void>((r) => session.on({ status() {}, account() {}, resynced: (a: string) => a === A1 && r() } as never))
  const { client } = await pairClient(h, ['read', 'preview', 'trade', 'modify', 'admin'])
  stop = async () => {
    client.close()
    await h.close()
  }
  const sim = session.sim! as any
  sim.matching = false
  const brokerage = session.brokerage!
  const es: string = sim.market.futuresFor('ES')[0].symbol
  /** every GET of orders there was */
  const asked: string[] = []
  /** what to do with a request instead; undefined: nothing */
  let instead: ((method: string, path: string, go: () => Promise<any>) => Promise<any> | undefined) | undefined
  const request: Request = sim.request.bind(sim)
  sim.request = (method: string, path: string, ...rest: unknown[]) => {
    const p = path.replace(`/accounts/${A1}/`, '')
    if (method === 'GET' && p.startsWith('orders')) asked.push(p)
    const go = () => request(method, path, ...rest)
    return instead?.(method, p, go) ?? go()
  }
  return {
    h,
    client,
    sim,
    brokerage,
    es,
    asked,
    intercept: (f: typeof instead) => (instead = f),
    review: (p: Partial<PreviewParams>): Promise<OrderIntent> => client.preview({ accountNumber: A1, ...p } as PreviewParams),
    send: (i: OrderIntent): Promise<OrderIntent> => client.submitIntent({ accountNumber: A1, intentId: i.id }),
    held: async () => (await brokerage.positions(A1)).find((p) => p.symbol === es)?.quantity ?? 0,
    /** An order from outside. `report`: what the stream says of it, if anything. */
    outside(over: Record<string, unknown> = {}, extra: Record<string, unknown> = {}, report?: (o: any) => any) {
      const push = sim.push
      sim.push = (type: string, data: any) => {
        const said = type === 'Order' ? report?.(structuredClone(data)) : data
        if (said) push.call(sim, type, said)
      }
      try {
        return sim.createOrder(A1, { 'order-type': 'Limit', 'time-in-force': 'Day', price: '6499', 'price-effect': 'Credit', legs: [{ 'instrument-type': 'Future', symbol: es, action: 'Sell', quantity: '1' }], ...over }, extra)
      } finally {
        sim.push = push
      }
    }
  }
}
type Desk = Awaited<ReturnType<typeof boot>>

const limit = (instrumentType: 'Future' | 'Equity', symbol: string, action: OrderRequest['legs'][number]['action'], price: number): OrderRequest => ({
  orderType: 'Limit',
  timeInForce: 'Day',
  price,
  priceEffect: action.startsWith('Buy') ? 'Debit' : 'Credit',
  legs: [{ instrumentType, symbol, quantity: 1, action }]
})
const closeES = { closes: true, order: limit('Future', '/ES', 'Sell', 6500) }
const buyAAPL = { order: limit('Equity', 'AAPL', 'Buy to Open', 1) }

describe('a close is not sent over an outside sale that covers the position', () => {
  /** the tools of an agent that may do all of this; every send of it is approved */
  async function agent({ h, client }: Desk) {
    let approvals = 0
    client.on('approval', (r) => {
      approvals++
      return client.call('approvals.respond', { id: r.id, approved: true })
    })
    await client.call('agent.update', { patch: { enabled: true, requireApproval: true, accounts: [A1], permissions: { 'orders:preview': true, 'orders:place': true, 'orders:read': true }, maxNotional: 500000, allowedInstrumentTypes: ['Future'] } } as never)
    const { token } = (await client.call('agent.token')) as { token: string }
    const tool = async (name: string, args: unknown): Promise<any> => {
      const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}` }
      const res = await fetch(`${h.url}/mcp`, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) })
      const { result } = (await res.json()) as any
      if (result.isError) throw new Error(result.content[0].text)
      return JSON.parse(result.content[0].text)
    }
    return { tool, approvals: () => approvals }
  }

  // The last three are controls: the server heard of the order in some other way.
  for (const route of ['device', 'agent'] as const)
    for (const stage of ['a new sale', 'a changed sale', 'a sale placed after the review'] as const)
      for (const known of ['never reported', 'reported', "read with the day's orders", 'read with a list'] as const)
        it(`${route}: ${stage}, ${known}`, async () => {
          const d = await boot()
          const { tool, approvals } = await agent(d)
          const review = () => (route === 'agent' ? tool('preview_order', { accountNumber: A1, ...closeES }) : d.review(closeES))
          const early = stage === 'a sale placed after the review' ? await review() : undefined
          let old: any
          if (stage === 'a changed sale') {
            old = d.outside({ price: '6501' }, {}, (o) => o)
            await d.brokerage.getOrder(A1, String(old.id))
            d.sim.setStatus(old, 'Cancelled')
          }
          const sale = d.outside({}, old ? { 'replaces-order-id': old.id } : {}, known === 'reported' ? (o) => o : undefined)
          if (known === 'read with a list') await (d.brokerage as any).api.liveOrders(A1)
          if (known === "read with the day's orders") await d.client.call('account.todayOrders', { accountNumber: A1 })
          expect(d.brokerage.accountUnavailable(A1)).toBeUndefined()
          let said = ''
          try {
            const i = early ?? (await review())
            const sent = route === 'agent' ? await tool('place_order', { accountNumber: A1, intentId: i.intentId }) : await d.send(i)
            said = `${sent.outcome}: ${sent.error}`
          } catch (e) {
            said = (e as Error).message
          }
          expect(said).toMatch(/may already close 1/)
          expect(d.sim.mutations).toHaveLength(0)
          if (route === 'agent') expect(approvals()).toBe(early ? 1 : 0)
          d.sim.fillNow(sale.id)
          expect(await d.held()).toBe(0)
        })
})

describe('the list of live orders before a send', () => {
  const bracket: BracketRequest = { entry: limit('Equity', 'MSFT', 'Buy to Open', 100), exitTif: 'GTC', takeProfit: 500, stopLoss: 50 } as BracketRequest
  /** A device's order that works and changes nothing here. */
  const resting = async (d: Desk) => {
    const r = await d.send(await d.review(buyAAPL))
    expect(r.outcome).toBe('accepted')
    d.sim.mutations.length = 0
    d.asked.length = 0
    return r.broker!.orderId!
  }
  const SENDS: Record<string, (d: Desk) => Promise<Partial<PreviewParams>>> = {
    close: async () => closeES,
    change: async (d) => ({ operation: 'replace', orderId: await resting(d), changes: { orderType: 'Limit', timeInForce: 'Day', price: 2, priceEffect: 'Debit' } }),
    bracket: async () => ({ operation: 'bracket', bracket })
  }
  const FAULTS: Record<string, (go: () => Promise<any>) => Promise<any>> = {
    fails: async () => {
      throw new Error('HTTP 503')
    },
    'is not complete': async (go) => {
      const r = await go()
      return { ...r, pagination: { ...r.pagination, 'total-items': r.data.items.length + 1 } }
    }
  }
  for (const [what, make] of Object.entries(SENDS)) {
    for (const [how, fault] of Object.entries(FAULTS))
      it(`a list that ${how} refuses a ${what} at its review and at its send, and nothing goes out`, async () => {
        const d = await boot()
        const params = await make(d)
        const reviewed = await d.review(params)
        d.intercept((m, p, go) => (m === 'GET' && p === 'orders/live' ? fault(go) : undefined))
        const why = new RegExp(`Could not read the live orders of account ${A1}: .*Nothing was sent; review it again`)
        await expect(d.review(params)).rejects.toThrow(why)
        expect(await d.send(reviewed)).toMatchObject({ outcome: 'refused', error: expect.stringMatching(why) })
        expect(d.sim.mutations).toHaveLength(0)
        d.intercept(undefined)
        expect((await d.send(await d.review(params))).outcome).toBe('accepted')
        expect(d.sim.mutations).toHaveLength(1)
      })
  }

  it('a cancel does not ask for it, and goes out while it fails; so does an order that only opens', async () => {
    const d = await boot()
    const orderId = await resting(d)
    d.intercept((m, p, go) => (m === 'GET' && p === 'orders/live' ? FAULTS.fails(go) : undefined))
    expect((await d.send(await d.client.prepareCancel({ accountNumber: A1, orderId, clientRequestId: crypto.randomUUID() }))).outcome).toBe('accepted')
    expect((await d.send(await d.review(buyAAPL))).outcome).toBe('accepted')
    expect(d.asked).not.toContain('orders/live')
  })

  /** the list is behind: it does not have this order */
  const lags = async (id: string, go: () => Promise<any>) => {
    const r = await go()
    const items = r.data.items.filter((o: any) => String(o.id) !== id)
    return { ...r, data: { items }, pagination: { ...r.pagination, 'total-items': items.length } }
  }

  for (const what of ['sent', 'changed'])
    it(`a close in the symbol of an order just ${what}, which the list does not have yet, waits for one read of that order`, async () => {
      const d = await boot()
      let id = await resting(d)
      if (what === 'changed') id = (await d.send(await d.review({ operation: 'replace', orderId: id, changes: { orderType: 'Limit', timeInForce: 'Day', price: 2, priceEffect: 'Debit' } }))).broker!.orderId!
      d.asked.length = 0
      d.intercept((m, p, go) => (m === 'GET' && p === 'orders/live' ? lags(id, go) : undefined))
      const reviewed = await d.review({ order: limit('Equity', 'AAPL', 'Sell to Close', 500) })
      expect(reviewed.warnings.map((w) => w.code)).not.toContain('uncertain_order')
      expect(await d.send(reviewed)).toMatchObject({ outcome: 'accepted' })
      expect(d.asked).toEqual(['orders/live', `orders/${id}`, 'orders/live', `orders/${id}`])
    })

  for (const [now, does] of [
    ['is partially filled', (d: Desk, id: string) => d.sim.fillNow(Number(id), 0.5)],
    ['is Cancelled', (d: Desk, id: string) => d.sim.setStatus(d.sim.allOrders().find((o: any) => String(o.id) === id), 'Cancelled')]
  ] as const)
    for (const reported of [true, false])
      it(`a change is not offered for an order that ${now} when the review reads the list, ${reported ? 'reported' : 'never reported'}`, async () => {
        const d = await boot()
        const id = (await d.send(await d.review({ order: { ...buyAAPL.order, legs: [{ ...buyAAPL.order.legs[0], quantity: 2 }] } }))).broker!.orderId!
        d.intercept((m, p, go) => {
          if (m !== 'GET' || p !== 'orders/live') return undefined
          if (!reported) d.sim.push = () => {}
          does(d, id)
          return go()
        })
        await expect(d.review({ operation: 'replace', orderId: id, changes: { orderType: 'Limit', timeInForce: 'Day', price: 2, priceEffect: 'Debit' } })).rejects.toThrow(`Order ${id} ${now}`)
        expect(d.sim.mutations).toHaveLength(1)
      })

  it('a close in another symbol does not wait for that read', async () => {
    const d = await boot()
    const id = await resting(d)
    let answer = () => {}
    d.intercept((m, p, go) => {
      if (m === 'GET' && p === 'orders/live') return lags(id, go)
      if (m === 'GET' && p === `orders/${id}`) return new Promise<void>((r) => (answer = r)).then(go)
      return undefined
    })
    expect(await d.send(await d.review(closeES))).toMatchObject({ outcome: 'accepted' })
    expect(d.brokerage.store(A1).order(id)?.uncertain).toBeDefined()
    d.intercept(undefined)
    answer()
    await until(() => !d.brokerage.store(A1).order(id)?.uncertain)
  })

  for (const during of ['review', 'send'])
    it(`a cancel goes out although a list read during its ${during} does not have the order yet`, async () => {
      const d = await boot()
      const id = await resting(d)
      /** `run`, with a list that lags read while the cancel's own read of the order is out, and nothing after it that says more */
      const amid = async <T>(run: () => Promise<T>) => {
        let own = true
        let marked: string | undefined
        d.intercept((m, p, go) => {
          if (m === 'GET' && p === 'orders/live') return lags(id, go)
          if (m !== 'GET' || p !== `orders/${id}`) return undefined
          if (!own) return new Promise(() => {})
          own = false
          return go().then(async (r) => {
            await d.review(closeES)
            marked = d.brokerage.store(A1).order(id)?.uncertain
            return r
          })
        })
        const r = await run()
        d.intercept(undefined)
        expect(marked).toBeDefined()
        return r
      }
      const review = () => d.client.prepareCancel({ accountNumber: A1, orderId: id, clientRequestId: crypto.randomUUID() })
      const reviewed = during === 'review' ? await amid(review) : await review()
      expect(await (during === 'send' ? amid(() => d.send(reviewed)) : d.send(reviewed))).toMatchObject({ outcome: 'accepted' })
      expect(d.sim.mutations.map((m: any) => m.method)).toEqual(['DELETE'])
    })

  const legs = (o: any, over: object) => ({ ...o, legs: o.legs.map((l: any) => ({ ...l, ...over })) })
  const LACKS: Record<string, (o: any) => any> = {
    legs: (o) => ({ ...o, legs: undefined }),
    'its action': (o) => legs(o, { action: undefined }),
    'its symbol': (o) => legs(o, { symbol: undefined })
  }
  for (const [what, report] of Object.entries(LACKS))
    it(`a close is not held by an outside order whose first report lacked ${what}: the list says it`, async () => {
      const d = await boot()
      d.outside({ price: '10', 'price-effect': 'Debit', legs: [{ 'instrument-type': 'Future', symbol: d.es, action: 'Buy', quantity: '1' }] }, {}, report)
      expect(await d.send(await d.review(closeES))).toMatchObject({ outcome: 'accepted' })
    })

  for (const when of ['first', 'later'])
    it(`a close is not held by an outside order whose ${when} report lacked the quantity of a fill: the list says it`, async () => {
      const d = await boot()
      const bare = (o: any) => legs(o, { fills: o.legs[0].fills.map((f: any) => ({ ...f, quantity: undefined })) })
      const o = d.outside({ price: '10', 'price-effect': 'Debit', legs: [{ 'instrument-type': 'Future', symbol: d.es, action: 'Buy', quantity: '2' }] }, {}, when === 'later' ? (x) => x : undefined)
      const push = d.sim.push
      d.sim.push = (type: string, data: any) => push.call(d.sim, type, type === 'Order' ? bare(structuredClone(data)) : data)
      d.sim.fillNow(o.id, 0.5)
      d.sim.push = push
      await until(() => d.brokerage.store(A1).unreadIn(d.es).length || d.brokerage.store(A1).uncertainIn(d.es).length)
      // The list is the first to tell of that fill, so the position is read once more.
      const review = () => d.review(closeES)
      expect(await d.send(await review().catch(review))).toMatchObject({ outcome: 'accepted' })
    })
})

describe('an order that fills between the reads before a send, while every report is late', () => {
  /** `run`, with `first` answered before `second` if both are out together; `fill` comes right after the first answer of the two. */
  async function between<T>(d: Desk, [first, second]: string[], fill: () => void, run: () => Promise<T>): Promise<{ said: T | string; order: string[] }> {
    const order: string[] = []
    const answered = Promise.withResolvers<void>()
    d.intercept((m, p, go) => {
      if (m !== 'GET' || (p !== first && p !== second)) return undefined
      return (async () => {
        // The first one may only be asked for once this one has answered.
        if (p === second) await Promise.race([answered.promise, Bun.sleep(100)])
        let r = await go()
        // Unlike the simulator's, this list no longer has an order that filled.
        if (p === 'orders/live') {
          const items = r.data.items.filter((o: any) => o.status !== 'Filled')
          r = { ...r, data: { items }, pagination: { ...r.pagination, 'total-items': items.length } }
        }
        order.push(p)
        if (order.length === 1) fill()
        if (p === first) answered.resolve()
        return r
      })()
    })
    const said = await run().catch((e: Error) => e.message)
    d.intercept(undefined)
    return { said, order }
  }
  const msft = (action: string) => ({ price: '100', 'price-effect': action.startsWith('Buy') ? 'Debit' : 'Credit', legs: [{ 'instrument-type': 'Equity', symbol: 'MSFT', action, quantity: '1' }] })
  const SENDS = {
    'a close of the position it closes': { params: closeES, sale: {}, symbol: (d: Desk) => d.es, left: 0 },
    'a bracket whose entry would buy it back': {
      params: { operation: 'bracket', bracket: { entry: limit('Equity', 'MSFT', 'Buy to Open', 100), exitTif: 'GTC', takeProfit: 500, stopLoss: 50 } as BracketRequest } as Partial<PreviewParams>,
      sale: msft('Sell to Open'),
      symbol: () => 'MSFT',
      left: -1
    }
  }
  for (const [what, { params, sale, symbol, left }] of Object.entries(SENDS))
    for (const when of ['review', 'send'])
      for (const reads of [
        ['positions', 'orders/live'],
        ['orders/live', 'positions']
      ])
        it(`${what}: an outside sale fills at its ${when}, and ${reads[0]} would answer first`, async () => {
          const d = await boot()
          const early = when === 'send' ? await d.review(params) : undefined
          d.sim.push = () => {}
          const o = d.outside(sale)
          const { said, order } = await between(
            d,
            reads,
            () => d.sim.fillNow(o.id),
            async () => (early ? d.send(early) : d.send(await d.review(params)))
          )
          if (early) expect(said).toMatchObject({ outcome: 'refused' })
          else expect(said).toBeString()
          expect(d.sim.mutations).toHaveLength(0)
          expect(order).toEqual(['orders/live', 'positions'])
          expect((await d.brokerage.positions(A1)).find((p) => p.symbol === symbol(d))?.quantity ?? 0).toBe(left)
        })

  // Exits that work are in the list. Those of an entry that is still filling are only in the bracket's own answer.
  for (const [entryIs, part, why] of [
    ['filled', 1, /may already close 1/],
    ['half filled', 0.5, /filled while its position was being read/]
  ] as const)
    it(`a close: the exit of a bracket whose entry is ${entryIs} fills right after the positions were read`, async () => {
      const d = await boot()
      const quantity = 1 / part
      const entry = limit('Equity', 'MSFT', 'Buy to Open', 100)
      const b = await d.send(await d.review({ operation: 'bracket', bracket: { entry: { ...entry, legs: [{ ...entry.legs[0], quantity }] }, exitTif: 'GTC', takeProfit: 500, stopLoss: 50 } as BracketRequest }))
      const [trigger, exit] = d.sim.allOrders().filter((o: any) => String(o['complex-order-id']) === b.broker!.complexOrderId)
      d.sim.fillNow(trigger.id, part)
      await until(() => d.brokerage.store(A1).positionClaims('MSFT')[0] === 1 && d.brokerage.store(A1).order(String(exit.id))?.status === exit.status)
      d.sim.mutations.length = 0
      d.sim.push = () => {}
      let read = false
      d.intercept((m, p, go) => {
        if (m !== 'GET' || p !== 'positions') return undefined
        return go().then((r) => {
          if (!read) for (const o of [trigger, exit]) if (o.status !== 'Filled') d.sim.fillNow(o.id)
          read = true
          return r
        })
      })
      await expect(d.review({ order: limit('Equity', 'MSFT', 'Sell to Close', 100) })).rejects.toThrow(why)
      d.intercept(undefined)
      expect(exit.status).toBe('Filled')
      expect((await d.brokerage.positions(A1)).find((p) => p.symbol === 'MSFT')?.quantity ?? 0).toBe(0)
    })
})
