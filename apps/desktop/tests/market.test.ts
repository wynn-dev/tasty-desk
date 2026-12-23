import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import { EVT, QF_ASK, QF_BID, QF_LAST, QF_OLD_LAST, applyQuoteMask, encodeQuote } from '@shared/ipc'
import type { CandleUpdate, Quote, QuoteBatch } from '@shared/types'
import { DesktopAnalytics } from '../src/main/analytics'
import { DesktopMarket } from '../src/main/market'

/** A stand-in for Electron's WebContents. */
function fakeWindow(id: number) {
  const sent: [string, unknown][] = []
  const events = new EventEmitter()
  return {
    id,
    sent,
    isDestroyed: () => false,
    send: (ch: string, p: unknown) => sent.push([ch, p]),
    once: events.once.bind(events),
    off: events.off.bind(events),
    events,
    destroy: () => events.emit('destroyed')
  }
}

/** A stand-in for TastyDeskClient: records subscriptions, lets the test push server events. */
function fakeClient() {
  const handlers = new Map<string, (p: any) => void>()
  return {
    subs: new Map<string, number>(),
    candleSubs: [] as string[],
    on: (e: string, cb: (p: any) => void) => (handlers.set(e, cb), () => handlers.delete(e)),
    emit: (e: string, p: unknown) => handlers.get(e)?.(p),
    subscribeQuotes(s: string[]) {
      for (const x of s) this.subs.set(x, (this.subs.get(x) ?? 0) + 1)
    },
    unsubscribeQuotes(s: string[]) {
      for (const x of s) this.subs.set(x, (this.subs.get(x) ?? 0) - 1)
    },
    subscribeCandles(sym: string) {
      this.candleSubs.push(sym)
    },
    extended: [] as [string, number][],
    extendCandles(sym: string, _period: string, from: number) {
      this.extended.push([sym, from])
    },
    subscribeMetrics: vi.fn(),
    subscribeSurface: vi.fn(),
    unsubscribeSurface: vi.fn(),
    unsubscribeMetrics: vi.fn(),
    unsubscribeCandles: vi.fn(),
    subscribeTimeSales: vi.fn(),
    unsubscribeTimeSales: vi.fn()
  }
}

function serverBatch(defs: [number, string][], entries: [number, Quote][], reset = false): QuoteBatch {
  const buf = new Float64Array(64)
  let i = 0
  for (const [id, q] of entries) i = encodeQuote(buf, i, id, (q.bid !== undefined ? QF_BID : 0) | (q.ask !== undefined ? QF_ASK : 0), q)
  return { reset, defs, ts: 1, data: buf.slice(0, i) }
}

function decode(win: ReturnType<typeof fakeWindow>) {
  const ids = new Map<number, string>()
  const out = new Map<string, Quote>()
  for (const [ch, p] of win.sent) {
    if (ch !== EVT.quotes) continue
    const b = p as QuoteBatch
    if (b.reset) ids.clear()
    for (const [id, s] of b.defs ?? []) ids.set(id, s)
    let i = 0
    while (i < b.data.length) {
      const id = b.data[i++]
      const mask = b.data[i++]
      const q = out.get(ids.get(id)!) ?? {}
      i = applyQuoteMask(q, b.data, i, mask, b.ts)
      out.set(ids.get(id)!, q)
    }
  }
  return out
}

describe('DesktopMarket', () => {
  it('passes on that a last trade is old: from the server, on a lost connection, and on a new look at the symbol', () => {
    const m = new DesktopMarket(10)
    const c = fakeClient()
    m.attach(c as never)
    const w = fakeWindow(1)
    const old = () => {
      ;(m as any).fan.flush()
      const b = w.sent.filter(([ch]) => ch === EVT.quotes).at(-1)?.[1] as QuoteBatch
      return !!(b.data[1]! & QF_OLD_LAST)
    }
    const last = (mask: number, q: Quote, defs?: [number, string][]) => {
      const buf = new Float64Array(8)
      c.emit('quotes', { ts: 1, defs, data: buf.slice(0, encodeQuote(buf, 0, 7, mask, q)) })
    }
    m.subscribeQuotes(w as never, ['AAPL'])
    last(QF_LAST, { last: 105 }, [[7, 'AAPL']])
    expect(old()).toBe(false)
    // the server lost its feed, and got it back
    last(QF_OLD_LAST, {})
    expect(old()).toBe(true)
    last(QF_LAST, { last: 105 })
    expect(old()).toBe(false)
    c.emit('state', { state: 'connecting' })
    expect(old()).toBe(true)
    last(QF_LAST, { last: 105 })
    m.unsubscribeQuotes(w as never, ['AAPL'])
    m.subscribeQuotes(w as never, ['AAPL'])
    expect(old()).toBe(true)
  })

  it('sends the server only the union of window interest and re-packs per window', async () => {
    vi.useFakeTimers()
    const m = new DesktopMarket(10)
    const c = fakeClient()
    m.attach(c as never)
    const w1 = fakeWindow(1)
    const w2 = fakeWindow(2)
    m.subscribeQuotes(w1 as never, ['SPY', 'AAPL'])
    m.subscribeQuotes(w2 as never, ['SPY'])
    expect(Object.fromEntries(c.subs)).toEqual({ SPY: 1, AAPL: 1 })
    // Server ids differ from window ids.
    c.emit('quotes', serverBatch([[7, 'AAPL'], [9, 'SPY']], [[7, { bid: 1, ask: 2 }], [9, { bid: 3 }]], true))
    await vi.advanceTimersByTimeAsync(20)
    expect(Object.fromEntries(decode(w1))).toEqual({ AAPL: { bid: 1, ask: 2, ts: undefined }, SPY: { bid: 3, ts: undefined } })
    expect(Object.fromEntries(decode(w2))).toEqual({ SPY: { bid: 3, ts: undefined } })
    // Closing a window releases only what nobody else watches.
    w1.destroy()
    expect(Object.fromEntries(c.subs)).toEqual({ SPY: 1, AAPL: 0 })
    vi.useRealTimers()
  })

  it('a lost server connection clears every bid and ask, and a symbol watched again starts without its old ones', async () => {
    vi.useFakeTimers()
    const m = new DesktopMarket(10)
    const c = fakeClient()
    m.attach(c as never)
    const w1 = fakeWindow(1)
    m.subscribeQuotes(w1 as never, ['SPY', 'AAPL'])
    c.emit('quotes', serverBatch([[7, 'AAPL'], [9, 'SPY']], [[7, { bid: 1, ask: 2 }], [9, { bid: 3, ask: 4 }]], true))
    await vi.advanceTimersByTimeAsync(20)
    expect(decode(w1).get('SPY')).toMatchObject({ bid: 3, ask: 4 })
    // unwatched and watched again (also from another window): the server has not sent it since
    m.unsubscribeQuotes(w1 as never, ['AAPL'])
    const w2 = fakeWindow(2)
    m.subscribeQuotes(w2 as never, ['AAPL', 'SPY'])
    expect(decode(w2).get('AAPL')?.bid).toBeUndefined()
    expect(decode(w2).get('SPY')).toMatchObject({ bid: 3, ask: 4 }) // still streaming for w1
    // the connection drops: no window keeps an old side, new windows included
    c.emit('state', { state: 'offline' })
    expect(decode(w1).get('SPY')).toMatchObject({ bid: undefined, ask: undefined })
    const w3 = fakeWindow(3)
    m.subscribeQuotes(w3 as never, ['SPY'])
    expect(decode(w3).get('SPY')?.bid).toBeUndefined()
    vi.useRealTimers()
  })

  it('replays interest into a new client and caches candle history for late windows', () => {
    const m = new DesktopMarket(10)
    const w1 = fakeWindow(1)
    m.subscribeQuotes(w1 as never, ['QQQ'])
    m.subscribeCandles(w1 as never, 'QQQ', '5m', 0, false)
    const c = fakeClient()
    m.attach(c as never)
    expect(c.subs.get('QQQ')).toBe(1)
    expect(c.candleSubs).toEqual(['QQQ'])
    const snap: CandleUpdate = { key: 'QQQ{=5m}', snapshot: true, candles: [{ time: 1, open: 1, high: 1, low: 1, close: 1, volume: 1 }] }
    c.emit('candles', snap)
    expect(w1.sent.find(([ch]) => ch === EVT.candles)?.[1]).toEqual(snap)
    const w2 = fakeWindow(2)
    m.subscribeCandles(w2 as never, 'QQQ', '5m', 0, false)
    expect(c.candleSubs).toEqual(['QQQ']) // not asked twice
    expect(w2.sent[0]).toEqual([EVT.candles, snap])
  })

  it('a second chart of the same symbol in a window gets the history too, and the first keeps its bars when it closes', () => {
    const m = new DesktopMarket(10)
    const c = fakeClient()
    m.attach(c as never)
    const w = fakeWindow(1)
    m.subscribeCandles(w as never, 'QQQ', '5m', 0, false)
    const snap: CandleUpdate = { key: 'QQQ{=5m}', snapshot: true, candles: [{ time: 1, open: 1, high: 1, low: 1, close: 1, volume: 1 }] }
    c.emit('candles', snap)
    w.sent.length = 0
    m.subscribeCandles(w as never, 'QQQ', '5m', 0, false)
    expect(w.sent).toEqual([[EVT.candles, snap]])
    expect(c.candleSubs).toEqual(['QQQ']) // not asked twice
    m.unsubscribeCandles(w as never, 'QQQ', '5m', false)
    expect(c.unsubscribeCandles).not.toHaveBeenCalled()
    m.unsubscribeCandles(w as never, 'QQQ', '5m', false)
    expect(c.unsubscribeCandles).toHaveBeenCalledTimes(1)
  })

  it('a different server never replays old quotes, bars or subscriptions into a reloaded window', () => {
    const m = new DesktopMarket()
    const w = fakeWindow(1)
    const a = fakeClient()
    m.attach(a as never)
    m.subscribeQuotes(w as never, ['QQQ'])
    m.subscribeCandles(w as never, 'QQQ', '5m', 0, false)
    a.emit('quotes', serverBatch([[7, 'QQQ']], [[7, { bid: 1 }]]))
    a.emit('candles', { key: 'QQQ{=5m}', snapshot: true, candles: [{ time: 1 }] })
    expect(m.cacheSnapshot().candles).toHaveLength(1)
    expect(m.cacheSnapshot().quotes.QQQ.bid).toBe(1)

    m.detach()
    m.reset()
    const b = fakeClient()
    m.attach(b as never)
    expect(m.subscriptionCount).toBe(0)
    w.sent.length = 0
    m.subscribeQuotes(w as never, ['QQQ'])
    m.subscribeCandles(w as never, 'QQQ', '5m', 0, false)
    expect(w.sent).toEqual([])
    expect(m.cacheSnapshot()).toEqual({ quotes: {}, candles: [] })
  })

  it('a window asking for longer history than the shared subscription extends it (M5)', () => {
    const m = new DesktopMarket(10)
    const c = fakeClient()
    m.attach(c as never)
    const now = Date.now()
    const w1 = fakeWindow(1)
    const w2 = fakeWindow(2)
    m.subscribeCandles(w1 as never, 'QQQ', '5m', now - 86400_000, false)
    m.subscribeCandles(w2 as never, 'QQQ', '5m', now - 30 * 86400_000, false)
    expect(c.candleSubs).toEqual(['QQQ'])
    expect(c.extended).toEqual([['QQQ', now - 30 * 86400_000]])
    // the same window asking again for even more
    m.subscribeCandles(w1 as never, 'QQQ', '5m', now - 60 * 86400_000, false)
    expect(c.extended.at(-1)).toEqual(['QQQ', now - 60 * 86400_000])
    // a new client gets the earliest start on replay
    const c2 = fakeClient()
    const starts: number[] = []
    c2.subscribeCandles = ((_s: string, _p: string, from: number) => starts.push(from)) as never
    m.attach(c2 as never)
    expect(starts).toEqual([now - 60 * 86400_000])
  })
})

it('keeps analytics through reconnects but drops subscriptions and values on a server switch', () => {
  const analytics = new DesktopAnalytics()
  const w = fakeWindow(1)
  const a = fakeClient()
  analytics.attach(a as never)
  analytics.subscribeMetrics(w as never, ['QQQ'])
  analytics.subscribeSurface(w as never, 'QQQ')
  a.emit('metrics', { symbol: 'QQQ' })
  a.emit('surface', { symbol: 'QQQ' })
  expect(w.sent).toHaveLength(2)

  analytics.detach()
  const reconnected = fakeClient()
  analytics.attach(reconnected as never)
  expect(reconnected.subscribeMetrics).toHaveBeenCalledWith(['QQQ'])
  expect(reconnected.subscribeSurface).toHaveBeenCalledWith('QQQ')

  analytics.detach()
  analytics.reset()
  const b = fakeClient()
  analytics.attach(b as never)
  expect(b.subscribeMetrics).not.toHaveBeenCalled()
  expect(b.subscribeSurface).not.toHaveBeenCalled()
  w.sent.length = 0
  analytics.subscribeMetrics(w as never, ['QQQ'])
  analytics.subscribeSurface(w as never, 'QQQ')
  a.emit('metrics', { symbol: 'QQQ' })
  reconnected.emit('surface', { symbol: 'QQQ' })
  expect(w.sent).toEqual([])
})

it('a reload releases the old document’s feeds and the new document gets its own subscriptions', () => {
  const market = new DesktopMarket()
  const analytics = new DesktopAnalytics()
  const client = fakeClient()
  market.attach(client as never)
  analytics.attach(client as never)
  const w = fakeWindow(1)
  for (const event of ['did-navigate', 'render-process-gone', 'destroyed']) {
    market.subscribeQuotes(w as never, ['SPY'])
    market.subscribeCandles(w as never, 'SPY', '1m', 0, false)
    market.subscribeTimeSales(w as never, 'SPY')
    analytics.subscribeMetrics(w as never, ['SPY'])
    analytics.subscribeSurface(w as never, 'SPY')
    expect(market.subscriptionCount).toBe(3)
    w.events.emit(event)
    expect(market.subscriptionCount).toBe(0)
    expect(w.events.eventNames()).toEqual([])
  }
  expect(client.candleSubs).toHaveLength(3)
  expect(client.unsubscribeTimeSales).toHaveBeenCalledTimes(3)
  expect(client.unsubscribeSurface).toHaveBeenCalledTimes(3)
  expect(client.unsubscribeMetrics).toHaveBeenCalledTimes(3)
})

it('shares current analytics, then forgets them and ignores late events once the last window closes', () => {
  const analytics = new DesktopAnalytics()
  const client = fakeClient()
  analytics.attach(client as never)
  const watch = (id: number) => {
    const w = fakeWindow(id)
    analytics.subscribeMetrics(w as never, ['SPY'])
    analytics.subscribeSurface(w as never, 'SPY')
    return w
  }
  const push = () => {
    client.emit('metrics', { symbol: 'SPY' })
    client.emit('surface', { symbol: 'SPY' })
  }
  const first = watch(1)
  push()
  const second = watch(2)
  first.destroy()
  expect(second.sent).toHaveLength(2)
  expect(client.unsubscribeSurface).not.toHaveBeenCalled()
  second.destroy()
  const next = watch(3)
  expect(next.sent).toEqual([])
  analytics.unsubscribeMetrics(next as never, ['SPY'])
  analytics.unsubscribeSurface(next as never, 'SPY')
  push()
  expect(watch(4).sent).toEqual([])
})
