import type { WebContents } from 'electron'
import { EVT, applyQuoteMask, candleKey } from '@shared/ipc'
import type { Candle, CandleUpdate, Quote, QuoteBatch, TimeSaleUpdate } from '@shared/types'
import { QuoteFanout } from '@tasty-desk/core'
import type { TastyDeskClient } from '@tasty-desk/protocol'
import { onDocumentEnd } from './document'

interface WindowInterest {
  wc: WebContents
  dispose: () => void
  /** set-based: a window re-sending its subscriptions (after a session change) never double counts */
  quotes: Set<string>
  candles: Map<string, number>
  ts: Map<string, number>
}

interface CandleSub {
  symbol: string
  period: string
  rth: boolean
  fromTime: number
  /** windows interested */
  windows: number
  /** last full history, kept so a second window gets it at once */
  bars: Map<number, Candle> | null
}

/**
 * Market data between the server connection and the renderer windows.
 * Server quote batches (connection-scoped ids) are merged into per-symbol
 * snapshots and re-packed per window (window-scoped ids) on a timer, exactly
 * like the old in-process hub did, so the renderers did not change. Interest
 * is refcounted per window; only the union goes to the server.
 */
export class DesktopMarket {
  readonly fan = new QuoteFanout()
  private client: TastyDeskClient | null = null
  private serverIds = new Map<number, string>()
  private windows = new Map<number, WindowInterest>()
  private candles = new Map<string, CandleSub>()
  private ts = new Map<string, number>()
  private flushTimer: ReturnType<typeof setTimeout> | null = null
  private offs: (() => void)[] = []
  private batchesSinceSample = 0
  private sampleAt = Date.now()
  stats = { ticksPerSec: 0, patchesPerSec: 0, dxlinkMsgsPerSec: 0 }

  constructor(
    private flushIntervalMs = 33,
    private hooks: {
      /** bars from the last session for a candle key (shown until the server's arrive) */
      cachedCandles?: (key: string) => Candle[] | undefined
      /** something worth caching changed */
      onDirty?: () => void
    } = {}
  ) {
    setInterval(() => this.sample(), 1000).unref?.()
  }

  /** Live quotes currently known in memory, without copying candle histories. */
  liveQuoteEntries(): [string, Quote][] {
    const out: [string, Quote][] = []
    for (const sym of this.fan.watched()) {
      const q = this.fan.snapshot(sym)
      if (q.bid !== undefined || q.last !== undefined) out.push([sym, { ...q }])
    }
    return out
  }

  /** Current quotes and bars, for the startup cache. */
  cacheSnapshot(): { quotes: Record<string, Quote>; candles: { key: string; at: number; bars: Candle[] }[] } {
    const quotes: Record<string, Quote> = {}
    for (const sym of this.fan.watched()) {
      const q = this.fan.snapshot(sym)
      if (q.bid !== undefined || q.last !== undefined) quotes[sym] = { ...q }
    }
    const now = Date.now()
    const candles = [...this.candles.entries()]
      .filter(([, c]) => c.bars?.size)
      .map(([key, c]) => ({ key, at: now, bars: [...c.bars!.values()].sort((a, b) => a.time - b.time).slice(-400) }))
    return { quotes, candles }
  }

  setFlushInterval(ms: number) {
    this.flushIntervalMs = Math.max(8, ms)
  }

  get subscriptionCount() {
    return this.fan.watched().length + this.candles.size + this.ts.size
  }

  private sample() {
    const dt = Math.max(1, Date.now() - this.sampleAt) / 1000
    this.stats = { ticksPerSec: Math.round(this.batchesSinceSample / dt), patchesPerSec: Math.round(this.fan.patches / dt), dxlinkMsgsPerSec: 0 }
    this.batchesSinceSample = this.fan.patches = 0
    this.sampleAt = Date.now()
  }

  /** Use a (new) server client: wire its events and replay every interest. */
  attach(client: TastyDeskClient) {
    for (const off of this.offs) off()
    this.client = client
    this.serverIds.clear()
    this.clearSides()
    this.offs = [
      client.on('quotes', (b) => this.onServerQuotes(b)),
      client.on('candles', (u) => this.onServerCandles(u)),
      client.on('timesales', (u) => this.onServerTimeSales(u)),
      client.on('ready', () => this.serverIds.clear()),
      client.on('state', (s) => s.state !== 'ready' && this.clearSides())
    ]
    const syms = this.fan.watched()
    if (syms.length) client.subscribeQuotes(syms)
    for (const c of this.candles.values()) client.subscribeCandles(c.symbol, c.period, c.fromTime, c.rth)
    for (const s of this.ts.keys()) client.subscribeTimeSales(s)
  }

  detach() {
    for (const off of this.offs) off()
    this.offs = []
    this.client = null
    this.clearSides()
  }

  /** Without the server's stream no bid or ask is current: clear them in every window now. */
  private clearSides() {
    for (const sym of this.fan.quotes.keys()) this.fan.clearSides(sym)
    this.fan.flush()
  }

  /** A different server starts with fresh subscriptions from the reloaded windows. */
  reset() {
    for (const id of this.windows.keys()) this.dropWindow(id)
    this.serverIds.clear()
    this.fan.quotes.clear()
  }

  // ------------------------------------------------------------ from the server

  private onServerQuotes(b: QuoteBatch) {
    this.batchesSinceSample++
    if (b.reset) this.serverIds.clear()
    for (const [id, sym] of b.defs ?? []) this.serverIds.set(id, sym)
    const data = b.data
    let i = 0
    while (i < data.length) {
      const id = data[i++]
      const mask = data[i++]
      const sym = this.serverIds.get(id)
      if (sym === undefined) {
        console.warn(`[market] quote for unknown server id ${id}; dropping the rest of the batch`)
        return
      }
      i = applyQuoteMask(this.fan.snapshot(sym), data, i, mask, b.ts)
      this.fan.touch(sym, mask)
    }
    this.scheduleFlush()
    this.hooks.onDirty?.()
  }

  private onServerCandles(u: CandleUpdate) {
    const sub = this.candles.get(u.key)
    if (!sub) return
    if (u.snapshot) sub.bars = new Map(u.candles.map((c) => [c.time, c]))
    else if (sub.bars) for (const c of u.candles) sub.bars.set(c.time, c)
    for (const w of this.windows.values()) if (w.candles.has(u.key) && !w.wc.isDestroyed()) w.wc.send(EVT.candles, u)
    this.hooks.onDirty?.()
  }

  private onServerTimeSales(u: TimeSaleUpdate) {
    for (const w of this.windows.values()) if (w.ts.has(u.symbol) && !w.wc.isDestroyed()) w.wc.send(EVT.timesales, u)
  }

  private scheduleFlush() {
    if (this.flushTimer) return
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null
      if (this.fan.flush()) this.scheduleFlush()
    }, this.flushIntervalMs)
  }

  // ------------------------------------------------------------ from the windows

  private interest(wc: WebContents): WindowInterest {
    let w = this.windows.get(wc.id)
    if (!w) {
      w = { wc, dispose: onDocumentEnd(wc, (id) => this.dropWindow(id)), quotes: new Set(), candles: new Map(), ts: new Map() }
      this.windows.set(wc.id, w)
    }
    return w
  }

  private sink(wc: WebContents) {
    return { send: (b: QuoteBatch) => !wc.isDestroyed() && wc.send(EVT.quotes, b) }
  }

  subscribeQuotes(wc: WebContents, symbols: string[]) {
    const w = this.interest(wc)
    const fresh = [...new Set(symbols)].filter((s) => s && !w.quotes.has(s))
    for (const s of fresh) w.quotes.add(s)
    if (!fresh.length) return
    // Nobody watched it, so its last bid and ask are old: this window waits for the server's.
    for (const s of fresh) if (!this.fan.isWatched(s)) this.fan.clearSides(s)
    const { added } = this.fan.subscribe(wc.id, this.sink(wc), fresh)
    if (added.length) this.client?.subscribeQuotes(added)
  }

  unsubscribeQuotes(wc: WebContents, symbols: string[]) {
    const w = this.windows.get(wc.id)
    if (!w) return
    const gone = [...new Set(symbols)].filter((s) => w.quotes.delete(s))
    if (!gone.length) return
    const { removed } = this.fan.unsubscribe(wc.id, gone)
    if (removed.length) this.client?.unsubscribeQuotes(removed)
  }

  subscribeCandles(wc: WebContents, symbol: string, period: string, fromTime: number, rth: boolean) {
    const key = candleKey(symbol, period, rth)
    const w = this.interest(wc)
    const c = w.candles.get(key) ?? 0
    w.candles.set(key, c + 1)
    let sub = this.candles.get(key)
    // Longer history than the shared subscription has: extend it (M5).
    if (sub && fromTime < sub.fromTime - 60_000) {
      sub.fromTime = fromTime
      this.client?.extendCandles(symbol, period, fromTime, rth)
    }
    if (!sub) {
      sub = { symbol, period, rth, fromTime, windows: 0, bars: null }
      this.candles.set(key, sub)
      this.client?.subscribeCandles(symbol, period, fromTime, rth)
    } else if (sub.bars && !wc.isDestroyed()) {
      // Also for a second chart in the same window: it has no bars yet.
      wc.send(EVT.candles, { key, snapshot: true, candles: [...sub.bars.values()].sort((a, b) => a.time - b.time) })
    }
    if (!sub.bars && !wc.isDestroyed()) {
      // Paint the last session's bars now; the server's snapshot replaces them.
      const cached = this.hooks.cachedCandles?.(key)
      if (cached?.length) wc.send(EVT.candles, { key, snapshot: true, candles: cached, stale: true })
    }
    if (c === 0) sub.windows++
  }

  unsubscribeCandles(wc: WebContents, symbol: string, period: string, rth: boolean) {
    const key = candleKey(symbol, period, rth)
    const w = this.windows.get(wc.id)
    if (!w) return
    const c = w.candles.get(key) ?? 0
    if (c > 1) return void w.candles.set(key, c - 1)
    if (c === 0) return
    w.candles.delete(key)
    this.releaseCandles(key)
  }

  private releaseCandles(key: string) {
    const sub = this.candles.get(key)
    if (!sub) return
    if (--sub.windows > 0) return
    this.candles.delete(key)
    this.client?.unsubscribeCandles(sub.symbol, sub.period, sub.rth)
  }

  subscribeTimeSales(wc: WebContents, symbol: string) {
    const w = this.interest(wc)
    const c = w.ts.get(symbol) ?? 0
    w.ts.set(symbol, c + 1)
    if (c > 0) return
    const n = this.ts.get(symbol) ?? 0
    this.ts.set(symbol, n + 1)
    if (n === 0) this.client?.subscribeTimeSales(symbol)
  }

  unsubscribeTimeSales(wc: WebContents, symbol: string) {
    const w = this.windows.get(wc.id)
    if (!w) return
    const c = w.ts.get(symbol) ?? 0
    if (c > 1) return void w.ts.set(symbol, c - 1)
    if (c === 0) return
    w.ts.delete(symbol)
    this.releaseTs(symbol)
  }

  private releaseTs(symbol: string) {
    const n = this.ts.get(symbol) ?? 0
    if (n > 1) return void this.ts.set(symbol, n - 1)
    this.ts.delete(symbol)
    this.client?.unsubscribeTimeSales(symbol)
  }

  private dropWindow(id: number) {
    const w = this.windows.get(id)
    w?.dispose()
    this.windows.delete(id)
    const { removed } = this.fan.drop(id)
    if (removed.length) this.client?.unsubscribeQuotes(removed)
    if (!w) return
    for (const key of w.candles.keys()) this.releaseCandles(key)
    for (const sym of w.ts.keys()) this.releaseTs(sym)
  }
}
