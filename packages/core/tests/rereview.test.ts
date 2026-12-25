import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { AccountStore } from '../src/account'
import { ApiError, type Transport } from '../src/api/http'
import { TastyApi } from '../src/api/tasty'
import { Brokerage } from '../src/brokerage'
import { DxLinkClient } from '../src/stream/dxlink'
import { MarketDataHub, type MarketSink } from '../src/stream/marketData'
import type { CandleUpdate, ConnectionStatus } from '../src/types'

// Regression tests for the order-safety re-review (core): position
// tombstones (H12) and pagination consistency (M3).

const rawOrder = (id: number) => ({
  id,
  'account-number': 'A1',
  status: 'Filled',
  'order-type': 'Limit',
  'time-in-force': 'Day',
  'updated-at': id,
  legs: [{ 'instrument-type': 'Equity', symbol: 'AAPL', quantity: '1', action: 'Buy to Open', fills: [] }]
})
const rawPos = (symbol: string, qty: number, updated?: string) => ({
  'account-number': 'A1',
  symbol,
  'instrument-type': 'Equity',
  'underlying-symbol': symbol,
  quantity: String(Math.abs(qty)),
  'quantity-direction': qty < 0 ? 'Short' : 'Long',
  'average-open-price': '1',
  'close-price': '1',
  multiplier: 1,
  'updated-at': updated
})

function routes(r: Record<string, (q: any) => unknown | Promise<unknown>>): Transport & { calls: string[] } {
  const calls: string[] = []
  return {
    calls,
    async request(method: string, path: string, opts: { query?: any } = {}) {
      calls.push(`${method} ${path}`)
      const h = r[`${method} ${path}`]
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
const until = async (f: () => boolean, ms = 2000) => {
  const t0 = Date.now()
  while (!f()) {
    if (Date.now() - t0 > ms) throw new Error('timeout')
    await new Promise((r) => setTimeout(r, 5))
  }
}

describe('H12: an ambiguous reopening after a deletion is a conflict, resolved by REST at once', () => {
  it('zero quantity, then a 7-share reopening without timestamps: resync, account unavailable meanwhile, 7 after', async () => {
    let restQty = 0
    let release!: () => void
    let gate: Promise<void> = Promise.resolve()
    const t = routes({
      'GET /accounts/A1/balances': () => ({ data: { 'net-liquidating-value': '1' } }),
      'GET /accounts/A1/positions': async () => {
        await gate
        return { data: { items: restQty ? [rawPos('AAPL', restQty)] : [] } }
      },
      'GET /accounts/A1/orders/live': () => ({ data: { items: [] } })
    })
    const store = new AccountStore('A1', new TastyApi(t), resolver, () => [], () => {})
    restQty = 10
    await store.resync()
    expect(store.quantityOf('AAPL')).toBe(10)
    // closed...
    store.apply({ type: 'CurrentPosition', data: rawPos('AAPL', 0) })
    expect(store.quantityOf('AAPL')).toBe(0)
    // ...and reopened, with no timestamps to order the two
    restQty = 7
    gate = new Promise((r) => (release = r))
    const before = t.calls.filter((c) => c.endsWith('/positions')).length
    store.apply({ type: 'CurrentPosition', data: rawPos('AAPL', 7) })
    expect(store.unavailable).toMatch(/ambiguous|resync/i)
    expect(t.calls.filter((c) => c.endsWith('/positions')).length).toBe(before + 1)
    release()
    await until(() => store.unavailable === undefined)
    expect(store.quantityOf('AAPL')).toBe(7)
  })

  it('a reopening with a newer timestamp than the deletion is taken directly', async () => {
    const t = routes({
      'GET /accounts/A1/balances': () => ({ data: {} }),
      'GET /accounts/A1/positions': () => ({ data: { items: [rawPos('AAPL', 10, '2026-12-21T15:00:00Z')] } }),
      'GET /accounts/A1/orders/live': () => ({ data: { items: [] } })
    })
    const store = new AccountStore('A1', new TastyApi(t), resolver, () => [], () => {})
    await store.resync()
    store.apply({ type: 'CurrentPosition', data: rawPos('AAPL', 0, '2026-12-21T15:00:01Z') })
    store.apply({ type: 'CurrentPosition', data: rawPos('AAPL', 7, '2026-12-21T15:00:02Z') })
    expect(store.quantityOf('AAPL')).toBe(7)
    expect(store.unavailable).toBeUndefined()
  })
})

describe('M3: pagination is validated, not trusted', () => {
  it('the same page served for every offset is incomplete, not complete', async () => {
    const t = routes({
      'GET /accounts/A1/orders': () => ({ data: { items: [rawOrder(1), rawOrder(2)] }, pagination: { 'per-page': 200, 'page-offset': 0, 'item-offset': 0, 'total-items': 4, 'total-pages': 2 } })
    })
    const r = await new TastyApi(t).ordersSince('A1', '2026-12-20')
    expect(r.complete).toBe(false)
    expect(r.error).toMatch(/page/i)
  })

  it('duplicate items across pages are incomplete', async () => {
    const t = routes({
      'GET /accounts/A1/orders': (q) => ({
        data: { items: [rawOrder(1)] },
        pagination: { 'per-page': 1, 'page-offset': q['page-offset'], 'item-offset': q['page-offset'], 'total-items': 2, 'total-pages': 2 }
      })
    })
    expect((await new TastyApi(t).ordersSince('A1', '2026-12-20')).complete).toBe(false)
  })

  it('a total that changes between pages, or does not match what arrived, is incomplete', async () => {
    const shifting = routes({
      'GET /accounts/A1/orders': (q) => ({
        data: { items: [rawOrder(10 + q['page-offset'])] },
        pagination: { 'per-page': 1, 'page-offset': q['page-offset'], 'item-offset': q['page-offset'], 'total-items': 2 + q['page-offset'], 'total-pages': 2 }
      })
    })
    expect((await new TastyApi(shifting).ordersSince('A1', '2026-12-20')).complete).toBe(false)
    const short = routes({
      'GET /accounts/A1/orders': (q) => ({
        data: { items: q['page-offset'] === 0 ? [rawOrder(1)] : [] },
        pagination: { 'per-page': 1, 'page-offset': q['page-offset'], 'item-offset': q['page-offset'], 'total-items': 2, 'total-pages': 2 }
      })
    })
    expect((await new TastyApi(short).ordersSince('A1', '2026-12-20')).complete).toBe(false)
  })

  it('consistent pages are complete', async () => {
    const t = routes({
      'GET /accounts/A1/orders': (q) => ({
        data: { items: [rawOrder(20 + q['page-offset'])] },
        pagination: { 'per-page': 1, 'page-offset': q['page-offset'], 'item-offset': q['page-offset'], 'total-items': 2, 'total-pages': 2 }
      })
    })
    const r = await new TastyApi(t).ordersSince('A1', '2026-12-20')
    expect(r.complete).toBe(true)
    expect(r.orders.map((o) => o.id)).toEqual(['20', '21'])
  })
})

/** An account-stream socket that acknowledges connects properly. */
class AckSocket {
  static OPEN = 1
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
    this.readyState = 3
  }
}

describe('M6: a failed resync after a (re)subscription is surfaced and retried', () => {
  it('reports the failure, keeps the account unavailable, retries and recovers', async () => {
    ;(globalThis as any).WebSocket ??= AckSocket
    let failing = 0
    let positionCalls = 0
    const t = routes({
      'GET /customers/me/accounts': () => ({ data: { items: [{ account: { 'account-number': 'A1' }, 'authority-level': 'owner' }] } }),
      'GET /accounts/A1/balances': () => ({ data: {} }),
      'GET /accounts/A1/positions': () => {
        positionCalls++
        if (failing > 0) {
          failing--
          throw new Error('HTTP 503')
        }
        return { data: { items: [] } }
      },
      'GET /accounts/A1/orders/live': () => ({ data: { items: [] } })
    })
    const statuses: { accountError?: string }[] = []
    const b = new Brokerage({
      env: 'mock',
      transport: t,
      streamerUrl: 'ws://fake',
      onStatus: (s) => statuses.push(s),
      onAccount: () => {},
      resyncRetryMs: 10,
      streamer: { createSocket: () => new AckSocket() as unknown as WebSocket }
    })
    failing = 0
    await b.start()
    // the first post-subscription resync fails twice, then works
    failing = 2
    await until(() => positionCalls >= 2)
    await until(() => statuses.some((s) => /retrying/i.test(s.accountError ?? '')))
    await until(() => b.accountUnavailable('A1') === undefined, 3000)
    expect(positionCalls).toBeGreaterThanOrEqual(4)
    b.stop()
  })

  async function outage(accounts = ['A1'], failure = new ApiError('HTTP 503', 503)) {
    vi.useFakeTimers()
    onTestFinished(() => { vi.useRealTimers() })
    let socket: AckSocket
    let broken = false
    const calls: [string, number][] = []
    const status: Partial<ConnectionStatus> = {}
    const transport = routes({
      'GET /customers/me/accounts': () => ({ data: { items: accounts.map((acct) => ({ account: { 'account-number': acct } })) } }),
      ...Object.fromEntries(accounts.flatMap((acct) => [
        [`GET /accounts/${acct}/balances`, () => ({ data: {} })],
        [`GET /accounts/${acct}/positions`, (query: any) => {
          if (query['include-closed-positions']) return { data: { items: [] } }
          calls.push([acct, Date.now()])
          if (broken) throw failure
          return { data: { items: [] } }
        }],
        [`GET /accounts/${acct}/orders/live`, () => ({ data: { items: [] } })]
      ]))
    })
    const b = new Brokerage({
      env: 'mock', transport, streamerUrl: 'ws://fake',
      onStatus: (s) => Object.assign(status, s),
      onAccount: () => {},
      streamer: { createSocket: () => (socket = new AckSocket()) as unknown as WebSocket }
    })
    onTestFinished(() => b.stop())
    await b.start()
    broken = true
    calls.length = 0
    await vi.advanceTimersByTimeAsync(100)
    return { b, status, calls, drop: () => socket.onclose?.({}), recover: () => { broken = false } }
  }

  it('keeps trying once a minute after the four quick retries and clears the error on recovery', async () => {
    const { b, status, calls, recover } = await outage()
    await vi.advanceTimersByTimeAsync(151_000)
    expect(calls.map(([, at]) => at - calls[0][1])).toEqual([0, 2000, 6000, 14000, 30000, 90000, 150000])
    expect(b.accountUnavailable('A1')).toMatch(/did not load/)
    expect(status.accountError).toMatch(/retrying/i)
    recover()
    await vi.advanceTimersByTimeAsync(180_000)
    expect(calls).toHaveLength(8)
    expect(b.accountUnavailable('A1')).toBeUndefined()
    expect(status.accountError).toBeUndefined()
  })

  it('replaces the pending retry on every drop and leaves no timer on stop', async () => {
    // Reconnects after exactly 0.5, 1 and 2 seconds.
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.5)
    onTestFinished(() => random.mockRestore())
    const { b, drop, calls } = await outage()
    for (let i = 0; i < 3; i++) {
      drop()
      expect(vi.getTimerCount()).toBe(1) // reconnect only
      await vi.advanceTimersByTimeAsync(500 * 2 ** i + 500)
    }
    await vi.advanceTimersByTimeAsync(2000)
    expect(calls).toHaveLength(5)
    b.stop()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('staggers accounts and lets a successful manual refresh finish just its own retry', async () => {
    const { b, status, calls, recover } = await outage(['A1', 'A2'])
    await vi.advanceTimersByTimeAsync(3000)
    expect(calls).toHaveLength(4)
    expect(calls[2][1]).toBeLessThan(calls[3][1])
    recover()
    await b.store('A1').resync()
    expect(b.accountUnavailable('A1')).toBeUndefined()
    expect(status.accountError).toContain('A2')
    await vi.advanceTimersByTimeAsync(90_000)
    expect(calls).toHaveLength(6)
    expect(status.accountError).toBeUndefined()
  })

  it('after HTTP rate limiting a cancel loads the account at once, but not again and again', async () => {
    const { b, calls, recover } = await outage(['A1'], new ApiError('Too many requests', 429))
    const at = () => calls.map(([, t]) => t - calls[0][1])
    await vi.advanceTimersByTimeAsync(9000)
    // Asked for four times a second, as the Mac app does, while the limit is still on.
    for (let i = 0; i < 40; i++) {
      b.loadForCancel('A1')
      await vi.advanceTimersByTimeAsync(250)
    }
    expect(at().map((ms) => Math.round(ms / 1000))).toEqual([0, 9, 14])
    recover()
    b.loadForCancel('A1')
    await vi.advanceTimersByTimeAsync(0)
    expect(b.accountUnavailable('A1')).toBeUndefined()
    // Nothing to load any more, and no retry is left over.
    await vi.advanceTimersByTimeAsync(5000)
    b.loadForCancel('A1')
    await vi.advanceTimersByTimeAsync(120_000)
    expect(calls).toHaveLength(4)
  })

  it('a cancel loads nothing while Retry-After runs, or once the login is refused', async () => {
    const { b, calls } = await outage(['A1'], new ApiError('Too many requests', 429))
    Object.assign(b.transport, { retryAt: Date.now() + 20_000 })
    await vi.advanceTimersByTimeAsync(19_000)
    b.loadForCancel('A1')
    expect(calls).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1000)
    b.loadForCancel('A1')
    await vi.advanceTimersByTimeAsync(0)
    expect(calls).toHaveLength(2)
    // The automatic try still comes a minute after the last one.
    await vi.advanceTimersByTimeAsync(59_000)
    expect(calls).toHaveLength(2)
    Object.assign(b.transport, { loginError: new ApiError('Credentials rejected', 401) })
    b.loadForCancel('A1')
    await vi.advanceTimersByTimeAsync(0)
    expect(calls).toHaveLength(2)
  })

  it('backs off to a minute after HTTP rate limiting and stops when the login itself is refused', async () => {
    const { b, calls, status } = await outage(['A1'], new ApiError('Too many requests', 429))
    await vi.advanceTimersByTimeAsync(59_000)
    expect(calls).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1000)
    expect(calls).toHaveLength(2)
    Object.assign(b.transport, { loginError: new ApiError('Credentials rejected', 401) })
    await vi.advanceTimersByTimeAsync(180_000)
    expect(status.accountError).not.toMatch(/retrying/i)
    expect(calls).toHaveLength(2)
    expect(b.accountUnavailable('A1')).toBeDefined()
  })
})

it.each(['stream', 'balances', 'orders/live'])('the minute read still updates Working without enabling trading after %s fails', async (fault) => {
  let socket: AckSocket
  let failing = false
  let outside = false
  const status: Partial<ConnectionStatus> = {}
  const b = new Brokerage({
    env: 'mock',
    transport: routes({
      'GET /customers/me/accounts': () => ({ data: { items: [{ account: { 'account-number': 'A1' } }] } }),
      'GET /accounts/A1/balances': () => {
        if (failing && fault === 'balances') throw new Error('HTTP 503')
        return { data: {} }
      },
      'GET /accounts/A1/positions': () => ({ data: { items: [] } }),
      'GET /accounts/A1/orders/live': () => {
        if (failing && fault === 'orders/live') throw new Error('HTTP 503')
        return { data: { items: outside ? [{ ...rawOrder(1), status: 'Live' }] : [] } }
      }
    }),
    streamerUrl: 'ws://fake',
    streamer: { createSocket: () => (socket = new AckSocket()) as unknown as WebSocket },
    resyncRetryMs: 10,
    onStatus: (s) => Object.assign(status, s),
    onAccount: () => {}
  })
  try {
    await b.start()
    if (fault === 'stream') {
      await until(() => !b.accountUnavailable('A1'))
      socket!.onclose?.({})
    } else {
      failing = true
      await until(() => !!status.accountError && (fault !== 'orders/live' || !!status.staleOrders))
      if (fault === 'orders/live') expect(status.staleOrders?.A1).toBeTypeOf('number')
      failing = false
    }
    outside = true
    b.pollLiveOrders(Date.now() + 60_000)
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(b.store('A1').workingOrders().map((o) => o.id)).toEqual(['1'])
    expect(status.staleOrders).toBeUndefined()
    expect(b.accountUnavailable('A1')).toMatch(fault === 'stream' ? /not connected/ : /did not load/)
  } finally {
    b.stop()
  }
})

describe('M4: an overlapping DXLink restart never restores the old connection', () => {
  it('a slow token from the old attempt neither opens a socket nor replaces the new token', async () => {
    const sockets: string[] = []
    class FakeWs {
      static OPEN = 1
      readyState = 0
      onopen: unknown = null
      onmessage: unknown = null
      onerror: unknown = null
      onclose: unknown = null
      constructor(url: string) {
        sockets.push(url)
      }
      send() {}
      close() {}
    }
    const real = (globalThis as any).WebSocket
    ;(globalThis as any).WebSocket = FakeWs
    try {
      let releaseOld!: (v: { token: string; url: string; level: string }) => void
      let n = 0
      const c = new DxLinkClient(
        () => (n++ === 0 ? new Promise((r) => (releaseOld = r)) : Promise.resolve({ token: 'new', url: 'ws://new', level: 'api' })),
        () => {},
        () => {}
      )
      c.start()
      // restart while the first token request is still out
      c.stop()
      c.invalidateToken()
      c.start()
      await new Promise((r) => setTimeout(r, 5))
      expect(sockets).toEqual(['ws://new'])
      releaseOld({ token: 'old', url: 'ws://old', level: 'api' })
      await new Promise((r) => setTimeout(r, 5))
      expect(sockets).toEqual(['ws://new'])
      expect((c as any).token.token).toBe('new')
      c.stop()
    } finally {
      ;(globalThis as any).WebSocket = real
    }
  })
})

describe('M5: longer candle history reaches every layer; partial snapshots are marked', () => {
  const ccol = { eventSymbol: 0, eventFlags: 1, time: 2, open: 3, high: 4, low: 5, close: 6, volume: 7 }
  function setup() {
    const saved: string[] = []
    const h = new MarketDataHub(async () => ({ token: 't', url: 'ws://127.0.0.1:1', level: 'api' }), () => {}, 5, { onCandleSnapshot: (k) => saved.push(k) }) as any
    const adds: { symbol: string; fromTime?: number }[] = []
    h.dx = { add: (subs: { symbol: string; fromTime?: number }[]) => adds.push(...subs), remove: () => {}, stop: () => {}, start: () => {} }
    const got: CandleUpdate[] = []
    const sink: MarketSink = { quotes() {}, candles: (u) => got.push(u), timesales() {} }
    const bar = (sym: string, t: number, flags = 0) => h.onRow('Candle', [sym, flags, t, 1, 1, 1, 1, 1], 0, ccol)
    return { hub: h as MarketDataHub, adds, got, sink, bar, saved, raw: h }
  }

  it.each([
    ['1m', 'm'], ['1h', 'h'], ['1d', 'd'], ['1w', 'w'], ['1mo', 'mo'],
    ['5m', '5m'], ['15m', '15m'], ['4h', '4h']
  ])('routes dxFeed %s bars under the requested chart and cache keys', (period, returned) => {
    const { hub, got, sink, bar, saved } = setup()
    onTestFinished(() => hub.stop())
    const now = Date.now()
    for (const rth of [false, true]) hub.subscribeCandles(sink, 'QQQ', period, now, rth)
    for (const rth of [false, true]) {
      const suffix = rth ? ',tho=true' : ''
      const key = `QQQ{=${period}${suffix}}`
      const event = `QQQ{=${returned}${suffix}}`
      bar(event, now, 0x08)
      expect(got.pop()).toMatchObject({ key, snapshot: true, candles: [{ time: Math.floor(now / 1000) }] })
      expect(saved.pop()).toBe(key)

      hub.unsubscribeCandles(sink, 'QQQ', period, rth)
      bar(event, now, 0x08)
      expect(got).toHaveLength(0)
      hub.subscribeCandles(sink, 'QQQ', period, now, rth)
      bar(key, now, 0x08)
      expect(got.pop()).toMatchObject({ key, snapshot: true })
      expect(saved.pop()).toBe(key)
    }
  })

  it('the same sink asking for an earlier start backfills instead of returning early', () => {
    const { hub, adds, sink } = setup()
    const now = Date.now()
    hub.subscribeCandles(sink, 'SPY', '5m', now - 86400_000, false)
    hub.subscribeCandles(sink, 'SPY', '5m', now - 5 * 86400_000, false)
    expect(adds.map((a) => a.fromTime)).toContain(now - 5 * 86400_000)
  })

  it('extendCandles backfills a shared series without a second subscription', () => {
    const { hub, adds, sink } = setup()
    const now = Date.now()
    hub.subscribeCandles(sink, 'SPY', '5m', now - 86400_000, false)
    hub.extendCandles(sink, 'SPY', '5m', now - 9 * 86400_000, false)
    expect(adds.at(-1)?.fromTime).toBe(now - 9 * 86400_000)
  })

  it('a snapshot ended by a quiet period (or a snip) is partial and not cached as complete history', async () => {
    const { hub, got, sink, bar, saved } = setup()
    hub.subscribeCandles(sink, 'QQQ', '5m', Date.now() - 86400_000, false)
    bar('QQQ{=5m}', Date.now() - 60_000)
    await new Promise((r) => setTimeout(r, 400))
    expect(got.at(-1)).toMatchObject({ snapshot: true, partial: true })
    expect(saved).toEqual([])
    hub.subscribeCandles(sink, 'IWM', '5m', Date.now() - 86400_000, false)
    bar('IWM{=5m}', Date.now() - 60_000, 0x08)
    expect(got.at(-1)).toMatchObject({ key: 'IWM{=5m}', snapshot: true })
    expect(got.at(-1)?.partial).toBeFalsy()
    expect(saved).toEqual(['IWM{=5m}'])
  })
})
