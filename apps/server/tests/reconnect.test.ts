import { afterEach, describe, expect, it, jest, spyOn } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ApiError, Brokerage, describeOpenOrder, executedLeg, executedOf, isTerminal, mapOrder, ORDER_STATUS_RANK, orderStatus, orderStatusText, unreadOf, type Transport } from '@tasty-desk/core'
import type { AccountSnapshot, LegAction, Order, OrderIntent } from '@tasty-desk/core/types'
import { replacements } from '@tasty-desk/core/replaced'
import { Store } from '../src/db'
import { checkIntentInstruments } from '../src/mcp/guards'
import { OrderEngine, type EnginePrincipal } from '../src/orders/engine'
import { IntentStore, toView } from '../src/orders/intents'
import { device, limitBuy, rawOrder, until } from './fakeBroker'
import { madeOld, mainDatabase, oldDatabase } from './oldDatabase'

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

/** What the store holds of every order is what is saved of it: a session or a restart that takes it from there changes nothing. */
function savedAsHeld(d: Awaited<ReturnType<typeof desk>>, fail = (why: string): unknown => expect(why).toBe('')) {
  const store = d.brokerage.store('A1') as any
  // The store of a session that ended, while no other runs: nobody reads it any more.
  if (store.disposed) return
  const said = (x?: Record<string, any>) => x && JSON.stringify({ ...x, order: { ...x.order, localAt: undefined, settled: undefined, unread: unreadOf(x.order) } }, (_, v) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort()) : v))
  for (const [id, x] of [...store.orders, ...store.dropped]) {
    const held = said({ order: x.order ?? x, newest: store.newest.get(id) || undefined, sized: store.sized.has(id) || undefined, goneAt: (x.order?.notFound && x.at) || undefined })
    const saved = said(d.engine.orderBook('A1').load!(id))
    if (held !== saved) fail(`the store holds ${held}, and saved is ${saved}`)
  }
}

/** What tastytrade's answer about a single order waits for, in every session and after a restart. */
let answersWait: Promise<void> | undefined

async function desk(orders: any[] = [], dir = mkdtempSync(join(tmpdir(), 'td-reconnect-')), positions: any[] = [], unlisted: any[] = []) {
  const db = new Store(dir)
  const sent: string[] = []
  const calls: string[] = []
  /** every version of an order that arrived, in any answer or stream message */
  const heard: Order[] = []
  /** what GET .../orders/live waits for before it answers */
  const gate: { live: Promise<void> } = { live: Promise.resolve() }
  /** `unlisted`: it knows these when asked for one, and no list has them */
  const broker = { orders, positions, unlisted, liveError: '', accounts: ['A1'] }
  const legOf = { 'instrument-type': 'Equity', symbol: 'AAPL', quantity: '1', 'remaining-quantity': '1', action: 'Buy to Open', fills: [] }
  const bpe = { 'change-in-buying-power': '1', 'change-in-buying-power-effect': 'Debit' }
  const transport: Transport = {
    async request(method: string, path: string, opts: { body?: any } = {}) {
      const [, account, p = path] = /^\/accounts\/(\w+)\/(.*)/.exec(path) ?? []
      calls.push(`${method} ${p}`)
      if (method === 'GET') {
        if (path === '/customers/me/accounts') return { data: { items: broker.accounts.map((a) => ({ account: { 'account-number': a }, 'authority-level': 'owner' })) } }
        if (path === '/instruments/equities') return { data: { items: [{ symbol: 'AAPL', 'instrument-type': 'Equity', 'streamer-symbol': 'AAPL' }] } }
        if (path === '/instruments/futures') return { data: { items: [{ symbol: '/ESZ6', 'instrument-type': 'Future', 'product-code': 'ES', 'streamer-symbol': '/ESZ26:XCME', 'notional-multiplier': '50' }] } }
        if (p === 'balances') return { data: {} }
        if (p === 'positions') return { data: { items: structuredClone(broker.positions) } }
        if (p === 'orders/live') {
          await gate.live
          if (broker.liveError) throw new Error(broker.liveError)
          return { data: { items: structuredClone(broker.orders.filter((o) => o['account-number'] === account)) } }
        }
        const o = [...broker.orders, ...broker.unlisted].find((x) => p === `orders/${x.id}`)
        await new Promise((r) => setTimeout(r, 1))
        if (p.startsWith('orders/')) await answersWait
        if (o) return { data: structuredClone(o) }
        if (p.startsWith('orders/')) throw new ApiError('Order not found', 404)
      }
      const b = opts.body ?? {}
      if (p === 'complex-orders/dry-run')
        return { data: { 'complex-order': { type: b.type, 'trigger-order': rawOrder({ ...b['trigger-order'] }), orders: (b.orders ?? []).map((x: any) => rawOrder({ ...x })) }, 'buying-power-effect': bpe } }
      if (p.endsWith('/dry-run')) return { data: { order: rawOrder({ legs: [legOf], ...b }), 'buying-power-effect': bpe } }
      if (method !== 'GET') {
        sent.push(`${method} ${p}`)
        if (p === 'complex-orders') return { data: { 'complex-order': { id: 77, type: b.type, 'trigger-order': rawOrder({ ...b['trigger-order'], 'complex-order-id': 77 }), orders: [] } } }
        if (p === 'orders') return { data: { order: rawOrder({ ...b, legs: b.legs.map((l: any) => ({ ...l, quantity: String(l.quantity), 'remaining-quantity': String(l.quantity), fills: [] })) }), 'buying-power-effect': bpe } }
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
  // As ServerSession wires them: only the current one's news counts, and what the one before still hears goes to the current one.
  const connect = (): Brokerage => {
    const b: Brokerage = new Brokerage({
      env: 'mock',
      transport,
      streamerUrl: 'ws://fake',
      onStatus: () => {},
      onAccount: (s) => b === brokerage && published.push(s),
      onOrders: (acct, os) => {
        heard.push(...os)
        engine.onOrders(acct, os)
      },
      onLate: (acct, os) => brokerage.hearLate(acct, os),
      onOrder: (acct, o) => b === brokerage && o.settled && engine.onOrder(acct, o),
      orderBook: (acct) => engine.orderBook(acct),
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
  /** no session runs */
  let down = false
  const synced = (acct = broker.accounts[0]) => until(() => !brokerage.accountUnavailable(acct) && !brokerage.store(acct).resyncInFlight, 4000, 'the first sync')
  const engine = new OrderEngine({
    intents: new IntentStore(db.db),
    env: 'mock',
    broker: () => (down ? null : { port: brokerage, gen: 1 }),
    quotes: { executable: () => ({ reason: 'missing' }), snapshotQuotes: async () => new Map() },
    guardTrading: () => {},
    publish: () => {},
    mayTrade: () => true,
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
    /** new credentials: another brokerage takes over, and requests of the one before may still be out. `between`: while there is none */
    async newSession(between?: () => Promise<unknown>) {
      brokerage.stop()
      if (between) {
        down = true
        await between()
        down = false
      }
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
  answersWait = undefined
})

/** The server stops and starts again on the same database; tastytrade then lists `orders`. */
async function restart(orders: any[], between?: (dir: string) => void) {
  const { dir, broker } = d!
  d!.close(true)
  d = undefined
  between?.(dir)
  d = await desk(orders, dir, broker.positions, broker.unlisted)
}

const bracket = {
  accountNumber: 'A1',
  operation: 'bracket' as const,
  bracket: { entry: { ...limitBuy('AAPL', 1, 100), priceEffect: 'Debit' as const }, takeProfit: 110, stopLoss: 95, exitTif: 'GTC' as const }
}
/** Closes that much of a long position. */
const close = (quantity = 1) => ({ accountNumber: 'A1', operation: 'place' as const, order: { ...limitBuy(), priceEffect: 'Credit' as const, legs: [{ instrumentType: 'Equity' as const, symbol: 'AAPL', quantity, action: 'Sell to Close' as const }] } })
const long = (quantity: number) => ({ 'account-number': 'A1', symbol: 'AAPL', 'instrument-type': 'Equity', quantity: String(quantity), 'quantity-direction': 'Long' })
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
    await until(() => !d!.brokerage.accountUnavailable('A1') && !d!.brokerage.store('A1').order(String(o.id)))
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
    await until(() => !d!.brokerage.accountUnavailable('A1') && !d!.brokerage.store('A1').order(String(o.id)))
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
    const T = Date.now() - 1000 // recent: an order that ended over a day ago is no longer kept
    const o = rawOrder({ 'updated-at': T + 200 })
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
    await refused({ ...o, editable: false, 'updated-at': T + 100 })
    expect(await refused({ ...o, status: 'Cancel Requested', 'updated-at': T + 100 })).toMatch(/is now Cancel Requested/)
    expect(d.brokerage.store('A1').order(String(o.id))?.status).toBe('Live')
    // and the other way round: the GET says Live, the stream knows better
    const i = await d.engine.preview(me, change(o.id))
    d.socket().push('Order', { ...o, editable: false, 'updated-at': T + 300 })
    expect((await d.engine.submit(me, { intentId: i.id, accountNumber: 'A1' })).outcome).toBe('refused')
    expect(d.sent).toEqual([])
    // one that says the order ended is what is shown from then on, older or not
    d.close()
    d = await desk([o])
    expect(await refused(done(o, 'Cancelled', { 'updated-at': T + 100 }))).toMatch(/is now Cancelled/)
    expect(d.brokerage.store('A1').order(String(o.id))?.status).toBe('Cancelled')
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
    const T = Date.now() - 1000 // recent: an order that ended over a day ago is no longer kept
    const o = rawOrder({ 'updated-at': T + 200 })
    d = await desk([o])
    const me = device()
    const i = await d.engine.prepareCancel(me, { accountNumber: 'A1', orderId: String(o.id) })
    d.socket().push('Order', done(o, 'Filled', { 'updated-at': T + 300 }))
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

  it('an order keeps its Cancel when a report leaves out whether it can be cancelled, until one says no or that it ended', async () => {
    const o = rawOrder({ status: 'Received' })
    const at = o['updated-at']
    d = await desk([o])
    const listed = () => {
      const { status, cancellable, editable } = d!.brokerage.snapshot('A1').orders.find((x) => x.id === String(o.id))!
      return { status, cancellable, editable }
    }
    const report = (n: number, over: object) => d!.socket().push('Order', { ...o, status: 'Live', ...over, 'updated-at': at + n })
    report(1, { cancellable: undefined })
    expect(listed()).toEqual({ status: 'Live', cancellable: true, editable: true })
    // A change needs both said, as before. What a send reads is the report itself.
    report(2, { cancellable: null, editable: undefined })
    expect(listed()).toEqual({ status: 'Live', cancellable: true, editable: false })
    expect(d.brokerage.store('A1').recordOf(String(o.id))).toMatchObject({ cancellable: false })
    report(3, { cancellable: false })
    expect(listed()).toMatchObject({ status: 'Live', cancellable: false })
    // Leaving it out does not take that back either, also after a restart.
    report(4, { cancellable: undefined })
    expect(listed()).toMatchObject({ cancellable: false })
    await restart([{ ...o, status: 'Live', cancellable: undefined, 'updated-at': at + 4 }])
    expect(listed()).toMatchObject({ cancellable: false })
    report(5, { cancellable: true })
    expect(listed()).toMatchObject({ cancellable: true })
    // The no to a cancel's status isn't one to the order that works on, also after a restart.
    report(6, { status: 'Cancel Requested', cancellable: false })
    expect(listed()).toMatchObject({ status: 'Cancel Requested', cancellable: false })
    await restart([{ ...o, status: 'Live', cancellable: undefined, 'updated-at': at + 7 }])
    expect(listed()).toMatchObject({ status: 'Live', cancellable: true })
    report(8, { status: 'Cancelled', cancellable: undefined })
    expect(listed()).toMatchObject({ status: 'Cancelled', cancellable: false })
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
    await until(() => !store.order(String(o.id))) // the read that the empty list started has its 404: the one held below is the change's own
    d.broker.unlisted = [o] // only the GET has it, not the list that the change reads too
    const { asked, release } = d.hold(o.id)
    const submit = d.engine.submit(me, { intentId: i.id, accountNumber: 'A1' })
    await asked
    d.broker.unlisted = []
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
        await answeredLate(kind, o.id, two(o, 2, { status: 'Filled', editable: false, cancellable: false, 'updated-at': at + later }), () => {
          d!.broker.orders = [rejected]
          // Where the two disagree this session reads the order again. That takes longer than showing the answer, and changes nothing.
          intercept(async (m, p) => void (m === 'GET' && p === `orders/${o.id}` && (await until(() => d!.published.length, 4000, 'the answer to show'))))
        })
        await until(() => !d!.brokerage.store('A1').unclear(String(o.id)), 4000, 'this session to have read it again')
        await new Promise((r) => setTimeout(r, 80))
        const where = `${kind}, ${later} later`
        expect({ where, published: d.published.map((s) => s.orders.map(orderStatusText)) }).toEqual({ where, published: [['Filled']] })
        const seen = { intent: view(i.id), saved: d.engine.knownFills('A1', String(o.id)).map((f) => f.filled), listed: d.brokerage.snapshot('A1').orders.map(orderStatusText) }
        expect({ where, ...seen }).toEqual({ where, intent: allFilled, saved: [2], listed: ['Filled'] })
        await sources['today’s orders'](rejected) // also Filled
        d.close()
        d = undefined
      }
    }, 30_000)

  for (const kind of Object.keys(lateReads))
    for (const without of [[], ['legs'], ['legs', 'status']])
      it(`an answer (${kind}) to the session before ${without.length ? `without ${without.join(' and ')} puts the order in doubt: nothing goes out in its symbol` : 'that has everything holds nothing back'}`, async () => {
        const o = rawOrder({ 'complex-order-id': 88 })
        d = await desk([o])
        const said: any = { ...o }
        for (const field of without) delete said[field]
        // The new session asks for an order in doubt by itself; that answer isn't there yet.
        await answeredLate(kind, o.id, said, () => intercept((m, p) => m === 'GET' && p === `orders/${o.id}` && new Promise(() => {})))
        const sent = await d.engine.preview(device(), { accountNumber: 'A1', operation: 'place', order: limitBuy() }).then(sendNow, (e: Error) => ({ outcome: 'refused', error: e.message }))
        expect(sent).toMatchObject(without.length ? { outcome: 'refused', error: expect.stringContaining(`#${o.id}`) } : { outcome: 'accepted' })
      })

  it('M18: such an answer adds what filled, and that the order ended, and a change checks both', async () => {
    for (const kind of Object.keys(lateReads))
      for (const ended of [false, true]) {
        const o = two(rawOrder(), 0)
        d = await desk([o])
        await answeredLate(kind, o.id, ended ? done(two(o, 1), 'Cancelled', { 'updated-at': o['updated-at'] + 5 }) : two(o, 1), () => {})
        const [x] = d.brokerage.snapshot('A1').orders
        expect({ kind, status: x.status, filled: executedOf(x) }).toEqual({ kind, status: ended ? 'Cancelled' : 'Live', filled: 1 })
        await expect(d.engine.preview(device(), change(o.id))).rejects.toThrow(ended ? /is Cancelled and cannot be changed/ : /partially filled/)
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
    d.socket().push('Order', { ...o, legs: [{ ...o.legs[0], 'remaining-quantity': '0.5' }] })
    const request = d.transport.request.bind(d.transport)
    d.transport.request = async (m: any, path: string, ...rest: any[]) =>
      m === 'DELETE'
        ? { data: { ...o, status: 'Cancelled', 'updated-at': o['updated-at'] + 1, legs: [{ ...o.legs[0], 'remaining-quantity': '0' }] } }
        : (request as any)(m, path, ...rest)
    const r = await d.engine.cancel(me, { accountNumber: 'A1', orderId: String(o.id), clientRequestId: 'c' })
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
  type Status = 'In Flight' | 'Contingent' | 'Cancel Requested'
  interface Version {
    status: Status
    at?: number
  }

  /** What tastytrade has said about one order, judged apart from the store's own rules. */
  class Witness {
    newest = 0
    status?: Status
    /** two versions of the same time disagree: when that was last heard, what the account had then, and the reads asked for since */
    open?: { since: number; first: Order['status']; reads: Status[] }
    /** the last thing heard: when, and when anything else was heard before it */
    word?: { status: Status; at: number; other: number }
    /** when the stream last changed the server's record of it */
    told = 0
    clock = 0

    /**
     * A complete list, whoever asked for it, leaves the order out: of the reads, only those
     * asked for from now on say how it is. Unless the stream changed it since the list was asked for.
     */
    leftOut(askedAt: number) {
      if (this.open && this.told <= askedAt) this.open.since = ++this.clock
    }

    /** `kept`: the server's record of the order just before */
    hear(v: Version, kept: Pick<Order, 'status' | 'uncertain'>, askedAt?: number) {
      if (v.at !== undefined && v.at < this.newest) {
        // An older answer that contradicts the record puts it in doubt: again only reads asked for from now on count.
        if (this.open && askedAt !== undefined && v.status !== kept.status && !kept.uncertain) this.open.since = ++this.clock
        return
      }
      const other = (this.word?.status === v.status ? this.word.other : this.word?.at) ?? 0
      this.word = { status: v.status, at: ++this.clock, other }
      if (v.at !== undefined && v.at > this.newest) {
        this.newest = v.at
        this.open = undefined
        this.status = v.status
        return
      }
      if (!this.open) {
        if (this.status !== v.status) this.open = { since: this.clock, first: kept.status, reads: [] }
        return
      }
      const last = this.open.reads.at(-1)
      if (askedAt === undefined) {
        if (last !== v.status) this.open = { since: this.clock, first: kept.status, reads: [] }
        // A read says how it is only if nothing else was heard since it was asked for.
      } else if (askedAt >= Math.max(this.open.since, other)) {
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

  /**
   * One random run; returns how many changes went out, or throws with what went wrong.
   * Time passes only as `took` says (the ms of each step), so the same run always goes the same way.
   */
  async function run(seed: number, took: (step: number) => number = () => 1) {
    jest.useFakeTimers()
    const chance = spyOn(Math, 'random').mockImplementation(random(-seed)) // how long a reconnect waits
    try {
      let done = false
      const sends = steps(seed, took)
      sends.then(() => (done = true), () => (done = true))
      // As in any event loop, all that one timer or answer leads to comes before the next timer.
      while (!done) {
        await new Promise((r) => setImmediate(r))
        jest.advanceTimersToNextTimer()
      }
      return await sends
    } finally {
      chance.mockRestore()
      jest.useRealTimers()
    }
  }

  async function steps(seed: number, took: (step: number) => number) {
    const rnd = random(seed)
    const pick = <T>(...xs: T[]) => xs[Math.floor(rnd() * xs.length)]
    const o = rawOrder({ status: 'In Flight', 'updated-at': 100 })
    const id = String(o.id)
    const w = new Witness()
    w.hear({ status: 'In Flight', at: 100 }, { status: 'In Flight' })
    d = await desk([o])
    const { brokerage, engine, transport } = d
    const store = brokerage.store('A1')
    const kept = () => store.recordOf(id)!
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
      // an older version may contradict what is shown: being cancelled, so not to be changed
      if (at !== undefined && at < w.newest && rnd() < 0.3) return { status: 'Cancel Requested', at }
      return { status: rnd() < 0.7 ? 'In Flight' : 'Contingent', at }
    }
    const raw = (v: Version) => ({ ...o, status: v.status, 'updated-at': v.at, ...(v.status === 'Cancel Requested' ? { editable: false, cancellable: false } : {}) })
    /** answers on their way, released in any order */
    const out: (() => void)[] = []
    const settle = () => new Promise((r) => setTimeout(r, took(step)))
    /** the resync generation at which each answered GET of the order was asked for */
    let freshest = -1
    let sends = 0
    /** the last answer the engine itself got about the order, as it came */
    let answer: Status | undefined
    /** which of the engine's reads asks right now, if one does */
    let own: 'getOrder' | 'scanOrders' | 'readLiveOrders' | undefined
    for (const name of ['getOrder', 'scanOrders', 'readLiveOrders'] as const) {
      const read = brokerage[name].bind(brokerage) as (...of: any[]) => Promise<any>
      brokerage[name] = (...of: any[]) => {
        own = name
        const got = read(...of)
        own = undefined
        return got
      }
    }
    /** counts what is asked for and heard */
    let clock = 0
    /** the live list of the last resync (when it was asked for, and whether it had the order), and the order's last news */
    let list = { at: 0, has: true }
    let completed = { at: 0, has: true, generation: store.generation, step: 0 }
    let heardAt = 0
    let readStep = -1
    let step = 0
    const request = transport.request.bind(transport)
    transport.request = async (m: any, path: string, ...rest: any[]) => {
      const single = m === 'GET' && path.endsWith(`/orders/${id}`)
      const mine = own
      const isList = m === 'GET' && path.endsWith('/orders/live')
      if (m === 'PUT' && !path.endsWith('/dry-run')) {
        sends++
        trace.push('PUT')
        if (w.open) wrong.push('sent while versions disagree')
        if (freshest !== store.generation) wrong.push('sent on facts older than the last resync')
        if (!store.order(id)) wrong.push('sent for an order that left the list')
        if (answer === 'Cancel Requested') wrong.push('sent although the final GET said Cancel Requested')
        if (store.order(id)?.uncertain) wrong.push('sent for an order in doubt')
      }
      if (!single && !isList) return (request as any)(m, path, ...rest)
      const asked = w.clock
      // What the store asks for because of a list, it asks before it counts that list.
      if (single && !mine) await Promise.resolve()
      const generation = store.generation
      const askedAt = ++clock
      const askedIn = step
      const v = rnd() < (isList ? 0.35 : 0.1) ? undefined : version()
      await new Promise<void>((r) => out.push(r))
      trace.push(`${isList ? 'list' : 'read'} ${v ? `${v.status}@${v.at}` : 'nothing'}`)
      if (v) w.hear(v, kept(), asked)
      // An order in a list counts as soon as that arrives, like a read of it.
      if (v && generation === store.generation) readStep = Math.max(readStep, askedIn)
      if (single) {
        if (!v) throw !mine && rnd() < 0.5 ? new ApiError('Order not found', 404) : new Error('HTTP 503')
        freshest = Math.max(freshest, generation)
        if (mine === 'getOrder') answer = v.status
        return { data: raw(v) }
      }
      // One that had left the server's list before is not left out again.
      if (!v && store.order(id)) w.leftOut(asked)
      // The list of a check by the engine is no resync.
      if (!mine) list = { at: askedAt, has: !!v }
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
        if (v.at === undefined || v.at >= w.newest) heardAt = ++clock
        const before = kept().localAt
        w.hear(v, kept())
        d.socket().push('Order', raw(v))
        if (kept().localAt !== before) w.told = ++w.clock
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
      // One in doubt stays until a read of it says what it is; nothing is sent for it.
      if (store.order(id) && !store.order(id)!.uncertain && !completed.has && heardAt < completed.at && readStep < completed.step) wrong.push(`step ${step}: listed on an answer from before the last resync`)
    }
    if (wrong.length) throw new Error(`seed ${seed}: ${wrong.join(', ')}\n${trace.join('\n')}`)
    for (const r of out.splice(0)) r()
    d.close()
    d = undefined
    return sends
  }

  it('nothing is sent while versions disagree, on facts older than the last resync, or for an order that left the list', async () => {
    let sends = 0
    for (let seed = 1; seed <= 25; seed++) {
      sends += await run(seed)
      // Again as on a busy computer: some steps take longer, and more timers come between two of them.
      const late = random(~seed)
      sends += await run(seed, () => (late() < 0.7 ? 1 : 1 + Math.ceil(late() * 12)))
    }
    // the runs must also reach the send, or they prove nothing
    expect(sends).toBeGreaterThan(80)
  }, 240_000)

  it('a read asked for before a resync that left the order out settles nothing', async () => {
    // The steps that took longer when this failed in CI as "sent while versions disagree": the change was right to go out.
    const took: Record<number, number> = { 12: 4, 21: 3, 32: 13, 58: 2, 117: 3 }
    expect(await run(21, (step) => took[step] ?? 1)).toBeGreaterThan(0)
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
      if (fill && (cancel ? now.broker?.cancelResult !== 'filled' && now.broker?.orders.every((x) => ['Filled', 'Cancelled'].includes(x.status ?? '')) : now.outcome !== 'accepted' || now.error || now.broker?.rejectReason || now.broker?.status === 'Rejected'))
        throw new Error(`seed ${seed}: filled, but reported as ${JSON.stringify(now.broker)} ${now.outcome} ${now.error}\n${trace.join('\n')}`)
      // A new process no longer knows which versions disagreed, so below holds within one run only.
      if (restarted) continue
      const shown = d.brokerage.store('A1').order(String(o.id))
      if (!shown || !['Filled', 'Cancelled', 'Rejected'].includes(shown.status ?? '') || d.brokerage.accountUnavailable('A1')) continue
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
    /** a bracket's own list is being asked for: that one answers at once, as the loop below waits for it */
    let own = false
    const script = () => {
      const read = d!.brokerage.readLiveOrders.bind(d!.brokerage)
      d!.brokerage.readLiveOrders = (...of) => {
        own = true
        const got = read(...of)
        own = false
        return got
      }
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
        if (list && own) return content()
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

/** The first seed of the random histories and how many: `ORDER_HISTORIES=<first>,<how many>` runs others than these. */
const HISTORIES = (process.env.ORDER_HISTORIES ?? '1,300').split(',').map(Number)
/** Always the same numbers from 0 to 1 for a seed. */
const seeded = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}
/** A line of a cancel's review without what may move by itself: how much of the order is left, and how far a working one got. */
const unmoved = (line: string) => line.replace(/[\d.]+ of ([\d.]+) (.*?) remaining/g, '$1 $2').replace(/ · (Received|Routed|In Flight|Filled)(?=$|,)/, ' · Live')

/** Answer some requests in another way. `to` gets the path within the account; without an answer from it the usual one is given. */
function intercept(to: (method: string, path: string, query: any, usual: () => Promise<any>, body?: any) => unknown) {
  const request = d!.transport.request.bind(d!.transport)
  d!.transport.request = async (m: any, path: string, opts?: any) => {
    const usual = () => request(m, path, opts)
    return ((await to(m, path.replace('/accounts/A1/', ''), opts?.query, usual, opts?.body)) || usual()) as any
  }
}
const group = (orders: any[]) => ({ data: { id: 88, type: 'OCO', orders: structuredClone(orders) } })
const groupMember = (over: Record<string, unknown> = {}) => rawOrder({ 'complex-order-id': 88, 'complex-order-tag': 'OCO::order', ...over })
/** An agent that may only trade stock, and needs no approval. */
const stockAgent = (): EnginePrincipal => ({
  ...device('agent'),
  ref: { kind: 'agent', id: 'agent', name: 'Agent' },
  owns: (r) => r.principal.kind === 'agent',
  authorize: (r) => {
    const bad = checkIntentInstruments(r, ['Equity'])
    if (bad) throw new Error(bad)
  }
})
const sendNow = (i: { id: string }, who = device()) => d!.engine.submit(who, { accountNumber: 'A1', intentId: i.id })

describe('zero remaining without a status', () => {
  const accountNumber = 'A1'
  const requested = (o: ReturnType<typeof rawOrder>) => ({ data: { ...o, status: 'Cancel Requested', cancellable: false, 'updated-at': o['updated-at'] + 10 } })

  it.each([['later', 10], ['equal', 0], ['missing', undefined]] as const)('a change made elsewhere leaves the original visible until the automatic read confirms rejection (%s timestamp)', async (_when, offset) => {
    d = await desk()
    const o = rawOrder()
    const next = rawOrder({ 'replaces-order-id': o.id, status: 'Contingent' })
    d.broker.orders.push(o, next)
    d.socket().push('Order', o)
    d.socket().push('Order', next)
    Object.assign(next, { status: 'Rejected', cancellable: false, editable: false, 'updated-at': next['updated-at'] + (offset ?? 0) })
    next.legs[0]['remaining-quantity'] = '0'
    const id = String(next.id)
    const held = d.hold(id)
    d.socket().push('Order', { ...next, status: undefined, 'updated-at': offset === undefined ? undefined : next['updated-at'] })
    const { orders } = d.brokerage.snapshot(accountNumber)
    const pending = replacements({ orders, intents: [] })
    const original = orders.find((x) => x.id === String(o.id))!
    expect(pending.works(original)).toBe(true)
    expect(pending.maybeReplacedBy(original)).toBe(id)
    expect(d.calls).toContain(`GET orders/${id}`)
    held.release()
    const store = d.brokerage.store(accountNumber)
    await until(() => store.order(id)?.status === 'Rejected' && !store.unclear(id))
    const settled = d.brokerage.snapshot(accountNumber).orders
    expect(settled.filter(replacements({ orders: settled, intents: [] }).works).map((x) => x.id)).toEqual([original.id])
  })

  for (const inAnswer of [true, false])
    for (const end of ['Rejected', 'Live'] as const)
      it(`a change made here, whose ${inAnswer ? 'answer' : 'next report'} has no status, leaves the original visible until the automatic read says ${end}`, async () => {
        const o = rawOrder()
        d = await desk([o])
        const store = d.brokerage.store(accountNumber)
        const review = await d.engine.preview(device(), change(o.id))
        const next = rawOrder({ ...review.request, 'replaces-order-id': o.id, status: 'Contingent' })
        const id = String(next.id)
        const bare = () => ({ ...structuredClone(next), status: undefined, legs: [{ ...next.legs[0], 'remaining-quantity': '0' }] })
        intercept((m) => m === 'PUT' && d!.broker.orders.push(next) && { data: inAnswer ? bare() : structuredClone(next) })
        const held = d.hold(id)
        /** the original as every app and agent tool reads it, with this device's own change */
        const read = () => {
          const { orders } = d!.brokerage.snapshot(accountNumber)
          const { works, replacedBy, maybeReplacedText } = replacements({ orders, intents: d!.engine.list() })
          const original = orders.find((x) => x.id === String(o.id))!
          return { works: works(original), by: replacedBy(original), text: maybeReplacedText(original) }
        }
        expect((await sendNow(review)).outcome).toBe('accepted')
        if (!inAnswer) {
          expect(read()).toEqual({ works: false, by: id, text: undefined })
          next['updated-at'] += 10
          d.socket().push('Order', bare())
        }
        expect(store.order(id)?.uncertain).toBeTruthy()
        expect(read()).toEqual({ works: true, by: undefined, text: `Not known whether it still works · change #${id} unconfirmed` })
        Object.assign(next, { status: end, 'updated-at': next['updated-at'] + 10 })
        if (end === 'Rejected') next.legs[0]['remaining-quantity'] = '0'
        held.release()
        await until(() => store.order(id)?.status === end && !store.unclear(id))
        expect(read()).toEqual(end === 'Rejected' ? { works: true, by: undefined, text: undefined } : { works: false, by: id, text: undefined })
      })

  it('another change of the original that was reviewed before is not sent while the new order is in doubt', async () => {
    const o = rawOrder()
    d = await desk([o])
    const [early, review] = [await d.engine.preview(device(), change(o.id)), await d.engine.preview(device(), change(o.id))]
    const next = rawOrder({ ...review.request, 'replaces-order-id': o.id, status: undefined })
    next.legs = [{ ...next.legs[0], 'remaining-quantity': '0' }]
    d.hold(next.id)
    let puts = 0
    intercept((m) => m === 'PUT' && ++puts && { data: next })
    expect((await sendNow(review)).outcome).toBe('accepted')
    expect(await sendNow(early)).toMatchObject({ outcome: 'refused', error: expect.stringMatching(new RegExp(`reports of order #${next.id} disagree: .*; the change was not sent`)) })
    expect(puts).toBe(1)
  })

  it('a cancellation elsewhere is read automatically so a close can be reviewed', async () => {
    d = await desk([], undefined, [long(10)])
    const o = rawOrder({ status: 'Cancelled', cancellable: false, editable: false })
    o.legs[0]['remaining-quantity'] = '0'
    d.broker.orders.push(o)
    d.socket().push('Order', { ...o, status: undefined })
    await until(() => d!.brokerage.store(accountNumber).order(String(o.id))?.status === 'Cancelled')
    expect((await d.engine.preview(device(), close())).review).toBe('reviewed')
  })

  for (const omit of [false, true]) {
    const report = (o: ReturnType<typeof rawOrder>) => d!.socket().push('Order', omit ? { ...o, status: undefined } : o)
    const how = omit ? 'status omitted' : 'status present'

    it(`cancel report, ${how}: no fills on the stream, after a read or after restart`, async () => {
      d = await desk()
      const review = await d.engine.preview(device(), { accountNumber, order: limitBuy('AAPL', 10) })
      const orderId = (await sendNow(review)).broker!.orderId!
      const o = rawOrder({ ...review.request, id: Number(orderId) })
      o.legs = [{ ...o.legs[0], 'remaining-quantity': '10', fills: [] }]
      d.broker.orders.push(o)
      intercept((m) => m === 'DELETE' && requested(o))
      const cancel = await d.engine.cancel(device(), { accountNumber, orderId })
      expect(cancel.broker?.cancelResult).toBe('requested')
      Object.assign(o, { status: 'Cancelled', cancellable: false, editable: false, 'updated-at': o['updated-at'] + 20 })
      o.legs[0]['remaining-quantity'] = '0'
      report(o)
      expect(d.engine.knownFills(accountNumber, orderId)).toEqual([])
      const check = () => {
        expect(d!.engine.knownFills(accountNumber, orderId)).toEqual([])
        expect(d!.engine.view(review.id)?.broker?.status).toBe('Cancelled')
        expect(d!.engine.view(cancel.id)).toMatchObject({ outcome: 'accepted', broker: { cancelResult: 'cancelled' } })
      }
      await until(() => d!.brokerage.store(accountNumber).order(orderId)?.status === 'Cancelled')
      check()
      await restart([o])
      check()
    })

    it(`replacement rejected, ${how}: the original still works`, async () => {
      const o = rawOrder()
      d = await desk([o])
      const review = await d.engine.preview(device(), change(o.id))
      const next = rawOrder({ ...review.request, 'replaces-order-id': o.id, status: 'Contingent' })
      intercept((m) => m === 'PUT' && d!.broker.orders.push(next) && { data: structuredClone(next) })
      expect((await sendNow(review)).outcome).toBe('accepted')
      Object.assign(next, { status: 'Rejected', 'reject-reason': 'exchange rejected change', cancellable: false, editable: false, 'updated-at': next['updated-at'] + 10 })
      next.legs[0]['remaining-quantity'] = '0'
      report(next)
      await until(() => d!.brokerage.store(accountNumber).order(String(next.id))?.status === 'Rejected')
      const { orders } = d.brokerage.snapshot(accountNumber)
      expect(orders.filter(replacements({ orders, intents: d.engine.list() }).works).map((x) => x.id)).toContain(String(o.id))
      expect(d.engine.view(review.id)).toMatchObject({ outcome: 'rejected', broker: { status: 'Rejected' } })
    })

    for (const action of ['bracket', 'close', 'cancel'])
      it(`${action} after another order is cancelled, ${how}: the review still holds`, async () => {
        const target = rawOrder()
        d = await desk(action === 'cancel' ? [target] : [], undefined, action === 'close' ? [long(10)] : [])
        const review = action === 'cancel'
          ? await d.engine.prepareCancel(device(), { accountNumber, orderId: String(target.id) })
          : await d.engine.preview(device(), action === 'bracket' ? bracket : close(10))
        const other = rawOrder({ status: 'Cancelled', cancellable: false, editable: false, legs: [{ ...target.legs[0], quantity: '10', 'remaining-quantity': '0' }] })
        d.broker.orders.push(other)
        report(other)
        await until(() => d!.brokerage.store(accountNumber).order(String(other.id))?.status === 'Cancelled')
        intercept((m, p) => m === 'DELETE' && d!.sent.push(`${m} ${p}`) && requested(target))
        expect((await sendNow(review)).outcome).toBe('accepted')
        expect(d.sent).toHaveLength(1)
      })
  }

  for (const listed of [false, true])
    it(`keeps a partial fill from ${listed ? 'listed fills' : 'six remaining without a status'} until a complete read`, async () => {
      const o = rawOrder()
      const leg = { ...o.legs[0], quantity: '10' }
      const orderId = String(o.id)
      d = await desk()
      const filled = () => d!.engine.reconciler.executed(accountNumber, 'AAPL')
      d.socket().push('Order', { ...o, status: listed ? 'Live' : undefined, legs: [{ ...leg, 'remaining-quantity': '6', fills: listed ? [{ quantity: '4' }] : [] }] })
      expect(filled()).toBe(4)
      const end = { ...o, 'updated-at': o['updated-at'] + 10, legs: [{ ...leg, 'remaining-quantity': '0' }] }
      d.socket().push('Order', { ...end, status: undefined })
      expect(filled()).toBe(4)
      d.broker.orders.push({ ...end, status: 'Filled' })
      await d.brokerage.getOrder(accountNumber, orderId)
      expect(filled()).toBe(10)
      const settled = d.brokerage.store(accountNumber).order(orderId)
      expect(settled?.status).toBe('Filled')
      expect(settled?.uncertain).toBeUndefined()
    })
})

it('one futures fill reported as Sell and Sell to Close counts once on a cancel', async () => {
  const leg = { 'instrument-type': 'Future', symbol: '/ESZ6', quantity: '2', 'remaining-quantity': '1', fills: [{ quantity: '1' }] }
  const o = rawOrder({ 'price-effect': 'Credit', legs: [{ ...leg, action: 'Sell to Close' }] })
  const orderId = String(o.id)
  d = await desk()
  d.socket().push('Order', { ...o, legs: [{ ...leg, action: 'Sell' }] })
  d.broker.orders.push(o)
  await d.brokerage.getOrder('A1', orderId)
  intercept((m) => m === 'DELETE' && { data: { ...o, status: 'Cancel Requested', cancellable: false, 'updated-at': o['updated-at'] + 10 } })
  const cancel = await d.engine.cancel(device(), { accountNumber: 'A1', orderId })
  expect(cancel.broker).toMatchObject({ cancelResult: 'requested', orders: [{ filledQuantity: 1 }] })
  expect(d.engine.reconciler.executed('A1', leg.symbol)).toBe(1)
})

describe('the last decision before a send counts everything received by then, whoever asked for it', () => {
  /** Ways an order arrives. Each resolves once it has, and gives what lets the read it came in end. */
  const SOURCES: Record<string, (raw: any) => Promise<() => Promise<unknown>>> = {
    'the account stream': async (raw) => {
      d!.socket().push('Order', structuredClone(raw))
      return async () => {}
    },
    'a read of that order': async (raw) => {
      let arrived = false // the send's own read gets its own answer
      intercept((m, p) => !arrived && m === 'GET' && p === `orders/${raw.id}` && { data: structuredClone(raw) })
      await d!.brokerage.getOrder('A1', String(raw.id))
      arrived = true
      return async () => {}
    },
    'a read of its group': async (raw) => {
      intercept((m, p) => m === 'GET' && p === 'complex-orders/99' && { data: { ...group([raw]).data, id: 99 } })
      await d!.brokerage.getComplexOrder('A1', '99').catch(() => {}) // an order of another group is no answer for this one
      return async () => {}
    },
    'page one of the orders, page two still out': (raw) => {
      const pages = { 'total-pages': 2, 'total-items': 2, 'per-page': 1 }
      return whileOut(
        (m, p, q) => m === 'GET' && p === 'orders' && q['page-offset'] === 0 && { data: { items: [structuredClone(raw)] }, pagination: { ...pages, 'page-offset': 0 } },
        (m, p, q) => m === 'GET' && p === 'orders' && q['page-offset'] === 1 && { data: { items: [rawOrder({ status: 'Cancelled' })] }, pagination: { ...pages, 'page-offset': 1 } },
        () => d!.brokerage.todayOrders('A1')
      )
    },
    'the live list of a recheck, its history still out': (raw) =>
      whileOut(
        (m, p) => m === 'GET' && p === 'orders/live' && { data: { items: [structuredClone(raw)] } },
        (m, p) => m === 'GET' && p === 'orders' && { data: { items: [] } },
        () => d!.brokerage.scanOrders('A1', '2026-01-01')
      )
  }
  type Route = (m: string, p: string, q: any) => unknown
  /** Start a read of which one answer has arrived and another is still out. */
  async function whileOut(first: Route, second: Route, read: () => Promise<unknown>) {
    const asked = Promise.withResolvers<void>()
    const held = Promise.withResolvers<void>()
    intercept(async (m, p, q) => {
      const last = second(m, p, q)
      if (last) {
        asked.resolve()
        await held.promise
      }
      return last || first(m, p, q)
    })
    const reading = read()
    await asked.promise
    await new Promise((r) => setTimeout(r, 5))
    return async () => {
      held.resolve()
      await reading
    }
  }

  const other = (symbol: string) => rawOrder({ 'price-effect': 'Credit', legs: [{ 'instrument-type': 'Equity', symbol, quantity: '1', 'remaining-quantity': '1', action: 'Sell to Open' }] })
  /** Each: what is reviewed, the send's own read, what arrives that it must count, and what arrives that changes nothing. */
  const SENDS = {
    'a bracket': {
      reads: () => 'positions',
      review: () => d!.engine.preview(device(), bracket),
      news: () => other('AAPL'),
      same: () => other('MSFT'),
      why: /working orders in AAPL/,
      sent: 'POST complex-orders'
    },
    'a close': {
      reads: () => 'positions',
      review: () => d!.engine.preview(device(), close()),
      news: () => rawOrder({ 'price-effect': 'Credit', legs: [{ ...tenShares('2')[0], action: 'Sell to Close' }] }),
      same: () => other('MSFT'),
      why: /order #\d+ may already close 2, so this could open a short/,
      sent: 'POST orders'
    },
    'a change': {
      reads: (o: any) => `orders/${o.id}`,
      review: (o: any) => d!.engine.preview(device(), change(o.id)),
      news: (o: any) => ({ ...o, status: 'Cancel Requested', editable: false, 'updated-at': o['updated-at'] + 10 }),
      same: (o: any) => ({ ...o, status: 'Received', editable: false, 'updated-at': o['updated-at'] - 10 }), // from before
      why: /is now Cancel Requested/,
      sent: 'PUT orders/'
    },
    'a group cancel': {
      reads: () => 'complex-orders/88',
      review: () => d!.engine.prepareCancel(device(), { accountNumber: 'A1', complexOrderId: '88' }),
      news: () => groupMember(),
      same: () => groupMember({ status: 'Cancelled' }),
      why: /^Changed since the review: #\d+ [^;]* · Live\. Nothing was sent/,
      sent: 'DELETE complex-orders/88'
    }
  }

  for (const [name, send] of Object.entries(SENDS))
    for (const [source, arrive] of Object.entries(SOURCES))
      for (const moment of ['before the send', 'while the send reads'] as const)
        for (const news of [true, false])
          it(`${name}: ${source}, ${moment}: ${news ? 'refused' : 'what changes nothing holds nothing back'}`, async () => {
            const o = name === 'a bracket' ? other('MSFT') : groupMember()
            const listed = [structuredClone(o)]
            d = await desk(listed, undefined, [long(2)])
            intercept((m, p) => m === 'GET' && p === 'complex-orders/88' && group(listed))
            const i = await send.review(o)
            expect(i.review).toBe('reviewed')
            const raw = (news ? send.news : send.same)(o)
            let finish = async (): Promise<unknown> => undefined
            let own = moment === 'while the send reads'
            // The send's own answer is from before the news.
            intercept(async (m, p, _q, usual) => {
              if (!own || m !== 'GET' || p !== send.reads(o)) return undefined
              own = false
              const before = await usual()
              finish = await arrive(raw)
              return before
            })
            if (!own) finish = await arrive(raw)
            const r = await sendNow(i)
            expect(own).toBe(false)
            if (news) {
              expect(r.outcome).toBe('refused')
              expect(r.error).toMatch(send.why)
              expect(d.sent).toEqual([])
            } else {
              expect(d.sent).toEqual([expect.stringContaining(send.sent)])
            }
            await finish()
          })

  const tenShares = (quantity = '10') => [{ 'instrument-type': 'Equity', symbol: 'AAPL', quantity, 'remaining-quantity': quantity, action: 'Buy to Open', fills: [] }]
  /** What a report says of an order whose price is in doubt already. `read`: why the change is refused if that was a read, which the send's own, asked for earlier, does not undo. */
  const SAYS: Record<string, { over: Record<string, unknown>; same?: boolean; read?: RegExp }> = {
    'what the read says': { over: {}, same: true },
    'another size': { over: { legs: tenShares('4') } },
    'another price': { over: { price: '3' } },
    'another time in force': { over: { 'time-in-force': 'GTC' } },
    'that it cannot be changed': { over: { editable: false }, read: /is now Live and cannot be changed/ }
  }
  for (const [source, arrive] of Object.entries(SOURCES))
    for (const [what, { over, same, read }] of Object.entries(SAYS))
      it(`a change of an order in doubt, and ${source} says ${what} before the send's own read is answered: ${same ? 'sent' : 'refused'}`, async () => {
        const o = groupMember({ legs: tenShares() })
        d = await desk([o])
        intercept((_m, p) => p.endsWith('/dry-run') && { data: { order: rawOrder({ price: '1.1', legs: o.legs }), 'buying-power-effect': { 'change-in-buying-power': '1', 'change-in-buying-power-effect': 'Debit' } } })
        const review = await d.engine.preview(device(), change(o.id))
        let finish = async (): Promise<unknown> => undefined
        let sending = false
        intercept(async (m, p, _q, usual) => {
          if (m !== 'GET' || p !== `orders/${o.id}`) return undefined
          if (!sending) throw new Error('HTTP 503') // what is asked because of the doubt
          sending = false
          const own = await usual()
          finish = await arrive({ ...o, ...over })
          return own
        })
        d.socket().push('Order', { ...o, price: '2' })
        await new Promise((r) => setTimeout(r, 5))
        sending = true
        const r = await sendNow(review)
        expect(sending).toBe(false)
        if (same) expect(d.sent).toEqual([`PUT orders/${o.id}`])
        else {
          expect(r).toMatchObject({ outcome: 'refused', error: expect.stringMatching((source !== 'the account stream' && read) || /reports of order #\d+ disagree/) })
          expect(d.sent).toEqual([])
        }
        await finish()
      })

  for (const [name, send] of Object.entries(SENDS).filter(([name]) => name !== 'a change'))
    for (const known of [false, true])
      it(`${name}: a slow read shows an order that the list of the whole account, asked for after it, lacks: ${!known ? 'new, so it may work: refused' : name === 'a group cancel' ? 'known before, and not in the group' : 'known before: refused until a report says that it ended'}`, async () => {
        const o = groupMember({ legs: [{ ...tenShares()[0], symbol: 'MSFT' }] })
        const fresh = send.news(o)
        const before = [o, ...(known ? [fresh] : [])]
        d = await desk(before, undefined, [long(2)])
        intercept((m, p) => m === 'GET' && p === 'complex-orders/88' && group([o]))
        const answered = Promise.withResolvers<void>()
        intercept(async (m, p) => {
          if (m !== 'GET' || p !== 'orders') return undefined
          await answered.promise
          return { data: { items: [o, fresh] } }
        })
        const slow = d.brokerage.todayOrders('A1')
        d.broker.orders = [o]
        await d.brokerage.store('A1').resync()
        await until(() => !d!.brokerage.store('A1').order(String(fresh.id)), 4000, 'tastytrade to say that it has no such order')
        // Not found ends nothing: what it may close or open goes on counting. A group is read by itself.
        const counts = known && name !== 'a group cancel'
        if (counts) {
          await expect(send.review(o)).rejects.toThrow(send.why)
          answered.resolve()
          await slow
          await expect(send.review(o)).rejects.toThrow(send.why)
          expect(d.sent).toEqual([])
          d.socket().push('Order', { ...fresh, status: 'Cancelled', 'updated-at': Date.now() + 1000 })
        }
        const i = await send.review(o)
        answered.resolve()
        await slow
        const r = await sendNow(i)
        if (known) expect(d.sent).toEqual([expect.stringContaining(send.sent)])
        else {
          expect(r).toMatchObject({ outcome: 'refused', error: expect.stringMatching(send.why) })
          expect(d.sent).toEqual([])
          // The next list settles it.
          await d.brokerage.store('A1').resync()
          await sendNow(await send.review(o))
          expect(d.sent).toEqual([expect.stringContaining(send.sent)])
        }
      })

  it('a newer answer about the positions that somebody else asked for counts too, and an older one does not', async () => {
    const position = { 'account-number': 'A1', symbol: 'AAPL', 'instrument-type': 'Equity', quantity: '1', 'quantity-direction': 'Short' }
    for (const asked of ['since', 'before'] as const) {
      d = await desk()
      const i = await d.engine.preview(device(), bracket)
      const answers = [Promise.withResolvers<any[]>(), Promise.withResolvers<any[]>()]
      let n = 0
      intercept(async (m, p) => m === 'GET' && p === 'positions' && { data: { items: await answers[n++].promise } })
      const [own, theirs] = asked === 'since' ? [0, 1] : [1, 0]
      const reads: Promise<unknown>[] = []
      for (const k of [0, 1]) {
        reads[k] = k === own ? sendNow(i) : d.brokerage.positions('A1')
        await until(() => n === k + 1)
      }
      answers[theirs].resolve([position])
      await reads[theirs]
      answers[own].resolve([])
      expect(await reads[own]).toMatchObject({ outcome: asked === 'since' ? 'refused' : 'accepted' })
      expect(d.sent.length).toBe(asked === 'since' ? 0 : 1)
      d.close()
      d = undefined
    }
  })
})

describe('there is one record of an order, of what tastytrade reported; where its reports disagree it holds back sends', () => {
  /** Every answer an order can be in: its request, and who makes it. */
  const ASKED: Record<string, { request: string; answer: (raw: any) => unknown; ask: (id: string) => Promise<unknown> }> = {
    'a read of that order': { request: 'GET orders/ID', answer: (raw) => ({ data: raw }), ask: (id) => d!.brokerage.getOrder('A1', id) },
    'a read of its group': { request: 'GET complex-orders/88', answer: (raw) => group([raw]), ask: () => d!.brokerage.getComplexOrder('A1', '88') },
    'a page of the orders': { request: 'GET orders', answer: (raw) => ({ data: { items: [raw] } }), ask: () => d!.brokerage.todayOrders('A1') },
    'the live list': { request: 'GET orders/live', answer: (raw) => ({ data: { items: [raw] } }), ask: () => d!.brokerage.scanOrders('A1', '2026-01-01') },
    'the answer to a request of ours': { request: 'DELETE orders/ID', answer: (raw) => ({ data: raw }), ask: (id) => d!.brokerage.transmit({ kind: 'cancel', account: 'A1', orderId: id }) }
  }
  /** Ask, and get the answer only once `arrive` is called. */
  const asking = (source: string, raw: any) => {
    const { request, answer, ask } = ASKED[source]
    const held = Promise.withResolvers<void>()
    let mine = true
    intercept(async (m, p) => {
      if (!mine || `${m} ${p}` !== request.replace('ID', raw.id)) return undefined
      mine = false
      await held.promise
      return answer(structuredClone(raw))
    })
    const reading = ask(String(raw.id))
    return async () => {
      held.resolve()
      await reading
    }
  }
  const STREAM = 'the account stream'
  const stock = (quantity = '1', filled = '0') => ({ 'instrument-type': 'Equity', symbol: 'AAPL', quantity, 'remaining-quantity': String(Number(quantity) - Number(filled)), action: 'Buy to Open', fills: filled === '0' ? [] : [{ quantity: filled, 'fill-price': '1' }] })
  const option = (filled = '0') => ({ ...stock('1', filled), 'instrument-type': 'Equity Option', symbol: 'AAPL  270115P00100000' })
  const doubt = (id: unknown) => d!.brokerage.store('A1').record({ id: String(id) } as Order).uncertain
  /** Ask for an order again, and get what it is now. */
  const readAgain = async (raw: any) => {
    d!.broker.orders = [raw]
    await d!.brokerage.getOrder('A1', String(raw.id))
  }
  const DISAGREE = /reports of order #\d+ disagree: /

  const sold = () => {
    const [shares, put] = [stock('100'), option()].map((l) => ({ ...l, action: 'Sell to Open' }))
    const o = rawOrder({ 'price-effect': 'Credit', legs: [shares, put] })
    const filled = { ...o, status: 'Filled', 'updated-at': o['updated-at'] + 10 }
    const done = (l: any) => ({ ...l, 'remaining-quantity': '0' })
    return { o, short: { ...filled, legs: [done(put)] }, full: { ...filled, legs: [done(shares), done(put)] } }
  }
  /** The reports that a sale of shares and an option filled, of which one lists only the option. */
  const ARRIVE: Record<string, (x: ReturnType<typeof sold>) => Promise<void>> = {
    'after one of both legs': async ({ o, short }) => {
      d!.socket().push('Order', o)
      d!.socket().push('Order', short)
    },
    'before a slow read of both legs': async ({ o, short }) => {
      d!.broker.orders = [o]
      const slow = asking('a read of that order', o)
      d!.socket().push('Order', short)
      await slow()
    },
    'before a slow read of both legs that an earlier session asked for': async ({ o, short }) => {
      const slow = asking('a read of that order', o)
      await d!.newSession()
      d!.socket().push('Order', short)
      await slow()
    }
  }
  for (const [when, arrive] of Object.entries(ARRIVE))
    it(`a Filled update that lists one leg, ${when}: neither a bracket nor an order in the other goes out until tastytrade says what filled`, async () => {
      d = await desk()
      const place = () => d!.engine.preview(device(), { accountNumber: 'A1', operation: 'place', order: limitBuy() })
      const [held, order, later] = [await d.engine.preview(device(), bracket), await place(), await d.engine.preview(device(), bracket)]
      const x = sold()
      await arrive(x)
      expect(doubt(x.o.id)).toBe('one leaves out Sell to Open AAPL')
      expect(await sendNow(held)).toMatchObject({ outcome: 'refused', error: expect.stringMatching(DISAGREE) })
      expect(await sendNow(order)).toMatchObject({ outcome: 'refused', error: expect.stringMatching(DISAGREE) })
      await expect(d.engine.preview(device(), bracket)).rejects.toThrow(DISAGREE)
      expect((await place()).warnings).toContainEqual(expect.objectContaining({ code: 'uncertain_order', message: expect.stringMatching(DISAGREE) }))
      await readAgain(x.full)
      expect([doubt(x.o.id), d.engine.reconciler.executed('A1', 'AAPL')]).toEqual([undefined, 100])
      expect(await sendNow(later)).toMatchObject({ outcome: 'refused', error: expect.stringMatching(/An order in AAPL filled since the review/) })
      expect(d.sent).toEqual([])
      expect((await sendNow(await place())).outcome).toBe('accepted')
    })

  for (const listed of [true, false])
    it(`an answer that an earlier session asked for does not replace what is saved of an order, which the new one ${listed ? 'has' : 'was never told of'}`, async () => {
      const o = rawOrder({ 'complex-order-id': 88 })
      d = await desk([o])
      const slow = asking('a read of that order', o)
      const later = { ...o, status: 'Cancel Requested', 'updated-at': o['updated-at'] + 10 }
      d.socket().push('Order', later)
      d.broker.orders = listed ? [later] : []
      await d.newSession()
      await slow()
      expect(d.engine.orderBook('A1').load!(String(o.id))?.order.status).toBe('Cancel Requested')
    })

  /** A read of an order that was asked for now, of which the lists that come next say nothing; `late`: its answer arrives only once a new session began. */
  const readOnce = async (raw: any, late: boolean, lists: any[]) => {
    d!.broker.orders = [raw, ...lists]
    const arrive = asking('a read of that order', raw)
    d!.broker.orders = lists
    if (!late) await arrive()
    await d!.newSession()
    if (late) await arrive()
  }
  for (const late of [false, true]) {
    const when = late ? 'that arrives only once a new session began' : 'before a new session'

    it(`an answer that adds an option to a group's order, ${when}, whose lists have neither: an agent that may only trade stock cannot cancel that group, a device can`, async () => {
      const shares = groupMember()
      const other = groupMember({ status: 'Cancelled' })
      d = await desk([shares, other])
      await readOnce({ ...shares, legs: [...shares.legs, { ...shares.legs[0], 'instrument-type': 'Equity Option', symbol: 'AAPL  270115C00105000', action: 'Sell to Open' }] }, late, [other])
      intercept((m, p) => m === 'GET' && p === 'complex-orders/88' && group([other]))
      const cancel = (who: EnginePrincipal) => d!.engine.prepareCancel(who, { accountNumber: 'A1', complexOrderId: '88' })
      await expect(cancel(stockAgent()).then((i) => sendNow(i, stockAgent()))).rejects.toThrow(/Equity Option/)
      expect(d.sent).toEqual([])
      const i = await cancel(device())
      expect(i.summary.join()).toContain('AAPL 01/15/27 105C')
      await sendNow(i)
      expect(d.sent).toEqual(['DELETE complex-orders/88'])
    })

    it(`an answer that names the bracket of a stop, ${when}, whose lists leave it out: a close beside it is refused, and the review of the bracket's cancel names it`, async () => {
      const future = (action: string, left: number) => [{ 'instrument-type': 'Future', symbol: '/ESZ6', action, quantity: '2', 'remaining-quantity': String(left), fills: left < 2 ? [{ quantity: String(2 - left), 'fill-price': '1' }] : [] }]
      const role = (part: string) => ({ 'complex-order-id': 88, 'complex-order-tag': `OTOCO::${part}`, 'underlying-symbol': '/ESZ6' })
      const entry = rawOrder({ ...role('trigger-order'), legs: future('Buy', 1) })
      const tp = rawOrder({ ...role('order'), status: 'Cancelled', legs: future('Sell', 2) })
      const stop = rawOrder({ ...role('order'), status: 'Contingent', 'order-type': 'Stop', 'stop-trigger': '5000', legs: future('Sell', 2) })
      d = await desk([entry, tp, { ...stop, 'complex-order-id': undefined, 'complex-order-tag': undefined }], undefined, [{ ...long(1), symbol: '/ESZ6', 'instrument-type': 'Future' }])
      await readOnce(stop, late, [entry, tp])
      intercept((m, p) => m === 'GET' && p === 'complex-orders/88' && { data: { id: 88, type: 'OTOCO', 'trigger-order': entry, orders: [tp] } })
      const closing = d.engine.preview(device(), { accountNumber: 'A1', operation: 'place', order: { orderType: 'Market', timeInForce: 'Day', legs: [{ symbol: '/ESZ6', instrumentType: 'Future', quantity: 1, action: 'Sell' }] }, closes: true })
      await expect(closing.then(sendNow)).rejects.toThrow('the exits of bracket #88 will close 1')
      expect(d.sent).toEqual([])
      const i = await d.engine.prepareCancel(device(), { accountNumber: 'A1', complexOrderId: '88' })
      expect(i.summary).toEqual([
        'Cancel complex order 88: 2 open orders',
        expect.stringContaining(`#${entry.id} entry of OTOCO 88`),
        expect.stringContaining(`#${stop.id} stop loss of OTOCO 88`),
        `The entry #${entry.id} filled 1 of 2: after this cancel that position is without these exits`,
        'Account A1'
      ])
    })
  }

  for (const [when, again] of Object.entries({ 'and nothing starts anew': async () => {}, 'and a new session begins': () => d!.newSession(), 'and the server restarts': () => restart([]) }))
    for (const told of ['a read', 'the live list'] as const)
      it(`an order of somebody else that ended, ${when}: ${told} that still has it as Live does not bring it back, and no change of it goes out`, async () => {
        const o = rawOrder()
        d = await desk([o])
        d.broker.orders = []
        d.socket().push('Order', { ...o, price: '2' }) // so it is in doubt, and asked for again
        d.socket().push('Order', { ...o, status: 'Cancelled', cancellable: false, editable: false, 'updated-at': o['updated-at'] + 10 })
        await again()
        if (told === 'a read') await readAgain(o)
        else {
          d.broker.orders = [o]
          await d.brokerage.store('A1').resync()
        }
        const id = String(o.id)
        const { order } = d.engine.orderBook('A1').load!(id)!
        expect([d.brokerage.store('A1').recordOf(id)!.status, order.status, d.brokerage.store('A1').openOrders()]).toEqual(['Cancelled', 'Cancelled', []])
        await expect(d.engine.preview(device(), change(id)).then(sendNow)).rejects.toThrow(/is Cancelled and cannot be changed|disagree/)
        expect(d.sent).toEqual([])
      })

  for (const [when, arrive] of Object.entries(ARRIVE)) for (const again of [false, true])
    it(`a Filled update that lists one leg, ${when}, and then no list has the order${again ? ' and the server restarts' : ''}: it holds what it held, is asked for, and lets go once tastytrade says what filled`, async () => {
      d = await desk()
      const x = sold()
      const { o, full } = x
      await arrive(x)
      d.broker.orders = []
      if (again) await restart([])
      else await d.brokerage.store('A1').resync()
      const order = await d.engine.preview(device(), { accountNumber: 'A1', operation: 'place', order: limitBuy() })
      const asked = () => d!.calls.filter((c) => c === `GET orders/${o.id}`).length
      const before = asked()
      await until(() => asked() > before + 1, 1000, 'it to be asked for again')
      expect(await sendNow(order)).toMatchObject({ outcome: 'refused', error: expect.stringMatching(DISAGREE) })
      d.broker.orders = [full]
      await until(() => !d!.brokerage.store('A1').uncertainIn('AAPL').length, 1000, 'its answer to settle it')
      expect(d.engine.reconciler.executed('A1', 'AAPL')).toBe(100)
      expect((await sendNow(await d.engine.preview(device(), { accountNumber: 'A1', operation: 'place', order: limitBuy() }))).outcome).toBe('accepted')
    })

  it.each([
    ['one leg', []],
    ['two legs, of which only one has anything left', [option()]]
  ])('the replacement of an order with %s is for what tastytrade says it is, also when that filled in part before the change reached it', async (_name, more) => {
    const o = rawOrder({ legs: [stock('10'), ...more] })
    d = await desk([o])
    intercept((_m, p) => p.endsWith('/dry-run') && { data: { order: rawOrder({ price: '1.1', legs: o.legs }), 'buying-power-effect': { 'change-in-buying-power': '11', 'change-in-buying-power-effect': 'Debit' } } })
    const review = await d.engine.preview(device(), change(o.id))
    const n = rawOrder({ ...review.request, 'replaces-order-id': o.id, legs: [stock('6')] })
    intercept((m) => {
      if (m !== 'PUT') return undefined
      d!.socket().push('Order', { ...o, status: 'Cancelled', legs: [stock('10', '4'), ...more.map(() => option('1'))], 'updated-at': o['updated-at'] + 10 })
      d!.broker.orders = [n]
      return { data: n }
    })
    expect((await sendNow(review)).outcome).toBe('accepted')
    const orders = () => d!.engine.view(review.id)!.broker!.orders
    expect(orders()).toContainEqual(expect.objectContaining({ id: String(n.id), status: 'Live', quantity: 6 }))
    expect((await d.engine.prepareCancel(device(), { accountNumber: 'A1', orderId: String(n.id) })).summary).toContainEqual(expect.stringContaining('Buy to Open 6 AAPL'))
    d.socket().push('Order', { ...n, status: 'Filled', legs: [stock('6', '6')], 'updated-at': n['updated-at'] + 10 })
    expect(orders()).toContainEqual(expect.objectContaining({ id: String(n.id), status: 'Filled', quantity: 6, filledQuantity: 6 }))
    expect(d.engine.reconciler.executed('A1', 'AAPL')).toBe(10)
    expect(doubt(n.id)).toBeUndefined()
  })

  for (const [spelt, as] of Object.entries({ 'as we sent it': (s: string) => s, 'with one more space': (s: string) => s.replace(' ', '  '), 'with one space': (s: string) => s.replace(/ +/, ' ') }))
    it(`an option tastytrade spells ${spelt} is the same leg`, async () => {
      d = await desk()
      const leg = (strike: number, action: 'Buy to Open' | 'Sell to Open') => ({ symbol: `AAPL 270115C00${strike}000`, quantity: 1, action, instrumentType: 'Equity Option' as const })
      const review = await d.engine.preview(device(), { accountNumber: 'A1', operation: 'place', order: { ...limitBuy(), legs: [leg(100, 'Buy to Open'), leg(105, 'Sell to Open')] } })
      const legs = (review.request!.legs as any[]).map((l) => ({ ...l, symbol: as(l.symbol), 'remaining-quantity': '0', fills: [{ quantity: '1', 'fill-price': '1' }] }))
      const ack = rawOrder({ ...review.request, legs: legs.slice(0, 1) })
      intercept((m, p) => m === 'POST' && p === 'orders' && { data: { order: ack } })
      expect((await sendNow(review)).outcome).toBe('accepted')
      await readAgain({ ...ack, legs, 'updated-at': ack['updated-at'] + 10 })
      expect(d.brokerage.snapshot('A1').orders.map((o) => [o.status, o.legs.map((l) => l.symbol)])).toEqual([['Filled', ['AAPL  270115C00100000', 'AAPL  270115C00105000']]])
      expect(d.engine.view(review.id)!.broker!.orders).toEqual([expect.objectContaining({ status: 'Filled', quantity: 2, filledQuantity: 2 })])
      await expect(d.engine.prepareCancel(device(), { accountNumber: 'A1', orderId: String(ack.id) })).rejects.toThrow(/is already Filled/)
      expect(d.sent).toEqual([])
    })

  it('an order placed by an earlier version, saved with the option as it was typed then, is known in full', async () => {
    d = await desk()
    const legs = ['Buy to Open', 'Sell to Open'].map((action, i) => ({ symbol: `AAPL 270115C0010${i}000`, quantity: 1, action: action as 'Buy to Open', instrumentType: 'Equity Option' as const }))
    const review = await d.engine.preview(device(), { accountNumber: 'A1', operation: 'place', order: { ...limitBuy(), legs } })
    const full = rawOrder({ ...review.request, legs: (review.request!.legs as any[]).map((l) => ({ ...l, 'remaining-quantity': '1', fills: [] })) })
    intercept((m, p) => m === 'POST' && p === 'orders' && { data: { order: full } })
    expect((await sendNow(review)).outcome).toBe('accepted')
    const { dir } = d
    d.close(true)
    const saved = new Store(dir)
    expect(saved.db.query(`UPDATE intents SET context = replace(context, 'AAPL  2701', 'AAPL 2701') WHERE id = ?`).run(review.id).changes).toBe(1)
    expect((saved.db.query(`SELECT context FROM intents WHERE id = ?`).get(review.id) as any).context).toContain('AAPL 2701')
    saved.close()
    d = await desk([full], dir)
    expect([doubt(full.id), d.brokerage.store('A1').record({ id: String(full.id) } as Order).legs.length]).toEqual([undefined, 2])
  })

  it('two prices in reports of the same moment: a change goes out on neither, whichever arrives last', async () => {
    const o = rawOrder()
    d = await desk([o])
    const review = await d.engine.preview(device(), change(o.id))
    const other = { ...o, price: '2.0' }
    let first = true
    let price: string | undefined
    intercept(async (m, p, _q, usual) => {
      if (m !== 'GET' || p !== `orders/${o.id}`) return undefined
      if (!first && !price) throw new Error('HTTP 503')
      if (!first) return { data: { ...o, price } }
      first = false
      const stale = await usual()
      const asked = asking('a read of that order', other)
      d!.socket().push('Order', o)
      await asked()
      return stale
    })
    expect(await sendNow(review)).toMatchObject({ outcome: 'refused', error: expect.stringMatching(/changed since|disagree: they differ in the price/) })
    expect(d.sent).toEqual([])
    // A later read says which it is.
    expect(doubt(o.id)).toBe('they differ in the price')
    price = '1.0'
    await until(() => !doubt(o.id))
    expect(d.brokerage.store('A1').order(String(o.id))!.price).toBe(1)
    await sendNow(await d.engine.preview(device(), change(o.id)))
    expect(d.sent).toEqual([`PUT orders/${o.id}`])
  })

  for (const source of ['the answer to its own request', STREAM, ...Object.keys(ASKED)])
    it(`our order of two legs, of which ${source} lists only the one that filled, is not filled and can be cancelled`, async () => {
      d = await desk()
      const leg = (strike: number, action: 'Buy to Open' | 'Sell to Open') => ({ symbol: `AAPL  270115C00${strike}000`, quantity: 1, action, instrumentType: 'Equity Option' as const })
      const order = { ...limitBuy(), legs: [leg(100, 'Buy to Open'), leg(105, 'Sell to Open')] }
      const review = await d.engine.preview(device(), { accountNumber: 'A1', operation: 'place', order })
      const [first] = review.request!.legs as any[]
      const ack = rawOrder({ ...review.request, legs: [{ ...first, 'remaining-quantity': '0', fills: [{ quantity: '1', 'fill-price': '1' }] }] })
      const own = source === 'the answer to its own request'
      intercept((m, p) => {
        if (m === 'GET' && p === 'orders') return { data: { items: [] } }
        if (m !== 'POST' || p !== 'orders') return undefined
        if (own) return { data: { order: ack } }
        throw new Error('answer lost')
      })
      expect((await sendNow(review)).outcome).toBe(own ? 'accepted' : 'unknown')
      if (source === STREAM) d.socket().push('Order', ack)
      else if (!own) await asking(source, ack)()
      d.broker.orders = [ack]
      expect(d.brokerage.snapshot('A1').orders.map((o) => [orderStatusText(o), o.legs.map((l) => l.action)])).toEqual([['Live, unconfirmed', ['Buy to Open']]])
      expect(doubt(ack.id)).toBe(`one leaves out Sell to Open ${leg(105, 'Sell to Open').symbol}`)
      const [seen] = d.engine.view(review.id)!.broker!.orders
      expect(seen).toMatchObject({ id: String(ack.id), status: 'Live', filledQuantity: 1 })
      expect(seen.quantity).toBeUndefined()
      const cancel = await d.engine.prepareCancel(device(), { accountNumber: 'A1', orderId: String(ack.id) })
      expect(cancel.review).toBe('reviewed')
      await sendNow(cancel)
      expect(d.sent).toEqual([`DELETE orders/${ack.id}`])
    })

  const NOT_STOCK = /Equity Option/
  /** Place stock and a short call together; whatever tastytrade says of the order lists only the stock. */
  const stockOfTwo = async () => {
    d = await desk()
    const call = { symbol: 'AAPL  270115C00105000', quantity: 1, action: 'Sell to Open' as const, instrumentType: 'Equity Option' as const }
    const [shares] = limitBuy('AAPL', 100).legs
    const review = await d.engine.preview(device(), { accountNumber: 'A1', operation: 'place', order: { ...limitBuy(), legs: [shares, call] } })
    const ack = rawOrder({ ...review.request, legs: [stock('100')] })
    intercept((m, p) => m === 'POST' && p === 'orders' && { data: { order: ack } })
    expect((await sendNow(review)).outcome).toBe('accepted')
    d.sent.length = 0
    d.broker.orders = [ack]
    return ack
  }
  for (const restarted of [false, true])
    it(`an order whose option tastytrade leaves out is not a stock agent's to cancel, and the device sees that leg in its review${restarted ? '; after a restart' : ''}`, async () => {
      const ack = await stockOfTwo()
      if (restarted) await restart([ack])
      const target = { accountNumber: 'A1', orderId: String(ack.id) }
      const agents = await d!.engine.prepareCancel(stockAgent(), target)
      await expect(sendNow(agents, stockAgent())).rejects.toThrow(NOT_STOCK)
      expect(d!.sent).toEqual([])
      const cancel = await d!.engine.prepareCancel(device(), target)
      expect(cancel.summary.join('\n')).toMatch(/Sell to Open .*105/)
      await sendNow(cancel)
      expect(d!.sent).toEqual([`DELETE orders/${ack.id}`])
    })

  it('a close and a change in the symbol of an order in doubt go out once tastytrade settles it', async () => {
    const resting = rawOrder({ legs: [stock()] })
    d = await desk([resting], undefined, [long(2)])
    const reviews = () => Promise.all([d!.engine.preview(device(), close()), d!.engine.preview(device(), change(resting.id))])
    const held = await reviews()
    const x = sold()
    await ARRIVE['after one of both legs'](x)
    for (const i of held) expect(await sendNow(i)).toMatchObject({ outcome: 'refused', error: expect.stringMatching(DISAGREE) })
    for (const i of await reviews()) expect(i.warnings).toContainEqual(expect.objectContaining({ code: 'uncertain_order', message: expect.stringMatching(DISAGREE) }))
    expect(d.sent).toEqual([])
    await readAgain(x.full)
    d.broker.orders = [resting, x.full]
    for (const i of await reviews()) expect((await sendNow(i)).error).toBeUndefined()
    expect(d.sent).toEqual(['POST orders', `PUT orders/${resting.id}`])
  })

  it('an option heard of after the review of a stock agent, and left out again, refuses its cancel', async () => {
    const o = rawOrder({ legs: [stock('1')] })
    d = await desk([o])
    const cancel = () => d!.engine.prepareCancel(stockAgent(), { accountNumber: 'A1', orderId: String(o.id) })
    const review = await cancel()
    d.socket().push('Order', { ...o, legs: [stock('1'), option()] })
    d.socket().push('Order', { ...o, 'updated-at': o['updated-at'] + 10 })
    expect(await sendNow(review, stockAgent())).toMatchObject({ outcome: 'refused', error: expect.stringMatching(/changed since the review|Equity Option/) })
    const again = await cancel()
    await expect(sendNow(again, stockAgent())).rejects.toThrow(NOT_STOCK)
    expect(d.sent).toEqual([])
  })

  for (const known of [true, false])
    it(`the group of an order that a list left out while its cancel was reviewed is part of that review${known ? '' : '; tastytrade did not know the order either, and has it again: the cancel is reviewed once more'}`, async () => {
      const o = groupMember({ 'complex-order-tag': 'OTOCO::trigger-order' })
      d = await desk([o])
      let first = true
      intercept(async (m, p) => {
        if (m !== 'GET' || p !== `orders/${o.id}`) return
        if (!first) return known ? { data: o } : undefined
        first = false
        d!.broker.orders = []
        await d!.brokerage.store('A1').resync()
        await until(() => !d!.brokerage.store('A1').unclear(String(o.id)))
        d!.broker.orders = [o]
        return { data: o }
      })
      const prepare = () => d!.engine.prepareCancel(device(), { accountNumber: 'A1', orderId: String(o.id) })
      let review = await prepare()
      expect(d.engine.row(review.id)!.context.group).toBe('88')
      if (!known) {
        expect((await sendNow(review)).error).toMatch(/^Changed since the review: .* Live\. Nothing was sent; review it again\.$/)
        expect(d.sent).toEqual([])
        review = await prepare()
      }
      await sendNow(review)
      expect(d.sent).toEqual([`DELETE orders/${o.id}`])
    })

  it('a stock agent does cancel an order for stock alone', async () => {
    const o = rawOrder({ legs: [stock('1')] })
    d = await desk([o])
    await sendNow(await d.engine.prepareCancel(stockAgent(), { accountNumber: 'A1', orderId: String(o.id) }), stockAgent())
    expect(d.sent).toEqual([`DELETE orders/${o.id}`])
  })

  /** While the send asks for the order, the stream says something newer; then the older, still Live answer arrives. */
  const LATER: Record<string, { news: Record<string, unknown>; why: RegExp }> = {
    Cancelled: { news: { status: 'Cancelled', cancellable: false, editable: false }, why: /Cancelled/ },
    'Cancel Requested': { news: { status: 'Cancel Requested', cancellable: false, editable: false }, why: /Cancel Requested/ },
    'Replace Requested': { news: { status: 'Replace Requested', cancellable: false, editable: false }, why: /Replace Requested/ }
  }
  for (const [status, { news, why }] of Object.entries(LATER))
    for (const disputed of [true, false])
      for (const again of disputed ? ['fails', 'is slow'] : ['is not needed'])
        it(`${status} is not undone by a Live answer asked for before it${disputed ? `, with the price in doubt and a new read that ${again}` : ''}: no change goes out`, async () => {
          const o = rawOrder()
          d = await desk([o])
          const review = await d.engine.preview(device(), change(o.id))
          let reads = 0
          const slow = Promise.withResolvers<void>()
          intercept(async (m, p, _q, usual) => {
            if (m !== 'GET' || p !== `orders/${o.id}`) return undefined
            const first = disputed ? 2 : 1
            if (++reads > first || reads < first) {
              if (again === 'is slow') await slow.promise
              throw new Error('HTTP 503')
            }
            const stale = await usual()
            d!.socket().push('Order', { ...o, ...news })
            return stale
          })
          if (disputed) d.socket().push('Order', { ...o, price: '2.0' })
          expect(await sendNow(review)).toMatchObject({ outcome: 'refused', error: expect.stringMatching(disputed ? new RegExp(`${why.source}|disagree`) : why) })
          expect(d.brokerage.store('A1').record({ id: String(o.id) } as Order).status).toBe(status as Order['status'])
          expect(d.sent).toEqual([])
          slow.resolve()
        })

  /** After tastytrade answered a cancel of ours with Cancel Requested. */
  const AFTER: Record<string, { status?: string; restarts?: boolean }> = {
    'its reads agree that the order is Live': {},
    'its reads agree that the order is Live, and the server restarts': { restarts: true },
    'control: its reads go on saying Cancel Requested': { status: 'Cancel Requested' }
  }
  for (const [after, { status = 'Live', restarts }] of Object.entries(AFTER))
    it(`an accepted cancel, and ${after}: ${status === 'Live' ? 'a device may cancel again after a complete check, and an agent never' : 'no other cancel'}`, async () => {
      const o = rawOrder()
      const requested = { ...o, status: 'Cancel Requested', cancellable: false, editable: false }
      d = await desk([o])
      const target = { accountNumber: 'A1', orderId: String(o.id) }
      let list = true
      const answers = () =>
        intercept((m, p) => {
          if (m === 'GET' && p === 'orders') return list ? { data: { items: [...d!.broker.orders] } } : Promise.reject(new Error('HTTP 503'))
          if (m !== 'DELETE') return undefined
          d!.sent.push(`${m} ${p}`)
          return { data: requested }
        })
      answers()
      const first = await d.engine.cancel(device(), target)
      expect(first).toMatchObject({ outcome: 'accepted', broker: { status: 'Cancel Requested', cancelResult: 'requested' } })
      d.broker.orders = [status === 'Live' ? o : requested]
      await d.brokerage.getOrder('A1', target.orderId)
      await until(() => !d!.brokerage.store('A1').unclear(target.orderId))
      expect(d.brokerage.store('A1').order(target.orderId)!.status).toBe(status as Order['status'])
      if (restarts) {
        await restart(d.broker.orders)
        answers()
      }
      const real = Date.now
      const again = (who: EnginePrincipal) => d!.engine.prepareCancelAgain(who, { accountNumber: 'A1', intentId: first.id, clientRequestId: crypto.randomUUID() })
      const none = async () => {
        expect(d!.engine.view(first.id)).toMatchObject(status === 'Live' ? { outcome: 'unknown', broker: { status } } : { outcome: 'accepted', broker: { status } })
        expect(d!.engine.view(first.id)!.cancelAgain ?? []).toEqual([])
        await expect(again(device())).rejects.toThrow()
        expect((await d!.engine.cancel(device('another'), target)).outcome).toBe('refused')
      }
      const sent = d.sent.length
      try {
        await none()
        Date.now = () => real() + 3 * 60_000
        await none() // not from its age
        list = false
        await d.engine.recheck(first.id)
        await none() // nor from a check that is not complete
        list = true
        await d.engine.recheck(first.id)
        if (status !== 'Live') return void (await none())
        expect(d.engine.view(first.id)!.cancelAgain).toEqual([{ orders: [target.orderId] }])
        await expect(again(stockAgent())).rejects.toThrow()
        expect(d.sent).toHaveLength(sent)
        await sendNow(await again(device()))
        expect(d.sent.slice(sent)).toEqual([`DELETE orders/${o.id}`])
      } finally {
        Date.now = real
      }
    })

  /** The account's state starts anew: what it had heard is gone, what was saved of our own requests is not. */
  const ANEW: Record<string, (orders: any[]) => Promise<void>> = {
    'the server restarts': restart,
    'the server restarts twice': async (orders) => {
      await restart(orders)
      await restart(orders)
    },
    'the login is replaced': async (orders) => {
      d!.broker.orders = orders
      await d!.newSession()
    }
  }
  /** It changes nothing: what tastytrade reports then has the same effect as when all goes on. */
  const ANYWAY: typeof ANEW = {
    ...ANEW,
    'control: nothing starts anew': async (orders) => {
      d!.broker.orders = orders
      await d!.brokerage.store('A1').resync()
    }
  }
  /** When tastytrade reported the order Live that it lists then, from the moment of the Cancel Requested we have. */
  const LIVE_AT: Record<string, number | undefined> = { 'nine seconds before': -9000, 'control: at the same moment': 0, 'control: later': 1, 'control: without saying when': undefined }
  for (const [anew, start] of Object.entries(ANYWAY))
    for (const [when, by] of Object.entries(LIVE_AT))
      it(`an accepted cancel, ${anew}, and tastytrade lists the order as Live ${when}: ${by === -9000 ? 'no other cancel and no change until it says something as recent' : 'a device may cancel again after a complete check'}`, async () => {
        const at = Date.now() - 10_000
        const o = rawOrder({ 'updated-at': at - 9000 })
        const live = { ...o, 'updated-at': by === undefined ? undefined : at + by }
        const target = { accountNumber: 'A1', orderId: String(o.id) }
        d = await desk([o])
        intercept((m, p) => m === 'DELETE' && d!.sent.push(`${m} ${p}`) && { data: { ...o, status: 'Cancel Requested', cancellable: false, editable: false, 'updated-at': at } })
        const first = await d.engine.cancel(device(), target)
        expect(first).toMatchObject({ outcome: 'accepted', broker: { status: 'Cancel Requested' } })
        await start([live])
        const day = () => intercept((m, p) => m === 'GET' && p === 'orders' && { data: { items: structuredClone(d!.broker.orders) } })
        day()
        const sent = d.sent.length
        const again = () => d!.engine.prepareCancelAgain(device(), { accountNumber: 'A1', intentId: first.id, clientRequestId: crypto.randomUUID() })
        // The first may join a check that began before `day`.
        await d.engine.recheck(first.id)
        await d.engine.recheck(first.id)
        if (by === -9000) {
          await d.brokerage.getOrder('A1', target.orderId)
          expect(d.engine.view(first.id)).toMatchObject({ outcome: 'accepted', broker: { status: 'Cancel Requested' } })
          expect(d.engine.view(first.id)!.cancelAgain).toBeUndefined()
          await expect(again()).rejects.toThrow()
          expect(await d.engine.cancel(device('another'), target)).toMatchObject({ outcome: 'refused', error: expect.stringMatching(/already being cancelled/) })
          await expect(d.engine.preview(device(), change(o.id))).rejects.toThrow(/is Cancel Requested and cannot be changed/)
          expect(d.sent).toHaveLength(sent)
          d.broker.orders = [{ ...live, 'updated-at': at + 1 }]
          await d.brokerage.getOrder('A1', target.orderId)
          await d.engine.recheck(first.id)
        }
        expect(d.brokerage.store('A1').order(target.orderId)!.status).toBe('Live')
        expect(d.brokerage.store('A1').unclear(target.orderId)).toBe(false)
        expect(d.engine.view(first.id)).toMatchObject({ outcome: 'unknown', broker: { status: 'Live' }, cancelAgain: [{ orders: [target.orderId] }] })
        await sendNow(await again())
        expect(d.sent.slice(sent)).toEqual([`DELETE orders/${o.id}`])
      })

  for (const [anew, start] of Object.entries(ANYWAY))
    for (const [when, by] of Object.entries(LIVE_AT))
      it(`an order of ours that filled, ${anew}, and tastytrade lists it as Live ${when.replace('control: ', '')}: it stays Filled`, async () => {
        const at = Date.now() - 10_000
        d = await desk()
        const placed = await sendNow(await d.engine.preview(device(), { accountNumber: 'A1', operation: 'place', order: limitBuy() }))
        const o = rawOrder({ id: placed.broker!.orderId, 'external-identifier': placed.externalIdentifier })
        d.socket().push('Order', { ...o, status: 'Filled', editable: false, cancellable: false, 'updated-at': at, legs: [{ ...o.legs[0], 'remaining-quantity': '0', fills: [{ quantity: '1', 'fill-price': '1' }] }] })
        await start([{ ...o, 'updated-at': by === undefined ? undefined : at + by }])
        expect({ ...d.brokerage.store('A1').order(String(o.id)) }).toMatchObject({ status: 'Filled', cancellable: false, editable: false })
        expect(d.brokerage.store('A1').recordOf(String(o.id))!.uncertain).toBeUndefined()
        expect(d.engine.view(placed.id)).toMatchObject({ broker: { orders: [{ status: 'Filled', filledQuantity: 1 }] } })
        const sent = d.sent.length
        await expect(d.engine.preview(device(), change(o.id))).rejects.toThrow()
        await expect(d.engine.prepareCancel(device(), { accountNumber: 'A1', orderId: String(o.id) })).rejects.toThrow(/is already Filled/)
        expect((await d.engine.preview(device(), bracket)).review).toBe('reviewed') // it holds nothing back
        expect(d.sent).toHaveLength(sent)
      })

  /** When tastytrade said Cancelled, from the moment of the Expired we have. */
  const CANCELLED_AT = { 'nine seconds before': -9000, 'at the same moment': 0, 'without saying when': undefined, 'control: later': 1 }
  for (const [anew, start] of Object.entries(ANYWAY))
    for (const [when, by] of Object.entries(CANCELLED_AT))
      it(`an order that expired under our cancel, ${anew}, and the orders of today show it as Cancelled ${when}: ${by === 1 ? 'it was cancelled' : 'it expired'}`, async () => {
        const at = Date.now() - 10_000
        const o = rawOrder({ 'updated-at': at - 12_000 })
        const ended = (status: string, t?: number) => ({ ...o, status, cancellable: false, editable: false, 'updated-at': t })
        d = await desk([o])
        intercept((m) => m === 'DELETE' && { data: ended('Cancel Requested', at - 10_000) })
        const c = await d.engine.cancel(device(), { accountNumber: 'A1', orderId: String(o.id) })
        d.socket().push('Order', ended('Expired', at))
        expect(d.engine.view(c.id)).toMatchObject({ outcome: 'accepted', broker: { status: 'Expired', cancelResult: 'other' } })
        await start([])
        intercept((m, p) => m === 'GET' && p === 'orders' && { data: { items: [ended('Cancelled', by === undefined ? undefined : at + by)] } })
        await d.brokerage.todayOrders('A1')
        const [status, cancelResult] = by === 1 ? ['Cancelled', 'cancelled'] : ['Expired', 'other']
        expect(d.engine.view(c.id)).toMatchObject({ outcome: 'accepted', broker: { status, cancelResult, orders: [{ status, updatedAt: by === 1 ? at + 1 : at }] } })
        expect(d.brokerage.store('A1').recordOf(String(o.id))!.status).toBe(status as Order['status'])
      })

  it('orders of ours end up the same whether or not the server restarts or the login is replaced in between', async () => {
    /**
     * `at`: its updated-at, from a moment that is the same for all. Every report
     * here has one: of a latest report without one, what is saved doesn't say
     * how new it is at least.
     */
    type Report = { of: number; status: string; at: number; filled: number; as: 'stream' | 'read' | 'today' }
    /** Six orders of ours with any reports before and after `anew`: what the server has of them, and of our request for each, at four moments. */
    const play = async (seed: number, anew: (orders: any[]) => Promise<void>) => {
      const random = seeded(seed)
      const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(random() * xs.length)]
      const base = Date.now() - 60_000
      const ours = [0, 1, 2, 3, 4, 5].map((n) => ({ id: 900001 + n, what: pick(['place', 'cancel', 'cancel, and the answer is lost']), ext: undefined as string | undefined, intent: '' }))
      const report = (of: number): Report => {
        const status = pick(['Received', 'Live', 'Live', 'Cancel Requested', 'Cancel Requested', 'Replace Requested', 'Cancelled', 'Expired', 'Rejected', 'Filled'])
        return { of, status, at: pick([-3, -2, -1, 0, 0, 1, 2, 3]), filled: status === 'Filled' ? 2 : pick([0, 0, 1]), as: pick(['stream', 'read', 'today'] as const) }
      }
      const some = () => Array.from({ length: Math.floor(random() * 10) }, () => report(Math.floor(random() * 6)))
      const [first, listed, then] = [some(), ours.map((_, n) => report(n)), some()]
      const raw = ({ of, status, at, filled }: Omit<Report, 'as'>) => ({
        ...rawOrder({ id: ours[of].id, status, 'updated-at': base + at, 'external-identifier': ours[of].ext, legs: [stock('2', String(filled))] }),
        ...(status === 'Received' || status === 'Live' ? {} : { editable: false, cancellable: false })
      })
      d = await desk(ours.flatMap((o, of) => (o.what === 'place' ? [] : [raw({ of, status: 'Live', at: -5, filled: 0 })])))
      intercept((m, p, _q, _usual, body) => {
        if (m === 'POST' && p === 'orders') return { data: { order: { ...raw({ of: ours.findIndex((o) => !o.intent && o.what === 'place'), status: 'Received', at: -4, filled: 0 }), 'external-identifier': body['external-identifier'] } } }
        const of = ours.findIndex((o) => m === 'DELETE' && p === `orders/${o.id}`)
        if (of >= 0 && ours[of].what !== 'cancel') throw new Error('answer lost')
        return of >= 0 && { data: raw({ of, status: 'Cancel Requested', at: -4, filled: 0 }) }
      })
      for (const o of ours) {
        const i = o.what === 'place' ? await sendNow(await d.engine.preview(device(), { accountNumber: 'A1', operation: 'place', order: limitBuy('AAPL', 2) })) : await d.engine.cancel(device(), { accountNumber: 'A1', orderId: String(o.id) })
        Object.assign(o, { intent: i.id, ext: i.externalIdentifier })
      }
      /** What a read of an order, or of the orders of today, is answered with. What nobody here asked for gets nothing. */
      let answer: any
      const reads = () =>
        intercept(
          (m, p) =>
            m === 'GET' &&
            /^orders(\/|$)/.test(p) &&
            answer !== 'as listed' &&
            (answer && p !== 'orders/live' ? { data: p === 'orders' ? { items: [answer] } : answer } : Promise.reject(new Error('HTTP 503')))
        )
      reads()
      const tell = async (r: Report) => {
        if (r.as === 'stream') d!.socket().push('Order', raw(r))
        else {
          answer = raw(r)
          await (r.as === 'read' ? d!.brokerage.getOrder('A1', String(answer.id)) : d!.brokerage.todayOrders('A1'))
          answer = undefined
        }
        await new Promise((r) => setImmediate(r))
      }
      const at = (x?: number) => x && x - base
      const has = () =>
        ours.map((o) => {
          const { status, updatedAt, legs, uncertain } = d!.brokerage.store('A1').recordOf(String(o.id))!
          const { outcome, broker } = d!.engine.view(o.intent)!
          return { uncertain, status, filled: legs.map((l) => executedLeg(status, l)), at: at(updatedAt), outcome, cancelResult: broker!.cancelResult, orders: broker!.orders.map((x) => [x.status, x.filledQuantity, x.quantity, at(x.updatedAt)]) }
        })
      for (const r of first) await tell(r)
      const before = has()
      const was = d
      answer = 'as listed'
      await anew(listed.map(raw))
      if (d !== was) reads()
      // Enough reads that agree, for all.
      for (let n = 0; n < 2; n++) await d.brokerage.store('A1').resync()
      answer = undefined
      const after = has()
      for (const r of then) await tell(r)
      const told = has()
      for (const [of, { status }] of told.entries()) {
        const now = isTerminal(status) ? pick(['Cancelled', 'Expired', 'Filled']) : pick(['Live', 'Cancel Requested', 'Cancelled', 'Filled'])
        for (let n = 0; n < 3; n++) await tell({ of, status: now, at: 4, filled: now === 'Filled' ? 2 : 1, as: 'today' })
      }
      const ended = has()
      d.close()
      d = undefined
      return { before, after, told, ended }
    }
    const { 'control: nothing starts anew': control, ...anew } = ANYWAY
    const [first, many] = HISTORIES
    for (let seed = first; seed < first + many / 30; seed++) {
      const same = await play(seed, control)
      for (const [what, start] of Object.entries(anew)) {
        const other = await play(seed, start)
        for (const when of ['before', 'after', 'told', 'ended'] as const)
          for (const [n, a] of same[when].entries()) {
            const b = other[when][n]
            // Only there an older report puts a working order in doubt, until a later answer.
            const doubt = when !== 'ended' && !a.uncertain && !!b.uncertain?.includes('outdates it')
            const of = (x: typeof a) => ({ seed, what, when, n, ...(doubt ? { status: x.status, filled: x.filled } : x) })
            expect(of(b)).toEqual(of(a))
          }
      }
    }
  }, 3_600_000)

  /** What was heard of an order while the request that placed it was still out, and then the login was replaced. */
  const SAVED: Record<string, { status: string; at: number; shows: string }> = {
    'an end': { status: 'Cancelled', at: -10, shows: 'Cancelled' },
    'something newer': { status: 'Cancel Requested', at: 10, shows: 'Cancel Requested' },
    'control: something older': { status: 'Live', at: -10, shows: 'Received' }
  }
  for (const [what, { status, at, shows }] of Object.entries(SAVED))
    it(`${what} saved of an order while it was being sent, and the login replaced: the late answer (Received) ${shows === 'Received' ? 'counts' : 'does not undo it'}`, async () => {
      d = await desk()
      const i = await d.engine.preview(device(), { accountNumber: 'A1', operation: 'place', order: limitBuy() })
      const o = rawOrder({ status: 'Received', 'external-identifier': i.externalIdentifier })
      const [asked, held] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
      intercept(async (m, p) => {
        if (m !== 'POST' || p !== 'orders') return
        asked.resolve()
        await held.promise
        return { data: { order: o } }
      })
      const sending = sendNow(i)
      await asked.promise
      d.socket().push('Order', { ...o, status, cancellable: false, editable: false, 'updated-at': o['updated-at'] + at })
      expect(d.engine.row(i.id)!.broker!.orders[0].status).toBe(status)
      await d.newSession()
      held.resolve()
      expect((await sending).broker!.orders).toMatchObject([{ id: String(o.id), status: shows }])
      expect(d.engine.view(i.id)!.broker!.orders).toMatchObject([{ id: String(o.id), status: shows }])
    })

  it('an order that someone else is cancelling since the review gets no cancel from us', async () => {
    const o = rawOrder()
    d = await desk([o])
    const review = () => d!.engine.prepareCancel(device(), { accountNumber: 'A1', orderId: String(o.id) })
    const [first, second] = [await review(), await review()]
    /** Told by the stream, and by the read of the send. */
    const becomes = (raw: any) => d!.socket().push('Order', (d!.broker.orders = [raw])[0])
    becomes({ ...o, status: 'Cancel Requested', cancellable: false, editable: false })
    expect(await sendNow(first)).toMatchObject({ outcome: 'refused', error: expect.stringMatching(/changed since the review: .*Cancel Requested.*Nothing was sent/i) })
    expect(d.sent).toEqual([])
    // tastytrade did not cancel it after all
    becomes({ ...o, 'updated-at': o['updated-at'] + 10 })
    await sendNow(second)
    expect(d.sent).toEqual([`DELETE orders/${o.id}`])
  })

  /** An answer that names only the part that filled looks like a smaller order, filled completely. */
  const four = (over: Record<string, unknown> = {}) => rawOrder({ legs: [stock('4', '4')], ...over })
  const words = (id: unknown) => {
    const sent = JSON.parse(JSON.stringify(d!.brokerage.snapshot('A1').orders)) as Order[]
    return orderStatusText(sent.find((o) => o.id === String(id))!)
  }
  /** It is still offered for a cancel by a device, and that goes out. */
  const cancels = async (id: unknown) => {
    await sendNow(await d!.engine.prepareCancel(device(), { accountNumber: 'A1', orderId: String(id) }))
    expect(d!.sent).toEqual([`DELETE orders/${id}`])
  }

  it('10 shares placed, and an answer of 4 of 4 filled: not Filled, and a device can cancel it', async () => {
    d = await desk()
    const review = await d.engine.preview(device(), { accountNumber: 'A1', operation: 'place', order: limitBuy('AAPL', 10) })
    const ack = { ...four(review.request!), legs: [stock('4', '4')] }
    intercept((m, p) => m === 'POST' && p === 'orders' && { data: { order: ack } })
    expect((await sendNow(review)).outcome).toBe('accepted')
    d.sent.length = 0
    d.broker.orders = [ack]
    // Asking again does not help: we know what we sent.
    for (let i = 0; i < 2; i++) {
      expect(words(ack.id)).toBe('Live, unconfirmed')
      expect(d.engine.view(review.id)!.broker!.orders).toEqual([expect.objectContaining({ status: 'Live', filledQuantity: 4 })])
      await readAgain(ack)
    }
    await cancels(ack.id)
  })

  it('control: 10 shares placed, and an answer of 10 of 10 filled: Filled', async () => {
    d = await desk()
    const review = await d.engine.preview(device(), { accountNumber: 'A1', operation: 'place', order: limitBuy('AAPL', 10) })
    const ack = rawOrder({ ...review.request, legs: [stock('10', '10')] })
    intercept((m, p) => m === 'POST' && p === 'orders' && { data: { order: ack } })
    expect((await sendNow(review)).outcome).toBe('accepted')
    d.broker.orders = [ack]
    expect(words(ack.id)).toBe('Filled')
    await expect(d.engine.prepareCancel(device(), { accountNumber: 'A1', orderId: String(ack.id) })).rejects.toThrow(/is already Filled/)
  })

  /** An order whose size only tastytrade knows, first heard of with 4 of 4 filled. */
  const SEEN_FIRST: Record<string, () => Promise<any>> = {
    'the answer to a change of ours': async () => {
      const o = rawOrder({ legs: [stock('10')] })
      d = await desk([o])
      intercept((_m, p) => p.endsWith('/dry-run') && { data: { order: rawOrder({ price: '1.1', legs: o.legs }), 'buying-power-effect': { 'change-in-buying-power': '11', 'change-in-buying-power-effect': 'Debit' } } })
      const review = await d.engine.preview(device(), change(o.id))
      const n = { ...four(review.request!), legs: [stock('4', '4')], 'replaces-order-id': o.id }
      intercept((m) => m === 'PUT' && { data: n })
      expect((await sendNow(review)).outcome).toBe('accepted')
      d.sent.length = 0
      return n
    },
    [STREAM]: async () => {
      d = await desk()
      const o = four()
      d.socket().push('Order', o)
      return o
    }
  }
  for (const [source, first] of Object.entries(SEEN_FIRST))
    for (const size of ['4', '10'])
      it(`${source} shows an order with 4 of 4 filled: not Filled until a later read has said so; it says ${size}`, async () => {
        const o = await first() // no read of it is answered yet
        expect(words(o.id)).toBe('Live, unconfirmed')
        d!.broker.orders = [{ ...o, legs: [stock(size, '4')] }]
        await until(() => !doubt(o.id), 4000, 'a read of the order')
        expect(words(o.id)).toBe(size === '4' ? 'Filled' : 'Live')
        if (size === '10') await cancels(o.id)
        else await expect(d!.engine.prepareCancel(device(), { accountNumber: 'A1', orderId: String(o.id) })).rejects.toThrow(/is already Filled/)
      })

  it('a slow answer that an order can be changed does not undo a later one that it cannot', async () => {
    const o = rawOrder()
    d = await desk([o])
    const review = await d.engine.preview(device(), change(o.id))
    let own = true
    intercept(async (m, p, _q, usual) => {
      if (m !== 'GET' || p !== `orders/${o.id}`) return undefined
      if (!own) return { data: { ...o, editable: false } }
      own = false
      const slow = await usual()
      expect((await d!.brokerage.getOrder('A1', String(o.id))).editable).toBe(false)
      return slow
    })
    expect(await sendNow(review)).toMatchObject({ outcome: 'refused', error: expect.stringMatching(/is now Live and cannot be changed/) })
    expect(d.brokerage.store('A1').order(String(o.id))!.editable).toBe(false)
    await until(() => !doubt(o.id))
    expect(d.brokerage.store('A1').order(String(o.id))!.editable).toBe(false)
    expect(d.sent).toEqual([])
  })

  for (const legs of [[], [{ ...stock('2', '2'), symbol: 'MSFT' }]])
    it(`an order that filled did so with each of its legs, also when that report names ${legs.length ? 'one of the two' : 'none: that counts once the full answer is in, and holds back sends until then'}`, async () => {
      const o = rawOrder({ legs: [stock('5', '4'), { ...stock('2'), symbol: 'MSFT' }] })
      const filled = { ...o, status: 'Filled', 'updated-at': o['updated-at'] + 10 }
      const known = () => d!.engine.knownFills('A1', String(o.id)).sort((a, b) => a.filled - b.filled)
      const held = () => ['AAPL', 'MSFT'].map((x) => d!.brokerage.store('A1').uncertainIn(x).length)
      const all = [{ leg: 'Buy to Open MSFT', filled: 2 }, { leg: 'Buy to Open AAPL', filled: 5 }]
      d = await desk([o])
      d.socket().push('Order', { ...filled, legs })
      d.broker.orders = []
      await d.newSession()
      expect({ known: known(), held: held() }).toEqual({ known: legs.length ? all : [{ leg: 'Buy to Open AAPL', filled: 4 }], held: [1, 1] })
      d.broker.orders = [{ ...filled, legs: [stock('5', '5'), { ...stock('2', '2'), symbol: 'MSFT' }] }]
      await d.newSession()
      expect({ known: known(), held: held() }).toEqual({ known: all, held: [0, 0] })
    })

  it('an update that leaves out the group of an order does not take it out of that: a cancel of the group is refused', async () => {
    const [x, y] = [groupMember(), groupMember()]
    d = await desk([x])
    intercept((m, p) => m === 'GET' && p === 'complex-orders/88' && group([x]))
    const review = await d.engine.prepareCancel(device(), { accountNumber: 'A1', complexOrderId: '88' })
    d.socket().push('Order', y)
    d.socket().push('Order', { ...y, 'complex-order-id': undefined, 'updated-at': y['updated-at'] + 10 })
    expect(await sendNow(review)).toMatchObject({ outcome: 'refused', error: expect.stringMatching(new RegExp(`^Changed since the review: #${y.id} [^;]* · Live\\. Nothing was sent`)) })
    expect(d.sent).toEqual([])
  })

  /** What is heard of an order before and after the review of its cancel, each later than the one before, or `tied`. The send is answered with the last. */
  const call = (strike: number, action: string, quantity = 1, filled = 0) => ({ ...stock(String(quantity), String(filled)), 'instrument-type': 'Equity Option', symbol: `AAPL  270115C00${strike}000`, action })
  const [buys, sells, other] = [call(100, 'Buy to Open'), call(105, 'Sell to Open', 2), call(110, 'Buy to Open')]
  const SINCE: Record<string, { before: any[]; after: any[]; why?: RegExp }> = {
    'nothing': { before: [{ legs: [buys, sells] }], after: [] },
    'nothing, of an order with a leg that tastytrade leaves out': { before: [{ legs: [buys] }, { legs: [sells] }], after: [] },
    'less left to fill': { before: [{ legs: [stock('4')] }], after: [{ legs: [stock('4', '1')] }] },
    'less left to fill, of an order with a leg that tastytrade leaves out': { before: [{ legs: [buys] }, { legs: [sells] }], after: [{ legs: [call(105, 'Sell to Open', 2, 1)] }] },
    'another leg, which tastytrade leaves out again': { before: [{ legs: [buys] }, { legs: [sells] }], after: [{ legs: [other] }, { legs: [sells] }], why: /110C \(missing from tastytrade's last report\)/ },
    'one of its two legs is left out': { before: [{ legs: [buys, sells] }], after: [{ legs: [sells] }], why: /Live, unconfirmed\. Nothing was sent/ },
    'the leg it left out is back': { before: [{ legs: [buys] }, { legs: [sells] }], after: [{ legs: [buys, sells] }], why: /Changed since the review/ },
    'the same again, without its legs each time': { before: [{ legs: [stock('4')] }, { legs: undefined }], after: [{ legs: undefined }] },
    ...Object.fromEntries(
      Object.entries({ price: '3', 'price-effect': 'Credit', 'time-in-force': 'GTC', 'order-type': 'Stop Limit', 'stop-trigger': '2' }).map(([field, value]) => [
        `another ${field}, without its legs each time`,
        { before: [{ legs: [stock('4')] }, { legs: undefined }], after: [{ legs: undefined, [field]: value }], why: /Live, unconfirmed\. Nothing was sent/ }
      ])
    ),
    'one more price, without its legs each time': { before: [{ legs: [stock('4')] }, { legs: undefined, price: '3' }], after: [{ legs: undefined, price: '4' }], why: /Live, unconfirmed\. Nothing was sent/ },
    'more of a leg, while tastytrade leaves out the other': { before: [{ legs: [buys, sells] }, { legs: [sells] }], after: [{ legs: [call(105, 'Sell to Open', 3)] }], why: /Changed since the review/ },
    'another price, from the same moment': { before: [{ legs: [stock('4')] }], after: [{ legs: [stock('4')], price: '3', tied: true }], why: /\$3\.00/ },
    'nothing left to fill of a smaller order, which nothing confirms': { before: [{ legs: [stock('4')] }], after: [{ legs: [stock('2', '2')] }], why: /Live, unconfirmed\. Nothing was sent/ }
  }
  for (const [what, { before, after, why }] of Object.entries(SINCE))
    for (const whole of [false, true])
      it(`a cancel of ${whole ? 'a group' : 'an order'}; since its review ${what}: ${why ? 'refused' : 'sent'}`, async () => {
        const o = groupMember({ 'complex-order-tag': undefined })
        const [first, ...rest] = [...before, ...after].map(({ tied, ...over }, n) => ({ ...o, ...over, 'updated-at': o['updated-at'] + 10 * (tied ? n - 1 : n) }))
        d = await desk([first])
        intercept((m, p) => m === 'GET' && p === 'complex-orders/88' && group(d!.broker.orders))
        const hear = (raw: any) => d!.socket().push('Order', (d!.broker.orders = [raw])[0])
        rest.slice(0, before.length - 1).forEach(hear)
        const review = await d.engine.prepareCancel(device(), { accountNumber: 'A1', ...(whole ? { complexOrderId: '88' } : { orderId: String(o.id) }) })
        rest.slice(before.length - 1).forEach(hear)
        const sent = await sendNow(review)
        if (why) expect(sent).toMatchObject({ outcome: 'refused', error: expect.stringMatching(why) })
        expect(d.sent).toEqual(why ? [] : [`DELETE ${whole ? 'complex-orders/88' : `orders/${o.id}`}`])
      })

  for (const legs of [[sells], []])
    it(`a change of an order whose last report has ${legs.length} of its 2 legs is not sent and not reviewed, nor is another order in the leg it leaves out`, async () => {
      const o = rawOrder({ legs: [buys, sells], 'price-effect': 'Debit' })
      d = await desk([o])
      intercept((_m, p) => p.endsWith('/dry-run') && { data: { order: p.includes(String(o.id)) ? rawOrder({ price: '1.1', legs: o.legs }) : rawOrder({ legs: [buys] }), 'buying-power-effect': { 'change-in-buying-power': '11', 'change-in-buying-power-effect': 'Debit' } } })
      const review = await d.engine.preview(device(), change(o.id))
      d.broker.orders = [{ ...o, legs, 'updated-at': o['updated-at'] + 10 }]
      d.socket().push('Order', { ...o, status: 'Received', legs, 'updated-at': o['updated-at'] + 5 })
      await until(() => !!d!.brokerage.store('A1').order(String(o.id))?.missingLegs)
      const left = d.brokerage.store('A1').order(String(o.id))!.missingLegs!.map((l) => l.symbol)
      expect(left).toEqual([buys, sells].filter((l) => !legs.includes(l)).map((l) => l.symbol))
      expect(await sendNow(review)).toMatchObject({ outcome: 'refused' })
      await expect(d.engine.preview(device(), change(o.id)).then(sendNow)).rejects.toThrow(/disagree: |can't be read \(legs of/)
      const other = await d.engine.preview(device(), { accountNumber: 'A1', order: { ...limitBuy(), legs: [{ instrumentType: 'Equity Option', symbol: buys.symbol, quantity: 1, action: 'Buy to Open' }] } })
      expect(await sendNow(other)).toMatchObject({ outcome: 'refused', error: expect.stringMatching(DISAGREE) })
      expect(d.sent).toEqual([])
    })

  /** What is heard of the group of an order after a cancel or a change of only that order was reviewed. */
  const GROUPS: Record<string, { alone?: boolean; news: (o: any, sibling: any) => any[]; why?: RegExp }> = {
    'nothing new': { news: (o, sibling) => [o, sibling] },
    'one of it was cancelled': { news: (_, sibling) => [{ ...sibling, status: 'Cancelled', 'updated-at': sibling['updated-at'] + 10 }] },
    'another order in it': { news: () => [groupMember()], why: /The group of order \d+ changed since the review \(#\d+ Live was not there\)/ },
    'the order is part of one': { alone: true, news: (o) => [{ ...o, 'complex-order-id': 88, 'updated-at': o['updated-at'] + 10 }], why: /changed since the review.* part of complex order 88/i }
  }
  for (const [what, { alone, news, why }] of Object.entries(GROUPS))
    for (const operation of ['cancel', 'change'] as const)
      it(`a ${operation} of one order; ${what}: ${why ? 'refused' : 'sent'}`, async () => {
        const [o, sibling] = alone ? [rawOrder(), rawOrder()] : [groupMember(), groupMember()]
        d = await desk([o, sibling])
        intercept((m, p) => m === 'GET' && p === 'complex-orders/88' && group(d!.broker.orders.filter((x) => x['complex-order-id'])))
        const id = String(o.id)
        const review = () => (operation === 'cancel' ? d!.engine.prepareCancel(device(), { accountNumber: 'A1', orderId: id }) : d!.engine.preview(device(), change(id)))
        const before = await review()
        for (const raw of news(o, sibling)) {
          d.broker.orders = [...d.broker.orders.filter((x) => x.id !== raw.id), raw]
          d.socket().push('Order', structuredClone(raw))
        }
        if (why) {
          expect(await sendNow(before)).toMatchObject({ outcome: 'refused', error: expect.stringMatching(why) })
          expect(d.sent).toEqual([])
        }
        await sendNow(why ? await review() : before)
        expect(d.sent).toEqual([`${operation === 'cancel' ? 'DELETE' : 'PUT'} orders/${id}`])
      })

  /** How a read of an order in group 88 tells of it, once its group is known. */
  const TOLD: Record<string, (o: any) => any> = {
    'with its group': (o) => o,
    'without its group': (o) => ({ ...o, 'complex-order-id': undefined }),
    'without group and tag': (o) => ({ ...o, 'complex-order-id': undefined, 'complex-order-tag': undefined }),
    'as the replacement of one in the group, without the group': (o) => o
  }
  const optionLeg = (o: any) => ({ ...o.legs[0], 'instrument-type': 'Equity Option', symbol: 'AAPL  270115C00105000' })
  for (const [how, read] of Object.entries(TOLD))
    for (const operation of ['cancel', 'change'] as const) {
      const start = async (legs?: any[]) => {
        const was = groupMember()
        const o = how.startsWith('as') ? rawOrder({ 'replaces-order-id': was.id }) : was
        const sibling = groupMember({ legs: legs ?? was.legs })
        d = await desk([was]) // the group's answer alone tells of the sibling
        const replaced = { ...was, status: 'Cancelled', editable: false, cancellable: false, 'updated-at': Date.now() }
        intercept((m, p) => m === 'GET' && (p === 'complex-orders/88' ? group([o, sibling]) : p === `orders/${was.id}` && o !== was && { data: replaced }))
        if (o !== was) for (const raw of [replaced, o]) d.socket().push('Order', raw)
        d.broker.orders = [read(o)]
        const id = String(o.id)
        return { id, ask: (who: EnginePrincipal) => (operation === 'cancel' ? d!.engine.prepareCancel(who, { accountNumber: 'A1', orderId: id }) : d!.engine.preview(who, change(id))) }
      }

      it(`a ${operation} by an agent for stock, of an order next to an option, read ${how}: refused`, async () => {
        const { ask } = await start([optionLeg(groupMember())])
        const review = await ask(stockAgent())
        await expect(sendNow(review, stockAgent())).rejects.toThrow(/Agents may not trade Equity Option/)
        expect(d!.sent).toEqual([])
      })

      it(`control: a ${operation} by that agent, of an order next to stock, read ${how}: sent`, async () => {
        const { id, ask } = await start()
        await sendNow(await ask(stockAgent()), stockAgent())
        expect(d!.sent).toEqual([`${operation === 'cancel' ? 'DELETE' : 'PUT'} orders/${id}`])
      })

      it(`a ${operation} by an agent, of an order read ${how}, whose group can't be read: refused`, async () => {
        const { ask } = await start()
        intercept((m, p) => (m === 'GET' && p === 'complex-orders/88' ? Promise.reject(new Error('HTTP 503')) : undefined))
        await expect(ask(stockAgent())).rejects.toThrow(/couldn't check bracket #88 right now: HTTP 503/)
        expect(d!.sent).toEqual([])
      })
    }

  for (const [how, read] of Object.entries(TOLD).slice(0, 3))
    for (const then of ['the entry fills', 'its group cannot be read', 'control: nothing'] as const)
      it(`a cancel of a bracket's exit; since its review ${then}, and the exit is read ${how}: ${then === 'control: nothing' ? 'sent' : 'refused'}`, async () => {
        const entry: any = groupMember({ 'complex-order-tag': 'OTOCO::trigger-order' })
        const exit = groupMember({ status: 'Contingent', 'complex-order-tag': 'OTOCO::order', 'price-effect': 'Credit', legs: [{ ...entry.legs[0], action: 'Sell to Close' }] })
        d = await desk([entry, exit])
        let down = false
        intercept((m, p) => (m === 'GET' && p === 'complex-orders/88' ? (down ? Promise.reject(new Error('HTTP 503')) : { data: { id: 88, type: 'OTOCO', 'trigger-order': { ...entry }, orders: [read(exit)] } }) : undefined))
        const review = await d.engine.prepareCancel(device(), { accountNumber: 'A1', orderId: String(exit.id) })
        if (then === 'the entry fills') d.socket().push('Order', { ...Object.assign(entry, { status: 'Filled', editable: false, cancellable: false, 'updated-at': Date.now(), legs: [{ ...entry.legs[0], 'remaining-quantity': '0' }] }) })
        down = then === 'its group cannot be read'
        d.broker.orders = [read(exit)]
        const why = { 'the entry fills': /The entry #\d+ filled 1 of 1: after this cancel that position is without this exit/, 'its group cannot be read': /couldn't check bracket #88 right now: HTTP 503\. Nothing was sent/, 'control: nothing': undefined }[then]
        const sent = await sendNow(review)
        if (why) expect(sent).toMatchObject({ outcome: 'refused', error: expect.stringMatching(why) })
        expect(d.sent).toEqual(why ? [] : [`DELETE orders/${exit.id}`])
      })

  const cancelled = (o: any) => ({ ...o, status: 'Cancelled', editable: false, cancellable: false, 'updated-at': o['updated-at'] + 10 })
  /** When the group of the order that this one took the place of becomes known. */
  const LEARNED = ['before the review', 'before the review, and the server restarts after it', 'only after the review'] as const
  for (const when of LEARNED)
    for (const beside of ['an option', 'stock'] as const)
      for (const operation of ['cancel', 'change'] as const) {
        const why = beside === 'an option' || when === LEARNED[2]
        it(`a ${operation} by an agent for stock; the order replaced one of a group with ${beside}, known ${when}: ${why ? 'refused' : 'sent'}`, async () => {
          const was = groupMember()
          const o = rawOrder({ 'replaces-order-id': was.id })
          const sibling = groupMember(beside === 'stock' ? {} : { legs: [optionLeg(was)] })
          d = await desk([o])
          const answers = () => intercept((m, p) => m === 'GET' && (p === 'complex-orders/88' ? group([o, sibling]) : p === `orders/${was.id}` && { data: cancelled(was) }))
          answers()
          const hears = () => d!.socket().push('Order', cancelled(was))
          if (when !== LEARNED[2]) hears()
          const review = operation === 'cancel' ? await d.engine.prepareCancel(stockAgent(), { accountNumber: 'A1', orderId: String(o.id) }) : await d.engine.preview(stockAgent(), change(o.id))
          if (when === LEARNED[1]) {
            await restart([o])
            answers()
          } else if (when === LEARNED[2]) hears()
          const sent = await sendNow(review, stockAgent()).catch((e) => ({ outcome: 'refused', error: e.message }))
          if (why) expect(sent).toMatchObject({ outcome: 'refused', error: expect.stringMatching(beside === 'stock' ? /changed since the review/i : /Equity Option/) })
          expect(d.sent).toEqual(why ? [] : [`${operation === 'cancel' ? 'DELETE' : 'PUT'} orders/${o.id}`])
        })
      }

  /** What happens to a bracket's entry between the review of a cancel of its exit and the send. Only the exit that this one replaced was ever said to be in the bracket. */
  const MEANWHILE = {
    'nothing happens to the entry': undefined,
    'the entry fills in part': /The entry #\d+ filled 1 of 2: after this cancel that position is without this exit/,
    'the entry fills in full': /The entry #\d+ filled 2 of 2: after this cancel that position is without this exit/,
    'tastytrade no longer has the entry': /#\d+ not found at tastytrade/
  }
  for (const [what, why] of Object.entries(MEANWHILE))
    for (const names of ['always names it', 'leaves it out at the send', 'never names it'] as const)
      for (const again of [false, true])
        it(`a cancel of a replaced exit${again ? ', and a restart after its review' : ''}; ${what}, and the bracket's answer ${names}: ${why ? 'refused' : 'sent'}`, async () => {
          const entry: any = groupMember({ 'complex-order-tag': 'OTOCO::trigger-order', legs: [stock('2')] })
          const sells = { ...stock('2'), action: 'Sell to Close' }
          const [was, sibling] = ['Limit', 'Stop'].map((type) => groupMember({ status: 'Contingent', 'complex-order-tag': 'OTOCO::order', 'order-type': type, 'stop-trigger': type === 'Stop' ? '0.5' : undefined, 'price-effect': 'Credit', legs: [sells] })) as any[]
          const exit = { ...was, id: was.id + 5000, 'complex-order-id': undefined, 'replaces-order-id': was.id }
          d = await desk([exit, entry, sibling])
          let left = names === 'never names it'
          const answers = () => intercept((m, p) => m === 'GET' && p === 'complex-orders/88' && { data: { id: 88, type: 'OTOCO', ...(left ? {} : { 'trigger-order': structuredClone(entry) }), orders: [structuredClone(sibling)] } })
          answers()
          d.socket().push('Order', cancelled(was))
          const review = await d.engine.prepareCancel(device(), { accountNumber: 'A1', orderId: String(exit.id) })
          if (again) {
            await restart([exit, entry, sibling])
            answers()
          }
          if (names === 'leaves it out at the send') left = true
          const filled = /filled (\d)/.exec(why?.source ?? '')?.[1]
          if (filled) d.socket().push('Order', structuredClone(Object.assign(entry, { status: filled === '2' ? 'Filled' : 'Live', 'updated-at': entry['updated-at'] + 10, legs: [stock('2', filled)] })))
          else if (why) {
            left = true
            d.broker.orders = [exit, sibling]
          }
          const sent = await sendNow(review)
          if (why) expect(sent).toMatchObject({ outcome: 'refused', error: expect.stringMatching(why) })
          expect(d.sent).toEqual(why ? [] : [`DELETE orders/${exit.id}`])
        })

  for (const when of ['before the review', 'after the review'] as const)
    for (const again of [false, true])
      it(`one of the two legs of a bracket's entry fills, and the next report leaves that leg out ${when}${again ? '; then a restart' : ''}: a cancel of the exit ${when === 'after the review' ? 'is refused' : 'says so'}`, async () => {
        const msft = { ...stock('1'), symbol: 'MSFT' }
        const entry: any = groupMember({ 'complex-order-tag': 'OTOCO::trigger-order', legs: [stock('2'), msft] })
        const exit: any = groupMember({ status: 'Contingent', 'complex-order-tag': 'OTOCO::order', 'price-effect': 'Credit', legs: [{ ...stock('2'), action: 'Sell to Close' }] })
        d = await desk([exit, entry])
        const answers = () => intercept((m, p) => m === 'GET' && p === 'complex-orders/88' && { data: { id: 88, type: 'OTOCO', 'trigger-order': structuredClone(entry), orders: [structuredClone(exit)] } })
        answers()
        const fills = async () => {
          d!.socket().push('Order', { ...entry, 'updated-at': entry['updated-at'] + 10, legs: [stock('2', '1'), msft] })
          Object.assign(entry, { 'updated-at': entry['updated-at'] + 20, legs: [msft] })
          d!.socket().push('Order', structuredClone(entry))
          if (!again) return
          await restart([exit, entry])
          answers()
        }
        if (when === 'before the review') await fills()
        const review = await d.engine.prepareCancel(device(), { accountNumber: 'A1', orderId: String(exit.id) })
        const line = `The entry #${entry.id} filled 1 of an unknown quantity: after this cancel that position is without this exit`
        if (when === 'before the review') expect(review.summary).toContain(line)
        else await fills()
        const sent = await sendNow(review)
        if (when === 'after the review') expect(sent).toMatchObject({ outcome: 'refused', error: expect.stringContaining(line) })
        expect(d.sent).toEqual(when === 'after the review' ? [] : [`DELETE orders/${exit.id}`])
      })

  for (const beside of ['an option', 'stock'] as const)
    for (const [age, by] of Object.entries({ older: -100, 'just as old': 0, newer: 100 }))
      for (const inherited of [false, true])
        for (const operation of ['cancel', 'change'] as const)
          it(`a ${operation} by an agent for stock; the open orders leave out ${beside} that works in ${inherited ? 'the group of the order it replaced' : 'its group'}, and the group has a version of it ${age}: ${beside === 'stock' ? 'sent' : 'refused'}`, async () => {
            const was = cancelled(groupMember())
            const o = inherited ? rawOrder({ 'replaces-order-id': was.id }) : groupMember()
            const sibling = groupMember(beside === 'stock' ? {} : { legs: [optionLeg(o)] })
            d = await desk([o, was, sibling])
            d.broker.orders = [o, was]
            await d.brokerage.store('A1').resync()
            intercept((m, p) => m === 'GET' && p === 'complex-orders/88' && group([was, ...(inherited ? [] : [o]), { ...sibling, 'updated-at': sibling['updated-at'] + by }]))
            const review = operation === 'cancel' ? await d.engine.prepareCancel(stockAgent(), { accountNumber: 'A1', orderId: String(o.id) }) : await d.engine.preview(stockAgent(), change(o.id))
            if (beside === 'an option') await expect(sendNow(review, stockAgent())).rejects.toThrow(/Agents may not trade Equity Option/)
            else await sendNow(review, stockAgent())
            expect(d.sent).toEqual(beside === 'an option' ? [] : [`${operation === 'cancel' ? 'DELETE' : 'PUT'} orders/${o.id}`])
          })

  /** What never changes of an order: a report that says otherwise contradicts the record, however old it is. */
  const FIXED: Record<string, any[] | undefined> = {
    'the same': undefined,
    'fewer shares': [stock('1')],
    'more shares': [stock('11')],
    'the other side': [{ ...stock('10'), action: 'Sell to Open' }],
    'another symbol': [{ ...stock('10'), symbol: 'MSFT' }],
    'another type': [{ ...stock('10'), 'instrument-type': 'Equity Option' }],
    'one leg more': [stock('10'), { ...stock('10'), symbol: 'MSFT' }]
  }
  for (const [what, legs] of Object.entries(FIXED))
    for (const [age, by] of Object.entries({ older: -100, 'just as old': 0, newer: 100 }))
      for (const operation of ['cancel', 'change'] as const)
        it(`the last read before a ${operation} says ${what} of the order, and is ${age}: ${legs ? 'refused' : 'sent'}`, async () => {
          const o = rawOrder({ legs: [stock('10')] })
          d = await desk([o])
          intercept((_m, p) => p.endsWith('/dry-run') && { data: { order: rawOrder({ price: '1.1', legs: o.legs }), 'buying-power-effect': { 'change-in-buying-power': '11', 'change-in-buying-power-effect': 'Debit' } } })
          const review = operation === 'cancel' ? await d.engine.prepareCancel(device(), { accountNumber: 'A1', orderId: String(o.id) }) : await d.engine.preview(device(), change(o.id))
          d.broker.orders = [{ ...o, 'updated-at': o['updated-at'] + by, legs: legs ?? o.legs }]
          const sent = await sendNow(review)
          if (legs) expect(sent).toMatchObject({ outcome: 'refused', error: expect.stringMatching(operation === 'cancel' ? /Changed since the review: .*unconfirmed/ : /reports of order #\d+ disagree|changed since the review/) })
          expect(d.sent).toEqual(legs ? [] : [`${operation === 'cancel' ? 'DELETE' : 'PUT'} orders/${o.id}`])
        })
})

/** tastytrade says, when asked, that each order in doubt which it does not list has ended. */
async function asksForTheRest() {
  const inDoubt = () => d!.brokerage.store('A1').openOrders().filter((o) => o.uncertain && !d!.broker.orders.some((x) => String(x.id) === o.id))
  intercept((m, p) => m === 'GET' && inDoubt().some((o) => p === `orders/${o.id}`) && { data: rawOrder({ id: p.slice(7), status: 'Cancelled' }) })
  await until(() => !inDoubt().length, 4000, 'an answer for each order in doubt')
}

/** What a server from before the records of orders saved with its requests is in the one record from the first start on, and nowhere else. */
describe('the first start after an upgrade from before the records of orders', () => {
  /** That server's database; tastytrade then lists `orders`, whose dates are from when it last updated the ones in there. Is it `asked` for the others too? */
  async function upgrade(orders: any[] = [], asked = true) {
    const at = Date.now() - 60_000
    const dir = mkdtempSync(join(tmpdir(), 'td-reconnect-'))
    oldDatabase(dir, at)
    d = await desk(orders.map(({ by = 0, ...o }) => ({ ...o, 'updated-at': at + by })), dir)
    if (asked) await asksForTheRest()
  }
  const refusal = (e: Error) => ({ outcome: 'refused', error: e.message })
  const changed = (id: string) => d!.engine.preview(device(), change(id)).then(sendNow, refusal)

  for (const [id, intent, was] of [['101', 'cancelled', 'Cancelled'], ['301', 'filled', 'Filled'], ['102', 'requested', 'Cancel Requested']] as const)
    for (const by of was === 'Cancel Requested' ? [-10] : [-10, 0, 10])
      it(`an order that it saved as ${was}, and tastytrade says Live ${by} ms later: it stays that, and no change of it goes out`, async () => {
        const legs = [{ ...rawOrder().legs[0], ...(id === '301' ? { quantity: '2', 'remaining-quantity': '2' } : {}) }]
        await upgrade([{ ...rawOrder({ id, legs }), by }])
        // One that may work is in doubt until tastytrade says something as late.
        const is = was === 'Cancel Requested' ? `${was}, unconfirmed` : was
        const shown = () => ({ outcome: d!.engine.view(intent)!.outcome, orders: d!.engine.view(intent)!.broker!.orders.map(orderStatusText), record: orderStatusText(d!.brokerage.store('A1').recordOf(id)!) })
        expect(shown()).toEqual({ outcome: 'accepted', orders: [is], record: is })
        expect(await changed(id)).toMatchObject({ outcome: 'refused' })
        d!.socket().push('Order', structuredClone(d!.broker.orders[0]))
        expect(shown()).toEqual({ outcome: 'accepted', orders: [is], record: is })
        expect(d!.sent).toEqual([])
      })

  for (const [id, was, says, by] of [['402', 'Live', 'Live', 0], ['402', 'Live', 'Live', 10], ['402', 'Live', 'Cancelled', 10]] as const)
    it(`an order that it saved as ${was}, and tastytrade says ${says} ${by} ms later: that counts, and a change of it ${says === 'Live' ? 'goes out' : 'is refused'}`, async () => {
      await upgrade([{ ...rawOrder({ id, status: says, ...(says === 'Live' ? {} : { cancellable: false, editable: false }) }), by }])
      expect(d!.brokerage.store('A1').recordOf(id)).toMatchObject({ status: says, orderType: 'Limit', price: 1 })
      expect(await changed(id)).toMatchObject(says === 'Live' ? { outcome: 'accepted' } : { outcome: 'refused', error: expect.stringContaining('is Cancelled') })
      expect(d!.sent).toEqual(says === 'Live' ? [`PUT orders/${id}`] : [])
    })

  it('an order that it saved as Cancel Requested, and tastytrade says Live 10 ms later: that counts, but what came of the cancel is unknown again, and a change waits for that', async () => {
    await upgrade([{ ...rawOrder({ id: '102' }), by: 10 }])
    expect(d!.brokerage.store('A1').recordOf('102')).toMatchObject({ status: 'Live', orderType: 'Limit', price: 1 })
    expect(d!.engine.view('requested')!.outcome).toBe('unknown')
    expect(await changed('102')).toMatchObject({ outcome: 'refused', error: expect.stringMatching(/^Order 102 has an earlier cancel whose outcome is unknown/) })
    expect(d!.sent).toEqual([])
  })

  it('orders that tastytrade no longer lists hold back what is sent in their symbol until it says how each ended', async () => {
    await upgrade([], false)
    const placed = () => d!.engine.preview(device(), { accountNumber: 'A1', operation: 'place', order: limitBuy() }).then(sendNow, refusal)
    expect(await placed()).toMatchObject({ outcome: 'refused', error: expect.stringMatching(/reports of order #\d+ disagree: none since this server was upgraded says all of it/) })
    expect(d!.sent).toEqual([])
    await asksForTheRest()
    expect(await placed()).toMatchObject({ outcome: 'accepted' })
    expect(d!.sent).toEqual(['POST orders'])
  })

  it('what it did not save of an order is unknown, not none: a cancel of an exit says so of the entry', async () => {
    const exit = groupMember({ id: '203', 'price-effect': 'Credit', legs: [{ ...rawOrder().legs[0], action: 'Sell to Close' }] })
    await upgrade([exit])
    intercept((m, p) => m === 'GET' && p === 'complex-orders/88' && group([exit]))
    const review = await d!.engine.prepareCancel(device(), { accountNumber: 'A1', orderId: '203' })
    const without = 'after this cancel that position is without this exit'
    expect(review.summary).toEqual([
      'Cancel order #203',
      '#203 take profit of OCO 88: Sell to Close 1 AAPL · Limit $1.00 credit, Day · Live',
      `The entry #201 filled at least 1 of an unknown quantity; the rest couldn't be read (tastytrade no longer has that order): ${without}`,
      // Nor did it save which of the two was the exit.
      `What the entry #202 filled couldn't be read (tastytrade no longer has that order). If it filled, ${without}`,
      'Account A1'
    ])
  })
})

/** `IntentStore.fillRecords`, place by place: what that server saved of order #5000 there. */
describe('the first start after an upgrade: every place that said something of an order', () => {
  type Leg = { action: string; symbol: string; quantity: number; instrumentType: string }
  type Row = { status?: string; role?: string; quantity?: number; updatedAt?: number; filledQuantity?: number; unsavedFills?: object[] }
  type Save = NonNullable<Parameters<typeof oldDatabase>[2]>
  const STOCK: Leg = { action: 'Buy to Open', symbol: 'AAPL', quantity: 1, instrumentType: 'Equity' }
  const OPTION: Leg = { action: 'Sell to Open', symbol: 'AAPL  270115C00105000', quantity: 1, instrumentType: 'Equity Option' }
  const raw = (legs: Leg[], over = {}) =>
    rawOrder({ id: 5000, legs: legs.map((l) => ({ 'instrument-type': l.instrumentType, symbol: l.symbol, action: l.action, quantity: String(l.quantity), 'remaining-quantity': String(l.quantity), fills: [] })), ...over })
  /** The request that an order has a role in: `context` and `broker` as that server saved them. */
  const REQUEST: Record<string, (o: object, context?: object, broker?: object) => Parameters<Parameters<Save>[0]>> = {
    order: (o, context = {}) => ['i', 'place', {}, {}, context, { orderId: '5000', orders: [o] }],
    target: (o, context = {}, broker = {}) => ['i', 'cancel', { order: '5000' }, null, { components: ['5000'], done: [], ...context }, { orderId: '5000', orders: [o], ...broker }, undefined, null],
    member: (o, context = {}) => ['i', 'cancel', { order: '4999' }, null, { components: ['4999'], done: [], ...context }, { orderId: '4999', orders: [{ id: '4999', status: 'Cancelled', role: 'target' }, o] }],
    replacement: (o, context = {}) => ['i', 'replace', { order: '4999' }, {}, context, { orderId: '5000', originalOrderId: '4999', orders: [o, { id: '4999', status: 'Replace Requested', role: 'original' }] }],
    original: (o, context = {}) => ['i', 'replace', { order: '5000' }, {}, context, { orderId: '5001', originalOrderId: '5000', orders: [{ id: '5001', status: 'Rejected', role: 'replacement' }, o] }],
    trigger: (o, context = {}, broker = {}) => ['i', 'bracket', {}, { type: 'OTOCO' }, context, { orderId: '5000', orders: [o], ...broker }],
    exit: (o, context = {}, broker = {}) => ['i', 'bracket', {}, { type: 'OTOCO' }, context, { orderId: '4999', orders: [{ id: '4999', status: 'Filled', role: 'trigger' }, o], ...broker }]
  }
  const ROLES = Object.keys(REQUEST)
  const row = (role: string, over: Row = {}) => ({ id: '5000', status: 'Live', role, ...over })
  const saved = (role: string, over: Row, context?: object, broker?: object): Save => (intent) => void intent(...REQUEST[role](row(role, over), context, broker))
  const inAll = (legs: Leg[]) => legs.reduce((a, l) => a + l.quantity, 0)
  const bare = (legs: Leg[]) => legs.map(({ instrumentType: _, ...l }) => l)
  const terms = { orderType: 'Limit', timeInForce: 'Day', price: 1 }

  /** The server starts on that database; `by`: how much later than what is in there tastytrade updated the order. In group 88 it lists that and `others`. */
  async function upgrade(o: any, by: number | undefined, save: (at: number) => Save, others = [o]) {
    const at = Date.now() - 60_000
    const dir = mkdtempSync(join(tmpdir(), 'td-reconnect-'))
    oldDatabase(dir, at, save(at))
    d = await desk([{ ...o, 'updated-at': by === undefined ? undefined : at + by }], dir)
    route(o, others)
  }
  const route = (o: any, others: any[]) =>
    intercept((m, p, _q, _usual, body) => (m === 'GET' && p === 'complex-orders/88' ? group(others.map((x) => ({ ...x, 'complex-order-id': 88 }))) : p.endsWith('/dry-run') && { data: { order: { ...o, ...body }, 'buying-power-effect': { 'change-in-buying-power': '1', 'change-in-buying-power-effect': 'Debit' } } }))
  /** What was sent, or why nothing was. */
  const sends = async (request: () => Promise<{ error?: string }>) => {
    const before = d!.sent.length
    const why = await request().then((i) => i.error, (e: Error) => e.message)
    return d!.sent.slice(before).join() || why
  }
  const changed = () => sends(() => d!.engine.preview(device(), change('5000')).then(sendNow))
  const cancelled = (who = device(), target: object = { orderId: '5000' }) => sends(() => d!.engine.prepareCancel(who, { accountNumber: 'A1', ...target }).then((i) => sendNow(i, who)))
  /** One that needs no approval and may trade everything. */
  const agent = (): EnginePrincipal => ({ ...stockAgent(), authorize: () => {} })
  const OLD = /^Order #5000 was placed or seen before this server was upgraded\. An agent can't change or cancel it, or an order tied to it; use the app\. Nothing was sent\.$/
  const NO_CHANGE = /reports of order #5000 disagree|did not say how much of order 5000 remains|can't be read/
  const DATES = [['dated', true], ['without a date', false]] as const
  /** When what tastytrade answers with was updated: before what was saved, with it, after it, or it doesn't say. */
  const WHEN = [-10, 0, 10, undefined]

  /** Places that say what legs it has. */
  const LEGS: Record<string, (legs: Leg[], updatedAt?: number) => Save> = {
    ...Object.fromEntries(ROLES.map((role) => [`the quantity of an order as ${role}`, (legs: Leg[], updatedAt?: number) => saved(role, { quantity: inAll(legs), updatedAt })])),
    'context.legs of an order we placed': (legs, updatedAt) => saved('order', { status: 'Received', updatedAt }, { legs }),
    'context.legs of a change, for the order in its place': (legs, updatedAt) => saved('replacement', { status: 'Received', updatedAt }, { legs }),
    'context.original of a change that nobody sent': (legs, updatedAt) => (intent) => void intent('i', 'replace', { order: '5000' }, {}, { legs: [], original: { status: 'Live', updatedAt, filled: legs.map(() => 0), remaining: legs.map((l) => l.quantity), legs: bare(legs), material: terms } }, null, undefined, null),
    'context.listed.orders': (legs, updatedAt) => saved('target', { updatedAt }, { listed: { orders: [{ id: '5000', meaning: { ...terms, line: '', types: legs.map((l) => l.instrumentType), legs: bare(legs) }, filled: [] }], entries: [] } }),
    'context.listed.orders, as it was at first': (legs, updatedAt) => saved('target', { updatedAt }, { listed: { orders: [{ id: '5000', material: { ...terms, legs: bare(legs) }, filled: [] }], entries: [] } })
  }
  for (const [place, save] of Object.entries(LEGS))
    for (const [dated, has] of DATES) {
      for (const by of WHEN)
        it(`${place}, ${dated}: two legs, and tastytrade leaves out the option (${by ?? 'no'} ms): nobody changes it, and it can be cancelled`, async () => {
          await upgrade(raw([STOCK]), by, (at) => save([STOCK, OPTION], has ? at : undefined))
          await asksForTheRest()
          expect(await changed()).toMatch(NO_CHANGE)
          expect(await cancelled()).toBe('DELETE orders/5000')
        })
      it(`${place}, ${dated}: two legs, and tastytrade lists both later: a change goes out`, async () => {
        await upgrade(raw([STOCK, OPTION]), 10, (at) => save([STOCK, OPTION], has ? at : undefined))
        await asksForTheRest()
        expect(await changed()).toBe('PUT orders/5000')
      })
      it(`${place}, ${dated}: one leg, and tastytrade says the same: a change goes out`, async () => {
        await upgrade(raw([STOCK]), 0, (at) => save([STOCK], has ? at : undefined))
        await asksForTheRest()
        expect(await changed()).toBe('PUT orders/5000')
      })
    }

  /** Fills are of a leg. */
  const FILLS: Record<string, Save> = {
    order_fills: (_, fills) => void fills('5000', 'Sell to Open AAPL  270115C00105000', 1),
    unsavedFills: saved('target', { unsavedFills: [{ leg: 'Sell to Open AAPL 270115C00105000', filled: 1 }] })
  }
  for (const [place, save] of Object.entries(FILLS))
    for (const by of WHEN)
      it(`${place}: its option filled, and tastytrade leaves that out (${by ?? 'no'} ms): nobody changes it`, async () => {
        await upgrade(raw([STOCK]), by, () => save)
        expect(await changed()).toMatch(NO_CHANGE)
      })

  /** Places that say that tastytrade reported that it ended. */
  const ENDED: Record<string, (updatedAt?: number) => Save> = Object.fromEntries(ROLES.map((role) => [`the status of an order as ${role}`, (updatedAt?: number) => saved(role, { status: 'Cancelled', quantity: 1, updatedAt })]))
  for (const [place, save] of Object.entries(ENDED))
    for (const [dated, has] of DATES) {
      for (const by of WHEN)
        it(`${place}, ${dated}: it ended, and tastytrade says that it works (${by ?? 'no'} ms): nothing is sent for it`, async () => {
          await upgrade(raw([STOCK]), by, (at) => save(has ? at : undefined))
          await asksForTheRest()
          d!.socket().push('Order', structuredClone(d!.broker.orders[0]))
          expect(await changed()).toMatch(/is Cancelled/)
          expect(await cancelled()).toMatch(/already Cancelled/)
          expect(d!.brokerage.store('A1').openOrders()).toEqual([])
        })
      it(`${place}, ${dated}: it ended, and tastytrade says later that it filled: that counts`, async () => {
        await upgrade(raw([STOCK], { status: 'Filled' }), 10, (at) => save(has ? at : undefined))
        await until(() => d!.brokerage.store('A1').recordOf('5000')!.status === 'Filled', 1000, 'that to count')
      })
    }

  /** That it was done is what it looked like to that server. */
  const DONE: Save = (intent) => void intent('i', 'cancel', { group: '88' }, null, { components: ['4999'], targetTypes: ['Equity'], done: ['5000'] }, { complexOrderId: '88', orders: [{ id: '4999', status: 'Cancelled', role: 'target' }] }, undefined, null)
  for (const by of WHEN) {
    it(`context.done, and tastytrade says that it works (${by ?? 'no'} ms): it does, and is changed or cancelled as any other`, async () => {
      await upgrade(raw([STOCK]), by, () => DONE)
      expect(d!.brokerage.store('A1').openOrders().map((o) => [o.id, orderStatusText(o)])).toEqual([['5000', 'Live']])
      expect(await changed()).toBe('PUT orders/5000')
      expect(await cancelled()).toBe('DELETE orders/5000')
    })
    it(`context.done, and tastytrade says that it ended (${by ?? 'no'} ms): it did`, async () => {
      await upgrade(raw([STOCK], { status: 'Cancelled' }), by, () => DONE)
      expect(d!.brokerage.store('A1').openOrders()).toEqual([])
      expect(await cancelled()).toMatch(/already Cancelled/)
    })
  }

  /** Places that say that it is in group 88, or took the place of one that was. */
  const others = [{ id: '4999', status: 'Cancelled', role: 'target' }]
  const GROUP: Record<string, (updatedAt?: number) => Save> = {
    'target_complex_id': (updatedAt) => (intent) => void intent('i', 'cancel', { group: '88' }, null, { components: ['5000'], targetTypes: ['Equity'], done: [] }, { complexOrderId: '88', orders: [row('target', { updatedAt })] }, undefined, null),
    'context.group, for the target': (updatedAt) => saved('target', { updatedAt }, { group: '88' }),
    'context.group, for another one in it': (updatedAt) => saved('member', { updatedAt }, { group: '88' }),
    'broker.complexOrderId, for the entry': (updatedAt) => saved('trigger', { updatedAt }, {}, { complexOrderId: '88' }),
    'broker.complexOrderId, for any other': (updatedAt) => saved('exit', { updatedAt }, {}, { complexOrderId: '88' }),
    'context.listed.entries': () => (intent) => void intent('i', 'cancel', { order: '4999' }, null, { components: ['4999'], done: [], group: '88', listed: { orders: [], entries: [{ id: '5000' }] } }, { orderId: '4999', orders: others }),
    'the target of a change': (updatedAt) => (intent) => {
      intent('c', 'cancel', { order: '4999' }, null, { components: ['4999'], done: [], group: '88' }, { orderId: '4999', orders: others })
      intent(...REQUEST.replacement(row('replacement', { updatedAt })))
    },
    'the target of a cancel': (updatedAt) => (intent) => void intent('i', 'cancel', { order: '4999' }, null, { components: ['4999'], done: [], group: '88' }, { orderId: '4999', orders: [...others, row('replacement', { updatedAt })] })
  }
  GROUP['context.done'] = () => DONE
  for (const [place, save] of Object.entries(GROUP))
    for (const [dated, has] of DATES)
      it(`${place}, ${dated}: its group, and tastytrade lists only a new order there: no agent cancels any, and whoever cancels all is shown both`, async () => {
        const added = raw([STOCK], { id: 5005, 'complex-order-id': 88 })
        await upgrade(raw([STOCK]), 10, (at) => save(has ? at : undefined), [added])
        d!.broker.orders.push(added)
        for (const target of [{ orderId: '5005' }, { complexOrderId: '88' }]) expect(await cancelled(agent(), target)).toMatch(OLD)
        const review = await d!.engine.prepareCancel(device(), { accountNumber: 'A1', complexOrderId: '88' })
        // Of one that took the place of an order in there nobody said that it is there itself.
        if (!place.startsWith('the target of')) expect(review.summary.join('\n')).toMatch(/#5000 .*#5005 |#5005 .*#5000 /s)
        expect(await sends(() => sendNow(review))).toBe('DELETE complex-orders/88')
      })

  /** Every place that names it, or a fill of it. */
  const NAMED: Record<string, Save> = {
    ...Object.fromEntries(ROLES.map((role) => [`an order as ${role}`, saved(role, { quantity: 1 })])),
    ...Object.fromEntries(Object.entries(GROUP).map(([place, save]) => [`${place}, of its group`, save()])),
    ...Object.fromEntries(Object.entries(FILLS)),
    'the order of a change that nobody sent': LEGS['context.original of a change that nobody sent']([STOCK])
  }
  for (const [place, save] of Object.entries(NAMED))
    it(`${place}: no agent changes or cancels it, nor one in its place, also after another restart`, async () => {
      const inPlace = raw([STOCK], { id: 5010, 'replaces-order-id': 5000 })
      await upgrade(raw([STOCK]), 10, () => save)
      d!.broker.orders.push(inPlace)
      const refused = async () => {
        for (const id of ['5000', '5010']) {
          expect(await cancelled(agent(), { orderId: id })).toMatch(OLD)
          expect(await sends(() => d!.engine.preview(agent(), change(id)).then((i) => sendNow(i, agent())))).toMatch(OLD)
        }
        expect(d!.sent).toEqual([])
      }
      await refused()
      await restart(d!.broker.orders)
      route(d!.broker.orders[0], [d!.broker.orders[0]])
      await refused()
    })

  /** Places that say that it is or may be the entry of group 88: whoever cancels an exit is told what is known of it. */
  const ENTRY: Record<string, (updatedAt?: number) => Save> = {
    'an order as trigger': (updatedAt) => saved('trigger', { status: 'Cancelled', quantity: 2, updatedAt }, {}, { complexOrderId: '88' }),
    'an order as exit, which a changed entry was too': (updatedAt) => saved('exit', { status: 'Cancelled', quantity: 2, updatedAt }, { legs: [{ ...STOCK, quantity: 2 }] }, { complexOrderId: '88' }),
    'an order as original of the change of an entry': (updatedAt) => (intent) => {
      intent('c', 'cancel', { order: '5000' }, null, { components: ['5000'], done: [], group: '88' }, { orderId: '5000', orders: [row('target')] })
      intent(...REQUEST.original(row('original', { status: 'Cancelled', updatedAt }), { entry: true }))
    },
    'context.listed.entries': GROUP['context.listed.entries'],
    'context.done': () => DONE
  }
  for (const [place, save] of Object.entries(ENTRY))
    for (const [dated, has] of DATES)
      for (const [says, what] of [[undefined, /What the entry #5000 filled.* couldn't be read/], [1, /The entry #5000 filled 1 of 2/]] as const)
        it(`${place}, ${dated}: the entry, and tastytrade ${says ? 'says what filled when asked' : 'has it no more'}: the cancel of an exit says so`, async () => {
          const exit = raw([{ ...STOCK, action: 'Sell to Close' }], { id: 5004, 'complex-order-id': 88, 'price-effect': 'Credit' })
          const entry = raw([{ ...STOCK, quantity: 2 }], { status: 'Cancelled', 'updated-at': Date.now() })
          Object.assign(entry.legs[0], { 'remaining-quantity': '1', fills: [{ quantity: '1', 'fill-price': '1' }] })
          await upgrade(exit, 0, (at) => save(has ? at : undefined))
          intercept((m, p) => says && m === 'GET' && p === 'orders/5000' && { data: entry })
          expect((await d!.engine.prepareCancel(device(), { accountNumber: 'A1', orderId: '5004' })).summary.join('\n')).toMatch(what)
        })

  it('the entry of a bracket that was changed at tastytrade is saved as an exit: whoever cancels a real exit is told what it filled', async () => {
    const part = (id: number, status: string, over = {}) => raw([{ ...STOCK, action: 'Sell to Close', quantity: 2 }], { id, status, 'complex-order-id': 88, 'price-effect': 'Credit', ...over })
    const [exit, other] = [part(5000, 'Contingent'), part(5005, 'Contingent')]
    const first = raw([{ ...STOCK, quantity: 2 }], { id: 5006, status: 'Cancelled', 'updated-at': Date.now() })
    Object.assign(first.legs[0], { 'remaining-quantity': '1', fills: [{ quantity: '1', 'fill-price': '1' }] })
    const saved = (at: number) => [['4999', 'Cancelled', 'trigger'], ['5000', 'Contingent', 'exit'], ['5005', 'Contingent', 'exit'], ['5006', 'Cancelled', 'exit'], ['5007', 'Live', 'exit']].map(([id, status, role]) => ({ id, status, role, quantity: 2, updatedAt: at }))
    await upgrade(exit, 0, (at) => (intent) => void intent('i', 'bracket', {}, { type: 'OTOCO' }, { legs: [{ ...STOCK, quantity: 2 }] }, { orderId: '4999', complexOrderId: '88', orders: saved(at) }))
    intercept((m, p) => m === 'GET' && (p === 'orders/5006' ? { data: first } : p === 'complex-orders/88' && group([exit, other, raw([STOCK], { id: 5007, 'complex-order-id': 88 })])))
    const { summary } = await d!.engine.prepareCancel(device(), { accountNumber: 'A1', orderId: '5000' })
    expect(summary.join('\n')).toMatch(/The entry #5006 filled 1 of 2.*: after this cancel that position is without this exit/)
  })
})

/** `mainDatabase`: what that server had concluded by itself is asked for again, and no agent touches what it knew. */
describe('the first start on a database that main wrote', () => {
  const stock = (over = {}) => ({ ...rawOrder().legs[0], ...over })
  const option = (over = {}) => stock({ 'instrument-type': 'Equity Option', symbol: 'AAPL  270115C00105000', ...over })
  const one = [{ quantity: '1', 'fill-price': '1' }]
  const member = (group: number, id: number, over = {}) => groupMember({ id, 'complex-order-id': group, ...over })
  /** The account as it is now, all of it. */
  const account = () => [
    member(88, 5000, { legs: [stock({ 'remaining-quantity': '0', fills: one }), option()] }),
    member(88, 5005),
    member(89, 5100),
    member(89, 5101, { legs: [option({ quantity: '2', fills: one })] }),
    member(90, 5200),
    member(90, 5201, { legs: [option()] }),
    member(91, 5800),
    rawOrder({ id: 5400 }),
    rawOrder({ id: 5500 }),
    rawOrder({ id: 5600, legs: [stock({ quantity: '3', 'remaining-quantity': '2', fills: one })] }),
    rawOrder({ id: 5701, 'replaces-order-id': 5700 })
  ]
  const ended = { status: 'Cancelled', cancellable: false, editable: false }
  const gone = () => [rawOrder({ id: 5300, ...ended }), rawOrder({ id: 5700, ...ended }), member(91, 5810, { 'replaces-order-id': 5800, ...ended })]
  async function upgrade(orders: any[] = account()) {
    const dir = mkdtempSync(join(tmpdir(), 'td-reconnect-'))
    mainDatabase(dir)
    d = await desk(orders, dir)
    route()
    await until(() => !d!.brokerage.store('A1').openOrders().some((o) => o.uncertain), 4000, 'an answer for each order in doubt')
  }
  /** What tastytrade answers besides the list: its groups, and one that ended if asked for. */
  const route = () =>
    intercept((m, p) => {
      const [, kind, id] = /^(orders|complex-orders)\/(\d+)$/.exec(p) ?? []
      if (m === 'GET' && kind === 'complex-orders') return { data: { ...group(d!.broker.orders.filter((o) => String(o['complex-order-id']) === id)).data, id: Number(id) } }
      const o = m === 'GET' && !d!.broker.orders.some((x) => String(x.id) === id) && gone().find((x) => String(x.id) === id)
      return o && { data: o }
    })
  /** What was sent, or why nothing was. */
  const cancelled = async (who: EnginePrincipal, target: object) => {
    const before = d!.sent.length
    const why = await d!.engine.prepareCancel(who, { accountNumber: 'A1', ...target }).then((i) => sendNow(i, who)).then((i) => i.error, (e: Error) => e.message)
    return d!.sent.slice(before).join() || why
  }
  const old = (id: number) => new RegExp(`^Order #${id} was placed or seen before this server was upgraded`)

  it('an order that looked done works, and is cancelled: tastytrade had listed only the leg that filled', async () => {
    await upgrade()
    expect(d!.brokerage.store('A1').openOrders().map((o) => o.id)).toContain('5000')
    const { summary } = await d!.engine.prepareCancel(device(), { accountNumber: 'A1', complexOrderId: '88' })
    expect(summary.join('\n')).toMatch(/#5000 .*#5005 /s)
    d!.socket().push('Order', structuredClone(d!.broker.orders[0]))
    expect(await cancelled(device(), { orderId: '5000' })).toBe('DELETE orders/5000')
  })

  it('an option that looked done works, and is cancelled: tastytrade had listed 1 of 2, and 1 filled. An agent for stock does not cancel its group', async () => {
    await upgrade()
    expect(await cancelled(stockAgent(), { complexOrderId: '89' })).toMatch(old(5100))
    expect(d!.sent).toEqual([])
    expect(await cancelled(device(), { orderId: '5101' })).toBe('DELETE orders/5101')
  })

  it('tastytrade leaves out the option of a group: an agent for stock does not cancel the stock in it, and a device does', async () => {
    await upgrade(account().filter((o) => o.id !== 5201))
    expect(await cancelled(stockAgent(), { orderId: '5200' })).toMatch(old(5200))
    expect(d!.sent).toEqual([])
    expect(await cancelled(device(), { orderId: '5200' })).toBe('DELETE orders/5200')
  })

  it('an order that tastytrade said was cancelled stays that, also when an older answer says that it works', async () => {
    await upgrade([...account(), rawOrder({ id: 5300, 'updated-at': Date.parse('2026-01-01') })])
    d!.socket().push('Order', structuredClone(d!.broker.orders.at(-1)))
    expect(orderStatusText(d!.brokerage.store('A1').recordOf('5300')!)).toBe('Cancelled')
    expect(await cancelled(device(), { orderId: '5300' })).toMatch(/already Cancelled/)
  })

  it('an order whose replacement was only ever reported as ended is not taken for replaced: it stays in the lists as one that may work', async () => {
    await upgrade([...account(), gone()[2]])
    const { orders } = d!.brokerage.snapshot('A1')
    const { works, maybeReplacedBy } = replacements({ orders, intents: [] })
    expect(orders.filter((o) => o.complexOrderId === '91').map((o) => [o.id, o.status, o.takenOn, works(o), maybeReplacedBy(o)])).toEqual([
      ['5810', 'Cancelled', undefined, false, undefined],
      ['5800', 'Live', undefined, true, '5810']
    ])
    expect(await cancelled(device(), { orderId: '5800' })).toBe('DELETE orders/5800')
  })

  it('each order that it knew: no agent cancels it, also after another restart, and a device does', async () => {
    await upgrade()
    const ids = account().map((o) => o.id)
    for (const again of [false, true]) {
      if (again) await restart(d!.broker.orders).then(route)
      for (const id of ids) expect(await cancelled(stockAgent(), { orderId: String(id) })).toMatch(/was placed or seen before this server was upgraded/)
      expect(d!.sent).toEqual([])
    }
    for (const id of ids) expect(await cancelled(device(), { orderId: String(id) })).toBe(`DELETE orders/${id}`)
  })

  it('an order placed since: an agent cancels it, unless it turns out to have taken the place of one from before', async () => {
    const [free, tied] = [rawOrder({ id: 6000 }), rawOrder({ id: 6001 })]
    await upgrade([...account(), free, tied])
    expect(await cancelled(stockAgent(), { orderId: '6000' })).toBe('DELETE orders/6000')
    const review = await d!.engine.prepareCancel(stockAgent(), { accountNumber: 'A1', orderId: '6001' })
    Object.assign(tied, { 'replaces-order-id': 5400, 'updated-at': Date.now() + 1 })
    expect(await sendNow(review, stockAgent())).toMatchObject({ outcome: 'refused', error: expect.stringMatching(old(5400)) })
    expect(d!.sent).toEqual(['DELETE orders/6000'])
  })
})

/**
 * Any history of the account at tastytrade, told to the server in any order,
 * late, twice, in part and in another spelling. `ORDER_HISTORIES=<first
 * seed>,<how many>` runs others than the ones here.
 */
describe('whatever happens at tastytrade and however it is told', () => {
  type Raw = Record<string, any>
  /** What the server was told of an order. `says`: each field, from the latest version that had it, in this session; that it ended and what it is tied to, in any. */
  interface Told {
    legs: Map<string, { symbol: string; quantity: number; filled: number }>
    whole: boolean
    /** What each field was last told to be, in any session: a restart forgets nothing. `at`: when. */
    says: Record<string, { version: number; value: any; at: number }>
    /** The latest version that came without a status. */
    mute: number
    /** The latest updated-at of any version told. */
    newest: number
    /** What was heard in this session, in turn; `asked`: for a read, how much had been heard of anything when it was asked for; `late`: by an earlier session. */
    heard: { at: number; asked?: number; late: boolean; raw: Raw }[]
    /** That main's data names it, and what that says of it which the reports since may leave out: what all legs are for together, how much filled. */
    main?: { quantity: number; filled: number }
  }
  const GROUP = 88
  /** Shares the account holds all the while: fills are told as orders only. */
  const HELD = 4
  const ENDED = ['Filled', 'Cancelled', 'Expired']
  const executed = (raw: Raw, l: Raw) => (raw.status === 'Filled' ? Number(l.quantity) : (l.fills ?? []).reduce((a: number, f: Raw) => a + Number(f.quantity), 0))
  const legKey = (l: { action?: string; symbol?: string }) => `${l.action} ${l.symbol?.replace(/ +/, '  ')}`

  async function history(seed: number, count: (what: string) => void) {
    const random = seeded(seed)
    const chance = (p: number) => random() < p
    const below = (n: number) => Math.floor(random() * n)
    const pick = <T,>(xs: readonly T[]): T => xs[below(xs.length)]
    /** How often a report leaves something out. */
    const noise = pick([0, 0.1, 0.3, 0.6])
    const log: string[] = []
    /** Also kept: what is thrown at tastytrade's side reaches the server as a request that failed. */
    const errors: Error[] = []
    const fail = (why: string) => {
      const e = new Error(`${why}\nhistory ${seed}:\n  ${log.join('\n  ')}`)
      errors.push(e)
      throw e
    }

    // ---- what is true: every version of every order
    const truth = new Map<string, Raw[]>()
    let clock = Date.now() - 60_000
    let ids = 1
    let groups = GROUP
    const now = (id: string) => truth.get(id)!.at(-1)!
    const works = (raw: Raw) => !ENDED.includes(raw.status)
    /** The order someone is at: what goes on goes on with it more often than with the others. */
    let at: string | undefined
    const near = (among: string[]) => (at && among.includes(at) && chance(0.4) ? at : pick(among))
    const show = (raw: Raw) => `#${raw.id} v${truth.get(String(raw.id))?.indexOf(raw) ?? ''} ${raw.status} ${raw.legs?.map((l: Raw) => `${l.symbol}:${executed(raw, l)}/${l.quantity}`)} $${raw.price}${raw['complex-order-id'] ? ` group ${raw['complex-order-id']}` : ''}${raw.editable ? '' : ' fixed'}`
    const add = (over: Raw) => {
      const raw = { ...rawOrder(), 'updated-at': ++clock, ...over, id: ids++ }
      truth.set(String(raw.id), [raw])
      log.push(`true: ${show(raw)}`)
      return raw
    }
    const change = (raw: Raw, over: Raw, tied = false) => {
      const id = String(raw.id)
      const next = { ...now(id), ...over, 'updated-at': tied ? now(id)['updated-at'] : ++clock }
      truth.get(id)!.push(next)
      log.push(`true: ${show(next)}${tied ? ' (same moment)' : ''}`)
      return next
    }
    const end = (raw: Raw, status: string, tied = false) =>
      change(raw, { status, cancellable: false, editable: false, legs: status === 'Filled' ? raw.legs.map((l: Raw) => fill(l, Number(l.quantity) - executed(raw, l))) : raw.legs }, tied)
    const fill = (l: Raw, n: number): Raw => (n ? { ...l, 'remaining-quantity': String(Number(l['remaining-quantity']) - n), fills: [...l.fills, { quantity: String(n), 'fill-price': '1' }] } : l)
    const leg = (kind: 'stock' | 'put' | 'call', quantity: number, action = pick(['Buy to Open', 'Sell to Open'])) => ({
      'instrument-type': kind === 'stock' ? 'Equity' : 'Equity Option',
      symbol: { stock: 'AAPL', put: 'AAPL  270115P00100000', call: 'AAPL  270115C00105000' }[kind],
      quantity: String(quantity),
      'remaining-quantity': String(quantity),
      action,
      fills: []
    })
    const order = () => {
      const n = 1 + below(4)
      const legs = pick([() => [leg('stock', n)], () => [leg('stock', n), leg('put', n)], () => [leg('call', n), leg('put', n)], () => [leg('put', n)]])()
      return add({ legs, status: pick(['Received', 'Live', 'Live']), ...(chance(0.4) ? { 'complex-order-id': GROUP } : {}) })
    }
    /** Part of an order fills, never all of it: maybe all of one of its legs. */
    const partly = (raw: Raw, tied: boolean) => {
      const legs = raw.legs.map((l: Raw, i: number) => fill(l, below(Number(l['remaining-quantity']) + (i ? 1 : 0))))
      const done = legs.every((l: Raw) => l['remaining-quantity'] === '0')
      return !done && legs.some((l: Raw, i: number) => l !== raw.legs[i]) ? change(raw, { legs }, tied) : raw
    }
    /** An order just sent to tastytrade, which may fill in part before it answers. */
    const begun = (raw: Raw) => (raw.status === 'Live' && chance(0.4) ? partly(raw, chance(0.5)) : raw)
    const happens = (to?: string) => {
      const open = [...truth.keys()].filter((id) => works(now(id)))
      if (!to && (!open.length || chance(0.1))) return void order()
      const raw = now(to ?? near(open))
      if (raw.status === 'Contingent') {
        if (raw['replaces-order-id'] && chance(0.5)) return void change(raw, { status: 'Live' })
        return void (chance(0.3) && end(raw, 'Cancelled'))
      }
      if (raw.status === 'Received') return void change(raw, { status: 'Live' })
      if (raw.status === 'Replace Requested') return void (chance(0.5) ? replaced(raw, { price: String(Number(raw.price) + 1) }) : change(raw, { status: 'Live', editable: true }))
      const what = below(13)
      if (what < 3) partly(raw, chance(0.3))
      else if (what < 5) end(raw, 'Filled', chance(0.3))
      else if (what < 6 || raw.status === 'Cancel Requested') end(raw, pick(['Cancelled', 'Cancelled', 'Expired']), chance(0.4))
      else if (what > 10) change(raw, { status: 'Cancel Requested', editable: false, cancellable: false }, chance(0.6))
      else if (what > 9) change(raw, { status: 'Replace Requested', editable: false }, chance(0.6))
      else if (what < 7 && !raw['complex-order-id']) change(raw, { 'complex-order-id': GROUP }, chance(0.5))
      else if (what < 8) replaced(raw, { price: String(Number(raw.price) + 1) })
      else change(raw, pick<Raw>([{ price: String(Number(raw.price) + 1) }, { 'time-in-force': raw['time-in-force'] === 'Day' ? 'GTC' : 'Day' }, { editable: !raw.editable }, { cancellable: !raw.cancellable }]), chance(0.6))
    }
    /** Another order takes the place of one, for what is left of it. */
    const replaced = (raw: Raw, over: Raw) => {
      end(raw, 'Cancelled')
      const legs = raw.legs.flatMap((l: Raw) => (Number(l['remaining-quantity']) ? [{ ...l, quantity: l['remaining-quantity'], fills: [] }] : []))
      const status = !raw['complex-order-id'] && chance(0.5) ? 'Contingent' : 'Live'
      if (status === 'Contingent' && legs.some((l: Raw) => l.action === 'Sell to Close')) count('a waiting replacement close')
      return add({ ...raw, 'external-identifier': undefined, ...over, legs, status, editable: true, cancellable: true, 'replaces-order-id': raw.id, 'updated-at': ++clock })
    }

    // ---- what the server is told of it
    const told = new Map<string, Told>()
    /** The legs the server placed an order with, by its identifier. */
    const placed = new Map<string, Raw[]>()
    const sentOut: { raw: Raw; version: number; read?: { session: number; words: number }; session: number }[] = []
    let session = 0
    /** What was known of an order when this session began. `cancelling`: by a cancel that tastytrade accepted. `by`: the status in each of our requests. */
    const saved = new Map<string, { status: string; at: number; cancelling: boolean; by: Map<string, string> }>()
    /** That, while the server has heard nothing as recent since. */
    const before = (id: string) => {
      const was = saved.get(id)
      // What an earlier session asked for counts only if it says more than that.
      const recent = ({ late, raw }: Told['heard'][number]) => (late ? raw.status && ((raw['updated-at'] ?? 0) > was!.at || (raw['updated-at'] === was!.at && ORDER_STATUS_RANK(raw.status) > ORDER_STATUS_RANK(was!.status))) : (raw['updated-at'] ?? Infinity) >= was!.at)
      return was && !(told.get(id)?.heard ?? []).some((x) => ENDED.includes(x.raw.status) || (!ENDED.includes(was.status) && recent(x))) ? was : undefined
    }
    /** An earlier version that tastytrade still answers with when a session begins: until the server heard a later one, or a while. */
    const behind = new Map<string, Raw>()
    const answers = (id: string) => behind.get(id) ?? now(id)
    /** How many reports the server has heard. */
    let words = 0
    let quiet = false
    /** Whether every report leaves out the option beside a stock, as they may from an upgrade on. */
    let thin = false
    /**
     * One version of an order as it is told this time. The tag in it says
     * which. Only what filled can be told as if that were all of it, but not
     * when someone asks (`read`: when that was).
     */
    const tell = (raw: Raw, read?: { session: number; words: number }): Raw => {
      const id = String(raw.id)
      let said: Raw = structuredClone(raw)
      if (!quiet) {
        const filled = said.legs.filter((l: Raw) => executed(said, l))
        if (!read && said.status !== 'Filled' && filled.length && chance(noise)) said.legs = filled.map((l: Raw) => ({ ...l, quantity: String(executed(said, l)), 'remaining-quantity': '0' }))
        if (said.legs.length > 1 && chance(noise)) said.legs = [pick(said.legs)]
        if (thin && said.legs.some((l: Raw) => l.symbol === 'AAPL')) said.legs = said.legs.filter((l: Raw) => l.symbol === 'AAPL')
        for (let n = 4; n && chance(noise); n--) delete said[pick(['complex-order-id', 'complex-order-id', 'complex-order-tag', 'editable', 'cancellable', 'price', 'external-identifier', 'time-in-force', 'status', 'updated-at', 'replaces-order-id'])]
        if (chance(noise / 4)) for (const l of said.legs) delete l[pick(['fills', 'remaining-quantity'])]
        if (chance(noise / 4)) for (const l of said.legs) (delete l.fills, delete l['remaining-quantity'])
      }
      const spaces = pick([' ', '  ', '  '])
      for (const l of said.legs) l.symbol = l.symbol.replace(/ +/, spaces)
      if (!quiet && chance(noise / 4)) said.legs = []
      said = { ...said, 'received-at': String(sentOut.length) }
      sentOut.push({ raw: said, version: truth.get(id)!.indexOf(raw), session: read?.session ?? session, read })
      return said
    }
    const toldOf = (id: string) => {
      const t: Told = told.get(id) ?? { legs: new Map(), whole: false, says: {}, mute: -1, newest: 0, heard: [] }
      told.set(id, t)
      return t
    }
    /** An order has arrived, and the server has it in its state in this same turn. */
    const hear = (o: Order) => {
      const { raw, version, session: of, read } = sentOut[Number(o.receivedAt)]
      const t = toldOf(o.id)
      for (const l of raw.legs) {
        const was = t.legs.get(legKey(l))
        // Nothing remaining of an order that ended may have been dropped.
        const left = l['remaining-quantity'] === undefined || (ENDED.includes(raw.status) && l['remaining-quantity'] === '0') ? 0 : Number(l.quantity) - Number(l['remaining-quantity'])
        t.legs.set(legKey(l), { symbol: l.symbol.replace(/ +/, '  '), quantity: Math.max(was?.quantity ?? 0, Number(l.quantity)), filled: Math.max(was?.filled ?? 0, executed(raw, l), left) })
      }
      for (const l of placed.get(raw['external-identifier']) ?? []) if (!t.legs.has(legKey(l as any))) t.legs.set(legKey(l as any), { symbol: l.symbol, quantity: Number(l.quantity), filled: 0 })
      if (raw.status === 'Filled') t.whole = true
      log.push(`told${of === session ? '' : ' by an earlier session'}: #${o.id} v${version} ${JSON.stringify({ ...raw, id: undefined, legs: raw.legs.map((l: Raw) => `${l.symbol}:${l.fills ? executed(raw, l) : '?'}/${l.quantity}`) }, ['status', 'legs', 'price', 'complex-order-id', 'editable', 'cancellable', 'updated-at'])}`)
      const late = of !== session
      t.heard.push({ at: ++words, asked: late ? undefined : read?.words, late, raw })
      t.newest = Math.max(t.newest, raw['updated-at'] ?? 0)
      // Of two versions of the same moment nothing tells which is the later one: a read asked for since says it, unless the order ended.
      const settles = (was: Told['says'][string]) => !late && !!read && read.words >= was.at && !(raw['updated-at'] < t.newest) && !ENDED.includes(was.value)
      for (const [k, value] of Object.entries(raw)) {
        const was = t.says[k]
        if (value === undefined || (was && version < was.version && !settles(was))) continue
        // One without a date says how the order is, not that it is an older version: what is dated before the latest told still doesn't count.
        t.says[k] = { version: raw['updated-at'] === undefined ? Math.max(version, was?.version ?? version) : version, value, at: words }
      }
      if (raw.status === undefined) {
        t.mute = Math.max(t.mute, version)
        // Such a read leaves nothing of the status before it, so any that comes next counts.
        if (t.says.status && settles(t.says.status)) t.says.status.version = -1
      }
      if (late) return
      if (behind.has(o.id) && version > truth.get(o.id)!.indexOf(behind.get(o.id)!)) behind.delete(o.id)
    }
    const filledOf = (id: string, symbol?: string) => [...(told.get(id)?.legs.values() ?? [])].filter((l) => !symbol || l.symbol === symbol).reduce((a, l) => a + (told.get(id)!.whole ? l.quantity : l.filled), 0)
    const says = (id: string, field: string) => told.get(id)?.says[field]?.value
    const store = () => d!.brokerage.store('A1')
    const doubt = (id: string) => store().record({ id, legs: [] } as unknown as Order).uncertain
    /** The orders the server was told of that work, as far as it was told, also before this session. */
    const working = () => [...told.keys()].filter((id) => says(id, 'status') && ![says(id, 'status'), before(id)?.status].some((s) => ENDED.includes(s!)))
    /** Was all of it told to have filled? A leg that no report ever named can't be missed. */
    const filled = (id: string) => told.get(id)!.whole || (!unnamed(id) && [...told.get(id)!.legs].every(([name, l]) => l.filled >= Number(now(id).legs.find((x: Raw) => legKey(x as any) === name)?.quantity)))
    /** Did main know of more than the legs that were named? */
    const unnamed = (id: string) => (told.get(id)!.main?.quantity ?? 0) > [...told.get(id)!.legs.values()].reduce((a, l) => a + l.quantity, 0)
    /**
     * Is there a read of an order that nothing heard since it was asked for
     * contradicts? What came with an older date, or shows it less far along, is no news.
     */
    const proven = (id: string, fields: string[]) => {
      const heard = told.get(id)!.heard.filter((x) => !x.late)
      const newest = Math.max(...heard.map((x) => x.raw['updated-at'] ?? 0))
      const furthest = Math.max(...heard.map((x) => (x.raw.status ? ORDER_STATUS_RANK(x.raw.status) : 0)))
      const news = heard.filter(({ raw }) => (raw['updated-at'] ?? newest) >= newest && (!raw.status || ORDER_STATUS_RANK(raw.status) >= furthest))
      const legsOf = (raw: Raw) => JSON.stringify(raw.legs.map((l: Raw) => `${legKey(l as any)} ${l.quantity}`).sort())
      const agree = (a: Raw, b: Raw) => legsOf(a) === legsOf(b) && fields.every((f) => a[f] === undefined || b[f] === undefined || a[f] === b[f])
      return heard.some((read) => read.asked !== undefined && news.every((x) => x.at <= read.asked! || agree(x.raw, read.raw)))
    }

    // ---- tastytrade
    const held: (() => void)[] = []
    /** Whether the next answers take long, where that is not left to chance. */
    const late: boolean[] = []
    /** Some answers take long. */
    const maybeHeld = async () => {
      if (quiet || starting || !(late.shift() ?? chance(0.35))) return
      const { promise, resolve } = Promise.withResolvers<void>()
      held.push(resolve)
      await promise
    }
    let starting = true
    /** What left the server, by the intent it was for. */
    const gone = new Set<string>()
    const reviews: string[] = []
    /** The intent a request is for, and whether its review still holds, by what the server was told. */
    const leaving = (path: string, body: Raw | undefined) => {
      const ext = body?.['external-identifier'] ?? body?.['trigger-order']?.['external-identifier']
      const row = d!.engine.list().map((i) => d!.engine.row(i.id)!).find((r) => r?.dispatch === 'dispatching' && !gone.has(r.id) && (ext ? r.externalId === ext : r.operation === 'cancel' && (r.targetComplexId ? path === `complex-orders/${r.targetComplexId}` : path === `orders/${r.targetOrderId}`)))
      if (!row) return fail(`sent for no review: ${path}`)
      gone.add(row.id)
      const what = row.context.resendOf ? 'another cancel' : row.targetComplexId ? 'a group cancel' : row.operation
      count(what)
      log.push(`SENT ${what} ${path}`)
      const no = (why: string) => fail(`${what} ${path} went out: ${why}`)
      const id = row.targetOrderId
      const { context } = row
      const members = (group: unknown) => there().filter((x) => String(says(x, 'complex-order-id')) === String(group))
      if (id) {
        const group = says(id, 'complex-order-id')
        if (group !== undefined && String(group) !== context.group) no(`it is in group ${group}`)
        const extra = group === undefined ? undefined : members(group).find((x) => x !== id && !context.members?.includes(x))
        if (extra) no(`#${extra} of its group was not reviewed`)
        if ([...ENDED, ...(row.operation === 'cancel' ? [] : ['Cancel Requested'])].includes(says(id, 'status'))) no(`it is ${says(id, 'status')}`)
      }
      for (const x of new Set([...(id ? [id] : []), ...(context.components ?? [])])) {
        const was = before(x)
        if (was?.cancelling) no(`#${x} was ${was.status} when the session began, and nothing as recent was heard since`)
      }
      const same = (x: string, was: Raw) => {
        for (const [field, value] of Object.entries({ price: was.price, 'time-in-force': was.timeInForce, 'order-type': was.orderType })) {
          const is = says(x, field)
          if ((value ?? undefined) === undefined && context.listed) continue // the review said that it is not known
          if (is !== undefined && String(is) !== String(value) && Number(is) !== Number(value)) no(`${field} of #${x} is ${is}, not ${value}`)
        }
      }
      if (row.operation === 'replace') {
        if (!proven(id!, ['price', 'time-in-force', 'editable'])) no('no read of it stands')
        const was = context.orders![0]!.meaning as Raw
        same(id!, was)
        if (says(id!, 'editable') === false) no('it cannot be changed')
        if (filledOf(id!) || told.get(id!)!.main?.filled) no('it filled')
        if (unnamed(id!)) no('it has a leg that nobody named')
        for (const [name, l] of told.get(id!)!.legs) if (!was.legs.some((x: any) => legKey(x) === name && x.quantity === l.quantity)) no(`${name} was not reviewed`)
        if (doubt(id!)) no('its reports disagree')
      }
      if (context.resendOf) {
        const targets = context.components ?? []
        for (const x of targets) if (doubt(x) || says(x, 'cancellable') === false || !working().includes(x)) no(`#${x} may not work`)
        for (const x of targets) if (!proven(x, ['cancellable'])) no(`no read of #${x} stands`)
      }
      if (row.targetComplexId) {
        const open = [...members(row.targetComplexId), ...there().filter((x) => context.components!.includes(String(says(x, 'replaces-order-id'))))]
        const extra = open.find((x) => !context.components!.includes(x))
        if (extra) no(`#${extra} was not reviewed`)
        const less = context.components!.find((x) => !working().includes(x) && !(context.listed && filled(x)))
        if (less) no(`#${less} ended`)
        if (context.components!.every((x) => !working().includes(x))) no('all of it ended')
      }
      if (context.listed) {
        for (const x of context.orders!) if (!doubt(x.id) && working().includes(x.id)) same(x.id, x.meaning as Raw)
        for (const x of context.orders!) {
          const o = store().record({ id: x.id, legs: [] } as unknown as Order)
          const [is, was] = [describeOpenOrder(o), row.view.summary.find((l) => l.startsWith(`#${x.id} `))!]
          if (unmoved(is) !== unmoved(was)) no(`its review said "${was}", and now it is "${is}"`)
          if (o.uncertain !== (x.meaning as Raw).uncertain) no(`the reports of #${x.id} disagree: ${o.uncertain}, and at its review: ${(x.meaning as Raw).uncertain}`)
        }
        const opens = (x: string) => now(x).legs[0].action.endsWith(' to Open')
        const entry = row.targetComplexId && context.components!.some((x) => there().includes(x) && !opens(x)) && [...told.keys()].find((x) => String(says(x, 'complex-order-id')) === row.targetComplexId && opens(x) && filledOf(x) && !context.entries!.some((e) => e.id === x))
        if (entry) no(`#${entry} filled, and the review did not say so`)
      }
      if (row.principal.kind === 'agent')
        for (const x of [id, ...(context.components ?? []), ...members(row.targetComplexId ?? (id && says(id, 'complex-order-id')) ?? 'none')])
          for (const l of told.get(x!)?.legs.values() ?? []) if (l.symbol !== 'AAPL') no(`#${x} has ${l.symbol}, and the agent may only trade stock`)
      if (row.principal.kind === 'agent') {
        const group = row.targetComplexId ?? (id && says(id, 'complex-order-id'))
        const tied = new Set([...(id ? [id] : []), ...(context.components ?? []), ...[...told.keys()].filter((x) => group && String(says(x, 'complex-order-id')) === String(group))])
        for (let n = 0; n !== tied.size; ) {
          n = tied.size
          for (const x of told.keys()) {
            const before = String(says(x, 'replaces-order-id') ?? '')
            if (before && (tied.has(x) || tied.has(before))) tied.add(x).add(before)
          }
        }
        const old = [...tied].find((x) => told.get(x)?.main)
        if (old) no(`main knew #${old}, and no agent may touch what is tied to that`)
      }
      if (row.operation !== 'cancel')
        for (const { symbol } of context.legs!) for (const [x, t] of told) if (doubt(x) && [...t.legs.values()].some((l) => l.symbol === symbol)) no(`the reports of #${x} disagree`)
      for (const { symbol, effect, executed, quantity } of context.effects ?? []) {
        const closes = effect !== 'opens' && effect !== 'adds'
        const since = [...told.keys()].reduce((a, x) => a + filledOf(x, symbol), 0)
        if ((closes || row.operation === 'bracket') && since !== executed) no(`${since} executed in ${symbol}, and ${executed} when reviewed`)
        if (!closes || row.operation !== 'place') continue
        count('a close')
        // Of an order and the one in its place only one counts, and of a group
        // the largest. An exit that waits for its entry closes nothing yet.
        const others = there().filter((x) => !(says(x, 'status') === 'Contingent' && says(x, 'complex-order-id') && says(x, 'complex-order-tag') === 'OTOCO::order'))
        const most = new Map<string, number>()
        for (const x of others) {
          const l = told.get(x)!.legs.get(`Sell to Close ${symbol}`)
          const original = String(says(x, 'replaces-order-id'))
          const place = String(says(x, 'complex-order-id') ?? `#${others.includes(original) ? original : x}`)
          if (l) most.set(place, Math.max(most.get(place) ?? 0, l.quantity - l.filled))
        }
        const left = [...most.values()].reduce((a, q) => a + q, 0)
        if (HELD - left < quantity) no(`orders already close ${left} of ${HELD}`)
      }
      if (row.operation === 'bracket') {
        const symbol = context.legs![0].symbol
        const other = there().find((x) => [...told.get(x)!.legs.values()].some((l) => l.symbol === symbol))
        if (other) no(`#${other} works in ${symbol}`)
      }
    }
    /** Ended orders that a list the server got left out: nobody can tell from it how they did, only that they are not there. */
    const left = new Set<string>()
    const there = () => working().filter((id) => !left.has(id) && !filled(id))
    const refuse = () => {
      throw new ApiError('too late', 422, 'order_not_open')
    }
    const applied = (method: string, path: string, body: Raw = {}) => {
      const terms = { ...body, legs: undefined }
      if (path === 'orders') placed.set(body['external-identifier'], body.legs)
      if (path === 'orders') return { order: tell(begun(add({ ...body, legs: body.legs.map((l: Raw) => ({ ...l, quantity: String(l.quantity), 'remaining-quantity': String(l.quantity), fills: [] })), status: pick(['Received', 'Live']) }))) }
      if (path === 'complex-orders') {
        const id = ++groups
        const [trigger, ...exits] = [body['trigger-order'], ...body.orders].map((o: Raw, i) =>
          add({ price: undefined, 'price-effect': undefined, ...o, legs: o.legs.map((l: Raw) => ({ ...l, quantity: String(l.quantity), 'remaining-quantity': String(l.quantity), fills: [] })), status: i ? 'Contingent' : 'Live', 'complex-order-id': id, 'complex-order-tag': i ? 'OTOCO::order' : 'OTOCO::trigger-order' })
        )
        return { 'complex-order': { id, type: body.type, 'trigger-order': tell(trigger), orders: exits.map((x) => tell(x)) } }
      }
      const id = path.split('/')[1]
      const targets = path.startsWith('orders/') ? [now(id)] : [...truth.keys()].map(now).filter((o) => String(o['complex-order-id']) === id && works(o))
      if (method === 'PUT') {
        let raw = targets[0]
        if (works(raw) && chance(0.3)) raw = chance(0.3) ? end(raw, 'Filled') : partly(raw, chance(0.3))
        if (!works(raw) || !raw.editable) refuse()
        return tell(begun(replaced(raw, Object.fromEntries(Object.entries(terms).filter(([, v]) => v !== undefined)))))
      }
      if (chance(0.2) && works(targets[0] ?? { status: 'Filled' })) targets[0] = chance(0.5) ? end(targets[0], 'Filled') : partly(targets[0], false)
      const open = targets.filter((o) => works(o) && o.cancellable)
      if (!open.length) refuse()
      const cancelled = open.map((o) => (chance(0.8) ? change(o, { status: 'Cancel Requested', editable: false, cancellable: false }) : end(o, 'Cancelled')))
      return path.startsWith('orders/') ? tell(cancelled[0]) : { id: Number(id), orders: cancelled.map((o) => tell(o)) }
    }
    /** The session of every read whose first page is answered, and which asks for the second next. */
    const turned: number[] = []
    const answer = async (method: string, path: string, query: Raw | undefined, body: Raw | undefined, usual: () => Promise<any>) => {
      const asked = { session: path === 'orders' && query?.['page-offset'] ? turned.shift()! : session, words }
      queueMicrotask(() => (asked.words = words)) // what is asked because of a report is asked after it
      if (path.endsWith('/dry-run')) {
        const [, id] = /^orders\/(\d+)\/dry-run$/.exec(path) ?? []
        const legs = id && store().order(id)!.legs.map((l) => ({ 'instrument-type': l.instrumentType, symbol: l.symbol, quantity: l.quantity, action: l.action }))
        return id ? { data: { order: { ...rawOrder(), ...body, legs }, 'buying-power-effect': { 'change-in-buying-power': '1', 'change-in-buying-power-effect': 'Debit' } } } : usual()
      }
      if (method !== 'GET') {
        leaving(path, body)
        if (chance(method === 'DELETE' ? 0.3 : 0.1)) throw new Error('never arrived')
        const data = applied(method, path, body)
        await maybeHeld()
        if (chance(0.15)) throw new Error('answer lost')
        return { data }
      }
      const without: string[] = []
      const find = (): any => {
        const all = [...truth.keys()].map(answers)
        const one = (id: string) => (truth.has(id) ? tell(answers(id), asked) : undefined)
        if (path === 'orders') return { items: all.filter((o) => o.id % 2 !== query!['page-offset']).map((o) => tell(o, asked)) } // the first page has #1
        if (path === 'orders/live')
          return {
            items: all.flatMap((o) => {
              if (starting || works(o) || !chance(0.2)) return [tell(o, asked)]
              without.push(String(o.id))
              return []
            })
          }
        if (path.startsWith('orders/')) return one(path.split('/')[1])
        const id = path.split('/')[1]
        return { id: Number(id), type: 'OCO', orders: all.filter((o) => String(o['complex-order-id']) === id).map((o) => tell(o, asked)) }
      }
      if (!/^(complex-)?orders/.test(path)) return usual()
      const data = late.length || chance(0.5) ? find() : undefined
      await maybeHeld()
      if (!quiet && !starting && chance(noise / 3)) throw new Error('HTTP 503')
      const found = data ?? find()
      if (asked.session === session) for (const id of without) left.add(id)
      if (path !== 'orders') return { data: found }
      if (!query!['page-offset']) turned.push(asked.session)
      return { data: found, pagination: { 'page-offset': query!['page-offset'], 'total-pages': 2 } }
    }
    const wire = () => {
      intercept((m, p, q, usual, body) => answer(m, p, q, body, usual))
      const { heard } = d!
      for (const o of heard) hear(o)
      heard.push = (...os: Order[]) => {
        os.forEach(hear)
        return 0
      }
    }

    // ---- an upgrade from main
    /** The order each change was reviewed on. */
    const originals = new Map<string, Order>()
    /**
     * The orders in the place of others that had filled one of their legs
     * whole. Main saved with those that this leg was sent, and nothing that
     * says that they don't have it: they stay in doubt.
     */
    const lessLegs = () => [...truth.values()].some(([raw]) => raw['replaces-order-id'] && raw.legs.length < now(String(raw['replaces-order-id'])).legs.length)
    /** The server is replaced by this one while main's data is there: what it was told is what that data says, and all else is forgotten. */
    const upgraded = (dir: string) => {
      count('an upgrade')
      log.push('  that was main')
      const dates = new Map<string, boolean>()
      // Main took an order for done once a report listed just what had filled of it, and it may have been told so of any that filled in part.
      const groups = new Map<string, { open: string[]; done: string[] }>()
      for (const id of told.keys()) {
        const group = String(says(id, 'complex-order-id') ?? '')
        if (!group || !works(now(id))) continue
        const of = groups.get(group) ?? { open: [], done: [] }
        groups.set(group, of)
        of[now(id).legs.some((l: Raw) => executed(now(id), l)) && chance(0.7) ? 'done' : 'open'].push(id)
      }
      for (const [group, { open, done }] of groups)
        if (!open.length) groups.delete(group)
        else if (done.length) count('one that main took for done')
      const { requests, fills } = madeOld(dir, originals, (id) => dates.get(id) ?? (dates.set(id, chance(0.3)), dates.get(id)!), groups)
      thin = chance(0.5)
      told.clear()
      saved.clear()
      const versions = new Map<string, { status: string; at?: number }[]>()
      const legs = (id: string, of: { symbol: string; action: string; quantity?: number; filled?: number }[] = []) => {
        const t = toldOf(id)
        for (const l of of) {
          const was = t.legs.get(legKey(l))
          t.legs.set(legKey(l), { symbol: l.symbol.replace(/ +/, '  '), quantity: Math.max(was?.quantity ?? 0, l.quantity ?? 0, l.filled ?? 0), filled: Math.max(was?.filled ?? 0, l.filled ?? 0) })
        }
      }
      const main = (id: string) => (toldOf(id).main ??= { quantity: 0, filled: 0 })
      const was = (id: string, status: string, at?: number, of: { quantity?: number; filledQuantity?: number } = {}) => {
        const { quantity, filled } = main(id)
        Object.assign(main(id), { quantity: Math.max(quantity, of.quantity ?? 0), filled: Math.max(filled, of.filledQuantity ?? 0) })
        if (status) versions.set(id, [...(versions.get(id) ?? []), { status, at }])
      }
      /** Such a fact of an order never changes. */
      const fact = (id: string, field: string, value: unknown) => value && (toldOf(id).says[field] = { version: 0, value: Number(value), at: words })
      for (const { operation, target_order_id: target, target_complex_id, broker, context } of requests) {
        const { components = [], legs: sent, original, listed, done = [] } = context
        const group = target_complex_id ?? context.group ?? broker?.complexOrderId
        const orders = broker?.orders ?? []
        for (const o of orders) {
          if (o.role === 'original' && o.status === 'Replace Requested' && !o.updatedAt && !o.quantity) continue // only what main expected
          was(o.id, o.status, o.updatedAt, o)
          if (o.id === broker!.orderId && o.role !== 'target') legs(o.id, sent?.map((l) => (operation === 'replace' ? { ...l, quantity: 0 } : l)))
          if (o.role === 'target' || o.role === 'member' || operation === 'bracket') fact(o.id, 'complex-order-id', group)
          if (o.role === 'replacement' && (operation === 'replace' || orders.length === 2)) fact(o.id, 'replaces-order-id', operation === 'replace' ? target : orders.find((x) => x !== o)!.id)
        }
        if (original) was(target!, original.status, original.updatedAt), legs(target!, original.legs)
        for (const o of listed?.orders ?? []) legs(o.id, o.meaning.legs)
        // That one was done proves no more than that: whoever took it for that may have been wrong.
        for (const id of [...components, ...done, ...(listed?.entries ?? []).map((x) => x.id)]) main(id), fact(id, 'complex-order-id', group)
      }
      for (const { id, leg, filled } of fills) legs(id, [{ action: leg.slice(0, leg.indexOf(' ', leg.indexOf(' to ') + 4)), symbol: leg.slice(leg.indexOf(' ', leg.indexOf(' to ') + 4) + 1), filled }])
      for (const id of told.keys()) main(id)
      for (const [id, all] of versions) {
        const t = toldOf(id)
        const ended = all.filter((x) => ENDED.includes(x.status))
        // One without a date says nothing of when: of those the furthest along counts.
        const { status, at } = (ended.length ? ended : all).reduce((a, b) => ((b.at ?? 0) > (a.at ?? 0) || (b.at === a.at && ORDER_STATUS_RANK(b.status) > ORDER_STATUS_RANK(a.status)) ? b : a))
        const known = truth.get(id)!
        const exact = known.findLastIndex((v) => v.status === status && v['updated-at'] === at)
        const version = ended.length ? known.length - 1 : exact < 0 ? known.findIndex((v) => v.status === status) : exact
        t.says.status = { version, value: status, at: words }
        t.newest = at ?? 0
        t.whole = status === 'Filled'
        const rows = requests.flatMap((r) => (r.broker?.orders ?? []).flatMap((x) => (x.id === id && gone.has(r.id) ? [{ r, status: x.status }] : [])))
        if (ended.length || new Set(all.map((x) => !x.at)).size === 1)
          saved.set(id, { status, at: at ?? 0, cancelling: rows.some(({ r, status }) => r.operation === 'cancel' && r.dispatch === 'acknowledged' && status === 'Cancel Requested'), by: new Map(rows.map(({ r, status }) => [r.id, status])) })
        log.push(`  main had #${id}: ${status} ${at ?? 'without a date'}, ${[...t.legs].map(([name, l]) => `${name} ${l.filled}/${l.quantity}`)} of ${t.main!.quantity}`)
      }
    }

    // ---- what people do, and what must be true all the while
    const doing = new Set<Promise<unknown>>()
    const start = (what: string, p: Promise<unknown>) => {
      log.push(what)
      const of = d
      const done: Promise<unknown> = p
        .then(
          () => {},
          (e: Error) => {
            if (of === d && (e.message.includes('history ') || [TypeError, RangeError, ReferenceError].some((x) => e instanceof x))) errors.push(e)
            else log.push(`  ${what}: ${e.message}`)
          }
        )
        .finally(() => doing.delete(done))
      doing.add(done)
    }
    const check = () => {
      if (errors.length) throw errors[0]
      savedAsHeld(d!, fail)
      // What the apps show, which is what goes over the wire.
      const shown = [...d!.brokerage.snapshot('A1').orders, ...d!.engine.list().flatMap((i) => (gone.has(i.id) ? (i.broker?.orders ?? []) : []))]
      for (const o of shown) {
        const wire = JSON.parse(JSON.stringify(o)) as typeof o
        const text = orderStatusText(wire)
        if (text !== orderStatusText(o)) fail(`#${o.id} is ${orderStatusText(o)}, and over the wire ${text}`)
        // A leg that no report ever named can't be missed.
        if (isTerminal(orderStatus(wire)) && works(now(o.id)) && told.get(o.id)!.legs.size === now(o.id).legs.length) fail(`#${o.id} is shown as ${text}, and it is ${show(now(o.id))}`)
      }
      for (const id of told.keys()) {
        const record = store().record({ id, legs: [] } as unknown as Order)
        const [is, was, had] = [record.status, says(id, 'status'), before(id)]
        // After a newer report without a status, one from before that counts again, and the order is in doubt.
        if (is && was && told.get(id)!.says.status.version >= told.get(id)!.mute && ORDER_STATUS_RANK(is) < ORDER_STATUS_RANK(was)) fail(`#${id} is ${is}, and was told to be ${was}`)
        if (is && !store().unclear(id))
          // While its call is out an intent still has what was reviewed, and after a
          // change was accepted its order is on its way out until tastytrade says how it is.
          for (const i of d!.engine.list().filter((i) => gone.has(i.id) && d!.engine.row(i.id)!.dispatch !== 'dispatching'))
            for (const o of i.broker?.orders ?? []) if (o.id === id && o.status !== is && !ENDED.includes(o.status ?? '') && !(o.role === 'original' && o.status === 'Replace Requested')) fail(`#${id} is ${is}, and ${o.status} in ${i.operation} ${i.id.slice(0, 4)}`)
        // Without the restart it would still be what it was.
        if (had && is !== had.status) fail(`#${id} is ${is}, and was ${had.status} when the session began`)
        for (const [i, status] of had?.by ?? []) {
          const o = d!.engine.row(i)!.broker!.orders.find((x) => x.id === id)!
          if (o.status !== status && o.status !== had!.status) fail(`#${id} is ${o.status} in ${i.slice(0, 4)}, which had it as ${status}`)
        }
        if (ENDED.includes(was) && store().openOrders().some((o) => o.id === id)) fail(`#${id} works, and was told to be ${was}`)
      }
      for (const symbol of ['AAPL', 'AAPL  270115P00100000', 'AAPL  270115C00105000']) {
        const really = [...truth.keys()].map(now).reduce((a, o) => a + o.legs.filter((l: Raw) => l.symbol === symbol).reduce((b: number, l: Raw) => b + executed(o, l), 0), 0)
        const counted = d!.engine.reconciler.executed('A1', symbol)
        if (counted > really) fail(`${counted} of ${symbol} counted as executed, and ${really} did`)
        const holds = new Set([...store().uncertainIn(symbol), ...store().openOrders().filter((o) => o.legs.some((l) => l.symbol === symbol))].map((o) => o.id))
        for (const id of told.keys()) {
          const known = d!.engine.reconciler.legFills('A1', id).legs
          const has = [...known].reduce((a, [name, n]) => a + (name.endsWith(` ${symbol}`) || name === symbol ? n : 0), 0)
          if (has < filledOf(id, symbol) && !holds.has(id)) fail(`#${id} executed ${filledOf(id, symbol)} ${symbol}, ${has} are counted, and nothing holds the symbol`)
        }
      }
    }
    const settle = async () => {
      for (let i = 0; i < 4; i++) await new Promise((r) => setImmediate(r))
      if (quiet || chance(0.15)) await new Promise((r) => setTimeout(r, quiet ? 1 : 6)) // what is asked again after a while
      check()
    }
    /** Who reviewed what: a device, or an agent that may only trade stock. */
    const by = new Map<string, EnginePrincipal>()
    const review = (ask: (who: EnginePrincipal) => Promise<{ id: string; review: string }>, who = chance(0.2) ? stockAgent() : device()) =>
      ask(who).then((i) => {
        reviews.push(i.id)
        const { operation, targetOrderId } = d!.engine.row(i.id)!
        if (operation === 'replace') originals.set(i.id, structuredClone(store().recordOf(targetOrderId!)!))
        by.set(i.id, who)
        log.push(`  reviewed ${i.id.slice(0, 4)}: ${i.review}`)
        return i.id
      }).catch((e: Error) => {
        if (e.message.includes('before this server was upgraded')) count('an agent kept from what main knew')
        throw e
      })
    const send = (id: string) =>
      sendNow({ id }, by.get(id)).then((r) => {
        log.push(`  ${id.slice(0, 4)}: ${r.outcome} ${r.error ?? ''}`)
        count(`${r.operation} ${r.outcome}`)
      })
    const reviewing = () => {
      const open = working()
      const id = open.length ? near(open) : undefined
      const accountNumber = 'A1'
      const unknown = d!.engine.list().filter((i) => i.operation === 'cancel' && i.outcome === 'unknown')
      if (unknown.length && chance(0.7)) {
        const i = pick(unknown)
        const again = () => (d!.engine.view(i.id)!.cancelAgain?.length ? review((who) => d!.engine.prepareCancelAgain(who, { accountNumber, intentId: i.id, clientRequestId: crypto.randomUUID() }), device()).then(send) : undefined)
        return start(`check ${i.id.slice(0, 4)} and review another cancel`, i.cancelAgain?.length ? again()! : d!.engine.recheck(i.id).then(again))
      }
      const what = below(10)
      if (what < 2) return start('review a bracket', review((who) => d!.engine.preview(who, bracket)))
      if (what < 4) {
        const legs = [{ symbol: 'AAPL 270115P00100000', quantity: 1, action: 'Buy to Open' as const, instrumentType: 'Equity Option' as const }, { symbol: 'AAPL 270115C00105000', quantity: 1, action: 'Sell to Open' as const, instrumentType: 'Equity Option' as const }]
        return start('review an order', review((who) => d!.engine.preview(who, { accountNumber, operation: 'place', order: chance(0.5) ? limitBuy('AAPL', 1 + below(3)) : chance(0.5) ? close(1 + below(3)).order : { ...limitBuy(), legs } })))
      }
      const group = open.map((x) => says(x, 'complex-order-id')).find(Boolean)
      const target = what < 5 && group ? { complexOrderId: String(group) } : what >= 8 && id ? { orderId: id } : undefined
      if (target && chance(0.3)) return start(`cancel ${JSON.stringify(target)} in one call`, d!.engine.cancel(chance(0.2) ? stockAgent() : device(), { accountNumber, clientRequestId: crypto.randomUUID(), ...target }).then((r) => log.push(`  ${r.id.slice(0, 4)}: ${r.outcome} ${r.error ?? ''}`)))
      if (what < 5 && group) return start(`review a cancel of group ${group}`, review((who) => d!.engine.prepareCancel(who, { accountNumber, complexOrderId: String(group) })))
      if (!id) return
      at = id
      if (what < 8) return start(`review a change of #${id}`, review((who) => d!.engine.preview(who, other(id))))
      start(`review a cancel of #${id}`, review((who) => d!.engine.prepareCancel(who, { accountNumber, orderId: id })))
    }
    const other = (id: string) => ({ accountNumber: 'A1', operation: 'replace' as const, orderId: id, changes: { orderType: 'Limit' as const, timeInForce: 'Day' as const, price: 50 + below(50) } })
    const reading = () => {
      const id = near([...truth.keys()])
      const group = now(id)['complex-order-id']
      const b = d!.brokerage
      pick([
        () => start(`read #${id}`, b.getOrder('A1', id)),
        () => start(`read group ${group}`, group ? b.getComplexOrder('A1', String(group)) : Promise.resolve()),
        () => start('read the orders of today', b.todayOrders('A1')),
        () => start('read the whole account', store().resync()),
        () => start('check the orders', b.scanOrders('A1', '2026-01-01'))
      ])()
    }
    const push = (raw: Raw) => d!.socket().push('Order', tell(raw))
    const streams = (old: boolean) => {
      const versions = truth.get(near([...truth.keys()]))!
      push(old ? pick(versions) : versions.at(-1)!)
    }
    /** Much at once, told as it happens: to one order, or the whole life of a new one. */
    const rush = () => {
      const id = at && chance(0.6) ? at : String(order().id)
      push(now(id))
      for (let n = 1 + below(3); n && works(now(id)); n--) {
        happens(id)
        if (chance(0.8)) push(now(id))
      }
    }
    /**
     * A change is sent while the reports of its order disagree, and before the
     * answer the send waits for gets here, a page of a longer read says
     * something else again.
     */
    const squeeze = async (id: string, send: () => void) => {
      const turn = () => new Promise((r) => setImmediate(r))
      const price = now(id).price
      late.push(true) // whoever asks what it is
      push(change(now(id), { price: String(Number(price) + 1) }, true))
      change(now(id), { price }, true)
      await turn()
      late.splice(0, 1, true) // the send's own read
      const own = held.length
      send()
      await turn()
      change(now(id), pick<Raw>([{ price: String(Number(price) + 1) }, { 'time-in-force': 'GTC' }, { editable: false }]), true)
      late.splice(0, 9, false, true)
      start('read the orders of today', d!.brokerage.todayOrders('A1'))
      await turn()
      late.length = 0
      held.splice(own, 1)[0]?.()
    }

    for (let n = 1 + below(3); n; n--) order()
    if (chance(0.2)) replaced(add({ legs: [leg('stock', 1 + below(HELD), 'Sell to Close')], 'price-effect': 'Credit' }), { price: '2' })
    d = await desk([...truth.keys()].map((id) => tell(now(id), { session, words })), undefined, [long(HELD)])
    wire()
    starting = false
    await settle()
    for (let steps = 10 + below(25); steps; steps--) {
      const cancelling = d.engine.list().some((i) => i.operation === 'cancel' && i.outcome === 'accepted' && i.broker?.cancelResult === 'requested')
      const what = cancelling && chance(0.15) ? 97 + below(3) : below(100)
      if (what < 18) happens()
      else if (what < 30) streams(false)
      else if (what < 36) streams(true)
      else if (what < 43) reading()
      else if (what < 55) held.splice(below(held.length), 1)[0]?.()
      else if (what < 75) reviewing()
      else if (what < 96) {
        const ready = reviews.filter((id) => d!.engine.view(id)?.outcome === 'reviewed')
        if (ready.length) {
          const id = ready.at(-1)!
          at = d.engine.row(id)!.targetOrderId ?? at
          const go = () => start(`send ${id.slice(0, 4)}`, send(id))
          if (d.engine.row(id)!.operation === 'replace' && works(now(at!)) && chance(0.5)) await squeeze(at!, go)
          else {
            go()
            if (chance(0.4)) rush()
          }
        }
      } else {
        session++
        saved.clear()
        for (const [id, t] of told) {
          t.heard = []
          const { order: o, newest } = d.engine.orderBook('A1').load!(id) ?? { order: {} as Order } // main may have had less than a record of it
          const ours = d.engine.list().filter((i) => gone.has(i.id)).flatMap((i) => (i.broker?.orders ?? []).flatMap((x) => (x.id === id && x.status ? [{ i, status: x.status }] : [])))
          if (o.status) saved.set(id, { status: o.status, at: newest ?? 0, cancelling: ours.some(({ i, status }) => i.operation === 'cancel' && i.outcome === 'accepted' && status === 'Cancel Requested'), by: new Map(ours.map(({ i, status }) => [i.id, status])) })
        }
        left.clear()
        behind.clear()
        for (const [id, versions] of truth) if (chance(0.5)) behind.set(id, pick(versions.slice(-3)))
        starting = true
        if (what < 98) {
          log.push('the server restarts')
          held.length = 0
          doing.clear()
          errors.length = 0
          await restart([...truth.keys()].map((id) => tell(answers(id), { session, words })), chance(0.6) && !lessLegs() ? upgraded : undefined)
          wire()
        } else {
          log.push('a new session')
          // It waits while what tastytrade answers is behind what is saved.
          const caughtUp = setTimeout(() => behind.clear(), 100)
          await d.newSession()
          clearTimeout(caughtUp)
        }
        starting = false
      }
      if (behind.size && chance(0.2)) behind.clear()
      await settle()
    }

    // ---- and once all is told, in full
    quiet = true
    behind.clear()
    log.push('all is told')
    await new Promise((r) => setTimeout(r, 2)) // what was asked right after a restart is answered by then
    while (held.length || doing.size) {
      held.splice(0).forEach((r) => r())
      await settle()
    }
    await store().resync() // the last one may have failed
    for (const id of truth.keys()) await d.brokerage.getOrder('A1', id)
    await until(() => ![...truth.keys()].some((id) => store().unclear(id)), 4000, `all to be clear`).catch((e) => fail(e.message))
    for (const i of d.engine.list().filter((i) => i.outcome === 'unknown')) await d.engine.recheck(i.id)
    await settle()
    const terms = (o: { legs: { symbol?: string; action?: string; quantity: unknown }[] }, filled: (l: any) => number) => o.legs.map((l) => `${legKey(l)} ${filled(l)}/${l.quantity}`).sort()
    for (const id of truth.keys()) {
      const raw = now(id)
      const o = store().record({ id, legs: [] } as unknown as Order)
      const same = { status: o.status, price: o.price, tif: o.timeInForce, editable: o.editable, cancellable: o.cancellable, group: o.complexOrderId, legs: terms(o, (l) => executedLeg(o.status, l)) }
      const is = { status: raw.status, price: raw.price && Number(raw.price), tif: raw['time-in-force'], editable: raw.editable, cancellable: raw.cancellable, group: raw['complex-order-id'] && String(raw['complex-order-id']), legs: terms(raw as any, (l) => executed(raw, l)) }
      if (JSON.stringify(same) !== JSON.stringify(is)) fail(`#${id} is ${JSON.stringify(is)}, and here ${JSON.stringify(same)}`)
      for (const l of raw.legs) {
        const has = d.engine.reconciler.legFills('A1', id).legs.get(legKey(l)) ?? 0
        if (has !== executed(raw, l)) fail(`#${id} executed ${executed(raw, l)} ${l.symbol}, and ${has} are counted`)
      }
    }
    const why = d.brokerage.accountUnavailable('A1')
    if (why) fail(why)
    for (const i of d.engine.list().filter((i) => gone.has(i.id)))
      for (const o of i.broker?.orders ?? []) {
        const raw = now(o.id)
        const sum = (f: (l: Raw) => number) => raw.legs.reduce((a: number, l: Raw) => a + f(l), 0)
        const is = [raw.status, sum((l) => executed(raw, l)), sum((l) => Number(l.quantity))]
        if (JSON.stringify([o.status, o.filledQuantity ?? 0, o.quantity]) !== JSON.stringify(is)) fail(`${i.operation} ${i.id.slice(0, 4)} shows #${o.id} as ${[o.status, o.filledQuantity ?? 0, o.quantity]}, and it is ${is}`)
      }
    check()
    count('histories')
  }

  const [first, many] = HISTORIES
  it(
    'nothing executed is counted that did not or left out unnoticed, nothing is sent on a review that was told to be outdated, and in the end the record is the truth',
    async () => {
      const counts: Record<string, number> = {}
      const failed: string[] = []
      for (let seed = first; seed < first + many && failed.length < 20; seed++) {
        try {
          await history(seed, (what) => (counts[what] = (counts[what] ?? 0) + 1))
        } catch (e) {
          failed.push(/history \d/.test((e as Error).stack!) ? (e as Error).message : `history ${seed}: ${(e as Error).stack}`)
        }
        d?.close()
        d = undefined
      }
      if (process.env.ORDER_HISTORIES) console.log(JSON.stringify(counts))
      expect(failed).toEqual([])
      for (const what of ['place', 'a close', 'a waiting replacement close', 'bracket', 'replace', 'cancel', 'a group cancel', 'another cancel', 'an upgrade']) expect(counts[what] ?? 0).toBeGreaterThan(0)
    },
    3_600_000
  )
})

/**
 * One short story, told twice: a review and a send, and what happens at
 * tastytrade in between and before. Once every report says all it can, and once
 * reports leave fields out at random. What the full story refuses, the one with
 * gaps must not send, unless its review says that nobody told what filled.
 */
describe('a field that tastytrade leaves out lets nothing go out that the full answer would have refused', () => {
  type Raw = Record<string, any>
  const GROUP = 88
  const ENDED = ['Filled', 'Cancelled']
  const option = (l: Raw): Raw => ({ ...l, 'instrument-type': 'Equity Option', symbol: 'AAPL  270115C00105000' })
  /** Brackets for one instrument, whose position is closed besides. */
  const SINGLE: Record<string, { type: 'Future' | 'Equity' | 'Equity Option'; symbol: string; enter: LegAction; exit: LegAction }> = {
    'futures bracket': { type: 'Future', symbol: '/ESZ6', enter: 'Buy', exit: 'Sell' },
    'stock bracket': { type: 'Equity', symbol: 'AAPL', enter: 'Buy to Open', exit: 'Sell to Close' },
    'option bracket': { type: 'Equity Option', symbol: 'AAPL  270115C00105000', enter: 'Buy to Open', exit: 'Sell to Close' }
  }
  /** What an order is. It can be missed only where a report said it before: nobody knows it otherwise. */
  const FACTS = ['complex-order-id', 'complex-order-tag', 'replaces-order-id']
  const FIELDS = [...FACTS, 'complex-order-id', 'complex-order-id', 'complex-order-id', 'editable', 'cancellable', 'updated-at', 'status', 'price', 'price-effect', 'time-in-force', 'order-type', 'legs', 'a leg', 'instrument-type', 'fills', 'remaining-quantity']

  /**
   * Tells story `seed`, without gaps or with those of the seed `gaps`. How its last request ended, and what the server was told.
   * With `timing`, what happens comes before or after the review, restarts and a new session by the seed `turns`, an
   * order may be in no answer from some moment on, and reports are dated wrong and now and then say something else of a leg. `fresh`: it is reviewed again instead of sent.
   */
  async function tell(seed: number, gaps?: number, timing?: { turns: number; fresh: boolean }) {
    const random = seeded(seed)
    const chance = (p: number) => random() < p
    const below = (n: number) => Math.floor(random() * n)
    const pick = <T,>(xs: readonly T[]): T => xs[below(xs.length)]
    let gap = gaps === undefined ? () => 1 : seeded(gaps)
    const turn = seeded(timing?.turns ?? 0)
    /** Either any field at times, or a few of them nearly always, in some of the ways an order is told. */
    const noise = gap() < 0.4 ? [0.02, 0.06, 0.2][Math.floor(gap() * 3)] : 0
    const never = new Set(noise ? [] : Array.from({ length: gap() < 0.6 ? 1 : 2 }, () => FIELDS[Math.floor(gap() * FIELDS.length)]))
    const ways = new Set(['stream', 'list', 'order', 'group'].filter(() => gap() < 0.6))
    /** A review says itself which of these it was not told, and that is what is agreed to then. */
    let reviewing = false
    const leaves = (field: string, via: string) => gap() < (never.has(field) && ways.has(via) ? 0.9 : noise) && !(reviewing && ['price', 'price-effect', 'time-in-force', 'order-type'].includes(field))
    const log: string[] = []

    // ---- what is true: every version of every order
    const truth: Raw[][] = []
    let clock = Date.now() - 60_000
    const start = clock
    const now = (id: unknown) => truth.find((v) => String(v[0].id) === String(id))?.at(-1)
    const latest = () => truth.map((v) => v.at(-1)!)
    const works = (o: Raw) => !ENDED.includes(o.status)
    const add = (over: Raw) => {
      truth.push([{ ...rawOrder(), id: truth.length + 1, 'updated-at': ++clock, 'price-effect': over.legs[0].action.startsWith('Buy') ? 'Debit' : 'Credit', ...over }])
      return truth.at(-1)![0]
    }
    const change = (o: Raw, over: Raw): Raw => {
      const next = { ...now(o.id)!, ...over, 'updated-at': ++clock }
      truth.find((v) => v[0].id === o.id)!.push(next)
      return next
    }
    const fill = (o: Raw, all: boolean) => {
      const legs = o.legs.map((l: Raw) => {
        const n = all ? Number(l.quantity) : Math.min(Number(l.quantity) - 1, 1)
        return { ...l, 'remaining-quantity': String(Number(l.quantity) - n), fills: n ? [{ quantity: String(n), 'fill-price': '1' }] : [] }
      })
      return change(o, { legs, ...(all ? { status: 'Filled', editable: false, cancellable: false } : {}) })
    }
    const leg = (action: string, quantity = 1 + below(3)): Raw => ({ 'instrument-type': 'Equity', symbol: 'AAPL', quantity: String(quantity), 'remaining-quantity': String(quantity), action, fills: [] })
    const legs = (action: string) => [chance(0.35) ? option(leg(action)) : leg(action), ...(chance(0.1) ? [option(leg(action))] : [])]

    // ---- how it is told
    const said = new Map<string, Set<string>>()
    let words = 0
    /** Orders whose last report lacks some of their legs, which one before the review had all; `before`: they had such a report before it. */
    const contradicts = new Map<string, 'before' | 'since'>()
    const right = new Set<string>()
    let reviewed = false
    const report = (via: 'stream' | 'list' | 'order' | 'group') => (raw: Raw): Raw => {
      words++
      const o = structuredClone(raw)
      if (timing) {
        // The same report always comes the same way, in whichever order they are asked for.
        const same = seeded([seed, raw.id, raw['updated-at'] - start, via.length].reduce((a, n) => a * 31 + n, 7))
        if (gaps !== undefined) gap = same
        const [dated, wrong, how] = [same(), same(), Math.floor(same() * 4)]
        o['updated-at'] += dated < 0.25 ? -1 - Math.floor(same() * 8) : dated < 0.35 ? 1 + Math.floor(same() * 8) : 0
        if (dated > 0.85) o['updated-at'] = truth.find((v) => v[0].id === raw.id)![0]['updated-at']
        if (wrong < 0.05) o.legs[0] = { ...o.legs[0], ...[{ quantity: '1', 'remaining-quantity': '0' }, { quantity: '9' }, { 'instrument-type': 'Equity Option' }, { symbol: 'MSFT' }][how] }
      }
      const known = said.get(String(o.id)) ?? new Set<string>()
      said.set(String(o.id), known)
      const group = (x: Raw | undefined): boolean => !!x && (said.get(String(x.id))?.has('complex-order-id') || (said.get(String(x.id))?.has('replaces-order-id') && group(now(x['replaces-order-id'])))) as boolean
      const left: string[] = []
      if (gaps !== undefined) {
        for (const f of new Set(FIELDS)) {
          if (o[f] === undefined || f === 'legs' || !leaves(f, via)) continue
          if (FACTS.includes(f) && !known.has(f) && !(f === 'complex-order-id' && !left.includes('replaces-order-id') && group(o))) continue
          delete o[f]
          left.push(f)
        }
        if (leaves('legs', via)) delete o.legs
        else if (o.legs.length > 1 && leaves('a leg', via) && o.legs.every((l: Raw) => known.has(l.symbol))) o.legs = [o.legs[gap() < 0.5 ? 0 : 1]]
        // Either one says how much filled. Without both nobody knows.
        for (const l of o.legs ?? []) delete l[leaves('fills', via) ? 'fills' : leaves('remaining-quantity', via) ? 'remaining-quantity' : 'neither']
        for (const l of o.legs ?? []) if (leaves('instrument-type', via)) delete l['instrument-type']
      }
      const id = String(o.id)
      if (!raw.legs.every((l: Raw) => o.legs?.some((x: Raw) => x.symbol === l.symbol && (x['instrument-type'] ?? l['instrument-type']) === l['instrument-type'] && Number(x.quantity) >= Number(l.quantity)))) contradicts.set(id, reviewed && right.has(id) && contradicts.get(id) !== 'before' ? 'since' : 'before')
      else {
        right.add(id)
        if (contradicts.get(id) === 'since') contradicts.delete(id)
      }
      for (const f of Object.keys(o)) known.add(f)
      for (const l of o.legs ?? []) known.add(l.symbol)
      const full = JSON.stringify([raw.status, raw.legs.map((l: Raw) => `${l.action} ${l.symbol}:${l['remaining-quantity']}/${l.quantity}`), raw.price, raw['complex-order-id'], raw['complex-order-tag'], raw['replaces-order-id'], raw.editable, raw['updated-at'] - start])
      told.push(o)
      log.push(`told #${o.id} ${full}${left.length ? ` without ${left}` : ''}${timing ? ` as of ${o['updated-at'] - start}` : ''}${JSON.stringify(o.legs) === JSON.stringify(raw.legs) ? '' : ` legs: ${JSON.stringify(o.legs?.map((l: Raw) => `${l.quantity} ${l.symbol} ${l['instrument-type']}`))}`}`)
      return o
    }
    /** What the server was told of the orders, all of it and just as it was told, also before a restart. */
    const told: Raw[] = []
    /**
     * Why this must not go out by that alone: worked out here from every report of an order, without the server's code or its record.
     * An order belongs to the group if any report says so, or if it replaced one that does, or was replaced by one.
     */
    const forbidden = (): string | undefined => {
      if (!/^c(ancel|hange|lose)/.test(what)) return undefined
      const of = (id: string) => told.filter((o) => String(o.id) === id)
      const links = told.flatMap((o) => (o['replaces-order-id'] ? [[String(o.id), String(o['replaces-order-id'])]] : []))
      const tied = (ids: string[]) => {
        const all = new Set(ids)
        for (let n = -1; n !== all.size; ) {
          n = all.size
          for (const [a, b] of links) if (all.has(a) || all.has(b)) all.add(a).add(b)
        }
        return [...all]
      }
      const grouped = tied(told.flatMap((o) => (o['complex-order-id'] ? [String(o.id)] : [])))
      const members = review!.targetComplexOrderId || grouped.includes(target) ? grouped : tied([target])
      const legs = (id: string) => of(id).flatMap((o) => (o.legs ?? []) as Raw[])
      if (who.ref.kind === 'agent' && what !== 'close')
        for (const id of members) {
          // Every leg it was ever told with, each of the type it was last told to be.
          const types = new Map<string, string | undefined>()
          for (const l of legs(id)) types.set(l.symbol, l['instrument-type'] ?? types.get(l.symbol))
          const other = !of(id).some((o) => ENDED.includes(o.status)) && [...types].find(([, type]) => type !== 'Equity')
          if (other) return `an agent for stock only reaches #${id}, which may work and has ${other.join(', an ')}`
        }
      const isEntry = (id: string) => legs(id).some((l) => l.action.startsWith('Buy'))
      /** The size of an order and what filled of it: the most that any report has of each. */
      const amounts = (id: string) => {
        /** The most that a report has of each symbol, over its legs, and has as filled; and whether one that says Filled has it. */
        const most = new Map<string, { size: number; fills: number; ended: boolean }>()
        for (const o of of(id))
          for (const symbol of new Set(((o.legs ?? []) as Raw[]).map((l) => l.symbol).filter((x) => what !== 'close' || x === closed.symbol))) {
            const [size, fills] = (o.legs as Raw[]).filter((l) => l.symbol === symbol).reduce<[number, number]>(([a, b], l) => {
              const [size, left] = [Number(l.quantity), Number(l['remaining-quantity'] ?? NaN)]
              const fills = (l.fills ?? []).reduce((a: number, f: Raw) => a + Number(f.quantity), 0)
              return [a + size, b + Math.max(fills, o.status === 'Filled' ? size : left > 0 || !ENDED.includes(o.status) ? size - left || 0 : 0)]
            }, [0, 0])
            const x = most.get(symbol) ?? { size: 0, fills: 0, ended: false }
            most.set(symbol, { size: Math.max(x.size, size), fills: Math.max(x.fills, fills), ended: x.ended || o.status === 'Filled' })
          }
        // An order that filled did so with each of its legs.
        const all = of(id).some((o) => o.status === 'Filled')
        return { size: [...most.values()].reduce((a, x) => a + x.size, 0), filled: [...most.values()].reduce((a, x) => a + (all && !x.ended ? x.size : x.fills), 0) }
      }
      const sum = (ids: string[], of: (x: ReturnType<typeof amounts>) => number) => ids.reduce((a, id) => a + of(amounts(id)), 0)
      if (what === 'close') {
        // The exits of the bracket close, too: when the entry fills to its end, or what it filled if it stops here. The position must not end on the other side.
        const works = (id: string) => !of(id).some((o) => ENDED.includes(o.status)) && !links.some(([, before]) => before === id)
        const [entries, exits] = [grouped.filter(isEntry), grouped.filter((id) => !isEntry(id))]
        if ((!single && kind !== 'otoco') || !exits.some(works)) return undefined
        const left = Math.max(...exits.filter(works).map((id) => sum([id], (x) => x.size - x.filled)))
        const closed = Math.max(...exits.map((id) => amounts(id).filled))
        const rest = holds - size
        const ends = [rest + sum(entries.filter(works), (x) => x.size - x.filled) - left, rest - Math.min(left, sum(entries, (x) => x.filled) - closed)]
        return Math.min(...ends) < 0 ? `the exits of the bracket may close ${left} after it, and of long ${holds} the position then ends at ${Math.min(...ends)}` : undefined
      }
      const listed = review!.summary.flatMap((l) => /^#(\d+)/.exec(l)?.[1] ?? [])
      // What a cancel of the group reaches, unless some report says that it ended, has nothing left or was replaced.
      const over = (o: Raw) => ENDED.includes(o.status) || (o.legs?.length && o.legs.every((l: Raw) => l['remaining-quantity'] === '0'))
      const reached = review!.targetComplexOrderId && grouped.find((id) => of(id).some((o) => o['complex-order-id']) && !of(id).some(over) && !links.some(([, before]) => before === id) && !review!.summary.some((l) => l.includes(`#${id} `)))
      if (reached) return `it reaches #${reached}, which may work, and the review does not name that`
      if (what === 'change' || listed.every(isEntry)) return undefined
      for (const id of members.filter(isEntry)) {
        const { filled } = amounts(id)
        const line = review!.summary.find((l) => l.includes(`entry #${id} `))
        const shown = Number(/ filled (?:at least )?([\d.]+) of/.exec(line ?? '')?.[1] ?? 0)
        if (shown !== filled && !(line && listed.includes(id) && filled > shown && shown)) return `the entry #${id} filled ${filled}, and the review says ${line ?? 'nothing of it'}`
      }
      return undefined
    }
    let wrong: string | undefined
    /** Whether nobody hears what becomes of a cancel. */
    let lost = false
    /** Happens as this path is asked for the next time. */
    let meanwhile: { path: string; then: () => void } | undefined
    /** Lets the answers to what is asked for now out later, as they would have been now. */
    let holding: (() => void)[] | undefined
    const later = (say: () => unknown) => {
      const { promise, resolve } = Promise.withResolvers<void>()
      holding!.push(resolve)
      const had = truth.map((v) => v.length)
      return promise.then(() => {
        const [added, since] = [truth.splice(had.length), truth.map((v, i) => v.splice(had[i]))]
        try {
          return say()
        } finally {
          truth.forEach((v, i) => v.push(...since[i]))
          truth.push(...added)
        }
      })
    }
    const answer = (method: string, path: string, _query: unknown, _usual: unknown, body?: Raw): unknown => {
      const [, changed] = /^orders\/(\d+)\/dry-run$/.exec(path) ?? []
      const legs = changed && d!.brokerage.store('A1').order(changed)!.legs.map((l) => ({ 'instrument-type': l.instrumentType, symbol: l.symbol, quantity: l.quantity, action: l.action }))
      if (changed) return { data: { order: { ...rawOrder(), ...body, legs }, 'buying-power-effect': { 'change-in-buying-power': '1', 'change-in-buying-power-effect': 'Debit' } } }
      if (method === 'DELETE' && lost) throw new Error('answer lost')
      if (reviewed && method !== 'GET') wrong ??= forbidden()
      if (method !== 'GET' || !/^(complex-)?orders/.test(path)) return undefined
      if (meanwhile && path.startsWith(meanwhile.path)) {
        const { then } = meanwhile
        meanwhile = undefined
        then()
      }
      return holding ? later(() => read(path)) : read(path)
    }
    const read = (path: string) => {
      if (path === 'orders/live') return { data: { items: listed() } }
      if (path === 'orders') return { data: { items: listed() }, pagination: { 'page-offset': 0, 'total-pages': 1 } }
      const id = path.split('/')[1]
      if (path.startsWith('complex-orders/')) {
        const members = latest().filter((o) => String(o['complex-order-id']) === id && !replaced(o) && !missed('group')(o))
        const trigger = members.find((o) => o['complex-order-tag']?.endsWith('trigger-order'))
        return { data: { id: Number(id), type: trigger ? 'OTOCO' : 'OCO', ...(trigger ? { 'trigger-order': report('group')(trigger) } : {}), orders: members.filter((o) => o !== trigger).map(report('group')) } }
      }
      // Not the one that it is about: nothing goes out without a look at that.
      if (now(id) && id !== asked && missed('single')(now(id)!)) throw new ApiError('Order not found', 404)
      return now(id) && { data: report('order')(now(id)!) }
    }
    let asked: string | undefined
    const replaced = (o: Raw) => latest().some((x) => x['replaces-order-id'] === o.id)
    /** Orders of a group that no list has: only the group itself, or the stream, tells of them. */
    const hidden = new Set<number>()
    /** In a timed story one order may be in no answer at all once this much happened, */
    let silent: { id: number; from: number } | undefined
    let step = 0
    /** and an answer may lack an order, always or until something happens. */
    const missed = (via: string) => (o: Raw) => (!!silent && silent.id === o.id && step >= silent.from) || (!!timing && [[0], [1, clock - start]].some((when) => seeded([seed, o.id, via.length, ...when].reduce((a, n) => a * 31 + n, 11))() < 0.2))
    const listed = () => latest().filter((o) => !hidden.has(o.id) && !missed('list')(o)).map(report('list'))

    // ---- the orders there are
    const kind = pick(['alone', 'oco', 'oco', 'otoco', 'otoco', 'otoco', ...(timing ? ['futures bracket', 'futures bracket', 'stock bracket', 'stock bracket', 'option bracket'] : [])])
    const single = SINGLE[kind]
    /** What a close is of. */
    const closed = single ?? SINGLE['stock bracket']
    if (kind === 'alone') add({ legs: legs(pick(['Buy to Open', 'Sell to Close'])) })
    if (kind === 'oco') for (let n = 2; n; n--) add({ legs: legs('Sell to Close'), 'complex-order-id': GROUP, 'complex-order-tag': 'OCO::order' })
    if (kind === 'otoco' || single) {
      const entry = add({ legs: single ? [{ ...leg(single.enter, 2 + below(2)), 'instrument-type': single.type, symbol: single.symbol }] : legs('Buy to Open'), 'complex-order-id': GROUP, 'complex-order-tag': 'OTOCO::trigger-order' })
      for (let n = 1 + below(2); n; n--) add({ legs: entry.legs.map((l: Raw) => ({ ...l, action: closed.exit })), status: 'Contingent', 'complex-order-id': GROUP, 'complex-order-tag': 'OTOCO::order' })
    }
    if (chance(0.3)) add({ legs: legs(pick(['Buy to Open', 'Sell to Close'])) })
    if (kind !== 'alone' && chance(0.5)) hidden.add(1 + below(2))

    // ---- what happens
    const replace = (o: Raw) => {
      const { id, legs } = change(o, { status: 'Cancelled', editable: false, cancellable: false })
      return add({ ...o, legs: legs.flatMap((l: Raw) => (Number(l['remaining-quantity']) ? [{ ...l, quantity: l['remaining-quantity'], fills: [] }] : [])), price: String(Number(o.price) + 1), 'replaces-order-id': id, 'updated-at': ++clock, id: truth.length + 1, ...(timing && chance(0.5) ? { 'complex-order-id': undefined, 'complex-order-tag': undefined } : {}) })
    }
    const happens = (): Raw | undefined => {
      if (timing && chance(moved ? 0.5 : 0.3)) return pick(moved && chance(0.7) ? truth.find((v) => v[0].id === moved!['replaces-order-id'])! : pick(truth)) // only a late word of something
      const o = pick(latest().filter(works).length ? latest().filter(works) : latest())
      const what = below(10)
      if (!works(o)) return undefined
      if (o.status === 'Contingent') return what < 5 ? undefined : what < 7 ? replace(o) : change(o, what < 9 ? { status: 'Cancelled', editable: false, cancellable: false } : { price: String(Number(o.price) + 1) })
      if (what < 2) return fill(o, false)
      if (what < 5) {
        const done = fill(o, true)
        if (o['complex-order-tag'] === 'OTOCO::trigger-order') for (const x of latest()) if (x.status === 'Contingent' && chance(0.7)) change(x, { status: 'Live' })
        return done
      }
      if (what < 6) return change(o, { status: 'Cancelled', editable: false, cancellable: false })
      if (what < 8) return replace(o)
      if (what < 9) return change(o, { status: 'Cancel Requested', editable: false, cancellable: false })
      return change(o, pick<Raw>([{ price: String(Number(o.price) + 1) }, { editable: false }, { 'time-in-force': 'GTC' }]))
    }
    const push = (o: Raw | undefined) => o && d!.socket().push('Order', report('stream')(o))
    /** The server hears of it in one of the ways there are, or not at all. */
    const hears = async (o: Raw | undefined) => {
      const b = d!.brokerage
      const what = below(8)
      const id = o ? String(o.id) : '1'
      log.push(`then ${['', '', '', 'read', 'group', 'today', 'all', 'nothing'][what] || 'stream'} (#${id})`)
      if (what < 3) push(o)
      else await [() => b.getOrder('A1', id), () => (o?.['complex-order-id'] ? b.getComplexOrder('A1', String(GROUP)) : b.getOrder('A1', id)), () => b.todayOrders('A1'), () => b.store('A1').resync(), async () => {}][what - 3]().catch(() => {})
      if (what < 3 && chance(0.2)) push(pick(truth.find((v) => v[0].id === o?.id) ?? truth[0])) // late or twice
      await quiet()
      check()
    }
    /** What is saved that is not what the store holds. */
    let unlike: string | undefined
    const check = () => savedAsHeld(d!, (why) => (unlike ??= `${why}, after ${log.length} lines`))
    /** Until what was asked because of a report is answered. */
    const quiet = async () => {
      for (let still = 0, asked = 0; still < 3; still = d!.calls.length + words === asked ? still + 1 : 0, asked = d!.calls.length + words) await new Promise((r) => setTimeout(r, 1))
    }

    /** One of the group took the place of another before, which no list has any more. */
    let moved: Raw | undefined
    if (timing && kind !== 'alone' && chance(0.6)) {
      moved = replace(pick(latest().filter((o) => o['complex-order-id'])))
      hidden.add(moved['replaces-order-id'])
    }
    const positions: Raw[] = single ? [{ ...long(1 + below(4)), symbol: single.symbol, 'instrument-type': single.type }] : pick([[], [long(3)], [long(9)], [long(9), { ...long(9), ...option(long(9)) }]])
    /** What is held of what a close is of. */
    const holds = Number(positions.find((p) => p.symbol === closed.symbol)?.quantity ?? 0)
    d = await desk(listed(), undefined, positions)
    intercept(answer)
    /** What happens in a timed story, how much of it before the review, and after how much of the rest the server restarts, if it does. */
    const all = timing ? 1 + below(4) : 0
    const early = Math.floor(turn() * (all + 1))
    const stops = timing && turn() < 0.5 ? Math.floor(turn() * (all - early + 1)) : -1
    const stopped = timing && turn() < 0.4 ? Math.floor(turn() * (early + 1)) : -1
    if (timing && turn() < 0.4) silent = { id: 1 + Math.floor(turn() * truth.length), from: Math.floor(turn() * (all + 1)) }
    // A new session or restart can leave a filled member out of the account list.
    const filled = new Set<string>()
    const rememberFills = () => {
      for (const o of d!.brokerage.store('A1').snapshot().orders) if (o.status === 'Filled') filled.add(o.id)
    }
    const restarts = async () => {
      log.push('restart')
      rememberFills()
      await restart(listed())
      intercept(answer)
      check()
    }
    /** After how much of all that new credentials come in, while answers to the session before are still out, and when those arrive. */
    const renewed = timing && turn() < 0.5 ? Math.floor(turn() * (all + 1)) : -1
    const arrive = Math.floor(turn() * 3)
    const owed: (() => void)[] = []
    const arrives = async () => {
      if (owed.length) log.push('what the session before asked for is answered')
      for (const release of owed.splice(0)) (release(), await quiet())
      check()
    }
    const renews = async () => {
      log.push('a new session')
      const b = d!.brokerage
      holding = owed
      for (const o of latest()) if (turn() < 0.4) b.getOrder('A1', String(o.id)).catch(() => {})
      if (kind !== 'alone' && turn() < 0.4) b.getComplexOrder('A1', String(GROUP)).catch(() => {})
      if (!owed.length || turn() < 0.4) b.store('A1').resync().catch(() => {})
      holding = undefined
      rememberFills()
      await d!.newSession(arrive === 0 ? arrives : undefined)
      if (arrive === 1) await arrives()
      check()
    }
    /** One of the things that happen, in a new session if it is time for that. */
    const next = async () => {
      if (step === renewed) await renews()
      await hears(happens())
      if (arrive === 2) await arrives()
      step++
    }
    if (!timing) for (let n = below(3); n; n--) await hears(happens())

    // ---- the request
    const accountNumber = 'A1'
    const open = latest().filter(works)
    const target = (asked = String((moved && chance(0.7) ? moved : open.length ? pick(open) : latest()[0]).id))
    const grouped = open.some((o) => o['complex-order-id'])
    const what = single && chance(0.5) ? 'close' : pick(['cancel', 'cancel', 'cancel', 'cancel again', 'cancel again', 'change', 'change', ...(grouped ? ['cancel group', 'cancel group'] : []), 'close', 'bracket', 'order'])
    const who = what !== 'cancel again' && !(single && single.type !== 'Equity' && what === 'close') && chance(timing ? 0.5 : 0.35) ? stockAgent() : device()
    const [whole, between] = [grouped && chance(0.4), chance(0.4)]
    let first: string | undefined
    const ask = async () => {
      const e = d!.engine
      if (what === 'cancel again') {
        if (!first) {
          lost = true
          const { id } = await e.cancel(who, { accountNumber, ...(whole ? { complexOrderId: String(GROUP) } : { orderId: target }) })
          lost = false
          first = id
          if (between) await hears(happens())
          await e.recheck(id)
        }
        return e.prepareCancelAgain(who, { accountNumber, intentId: first, clientRequestId: crypto.randomUUID() })
      }
      if (what === 'cancel') return e.prepareCancel(who, { accountNumber, orderId: target })
      if (what === 'cancel group') return e.prepareCancel(who, { accountNumber, complexOrderId: String(GROUP) })
      if (what === 'change') return e.preview(who, { accountNumber, operation: 'replace', orderId: target, changes: { orderType: 'Limit', timeInForce: 'Day', price: 99 } })
      return e.preview(who, what === 'close' ? { ...close(), closes: true, order: { ...close().order, legs: [{ instrumentType: closed.type, symbol: closed.symbol, quantity: size, action: closed.exit }] } } : what === 'bracket' ? bracket : { accountNumber, operation: 'place', order: limitBuy() })
    }
    const size = 1 + below(3)
    const [after, during, at] = [timing ? all - early : below(3), chance(0.4), pick(['orders/', 'complex-orders/'])]
    for (let n = 0; n <= early; n++) {
      if (n === stopped) await restarts()
      if (n < early) await next()
    }
    log.push(`review: ${what}${what.startsWith('c') && what !== 'close' ? ` #${target}` : ''} by ${who.ref.kind}`)
    let why = ''
    let review: OrderIntent | undefined
    /** The review made again at the moment of the send. */
    let fresh: OrderIntent | undefined
    try {
      reviewing = !timing
      review = await ask()
      reviewing = false
      reviewed = true
      log.push(`reviewed: ${review.summary.join(' | ')}`)
      check()
      for (let n = 0; n <= after; n++) {
        if (n === stops) await restarts()
        if (n < after) await next()
      }
      if (step === renewed) await renews()
      await arrives()
      if (during) meanwhile = { path: at, then: () => push(happens()) }
      log.push('send')
      if (timing?.fresh) {
        const again = await ask()
        log.push(`reviewed again: ${again.summary.join(' | ')}`)
        who.authorize(d!.engine.row(again.id)!)
        if (again.review === 'reviewed') fresh = again
        else why = `it is ${again.review}`
      } else {
        const r = await sendNow(review, who)
        why = d!.sent.length ? '' : (r.error ?? r.outcome)
      }
    } catch (e) {
      why = (e as Error).message
    }
    check()
    const sent = [...d!.sent]
    log.push(sent.length ? `SENT ${sent}` : why && `refused: ${why}`)
    rememberFills()
    d!.close()
    d = undefined
    // A line that only says that nobody knows what an entry filled shows nothing of it that a report could deny.
    const against = [...contradicts].flatMap(([id, when]) => (when === 'since' && (review?.operation === 'cancel' || what === 'change' ? review!.summary.some((l) => l.includes(`#${id} `) && !l.startsWith(`What the entry #${id} filled`)) || id === review!.targetOrderId : now(id)!.legs.some((l: Raw) => l.symbol === (what === 'close' ? closed.symbol : 'AAPL'))) ? [id] : []))
    /** Did no report ever say this entry's legs, and does the review say that what it filled couldn't be read? */
    const unread = (entry?: string) => !told.some((o) => String(o.id) === entry && o.legs) && !!review?.summary.some((l) => l.startsWith(`What the entry #${entry} filled couldn't be read`))
    return { sent, why, log, what, review, fresh, filled: [...filled], against, wrong, unread, unlike }
  }

  const [first, many] = process.env.ORDER_HISTORIES ? HISTORIES : [60001450, 150]
  it(
    'whatever is left out, wherever and whenever',
    async () => {
      const failed: string[] = []
      const counts: Record<string, number> = {}
      const count = (what: string) => (counts[what] = (counts[what] ?? 0) + 1)
      for (let seed = first; seed < first + many && failed.length < 20; seed++) {
        const full = await tell(seed)
        count(`${full.what}, ${full.sent.length ? 'sent' : 'refused'}`)
        if (full.unlike) failed.push(`story ${seed}: ${full.unlike}:\n  ${full.log.join('\n  ')}`)
        for (let n = full.sent.length ? 1 : 3; n; n--) {
          const gaps = await tell(seed, seed * 10 + n)
          if (gaps.sent.length) count(`${full.what}, sent with gaps`)
          if (gaps.unlike) failed.push(`story ${seed}, gaps ${n}: ${gaps.unlike}:\n  ${gaps.log.join('\n  ')}`)
          const [, entry] = /^Changed since the review: The entry #(\d+) filled [^;]*\. Nothing was sent; review it again\.$/.exec(full.why) ?? []
          if (gaps.sent.length && !full.sent.length && !gaps.unread(entry)) failed.push(`story ${seed}, gaps ${n}: in full it was refused (${full.why}):\n  ${full.log.join('\n  ')}\nand with gaps ${gaps.sent} went out:\n  ${gaps.log.join('\n  ')}`)
        }
      }
      if (process.env.ORDER_HISTORIES) console.log(JSON.stringify(counts))
      expect(failed).toEqual([])
      for (const what of ['cancel', 'cancel again', 'cancel group', 'change', 'close', 'bracket']) for (const end of ['sent', 'refused', 'sent with gaps']) expect([what, end, counts[`${what}, ${end}`]]).toEqual([what, end, expect.any(Number)])
    },
    3_600_000
  )

  /** What a review made at the moment of the send shows otherwise than the one that was sent, besides less left to fill of an order that both list, and that tastytrade shows one again just as it was last seen. */
  const shownOtherwise = (was: OrderIntent, now: OrderIntent, filled: string[]): string | undefined => {
    if (was.operation !== 'cancel') return JSON.stringify([was.summary, was.effects]) === JSON.stringify([now.summary, now.effects]) ? undefined : `${now.summary} ${JSON.stringify(now.effects)}`
    const lines = (i: OrderIntent) => new Map(i.summary.flatMap((l) => (/^#|entry #/.test(l) ? [[/^#\d+|^.*?entry #\d+/.exec(l)![0], l] as const] : [])))
    const [before, after] = [lines(was), lines(now)]
    const entry = (l?: string) => l?.replace(/filled [\d.]+ of/, 'filled of')
    for (const [name, line] of after) {
      const old = before.get(name)
      if (old === `${line}, as last seen; tastytrade doesn't show it now`) continue
      const listed = name.startsWith('#') || before.has(name.slice(name.indexOf('#')))
      if (!old || !(line === old || (listed && (name.startsWith('#') ? unmoved(line) === unmoved(old) : entry(line) === entry(old))))) return `"${line}", and not "${old}"`
    }
    for (const [name, line] of before) if (!after.has(name) && !(name.startsWith('#') && filled.includes(name.slice(1)))) return `no "${line}"`
    return undefined
  }

  it('the judge remembers which member of a group filled before a new login', async () => {
    const { review, fresh, filled } = await tell(40678, undefined, { turns: 406782, fresh: true })
    expect(filled).toEqual(['2'])
    expect(shownOtherwise(review!, fresh!, filled)).toBeUndefined()
  })

  it(
    'whenever it is told and however it is dated: what goes out is what a review made at that moment shows',
    async () => {
      const failed: string[] = []
      const counts: Record<string, number> = {}
      const count = (what: string) => (counts[what] = (counts[what] ?? 0) + 1)
      for (let seed = first; seed < first + many && failed.length < 20; seed++)
        for (let turns = seed * 10; turns < seed * 10 + 3; turns++) {
          const gaps = turns % 2 ? turns : undefined
          const { sent, review, what, log, against, wrong, unlike } = await tell(seed, gaps, { turns, fresh: false })
          count(`${what}, ${sent.length ? 'sent' : 'refused'}`)
          if (unlike) failed.push(`story ${seed}, turns ${turns}: ${unlike}:\n  ${log.join('\n  ')}`)
          if (!sent.length) continue
          if (against.length) failed.push(`story ${seed}, turns ${turns}: ${sent} went out, though the last report of #${against} says something else of its legs:\n  ${log.join('\n  ')}`)
          if (wrong) failed.push(`story ${seed}, turns ${turns}: ${sent} went out, though ${wrong}:\n  ${log.join('\n  ')}`)
          const now = await tell(seed, gaps, { turns, fresh: true })
          // Up to the send the two must have heard the same.
          const heard = (lines: string[]) => lines.slice(0, lines.indexOf('send')).join().replace(/intent [\w-]+/g, '')
          if (heard(now.log) !== heard(log)) {
            count('told in another way')
            if (process.env.ORDER_HISTORIES) console.log(`APART ${seed} ${turns}\n${log.join('\n')}\n--\n${now.log.join('\n')}`)
            continue
          }
          const other = now.fresh ? shownOtherwise(review!, now.fresh, now.filled) : `nothing: ${now.why}`
          if (other) failed.push(`story ${seed}, turns ${turns}: ${sent} went out, and a review made then shows ${other}:\n  ${log.join('\n  ')}\nand made again:\n  ${now.log.slice(now.log.indexOf('send')).join('\n  ')}`)
        }
      if (process.env.ORDER_HISTORIES) console.log(JSON.stringify(counts))
      expect(failed).toEqual([])
      for (const what of ['cancel', 'cancel again', 'cancel group', 'change', 'close', 'bracket']) for (const end of ['sent', 'refused']) expect([what, end, counts[`${what}, ${end}`]]).toEqual([what, end, expect.any(Number)])
    },
    3_600_000
  )
})

describe('what an order was seen to be for never shrinks', () => {
  const option = (strike: number, action: string, quantity: number, filled: number) => ({
    'instrument-type': 'Equity Option',
    symbol: `AAPL  270115C00${strike}000`,
    quantity: String(quantity),
    'remaining-quantity': String(quantity - filled),
    action,
    fills: filled ? [{ quantity: String(filled), 'fill-price': '1' }] : []
  })
  const buy = (quantity = 2, filled = 1) => option(100, 'Buy to Open', quantity, filled)
  const sell = (quantity = 2, filled = 1) => option(105, 'Sell to Open', quantity, filled)
  /** The legs a newer version shows. All of them are filled where it says they are for. `less`: what it lacks. */
  const SHOWS: Record<string, { legs: any[]; whole?: boolean; less?: RegExp }> = {
    'both legs': { legs: [buy(), sell()] },
    'the first leg only': { legs: [buy()], less: /leaves out Sell to Open/ },
    'the second leg only': { legs: [sell()], less: /leaves out Buy to Open/ },
    'the first leg only, filled': { legs: [buy(2, 2)], less: /leaves out Sell to Open/ },
    'the second leg only, filled': { legs: [sell(2, 2)], less: /leaves out Buy to Open/ },
    'both legs, for what filled only': { legs: [buy(1, 1), sell(1, 1)], less: /is for 1 in one and 2 in another/ },
    'one leg, for what filled only': { legs: [buy(1, 1)], less: /is for 1 in one and 2 in another|leaves out/ },
    'both legs, filled': { legs: [buy(2, 2), sell(2, 2)], whole: true }
  }
  for (const [shows, { legs, whole }] of Object.entries(SHOWS))
    for (const restarted of ['never', 'before it', 'after it'] as const)
      it(`a newer version shows ${shows}; restart ${restarted}: ${whole ? 'filled' : 'not filled, and no other cancel goes out'}`, async () => {
        const o = rawOrder({ legs: [buy(), sell()] })
        d = await desk([o])
        const lose = () => intercept((m) => { if (m === 'DELETE') { d!.sent.push('DELETE'); throw new Error('answer lost') } })
        lose()
        const accountNumber = 'A1'
        const orderId = String(o.id)
        const c = await d.engine.cancel(device(), { accountNumber, orderId })
        expect(c.outcome).toBe('unknown')
        const deletes = [...d.sent]
        const newer = { ...o, legs, 'updated-at': o['updated-at'] + 10 }
        if (restarted === 'before it') await restart([])
        d.socket().push('Order', newer)
        if (restarted === 'after it') await restart([newer])
        const text = () => orderStatusText(d!.brokerage.snapshot('A1').orders.find((x) => x.id === orderId)!)
        expect(text()).toBe(whole ? 'Filled' : SHOWS[shows].less ? 'Live, unconfirmed' : 'Live')
        // Shown as tastytrade reported it, and in doubt where a report says less than an earlier one.
        const doubt = d.brokerage.store('A1').order(orderId)!.uncertain
        if (SHOWS[shows].less) expect(doubt).toMatch(SHOWS[shows].less!)
        else expect(doubt).toBeUndefined()
        const [seen] = d.engine.view(c.id)!.broker!.orders
        expect([d.engine.view(c.id)!.outcome, seen.id, seen.status]).toEqual(whole ? ['settled', orderId, 'Filled'] : ['unknown', orderId, 'Live'])
        expect([4, undefined]).toContain(seen.quantity)
        lose()
        const next = await d.engine.cancel(device('another'), { accountNumber, orderId }).catch((e) => ({ outcome: 'refused', error: (e as Error).message }))
        expect(next.outcome).toBe('refused')
        expect(deletes).toHaveLength(1)
        expect(d.sent.filter((x) => x === 'DELETE')).toHaveLength(restarted === 'never' ? 1 : 0)
        // Nor is a change of it reviewed on part of it.
        await expect(d.engine.preview(device(), change(orderId))).rejects.toThrow()
      })

  it('a leg no version showed before is part of it from then on: the order is not filled until that is', async () => {
    const o = rawOrder({ legs: [buy(2, 2)] })
    d = await desk([o])
    d.socket().push('Order', { ...o, legs: [buy(2, 2), sell()], 'updated-at': o['updated-at'] + 10 })
    const status = () => orderStatusText(d!.brokerage.snapshot('A1').orders[0])
    expect(status()).toBe('Live, unconfirmed')
    d.socket().push('Order', { ...o, legs: [sell(2, 2)], 'updated-at': o['updated-at'] + 20 })
    expect(status()).toBe('Live, unconfirmed')
    d.broker.orders = [{ ...o, legs: [buy(2, 2), sell(2, 2)], 'updated-at': o['updated-at'] + 20 }]
    await until(() => status() === 'Filled')
  })
})

describe('a value tastytrade sent that cannot be read never decides a send', () => {
  const NUMBERS = { missing: undefined, null: null, 'an empty text': '', words: 'n/a', 'an object': {}, 'a list': ['1'], 'true': true, 'below zero': -1 }
  const position = (over: Record<string, unknown> = {}) => ({ 'account-number': 'A1', symbol: 'AAPL', 'instrument-type': 'Equity', quantity: '2', 'quantity-direction': 'Long', ...over })
  /** What tastytrade answers when asked for the positions. */
  const positions = (...items: any[]) => intercept((m, p) => m === 'GET' && p === 'positions' && { data: { items: structuredClone(items) } })
  /** Nothing goes out: a refusal with the reason. */
  const refuses = async (send: Promise<{ outcome: string; error?: string }>, why: RegExp) => {
    const before = d!.sent.length
    const r = await send.catch((e) => ({ outcome: 'refused', error: (e as Error).message }))
    expect(r).toEqual(expect.objectContaining({ outcome: 'refused', error: expect.stringMatching(why) }))
    expect(d!.sent).toHaveLength(before)
  }

  const POSITION: Record<string, Record<string, unknown>> = {
    quantity: NUMBERS,
    'quantity-direction': { missing: undefined, null: null, 'an empty text': '', 'another word': 'Sideways', 'a number': 1 },
    symbol: { missing: undefined, null: null, 'an empty text': '', 'a number': 5 }
  }
  for (const [name, request] of Object.entries({ 'a bracket': bracket, 'a close': close() }))
    for (const [field, value, what] of Object.entries(POSITION).flatMap(([field, values]) => Object.entries(values).map(([what, value]) => [field, value, what] as const)))
      it(`${name}, the position's ${field}: ${what}`, async () => {
        d = await desk()
        positions(position())
        await d.brokerage.store('A1').resync()
        const held = await d.engine.preview(device(), request)
        const other = await d.engine.preview(device(), request)
        positions(position({ [field]: value }))
        await refuses(sendNow(held), /can't be read/)
        await refuses(d.engine.preview(device(), request).then((i) => ({ outcome: i.review })), /can't be read/)
        // In a list read whole, for the state everything else is decided on.
        await d.brokerage.store('A1').resync()
        positions(position())
        await refuses(sendNow(other), /can't be read/)
        // Read again, and readable: it goes out.
        await d.brokerage.store('A1').resync()
        expect((await sendNow(await d.engine.preview(device(), request))).outcome).toBe('accepted')
      })

  it('a position the account stream sent unreadable is neither what it was nor gone', async () => {
    for (const over of [{ quantity: null }, { quantity: 'n/a' }, { 'quantity-direction': undefined }]) {
      d = await desk()
      positions(position())
      await d.brokerage.store('A1').resync()
      const [i, j] = [await d.engine.preview(device(), bracket), await d.engine.preview(device(), close())]
      const { live } = d.gate
      d.gate.live = new Promise(() => {}) // the read it starts does not come back
      const lists = () => d!.calls.filter((c) => c === 'GET orders/live').length
      const before = lists()
      d.socket().push('CurrentPosition', position(over))
      await until(() => lists() > before, 4000, 'the read it starts')
      d.gate.live = live // those of the sends do
      expect(d.brokerage.snapshot('A1').positions.map((p) => p.quantity)).toEqual([2])
      await refuses(sendNow(i), /can't be read|still loading/)
      await refuses(sendNow(j), /can't be read|still loading/)
      expect(d.brokerage.store('A1').positionClaims('AAPL')).toContain(undefined)
      d.close()
      d = undefined
    }
  })

  it('numbers in digits, a zero and no positions at all are read as what they are', async () => {
    const held: Record<string, any[]> = {
      digits: [position({ quantity: '2.0' })],
      number: [position({ quantity: 2 })],
      zero: [position({ quantity: 0, 'quantity-direction': 'Zero' })],
      'zero in digits': [position({ quantity: '0', 'quantity-direction': null })],
      none: [],
      'one in another symbol that cannot be read': [position({ symbol: 'MSFT', quantity: null })]
    }
    for (const [what, items] of Object.entries(held)) {
      d = await desk()
      positions(...items)
      await d.brokerage.store('A1').resync()
      const r = await sendNow(await d.engine.preview(device(), bracket))
      expect({ what, outcome: r.outcome, sent: d.sent }).toEqual({ what, outcome: 'accepted', sent: ['POST complex-orders'] })
      d.close()
      d = undefined
    }
    d = await desk()
    const flat = await d.engine.preview(device(), bracket)
    positions(position({ quantity: '2', 'quantity-direction': 'Short' }))
    await refuses(sendNow(flat), /The AAPL position changed since review \(0 → -2\)/)
  })

  const leg = { 'instrument-type': 'Equity', symbol: 'AAPL', quantity: '1', 'remaining-quantity': '1', action: 'Buy to Open', fills: [] }
  const legsWith = (over: Record<string, unknown>) => ({ legs: [{ ...leg, ...over }] })
  /** field: what an order says instead of a value of it that can be read. */
  const ORDER: Record<string, Record<string, Record<string, unknown>>> = {
    status: { missing: { status: undefined }, null: { status: null }, 'an empty text': { status: '' }, 'a number': { status: 4 } },
    legs: { missing: { legs: undefined }, none: { legs: [] }, 'an object': { legs: {} }, 'no symbol': legsWith({ symbol: null }), 'an unknown action': legsWith({ action: 'Hold' }) },
    quantity: Object.fromEntries(Object.entries(NUMBERS).map(([k, v]) => [k, legsWith({ quantity: v })])),
    'remaining-quantity': Object.fromEntries(Object.entries(NUMBERS).filter(([k]) => k !== 'missing' && k !== 'null').map(([k, v]) => [k, legsWith({ 'remaining-quantity': v })])),
    fills: {
      'an object': legsWith({ fills: {} }),
      ...Object.fromEntries(Object.entries(NUMBERS).map(([k, v]) => [`its quantity ${k}`, legsWith({ fills: [{ quantity: v, 'fill-price': '1' }] })]))
    },
    cancellable: { words: { cancellable: 'yes' }, 'a number': { cancellable: 1 } },
    editable: { words: { editable: 'yes' }, 'a number': { editable: 1 } },
    price: Object.fromEntries(Object.entries(NUMBERS).filter(([k]) => k !== 'below zero').map(([k, v]) => [k, { price: v }])),
    'price-effect': { missing: { 'price-effect': undefined }, 'another word': { 'price-effect': 'Free' } },
    'stop-trigger': { missing: { 'order-type': 'Stop', 'stop-trigger': undefined }, words: { 'stop-trigger': 'n/a' } },
    'order-type': { missing: { 'order-type': undefined }, 'a number': { 'order-type': 1 } },
    'time-in-force': { missing: { 'time-in-force': undefined }, 'an empty text': { 'time-in-force': '' } }
  }
  const progress = ['status', 'legs', 'quantity', 'remaining-quantity', 'fills']
  const cancel = (o: any) => d!.engine.prepareCancel(device(), { accountNumber: 'A1', orderId: String(o.id) })
  /** What a cancel's review shows of an order besides: an earlier review goes out only while it says the same. */
  const shown = ['legs', 'quantity', 'price', 'price-effect', 'order-type', 'time-in-force']
  /** Every send that rests on an order, the fields it reads of it, and for one that goes out only without a working order: a finished one, not heard of before. */
  const SENDS: Record<string, { reads: string[]; shows?: string[]; finished?: Record<string, unknown>; review: (o: any) => Promise<any> }> = {
    'a change': { reads: Object.keys(ORDER), review: (o) => d!.engine.preview(device(), { ...change(o.id), changes: { ...change(o.id).changes, price: 1.2 } }) },
    'a close in its symbol': { reads: progress, review: () => d!.engine.preview(device(), close()) },
    'a bracket in its symbol': { reads: progress, finished: { status: 'Cancelled', cancellable: false, editable: false }, review: () => d!.engine.preview(device(), bracket) },
    'a cancel': { reads: ['status'], shows: shown, review: cancel },
    'another cancel after one without an answer': {
      reads: [...progress, 'cancellable'],
      shows: shown,
      review: async (o) => {
        const first = d!.engine.list().find((i) => i.outcome === 'unknown') ?? (await d!.engine.cancel(device(), { accountNumber: 'A1', orderId: String(o.id) }))
        if (!d!.engine.view(first.id)!.cancelAgain) await d!.engine.recheck(first.id)
        return d!.engine.prepareCancelAgain(device(), { accountNumber: 'A1', intentId: first.id, clientRequestId: crypto.randomUUID() })
      }
    }
  }
  for (const [name, { reads, shows, finished, review }] of Object.entries(SENDS))
    for (const [field, values] of Object.entries(ORDER))
      for (const [what, over] of Object.entries(values))
        it(`${name}, the order's ${field}: ${what}: ${reads.includes(field) ? 'refused' : 'sent'}`, async () => {
          const o = rawOrder({ legs: [leg], ...finished })
          d = await desk(finished ? [] : [o], undefined, [long(2)])
          intercept((m, p) => {
            if (m === 'GET' && p === 'orders') return { data: { items: structuredClone(d!.broker.orders) } }
            if (m !== 'DELETE') return undefined
            d!.sent.push('DELETE')
            throw new Error('answer lost')
          })
          const i = await review(o)
          const j = await review(o)
          expect([i.review, j.review]).toEqual(['reviewed', 'reviewed'])
          const before = d.sent.length
          // Known from another read, then also in the send's and the review's own.
          const bad = { ...o, ...over, 'updated-at': o['updated-at'] + 10 }
          if (reads.includes(field)) {
            d.socket().push('Order', structuredClone(bad))
            // The list that a close reads still has the readable report from before: then they disagree.
            await refuses(sendNow(i), /can't be read|remains|reports of order #\d+ disagree/)
            d.broker.orders = [bad]
            await d.brokerage.getOrder('A1', String(o.id))
            await refuses(sendNow(j), /can't be read|remains/)
            // A review that only warns of it is not sent either.
            const warns = (x: any) => x.warnings.some((w: any) => w.code === 'uncertain_order' && w.message.includes("can't be read"))
            await refuses(review(o).then((x) => (warns(x) ? sendNow(x) : { outcome: x.review })), /can't be read|remains|cannot be cancelled again|only for orders|only while/)
          } else {
            d.broker.orders = [bad]
            await d.brokerage.getOrder('A1', String(o.id))
            if (shows?.includes(field) || (shows && over['order-type'])) {
              await refuses(sendNow(i), /^Changed since the review: #\d+ .*Nothing was sent; review it again/)
              // The next review says what can't be read, and goes out.
              await sendNow(await review(o))
            } else await sendNow(i)
            expect(d.sent).toHaveLength(before + 1)
          }
        })

  it('a missing cancellable flag still means no', async () => {
    const o = rawOrder({ legs: [leg], cancellable: undefined })
    d = await desk([o])
    intercept((m, p) => (m === 'GET' && p === 'orders' ? { data: { items: structuredClone([o]) } } : m === 'DELETE' && Promise.reject(new Error('answer lost'))))
    const first = await d.engine.cancel(device(), { accountNumber: 'A1', orderId: String(o.id) })
    await d.engine.recheck(first.id)
    expect(d.engine.view(first.id)).toMatchObject({ outcome: 'unknown', broker: { orders: [{ cancellable: false }] } })
    expect(d.engine.view(first.id)!.cancelAgain ?? []).toEqual([])
  })

  it('a finished order for an amount of money, which names no quantity, holds back no bracket', async () => {
    d = await desk([rawOrder({ status: 'Filled', 'order-type': 'Notional Market', price: undefined, legs: [{ ...leg, quantity: undefined, 'remaining-quantity': '0', fills: [{ quantity: '0.4', 'fill-price': '250' }] }] })])
    expect((await sendNow(await d.engine.preview(device(), bracket))).outcome).toBe('accepted')
  })
})

describe('a complete list of live orders that leaves one out', () => {
  const agentOf = (): EnginePrincipal => ({ ...device(), ref: { kind: 'agent', id: 'agent' }, owns: (r) => r.principal.kind === 'agent' })
  /** tastytrade's answers about that order fail, until `answers` */
  const failing = (id: unknown) => {
    let fails = true
    let reads = 0
    intercept((m, p) => {
      if (m !== 'GET' || p !== `orders/${id}`) return
      reads++
      if (fails) throw new Error('HTTP 503')
    })
    return { answers: () => (fails = false), reads: () => reads }
  }
  const settled = (id: unknown) => until(() => !d!.brokerage.store('A1').unclear(String(id)), 4000, 'the answer')
  /** a sale from outside Tasty Desk */
  const selling = (over = {}) => rawOrder({ 'price-effect': 'Credit', legs: [{ 'instrument-type': 'Equity', symbol: 'AAPL', quantity: '1', 'remaining-quantity': '1', action: 'Sell to Close', fills: [] }], ...over })

  for (const [who, sender] of [['a device', device], ['an agent', agentOf]] as const)
    for (const [how, again] of [['the second list after the start', () => d!.brokerage.store('A1').resync()], ['the list after a reconnect', () => d!.reconnect()]] as const)
      for (const omitted of [true, false])
        it(`${omitted ? 'is' : 'control: is not'} ${how}: ${who} can't close what that order may close already`, async () => {
          const sale = selling()
          d = await desk([sale], undefined, [long(1)])
          const { answers, reads } = failing(sale.id)
          if (omitted) d.broker.orders = []
          await again()
          await until(() => !d!.brokerage.accountUnavailable('A1'))
          const refused = () => expect(d!.engine.preview(sender(), close())).rejects.toThrow(/order #\d+ may already close 1/)
          await refused()
          if (!omitted) return expect(reads()).toBe(0)
          expect(orderStatusText(d.brokerage.snapshot('A1').orders[0]!)).toBe('Live, unconfirmed')
          // anything else in its symbol is held as well
          const other = await d.engine.preview(sender(), { accountNumber: 'A1', operation: 'place', order: limitBuy() })
          expect(await sendNow(other, sender())).toMatchObject({ outcome: 'refused', error: expect.stringMatching(/the last list of live orders leaves it out/) })
          await until(() => reads() > 2)
          // it works: as before
          d.broker.orders = [sale]
          answers()
          await settled(sale.id)
          await refused()
          expect(d.sent).toEqual([])
          // tastytrade says it has no such order: it is no longer listed, and still counts, also after the next list
          d.broker.orders = []
          for (let n = 0; n < 2; n++) {
            await d.brokerage.store('A1').resync()
            await settled(sale.id)
            expect(d.brokerage.snapshot('A1').orders).toEqual([])
            await refused()
          }
          expect(d.sent).toEqual([])
          // it ended: once tastytrade says so, and not before
          d.socket().push('Order', { ...sale, status: 'Cancelled', 'updated-at': Date.now() + 5 })
          expect((await sendNow(await d.engine.preview(sender(), close()), sender())).outcome).toBe('accepted')
        })

  it('goes on holding back another close when it was our own, also when tastytrade does not know that order', async () => {
    d = await desk([], undefined, [long(1)])
    const sale = await sendNow(await d.engine.preview(device(), close()))
    expect(sale.outcome).toBe('accepted')
    const id = sale.broker!.orderId!
    d.broker.orders = []
    await d.brokerage.store('A1').resync()
    await until(() => !!d!.brokerage.store('A1').recordOf(id)?.notFound)
    expect(d.brokerage.snapshot('A1').orders).toEqual([])
    for (const who of [device, agentOf]) await expect(d.engine.preview(who(), close())).rejects.toThrow(`order #${id} may already close 1`)
  })

  it('goes on holding back another close when the stream told of it, also when tastytrade does not know that order', async () => {
    d = await desk([], undefined, [long(1)])
    const store = d.brokerage.store('A1')
    d.socket().push('Order', selling({ id: 11 }))
    for (let n = 0; n < 2; n++) {
      await store.resync()
      await until(() => !!store.recordOf('11')?.notFound)
      expect(d.brokerage.snapshot('A1').orders).toEqual([])
      for (const who of [device, agentOf]) await expect(d.engine.preview(who(), close())).rejects.toThrow('order #11 may already close 1')
    }
    expect(d.sent).toEqual([])
  })

  for (const [what, over] of [
    ['a sale', {}],
    ['one that replaced another', { 'replaces-order-id': 10 }],
    ['an order in a group', { 'complex-order-id': 88, 'complex-order-tag': 'OCO::order' }],
    ['a waiting exit', { status: 'Contingent', 'complex-order-id': 88, 'complex-order-tag': 'OTOCO::profit-order' }]
  ] as const)
    for (const [after, again] of [['a new login', () => d!.newSession()], ['a restart', () => restart([])]] as const)
      it(`goes on holding back another close for a day when tastytrade does not know it, also after ${after}: ${what} from outside`, async () => {
        const now = Date.now
        const refused = async () => {
          for (const who of [device, agentOf]) await expect(d!.engine.preview(who(), close())).rejects.toThrow(/(order|bracket) #(11|88) .*, so this could open a short/)
        }
        try {
          d = await desk([], undefined, [long(1)])
          d.socket().push('Order', selling({ id: 11, ...over }))
          await d.brokerage.store('A1').resync()
          await until(() => !!d!.brokerage.store('A1').recordOf('11')?.notFound)
          await refused()
          await again()
          await refused()
          // the day counts from the answer, not from the login
          Date.now = () => now() + 23 * 3600_000
          await again()
          await refused()
          Date.now = () => now() + 25 * 3600_000
          d.brokerage.snapshot('A1')
          expect((await sendNow(await d.engine.preview(device(), close()))).outcome).toBe('accepted')
          expect(d.sent).toEqual(['POST orders'])
        } finally {
          Date.now = now
        }
      })

  for (const [after, again] of [['a new login', () => d!.newSession()], ['a restart', () => restart([])]] as const) {
    /** one sale from outside that only the stream told of, and what tastytrade says since when asked for it */
    const told = async (since?: object) => {
      d = await desk([], undefined, [long(1)])
      const sale = selling({ id: 11 })
      d.socket().push('Order', sale)
      if (since) d.broker.unlisted = [{ ...sale, ...since }]
      return sale
    }
    const reads = () => d!.calls.filter((c) => c === 'GET orders/11').length
    const refused = async () => {
      for (const who of [device, agentOf]) await expect(d!.engine.preview(who(), close())).rejects.toThrow('order #11 may already close 1')
      expect(d!.sent).toEqual([])
    }
    const store = () => d!.brokerage.store('A1')

    it(`asks after ${after} for an order that worked and that no list ever had: it holds back another close, and works`, async () => {
      await told({})
      await refused()
      const before = after === 'a restart' ? 0 : reads()
      await again()
      await settled(11)
      expect(reads()).toBeGreaterThan(before)
      expect(d!.brokerage.snapshot('A1').orders.map((x) => `${x.id} ${orderStatusText(x)}`)).toEqual(['11 Live'])
      await refused()
    })

    it(`goes on holding back another close after ${after} when tastytrade does not know the order, but today's orders had it`, async () => {
      const sale = await told()
      await store().resync()
      await until(() => !!store().recordOf('11')?.notFound)
      intercept((m, p) => m === 'GET' && p === 'orders' && { data: { items: [sale] } })
      await d!.brokerage.todayOrders('A1')
      await refused()
      await again()
      await refused()
      await until(() => !!store().recordOf('11')?.notFound)
      await refused()
    })

    for (const status of ['Filled', 'Cancelled'] as const)
      it(`asks once after ${after} for an order that was ${status} meanwhile, and lets another close go out then`, async () => {
        await told({ status, 'updated-at': Date.now() + 5 })
        await again()
        await settled(11)
        expect(store().recordOf('11')!.status).toBe(status)
        // and once only: not for each list, nor after the next login or restart
        const asked = reads()
        expect(asked).toBe(1)
        await store().resync()
        await again()
        await store().resync()
        expect(reads()).toBe(after === 'a restart' ? 0 : asked)
        expect((await sendNow(await d!.engine.preview(device(), close()))).outcome).toBe('accepted')
        expect(d!.sent).toEqual(['POST orders'])
      })

    it(`does not ask after ${after} for an order that tastytrade did not know more than a day ago, nor count it`, async () => {
      const now = Date.now
      try {
        await told()
        await store().resync()
        await until(() => !!store().recordOf('11')?.notFound)
        const before = reads()
        Date.now = () => now() + 25 * 3600_000
        await again()
        await store().resync()
        expect(reads()).toBe(after === 'a restart' ? 0 : before)
        expect((await sendNow(await d!.engine.preview(device(), close()))).outcome).toBe('accepted')
      } finally {
        Date.now = now
      }
    })
  }

  const row = async (o: any) => {
    intercept((m, p) => m === 'GET' && p === 'orders' && { data: { items: [o] } })
    await d!.brokerage.todayOrders('A1')
  }
  /** What tastytrade told of `sale` before the login; the answer to the server's own read of it is still out. Returns all there is to it. */
  const doubts: Record<string, (sale: any) => unknown> = {
    works: () => {},
    'is in doubt for a leg': (sale) => {
      const whole = { ...sale, legs: [...sale.legs, { ...sale.legs[0], symbol: 'MSFT' }] }
      d!.socket().push('Order', { ...whole, 'updated-at': sale['updated-at'] - 5 })
      return whole
    },
    'is in doubt for its quantity': (sale) => {
      d!.socket().push('Order', { ...sale, legs: [{ ...sale.legs[0], 'remaining-quantity': '0' }] })
      return { ...sale, legs: [{ ...sale.legs[0], quantity: '2' }] }
    },
    'is in doubt for its status': (sale) => row({ ...sale, status: 'Cancel Requested', 'updated-at': sale['updated-at'] - 5 }),
    'was left out of a list': () => d!.brokerage.store('A1').resync(),
    'tastytrade did not know': async () => {
      let first = true
      intercept((m, p) => {
        if (m !== 'GET' || p !== 'orders/11' || !first) return
        first = false
        throw new ApiError('Order not found', 404)
      })
      await d!.brokerage.store('A1').resync()
      await until(() => !!d!.brokerage.store('A1').recordOf('11')?.notFound)
    }
  }
  const listed = (o: any) => void (d!.broker.orders = [o])
  /** What comes with the first list of the new session, and after it. */
  const news: Record<string, { first?: (o: any) => unknown; then?: (o: any) => unknown }> = {
    'nothing': {},
    'today’s orders have it': { then: row },
    'its first list has it': { first: listed },
    'the next list has it': { then: (o) => (listed(o), d!.brokerage.store('A1').resync()) },
    'the next list leaves it out too': { then: () => d!.brokerage.store('A1').resync() },
    'tastytrade answers for it': {}
  }

  for (const [kind, over] of Object.entries({ 'a sale': {}, 'one that replaced another': { 'replaces-order-id': 10 }, 'an order in a group': { 'complex-order-id': 88, 'complex-order-tag': 'OCO::order' } }))
    for (const [doubt, doubted] of Object.entries(doubts))
      it(`means the same in a new session as in the one before: ${kind} that ${doubt}`, async () => {
        const listAgain = () => d!.brokerage.store('A1').resync()
        /** Everything shown, known and sent, with `again` as the start of the session or no more than a list. */
        const all = async (what: string, again: () => unknown) => {
          const answer = Promise.withResolvers<void>()
          answersWait = answer.promise
          answersWait.catch(() => {})
          d = await desk([], undefined, [long(1)])
          const sale = selling({ id: 11, ...over })
          d.broker.unlisted = [sale]
          d.socket().push('Order', sale)
          const whole = ((await doubted(sale)) as any) ?? sale
          d.broker.unlisted = [whole]
          const said: unknown[] = []
          const look = () => {
            const { status, uncertain, missingLegs, notFound } = d!.brokerage.store('A1').recordOf('11')!
            said.push({ listed: d!.brokerage.snapshot('A1').orders.map((x) => [x.id, orderStatusText(x), x.uncertain]), status, uncertain, missingLegs, notFound })
          }
          news[what]!.first?.(whole)
          await again()
          look()
          await news[what]!.then?.(whole)
          if (what === 'tastytrade answers for it') {
            answer.resolve()
            // a restart lists twice: an answer asked for before the second list settles nothing, and the order is asked for again
            await settled(11)
          } else await new Promise((r) => setTimeout(r, 15))
          look()
          // A close asks for the order itself, and waits for that: from here on the reads fail.
          answer.reject(new Error('HTTP 503'))
          for (const request of [{ accountNumber: 'A1', operation: 'place' as const, order: limitBuy() }, close()])
            said.push(await (async () => sendNow(await d!.engine.preview(device(), request)))().then((r) => [r.outcome, r.error], (e) => (e as Error).message))
          said.push(d.sent)
          d.close()
          d = undefined
          answer.resolve()
          return said
        }
        for (const what of Object.keys(news)) {
          const same = await all(what, listAgain)
          expect({ after: 'a new login', what, said: await all(what, () => d!.newSession()) }).toEqual({ after: 'a new login', what, said: same })
          expect({ after: 'a restart', what, said: await all(what, () => restart(d!.broker.orders)) }).toEqual({ after: 'a restart', what, said: same })
        }
      }, 20_000)

  it('an uncertain order holds back another close however long it takes', async () => {
    const now = Date.now
    try {
      d = await desk([], undefined, [long(1)])
      failing(11)
      d.socket().push('Order', selling({ id: 11 }))
      await d.brokerage.store('A1').resync()
      Date.now = () => now() + 72 * 3600_000
      await d.newSession()
      await expect(d.engine.preview(device(), close())).rejects.toThrow(/#11/)
      expect(d.sent).toEqual([])
    } finally {
      Date.now = now
    }
  })

  for (const [what, over] of [['an order', {}], ['an exit', { 'complex-order-id': 88, 'complex-order-tag': 'OCO::order' }]] as const)
    for (const says of ['its report', 'only our own change'])
      it(`counts once with ${what} that shows again, when tastytrade does not know the one that replaced it: ${says} says that it did`, async () => {
        const o = selling(over)
        const next = { ...o, id: 11, price: '1.1', 'complex-order-id': undefined, 'complex-order-tag': undefined, ...(says === 'its report' && { 'replaces-order-id': o.id }) }
        d = await desk([o], undefined, [long(2)])
        const store = d.brokerage.store('A1')
        intercept((m, p, _query, _usual, body) => {
          if (m === 'GET' || !p.startsWith(`orders/${o.id}`)) return
          return { data: p.endsWith('/dry-run') ? { order: { ...o, ...body }, 'buying-power-effect': { 'change-in-buying-power': '1', 'change-in-buying-power-effect': 'Debit' } } : { ...next, ...body } }
        })
        if (says !== 'its report') expect((await sendNow(await d.engine.preview(device(), { ...change(o.id), changes: { ...change(o.id).changes, priceEffect: 'Credit' } }))).outcome).toBe('accepted')
        d.socket().push('Order', next)
        await store.resync()
        await until(() => !!store.recordOf('11')?.notFound)
        expect(store.openOrders().map((x) => x.id)).toEqual([String(o.id), '11'])
        await expect(d.engine.preview(device(), close(2))).rejects.toThrow(/You hold 2 AAPL and order #\d+ may already close 1, so/)
        expect((await sendNow(await d.engine.preview(device(), close()))).outcome).toBe('accepted')
      })

  for (const what of ['a check', 'a read of that order'])
    it(`says nothing any more once its login ended: ${what} that was still out`, async () => {
      const o = rawOrder()
      d = await desk([o])
      const [asked, held] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
      const path = what === 'a check' ? 'orders/live' : `orders/${o.id}`
      let out = false
      intercept(async (m, p) => {
        if (m !== 'GET' || p !== path || out) return
        out = true
        asked.resolve()
        await held.promise
        if (p !== 'orders/live') throw new ApiError('Order not found', 404)
        return { data: { items: [] } }
      })
      let check: Promise<unknown> | undefined
      if (what === 'a check') check = d.brokerage.scanOrders('A1', '2026-01-01').catch(() => {})
      else {
        d.broker.orders = []
        await d.brokerage.store('A1').resync()
      }
      await asked.promise
      d.broker.orders = [o]
      await d.newSession()
      await settled(o.id)
      held.resolve()
      await check
      await new Promise((r) => setTimeout(r, 20))
      expect(d.brokerage.snapshot('A1').orders.map((x) => `${x.id} ${orderStatusText(x)}`)).toEqual([`${o.id} Live`])
      savedAsHeld(d)
    })

  /** o was changed from here. Only that says which order took its place, as far as tastytrade's reports go. */
  async function changed() {
    const o = rawOrder()
    d = await desk([o])
    const i = await sendNow(await d.engine.preview(device(), change(o.id)))
    const to = i.broker!.orderId!
    const next = rawOrder({ id: Number(to), price: '1.1' })
    d.socket().push('Order', next)
    const said = () => orderStatusText(d!.engine.view(i.id)!.broker!.orders.find((x) => x.id === to)!)
    /** The orders shown as working, in the apps' words. */
    const working = () => {
      const { orders } = d!.brokerage.snapshot('A1')
      const { works, maybeReplacedText } = replacements({ orders, intents: [d!.engine.view(i.id)!] })
      return orders.filter(works).map((x) => `${x.id} ${maybeReplacedText(x) ?? orderStatusText(x)}`)
    }
    /** While the new order is in doubt, the old one may still work. */
    const both = [`${to} Live, unconfirmed`, `${o.id} Not known whether it still works · change #${to} unconfirmed`]
    await until(() => said() === 'Live')
    expect(working()).toEqual([`${to} Live`])
    const { answers, reads } = failing(to)
    d.broker.orders = [o]
    return { o, to, next, i, said, working, both, answers, reads }
  }

  for (const [what, status] of [['rejected', 'Rejected'], ['not known to tastytrade', undefined]] as const)
    it(`and has the one that we changed to it: the new one was ${what}, so the old one works, and can be cancelled`, async () => {
      const { o, to, next, said, working, both, answers } = await changed()
      await d!.brokerage.store('A1').resync()
      expect(said()).toBe('Live, unconfirmed')
      expect(working()).toEqual(both)
      if (status) intercept((m, p) => m === 'GET' && p === `orders/${to}` && { data: { ...next, status, 'updated-at': Date.now() } })
      answers()
      await settled(to)
      expect(working()).toEqual([`${o.id} Live`])
      expect(said()).toBe(status ?? 'Live, unconfirmed')
      await sendNow(await d!.engine.prepareCancel(device(), { accountNumber: 'A1', orderId: String(o.id) }))
      expect(d!.sent.at(-1)).toBe(`DELETE orders/${o.id}`)
      // and it stays so after a restart
      if (status) return
      await restart([o])
      expect(d!.brokerage.store('A1').recordOf(to)).toMatchObject({ status: 'Live', notFound: true })
      // unless tastytrade reports it after all
      d!.socket().push('Order', { ...next, 'updated-at': Date.now() })
      expect(d!.brokerage.store('A1').recordOf(to)!.notFound).toBeUndefined()
      expect(orderStatusText(d!.brokerage.store('A1').recordOf(to)!)).toBe('Live')
    })

  it('and has the one that we changed to it: no order goes out in its symbol because today\'s orders or a check say that the new one works', async () => {
    const { o, to, next, i, working, both, answers, reads } = await changed()
    await d!.brokerage.store('A1').resync()
    intercept((m, p) => m === 'GET' && p === 'orders' && { data: { items: [o, next] } })
    const buy = async () => sendNow(await d!.engine.preview(device(), { accountNumber: 'A1', operation: 'place', order: limitBuy() }))
    const sent = d!.sent.length
    for (const ask of [() => d!.brokerage.todayOrders('A1'), () => d!.engine.recheck(i.id)]) {
      await ask()
      expect(working()).toEqual(both)
      expect(await buy()).toMatchObject({ outcome: 'refused', error: expect.stringMatching(/the last list of live orders leaves it out/) })
    }
    expect(d!.sent).toHaveLength(sent)
    const n = reads()
    await until(() => reads() > n)
    d!.broker.orders = [o, next]
    answers()
    await settled(to)
    expect(working()).toEqual([`${to} Live`])
    expect((await buy()).outcome).toBe('accepted')
  })

  it('and has the one that we changed to it: the new one works, and its own request says how sure that is', async () => {
    const { o, to, next, said, working, both, answers } = await changed()
    await d!.reconnect()
    await until(() => said() === 'Live, unconfirmed')
    expect(working()).toEqual(both)
    d!.broker.orders = [{ ...o, status: 'Cancelled', 'updated-at': Date.now() }, next]
    answers()
    await until(() => said() === 'Live')
    expect(working()).toEqual([`${to} Live`])
  })
})
