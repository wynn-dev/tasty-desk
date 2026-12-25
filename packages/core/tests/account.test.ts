import { describe, expect, it, vi } from 'vitest'
import { AccountStore, compareOrder } from '../src/account'
import { mapOrder, mapPosition, TastyApi } from '../src/api/tasty'
import { Brokerage, classifyAck, mapDryRun } from '../src/brokerage'
import type { Transport } from '../src/api/http'
import type { Order } from '../src/types'

const rawOrder = (id: number, status: string, updated: number, acct = 'A1', ext?: string) => ({
  id,
  'account-number': acct,
  status,
  'order-type': 'Limit',
  'time-in-force': 'Day',
  price: '1.00',
  'price-effect': 'Debit',
  'underlying-symbol': 'AAPL',
  'updated-at': updated,
  'external-identifier': ext,
  legs: [{ 'instrument-type': 'Equity', symbol: 'AAPL', quantity: '1', action: 'Buy to Open', fills: [] }]
})
const rawPos = (acct: string, symbol: string, qty: number, updated?: string) => ({
  'account-number': acct,
  symbol,
  'instrument-type': 'Equity',
  'underlying-symbol': symbol,
  quantity: String(qty),
  'quantity-direction': 'Long',
  'average-open-price': '1',
  'close-price': '1',
  multiplier: 1,
  'updated-at': updated
})

function deferred<T>() {
  let resolve!: (v: T) => void
  const promise = new Promise<T>((r) => (resolve = r))
  return { promise, resolve }
}

/** A transport whose responses a test controls per path. */
function scripted(routes: Record<string, (q: any) => unknown | Promise<unknown>>): Transport & { calls: string[] } {
  const calls: string[] = []
  return {
    calls,
    async request(method: string, path: string, opts: { query?: any } = {}) {
      calls.push(`${method} ${path}${opts.query?.['page-offset'] !== undefined ? `#${opts.query['page-offset']}` : ''}`)
      const h = routes[`${method} ${path}`]
      if (!h) throw new Error(`no route ${method} ${path}`)
      return h(opts.query ?? {})
    },
    async accessToken() {
      return 't'
    },
    close() {}
  } as Transport & { calls: string[] }
}

const resolver = { resolveTyped: async (s: string) => ({ streamerSymbol: s }) } as never

describe('AccountStore resync (finding #8)', () => {
  it('keeps a Filled that streamed in while an older REST snapshot was in flight', async () => {
    const live = deferred<unknown>()
    const t = scripted({
      'GET /accounts/A1/balances': () => ({ data: { 'net-liquidating-value': '1' } }),
      'GET /accounts/A1/positions': () => ({ data: { items: [] } }),
      'GET /accounts/A1/orders/live': () => live.promise
    })
    const store = new AccountStore('A1', new TastyApi(t), resolver, () => [], () => {})
    const p = store.resync()
    // the stream says Filled at t=200 while REST is still answering with Live at t=100
    store.apply({ type: 'Order', data: rawOrder(7, 'Filled', 200) })
    live.resolve({ data: { items: [rawOrder(7, 'Live', 100)] }, pagination: { 'total-pages': 1 } })
    await p
    expect(store.order('7')?.status).toBe('Filled')
    store.dispose()
  })

  it('never regresses a terminal order, even with equal or missing timestamps', () => {
    const o = (status: string, updatedAt?: number): Order => ({ id: '1', accountNumber: 'A1', status: status as Order['status'], orderType: 'Limit', timeInForce: 'Day', underlying: 'X', legs: [], cancellable: false, editable: false, updatedAt })
    expect(compareOrder(o('Filled', 100), o('Live', 300))).toBe('keep')
    expect(compareOrder(o('Live', 100), o('Received'))).toBe('keep')
    expect(compareOrder(o('Live', 100), o('Live', 50))).toBe('keep')
    expect(compareOrder(o('Live', 100), o('Cancelled', 100))).toBe('take')
    expect(compareOrder(o('Cancel Requested', 100), o('Replace Requested', 100))).toBe('conflict')
  })

  it('an HTTP acknowledgement does not overwrite newer stream state', () => {
    const store = new AccountStore('A1', new TastyApi(scripted({})), resolver, () => [], () => {})
    store.apply({ type: 'Order', data: rawOrder(9, 'Filled', 500) })
    store.upsertOrder(mapOrder(rawOrder(9, 'Received', 400)))
    expect(store.order('9')?.status).toBe('Filled')
    store.dispose()
  })

  // the apps get a snapshot every 50 ms at most: a new order can be taken on and end between two of them
  it('says of a new order that ended that it had been taken on, whichever report of it came first', () => {
    const after = (...reports: [string, number][]) => {
      const store = new AccountStore('A1', new TastyApi(scripted({})), resolver, () => [], () => {})
      for (const [status, at] of reports) store.apply({ type: 'Order', data: { ...rawOrder(2, status, Date.now() + at), 'replaces-order-id': 1 } })
      const o = store.snapshot().orders[0]!
      store.dispose()
      return [o.status, o.takenOn]
    }
    expect(after(['Live', 100], ['Cancelled', 200])).toEqual(['Cancelled', true])
    expect(after(['Live', 100], ['Cancelled', 200], ['Cancelled', 300])).toEqual(['Cancelled', true])
    expect(after(['Cancelled', 200], ['Live', 100])).toEqual(['Cancelled', true])
    expect(after(['Live', 100])).toEqual(['Live', undefined])
    expect(after(['Cancelled', 200])).toEqual(['Cancelled', undefined])
  })

  it('sends out an order again only when it shows something new, however it is heard again', () => {
    vi.useFakeTimers()
    try {
      const sent: string[] = []
      const store = new AccountStore('A1', new TastyApi(scripted({})), resolver, () => [], (s) => sent.push(...s.orders.map((o) => `${o.status} ${o.price}`)))
      const after = (does: () => unknown) => (does(), vi.advanceTimersByTime(1000), sent.splice(0))
      const now = Date.now()
      const live = mapOrder(rawOrder(7, 'Live', now))
      const stream = (raw: unknown) => store.apply({ type: 'Order', data: raw } as never)
      expect(after(() => store.upsertOrder(live))).toEqual(['Live 1'])
      for (const again of [() => store.upsertOrder(live), () => store.hearOrder(live, store.readMark), () => store.observeOrder(live, store.readMark), () => stream(rawOrder(7, 'Live', now))]) expect(after(again)).toEqual([])
      expect(after(() => store.observeOrder(mapOrder({ ...rawOrder(7, 'Live', now + 1), price: '2.00' }), store.readMark))).toEqual(['Live 2'])
      expect(after(() => stream({ ...rawOrder(7, 'Filled', now + 2), price: '2.00' }))).toEqual(['Filled 2'])
      store.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('a first report that leaves out whether the order can be cancelled gives it a Cancel, also when the older answer to the send comes later', () => {
    const store = new AccountStore('A1', new TastyApi(scripted({})), resolver, () => [], () => {})
    const listed = () => store.snapshot().orders.map((o) => [o.status, o.cancellable])
    store.apply({ type: 'Order', data: rawOrder(7, 'Live', 500) })
    expect(listed()).toEqual([['Live', true]])
    store.upsertOrder(mapOrder({ ...rawOrder(7, 'Received', 400), cancellable: true }))
    expect(listed()).toEqual([['Live', true]])
    store.apply({ type: 'Order', data: { ...rawOrder(7, 'Live', 600), cancellable: false } })
    expect(listed()).toEqual([['Live', false]])
    store.dispose()
  })

  it('a refused cancel gives a working order its Cancel back, also when the reports leave out whether it can be cancelled', () => {
    const store = new AccountStore('A1', new TastyApi(scripted({})), resolver, () => [], () => {})
    const says = (status: string, at: number, cancellable?: boolean) => {
      store.apply({ type: 'Order', data: { ...rawOrder(7, status, at), cancellable } })
      const [o] = store.snapshot().orders
      return [o!.status, o!.cancellable]
    }
    expect(says('Live', 100, true)).toEqual(['Live', true])
    for (const [n, asked] of ['Cancel Requested', 'Replace Requested'].entries()) {
      expect(says(asked, 200 + 10 * n, false)).toEqual([asked, false])
      expect(says(asked, 201 + 10 * n)).toEqual([asked, false])
      expect(says('Live', 202 + 10 * n)).toEqual(['Live', true])
      expect(says('Live', 203 + 10 * n)).toEqual(['Live', true])
    }
    store.dispose()
  })

  it('goes by the newest report that says whether the order can be cancelled, in whatever order they come and whichever is kept', () => {
    const after = (...reports: object[]) => {
      const store = new AccountStore('A1', new TastyApi(scripted({})), resolver, () => [], () => {})
      for (const r of reports) store.apply({ type: 'Order', data: r } as never)
      const [o] = store.snapshot().orders
      store.dispose()
      return [o!.status, o!.updatedAt, o!.cancellable]
    }
    const live = (at: number, cancellable?: boolean, over = {}) => ({ ...rawOrder(7, 'Live', at), cancellable, ...over })
    const received = { ...rawOrder(7, 'Received', 100), cancellable: false }
    const [no, yes, none] = [live(100, false), live(200, true), live(300)]
    for (const reports of [[no, yes, none], [no, none, yes], [yes, no, none], [yes, none, no], [none, no, yes], [none, yes, no], [received, none, yes], [received, yes, none]]) expect(after(...reports)).toEqual(['Live', 300, true])
    const later = live(200, false)
    for (const reports of [[live(100, true), later, none], [live(100, true), none, later], [none, later, live(100, true)]]) expect(after(...reports)).toEqual(['Live', 300, false])
    // One that leaves out the legs isn't kept, but says it all the same.
    expect(after(no, live(200, true, { legs: [] }), none)).toEqual(['Live', 300, true])
    expect(after(live(100, true), live(200, false, { legs: [] }), none)).toEqual(['Live', 300, false])
  })

  it.each(['Filled', 'Cancelled'])('a %s order can never be cancelled in the lists, also when its report says that it can', (status) => {
    const store = new AccountStore('A1', new TastyApi(scripted({})), resolver, () => [], () => {})
    const now = Date.now()
    const ended = { ...rawOrder(7, status, now), cancellable: true }
    const listed = () => store.snapshot().orders.map((o) => [o.status, o.cancellable])
    store.apply({ type: 'Order', data: { ...rawOrder(7, 'Live', now - 100), cancellable: true } })
    expect(listed()).toEqual([['Live', true]])
    store.apply({ type: 'Order', data: ended })
    expect(listed()).toEqual([[status, false]])
    // today's orders, for the apps and the agents
    expect(store.inList(mapOrder(ended))).toMatchObject({ status, cancellable: false })
    store.dispose()
  })

  it('uses only reported sizes or exact futures terms across position updates and reads', async () => {
    const call = { ...rawPos('A1', 'SPY   270115C00670000', 2), 'instrument-type': 'Equity Option', multiplier: undefined }
    const next = { ...call, symbol: 'SPY   270115C00675000' }
    const future = { ...call, symbol: '/ESH7', 'instrument-type': 'Future' }
    const items = [call, next, future, { ...future, symbol: '/ESM7' }]
    const t = scripted({
      'GET /accounts/A1/balances': () => ({ data: {} }),
      'GET /accounts/A1/positions': () => ({ data: { items } }),
      'GET /accounts/A1/orders/live': () => ({ data: { items: [] } })
    })
    const resolveTyped = async (symbol: string, instrumentType: string) => ({
      symbol: symbol.startsWith('/') ? '/ESH7' : symbol, instrumentType, streamerSymbol: symbol,
      multiplier: instrumentType === 'Future' ? 50 : 100
    })
    const store = new AccountStore('A1', new TastyApi(t), { resolveTyped } as never, () => [], () => {})
    const sizes = () => store.snapshot().positions.map((p) => p.multiplier)
    await store.resync()
    expect(sizes()).toEqual([undefined, undefined, 50, undefined])
    store.apply({ type: 'CurrentPosition', data: { ...call, multiplier: '25' } })
    store.apply({ type: 'CurrentPosition', data: { ...call, multiplier: 'bad' } })
    expect(sizes()).toEqual([25, undefined, 50, undefined])
    store.askPositions()([mapPosition({ ...next, multiplier: 10, quantity: 3 })])
    expect(sizes()).toEqual([25, 10, 50, undefined])
    expect(store.positionClaims(next.symbol)).toEqual([2, 3])
    await store.resync()
    expect(sizes()).toEqual([25, 10, 50, undefined])
    store.dispose()
  })

  it('a deleted position stays deleted against an older REST snapshot (tombstone)', async () => {
    const pos = deferred<unknown>()
    const t = scripted({
      'GET /accounts/A1/balances': () => ({ data: {} }),
      'GET /accounts/A1/positions': () => pos.promise,
      'GET /accounts/A1/orders/live': () => ({ data: { items: [] } })
    })
    const store = new AccountStore('A1', new TastyApi(t), resolver, () => [], () => {})
    const p = store.resync()
    store.apply({ type: 'CurrentPosition', data: rawPos('A1', 'AAPL', 0, '2026-12-21T15:00:05Z') })
    pos.resolve({ data: { items: [rawPos('A1', 'AAPL', 100, '2026-12-21T15:00:00Z')] } })
    await p
    expect(store.quantityOf('AAPL')).toBe(0)
    store.dispose()
  })
})

describe('Brokerage accounts (findings #1, #7)', () => {
  function twoAccounts(slowA?: Promise<unknown>) {
    return scripted({
      'GET /customers/me/accounts': () => ({
        data: {
          items: [
            { account: { 'account-number': 'A1' }, 'authority-level': 'owner' },
            { account: { 'account-number': 'B2' }, 'authority-level': 'read-only' }
          ]
        }
      }),
      'GET /accounts/A1/balances': async () => (await slowA, { data: { 'net-liquidating-value': '111' } }),
      'GET /accounts/B2/balances': () => ({ data: { 'net-liquidating-value': '222' } }),
      'GET /accounts/A1/positions': async () => (await slowA, { data: { items: [rawPos('A1', 'AAPL', 5)] } }),
      'GET /accounts/B2/positions': () => ({ data: { items: [rawPos('B2', 'MSFT', 7)] } }),
      'GET /accounts/A1/orders/live': () => ({ data: { items: [] } }),
      'GET /accounts/B2/orders/live': () => ({ data: { items: [] } })
    })
  }

  it('an account that failed to load is not available for trading even though the brokerage is ready (H7)', async () => {
    const t = twoAccounts()
    const orig = t.request.bind(t)
    t.request = (async (m: string, p: string, o?: any) => {
      if (p === '/accounts/B2/positions') throw new Error('HTTP 500')
      return orig(m, p, o)
    }) as typeof t.request
    const b = new Brokerage({ env: 'mock', transport: t, streamerUrl: 'ws://127.0.0.1:1/none', onStatus: () => {}, onAccount: () => {} })
    await b.start()
    expect(b.isReady).toBe(true)
    expect(b.accountUnavailable('B2')).toMatch(/did not load/)
    // A1 loaded, but its account stream is not connected: not synchronized either
    expect(b.accountUnavailable('A1')).toMatch(/account stream/)
    b.stop()
  })

  it('keeps one store per account; a snapshot never mixes accounts', async () => {
    const b = new Brokerage({ env: 'mock', transport: twoAccounts(), streamerUrl: 'ws://127.0.0.1:1/none', onStatus: () => {}, onAccount: () => {} })
    await b.start()
    expect(b.snapshot('A1').positions.map((p) => p.symbol)).toEqual(['AAPL'])
    expect(b.snapshot('B2').positions.map((p) => p.symbol)).toEqual(['MSFT'])
    expect(b.snapshot('B2').balances?.netLiq).toBe(222)
    expect(() => b.store('Z9')).toThrow(/not on this tastytrade login/)
    b.stop()
  })

  it('keeps the authority level and derives who may trade', async () => {
    const b = new Brokerage({ env: 'mock', transport: twoAccounts(), streamerUrl: 'ws://127.0.0.1:1/none', onStatus: () => {}, onAccount: () => {} })
    await b.start()
    expect(b.account('A1')).toMatchObject({ authorityLevel: 'owner', canTrade: true })
    expect(b.account('B2')).toMatchObject({ authorityLevel: 'read-only', canTrade: false })
    b.stop()
  })
})

describe('pagination (finding #14)', () => {
  it('fetches every page and only then calls the list complete', async () => {
    const t = scripted({
      'GET /accounts/A1/orders': (q) => ({
        data: { items: q['page-offset'] === 0 ? [rawOrder(1, 'Filled', 1)] : [rawOrder(2, 'Filled', 2, 'A1', 'td-x')] },
        pagination: { 'per-page': 200, 'page-offset': q['page-offset'], 'total-pages': 2 }
      })
    })
    const r = await new TastyApi(t).ordersSince('A1', '2026-12-20')
    expect(r.complete).toBe(true)
    expect(r.orders.map((o) => o.id)).toEqual(['1', '2'])
    expect(t.calls).toEqual(['GET /accounts/A1/orders#0', 'GET /accounts/A1/orders#1'])
  })

  it('a failed second page is incomplete, never "not found"', async () => {
    const t = scripted({
      'GET /accounts/A1/orders': (q) => {
        if (q['page-offset'] === 1) throw new Error('boom')
        return { data: { items: [rawOrder(1, 'Filled', 1)] }, pagination: { 'total-pages': 3 } }
      }
    })
    const r = await new TastyApi(t).ordersSince('A1', '2026-12-20')
    expect(r.complete).toBe(false)
  })

  it('a full page without pagination info is not proof of the end', async () => {
    const items = Array.from({ length: 200 }, (_, i) => rawOrder(i + 1, 'Filled', i))
    let n = 0
    const t = scripted({ 'GET /accounts/A1/orders': () => (n++ ? { data: { items: [] } } : { data: { items } }) })
    const r = await new TastyApi(t).ordersSince('A1', '2026-12-20')
    expect(r.orders).toHaveLength(200)
    expect(r.complete).toBe(true) // the empty second page ends it
    expect(n).toBe(2)
  })
})

/** The request `rawOrder(0, 'Received', 1)` answers. */
const DRY_BODY = {
  'order-type': 'Limit',
  'time-in-force': 'Day',
  price: '1.00',
  'price-effect': 'Debit',
  legs: [{ 'instrument-type': 'Equity', symbol: 'AAPL', quantity: 1, action: 'Buy to Open' }]
}

describe('response validation (finding #5)', () => {
  it('a 2xx submit without an order id is unknown, not ok', () => {
    expect(classifyAck({ kind: 'place', account: 'A1', body: {} }, { data: {} }).kind).toBe('unknown')
    expect(classifyAck({ kind: 'place', account: 'A1', body: {} }, {}).kind).toBe('unknown')
    expect(classifyAck({ kind: 'place', account: 'A1', body: {} }, { data: { order: rawOrder(5, 'Received', 1) } })).toMatchObject({ kind: 'acknowledged', orderId: '5' })
    expect(classifyAck({ kind: 'bracket', account: 'A1', body: {} }, { data: { 'complex-order': { id: 3 } } }).kind).toBe('unknown')
    expect(classifyAck({ kind: 'replace', account: 'A1', orderId: '1', body: {} }, { data: {} }).kind).toBe('unknown')
  })

  it('a malformed dry-run throws instead of passing', () => {
    const sent = { account: 'A1', kind: 'place' as const, body: DRY_BODY }
    expect(() => mapDryRun({}, sent)).toThrow(/Malformed/)
    expect(() => mapDryRun({ data: { warnings: [] } }, sent)).toThrow(/Malformed/)
    expect(() => mapDryRun('garbage', sent)).toThrow(/Malformed/)
    const bpe = { 'change-in-buying-power': '10', 'change-in-buying-power-effect': 'Debit' }
    expect(mapDryRun({ data: { order: rawOrder(0, 'Received', 1), 'buying-power-effect': bpe } }, sent)).toMatchObject({ ok: true, buyingPowerChange: -10 })
  })
})

describe('response validation is endpoint-specific and correlated (H11)', () => {
  const bpe = { 'change-in-buying-power': '10', 'change-in-buying-power-effect': 'Debit' }
  const body = { 'external-identifier': 'td-x', 'order-type': 'Limit', legs: [{ symbol: 'AAPL' }] }

  it('empty order and buying-power objects do not pass a dry-run', () => {
    expect(() => mapDryRun({ data: { order: {}, 'buying-power-effect': {} } }, { account: 'A1', kind: 'place', body: DRY_BODY })).toThrow(/Malformed/)
    expect(() => mapDryRun({ data: { order: {}, 'buying-power-effect': bpe } }, { account: 'A1', kind: 'place', body: DRY_BODY })).toThrow(/Malformed/)
    expect(() => mapDryRun({ data: { order: rawOrder(0, 'Received', 1), 'buying-power-effect': {} } }, { account: 'A1', kind: 'place', body: DRY_BODY })).toThrow(/Malformed/)
    // a dry-run answered for another account is not this order's review
    expect(() => mapDryRun({ data: { order: rawOrder(0, 'Received', 1, 'B2'), 'buying-power-effect': bpe } }, { account: 'A1', kind: 'place', body: DRY_BODY })).toThrow(/another account/)
    // complex: needs the group
    expect(() => mapDryRun({ data: { 'complex-order': {}, 'buying-power-effect': bpe } }, { account: 'A1', kind: 'bracket', body: DRY_BODY })).toThrow(/Malformed/)
  })

  it('a placement ack naming another account, or another external id, is unknown', () => {
    const op = { kind: 'place' as const, account: 'A1', body }
    expect(classifyAck(op, { data: { order: rawOrder(5, 'Received', 1, 'B2', 'td-x') } })).toMatchObject({ kind: 'unknown', reason: expect.stringMatching(/account B2/) })
    expect(classifyAck(op, { data: { order: rawOrder(5, 'Received', 1, 'A1', 'td-other') } }).kind).toBe('unknown')
    expect(classifyAck(op, { data: { order: { ...rawOrder(5, 'Received', 1, 'A1'), 'external-identifier': undefined } } }).kind).toBe('unknown')
    expect(classifyAck(op, { data: { order: rawOrder(5, 'Received', 1, 'A1', 'td-x') } })).toMatchObject({ kind: 'acknowledged', orderId: '5' })
  })

  it('a bracket ack must carry its group, the trigger with our id, on our account', () => {
    const op = { kind: 'bracket' as const, account: 'A1', body: { 'trigger-order': body, orders: [] } }
    const trig = { ...rawOrder(7, 'Live', 1, 'A1', 'td-x'), 'complex-order-id': 3 }
    expect(classifyAck(op, { data: { 'complex-order': { id: 3, 'trigger-order': trig, orders: [] } } }).kind).toBe('acknowledged')
    expect(classifyAck(op, { data: { 'complex-order': { id: 3, 'trigger-order': { ...trig, 'account-number': 'B2' }, orders: [] } } }).kind).toBe('unknown')
    expect(classifyAck(op, { data: { 'complex-order': { id: 3, 'trigger-order': { ...trig, 'external-identifier': 'td-y' }, orders: [] } } }).kind).toBe('unknown')
  })

  it('a replace ack must be a new order on our account with our external id', () => {
    const op = { kind: 'replace' as const, account: 'A1', orderId: '1', body }
    expect(classifyAck(op, { data: rawOrder(9, 'Received', 1, 'A1', 'td-x') }).kind).toBe('acknowledged')
    expect(classifyAck(op, { data: rawOrder(9, 'Received', 1, 'B2', 'td-x') }).kind).toBe('unknown')
    expect(classifyAck(op, { data: rawOrder(1, 'Live', 1, 'A1', 'td-x') }).kind).toBe('unknown')
  })

  it('an empty or mismatched cancel response is unknown, not acknowledged', () => {
    const op = { kind: 'cancel' as const, account: 'A1', orderId: '5' }
    expect(classifyAck(op, {}).kind).toBe('unknown')
    expect(classifyAck(op, { data: {} }).kind).toBe('unknown')
    expect(classifyAck(op, { data: rawOrder(6, 'Cancel Requested', 1) }).kind).toBe('unknown')
    expect(classifyAck(op, { data: rawOrder(5, 'Cancel Requested', 1, 'B2') }).kind).toBe('unknown')
    expect(classifyAck(op, { data: rawOrder(5, 'Cancel Requested', 1) })).toMatchObject({ kind: 'acknowledged', orderId: '5' })
    const cx = { kind: 'cancelComplex' as const, account: 'A1', complexOrderId: '3' }
    expect(classifyAck(cx, {}).kind).toBe('unknown')
    expect(classifyAck(cx, { data: { id: 4, orders: [] } }).kind).toBe('unknown')
    expect(classifyAck(cx, { data: { id: 3, 'trigger-order': { ...rawOrder(7, 'Cancel Requested', 1), 'complex-order-id': 3 }, orders: [] } }).kind).toBe('acknowledged')
  })
})

describe('every order the broker sends is handed over before anything judges it', () => {
  class Socket {
    static last: Socket
    readyState = 0
    onopen: ((e: unknown) => void) | null = null
    onmessage: ((e: { data: string }) => void) | null = null
    onerror = null
    onclose = null
    constructor() {
      Socket.last = this
    }
    send() {}
    close() {}
  }

  it('lists, single reads, groups, answers to POST, PUT and DELETE, and stream messages; never a dry-run or another account', async () => {
    const order = (id: number, acct = 'A1') => rawOrder(id, 'Live', id, acct)
    const group = { id: 9, 'trigger-order': order(20), orders: [order(21), order(22, 'B2')] }
    const t = scripted({
      'GET /customers/me/accounts': () => ({ data: { items: [{ account: { 'account-number': 'A1' }, 'authority-level': 'owner' }] } }),
      'GET /accounts/A1/balances': () => ({ data: {} }),
      'GET /accounts/A1/positions': () => ({ data: { items: [] } }),
      'GET /accounts/A1/orders/live': () => ({ data: { items: [order(50)] } }),
      // the same order twice: the list is refused, what it showed still counts
      'GET /accounts/A1/orders': () => ({ data: { items: [order(11), order(11), null, order(12, 'B2')] } }),
      'GET /accounts/A1/orders/13': () => ({ data: order(13) }),
      'GET /accounts/A1/complex-orders/9': () => ({ data: group }),
      'POST /accounts/A1/orders': () => ({ data: { order: order(14) } }),
      'POST /accounts/A1/orders/dry-run': () => ({ data: { order: order(99) } }),
      'POST /accounts/A1/complex-orders': () => ({ data: { 'complex-order': group } }),
      'POST /accounts/A1/complex-orders/dry-run': () => ({ data: { 'complex-order': group } }),
      // answers that are not the order asked about, so the outcome is unknown
      'PUT /accounts/A1/orders/15': () => ({ data: order(15) }),
      'DELETE /accounts/A1/orders/16': () => ({ data: order(17) }),
      'DELETE /accounts/A1/complex-orders/9': () => ({ data: group })
    })
    let seen: string[] = []
    const accepted: string[] = []
    const b = new Brokerage({
      env: 'mock',
      transport: t,
      streamerUrl: 'ws://fake',
      onStatus: () => {},
      onAccount: () => {},
      onOrders: (acct, orders) => seen.push(...orders.map((o) => `${acct} ${o.id} ${o.updatedAt}`)),
      onOrder: (_a, o) => accepted.push(o.id),
      streamer: { createSocket: () => new Socket() as unknown as WebSocket }
    })
    const during = async (fn: () => unknown) => {
      seen = []
      await Promise.resolve(fn()).catch(() => {})
      return seen
    }
    const both = ['A1 20 20', 'A1 21 21']
    expect(await during(() => b.start())).toEqual(['A1 50 50'])
    expect(await during(() => b.todayOrders('A1'))).toEqual(['A1 11 11', 'A1 11 11'])
    expect(await during(() => b.getOrder('A1', '13'))).toEqual(['A1 13 13'])
    expect(await during(() => b.getComplexOrder('A1', '9'))).toEqual(both)
    expect(await during(() => b.transmit({ kind: 'place', account: 'A1', body: {} }))).toEqual(['A1 14 14'])
    expect(await during(() => b.transmit({ kind: 'bracket', account: 'A1', body: {} }))).toEqual(both)
    expect(await during(() => b.transmit({ kind: 'replace', account: 'A1', orderId: '15', body: {} }))).toEqual(['A1 15 15'])
    expect(await during(() => b.transmit({ kind: 'cancel', account: 'A1', orderId: '16' }))).toEqual(['A1 17 17'])
    expect(await during(() => b.transmit({ kind: 'cancelComplex', account: 'A1', complexOrderId: '9' }))).toEqual(both)
    expect(await during(() => b.dryRun('A1', 'place', {}))).toEqual([])
    expect(await during(() => b.dryRun('A1', 'bracket', {}))).toEqual([])
    // a stream version older than the one the store holds
    accepted.length = 0
    expect(await during(() => Socket.last.onmessage!({ data: JSON.stringify({ type: 'Order', data: rawOrder(50, 'Live', 40) }) }))).toEqual(['A1 50 40'])
    expect(accepted).toEqual([])
    b.stop()
  })
})
