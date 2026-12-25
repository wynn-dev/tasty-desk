import {
  QF_ASK,
  QF_ASK_SIZE,
  QF_BID,
  QF_BID_SIZE,
  QF_CHANGE,
  QF_DAY_CLOSE,
  QF_DELTA,
  QF_GAMMA,
  QF_HIGH,
  QF_IV,
  QF_LAST,
  QF_LAST_SIZE,
  QF_LOW,
  QF_OPEN,
  QF_OPEN_INTEREST,
  QF_PREV_CLOSE,
  QF_RHO,
  QF_THEO,
  QF_THETA,
  QF_TS,
  QF_VEGA,
  QF_VOLUME,
  candleKey
} from '../quoteCodec'
import type { Candle, CandleUpdate, ConnState, Quote, QuoteBatch, TimeSale, TimeSaleUpdate } from '../types'
import { num } from './compact'
import { DxLinkClient, type DxSub, type QuoteTokenInfo } from './dxlink'
import { QuoteFanout } from './fanout'
import type { Timer } from './socket'

const FLAG_REMOVE = 0x02
const FLAG_SNAPSHOT_END = 0x08
const FLAG_SNAPSHOT_SNIP = 0x10
const CANDLE_LIMIT = 100
/** bars kept per series in memory (oldest dropped) */
const MAX_BARS = 20_000
const TS_KEEP = 1000

/**
 * A consumer of market data: one renderer window, one network connection, or
 * an internal job. `congested()` reports socket backpressure; while it is true
 * the hub coalesces quotes per symbol and keeps only the latest candles and a
 * capped T&S tail for the sink, so memory stays bounded however slow it is.
 */
export interface MarketSink {
  quotes(batch: QuoteBatch): void
  candles(update: CandleUpdate): void
  timesales(update: TimeSaleUpdate): void
  congested?(): boolean
}

interface SinkInterest {
  sink: MarketSink
  candles: Map<string, number>
  ts: Map<string, number>
  /** held back while congested */
  pendingCandles: Map<string, { snapshot: boolean; bars: Map<number, Candle>; partial?: boolean }>
  pendingTs: Map<string, TimeSale[]>
}

interface CandleSeries {
  bars: Map<number, Candle>
  /** earliest history requested from DXLink (ms); a longer request backfills */
  fromTime: number
  snapshotSent: boolean
  /** the last snapshot was partial (snip or quiet period, not an explicit end) */
  partial?: boolean
  dirty: Map<number, Candle>
  lastEventAt: number
  /** resolvers waiting for the history snapshot (jobs) */
  waiters: ((c: Candle[]) => void)[]
}

const isOptionStreamer = (s: string) => s.startsWith('.')

/** Executable-quote bookkeeping per symbol: when each side last arrived, in which connection. */
interface SideState {
  /** connection generation the sides were received in */
  gen: number
  bidAt: number
  askAt: number
  /** exchange times from DXLink (`bidTime` / `askTime`), ms epoch; 0 when unknown */
  bidEx: number
  askEx: number
}

export interface ExecutableQuote {
  price?: number
  /**
   * why there is no usable price: disconnected, missing side, stale,
   * delayed (no real-time entitlement), no_timestamp (no valid exchange
   * time), crossed (bid above ask)
   */
  reason?: 'disconnected' | 'missing' | 'stale' | 'delayed' | 'no_timestamp' | 'crossed'
  /** age of the side in ms, when present */
  ageMs?: number
  /**
   * With no_timestamp, when the feed gave this side no exchange time at all:
   * the side as it arrived on this connection, no longer ago than the max age,
   * from a book that is not crossed. Not an executable price by the rule of
   * `executable`; for a caller that has a price already and only needs to
   * know whether the market is past it.
   */
  arrived?: { price: number; ageMs: number }
}

/** A trade as the live stream said it. `at`: its exchange time (ms), or when it arrived if the feed gave none. */
export interface LiveTrade {
  price: number
  at: number
}

/** A quote-token entitlement level that is real-time (anything not marked delayed; unknown is not). */
export const isRealtimeLevel = (level: string | undefined) => !!level && !/delay/i.test(level)

/** Exchange times this far ahead of our clock are not believed. */
const FUTURE_SKEW_MS = 2000

/** Default freshness for valuing market orders. */
export const DEFAULT_QUOTE_MAX_AGE_MS = 5000

export interface MarketDataHooks {
  /** a candle series finished loading its history (used for the candle cache) */
  onCandleSnapshot?(key: string, candles: Candle[]): void
}

/**
 * Fan-out hub between the single DXLink socket and every consumer.
 * Ticks are merged into per-symbol snapshots and flushed on a timer, so a
 * burst of 1,000 quote events costs each sink at most one message per flush.
 */
export class MarketDataHub {
  private dx: DxLinkClient
  readonly fan = new QuoteFanout()
  private refs = new Map<string, number>() // dx sub key -> refcount
  private sinks = new Map<MarketSink, SinkInterest>()
  private candles = new Map<string, CandleSeries>()
  private tsBuf = new Map<string, TimeSale[]>()
  private sides = new Map<string, SideState>()
  /** the last trade of each symbol whose trades stream, as this connection said it */
  private trades = new Map<string, LiveTrade>()
  private tradeWatchers = new Map<string, Set<(t: LiveTrade) => void>>()
  /** last Greeks event per option symbol */
  private greeksAt = new Map<string, number>()
  /** bumps on every DXLink disconnect; quotes from older generations are not executable */
  private gen = 1
  private connected = false
  /** quote entitlement of the current connection (from the quote token) */
  private level: string | undefined
  private flushTimer: Timer | null = null
  private statsTimer: Timer | null = null
  private eventsSinceSample = 0
  private sampleAt = Date.now()
  stats = { ticksPerSec: 0, patchesPerSec: 0, dxlinkMsgsPerSec: 0 }
  private lastMsgCount = 0

  constructor(
    getToken: () => Promise<QuoteTokenInfo>,
    onState: (s: ConnState, info?: { level?: string; error?: string }) => void,
    private flushIntervalMs = 33,
    private hooks: MarketDataHooks = {}
  ) {
    this.dx = new DxLinkClient(
      getToken,
      this.onRow,
      (s, info) => {
        this.onConnState(s, info)
        onState(s, info)
      },
      (n) => (this.eventsSinceSample += n)
    )
  }

  /**
   * Leaving `connected` invalidates every executable quote: bid/ask (and their
   * sizes) are cleared and the clear is pushed to every sink, so no client or
   * guard can mistake a cached price for a live one.
   */
  private onConnState(s: ConnState, info?: { level?: string }) {
    const was = this.connected
    this.connected = s === 'connected'
    if (this.connected) this.level = info?.level
    if (was && !this.connected) {
      this.gen++
      this.sides.clear()
      this.trades.clear()
      for (const sym of this.fan.quotes.keys()) this.fan.clearSides(sym)
      this.scheduleFlush()
    }
  }

  /** Connection generation (bumps on every DXLink disconnect). */
  get generation() {
    return this.gen
  }

  /**
   * The price you would trade at right now: the ask to buy, the bid to sell.
   * This is the GUARDED valuation (H6); display quotes are separate (the
   * fan-out snapshot). Only when:
   * - DXLink is connected with a real-time entitlement (not delayed/unknown),
   * - the side arrived in this connection,
   * - it has a valid exchange timestamp (no fallback to arrival time) that is
   *   at most `maxAgeMs` old (and not in the future),
   * - the book is not crossed (bid ≤ ask when both sides are present).
   * Never falls back to the last trade or the other side.
   */
  executable(sym: string, side: 'bid' | 'ask', maxAgeMs = DEFAULT_QUOTE_MAX_AGE_MS, now = Date.now()): ExecutableQuote {
    if (!this.connected) return { reason: 'disconnected' }
    if (!isRealtimeLevel(this.level)) return { reason: 'delayed' }
    const st = this.sides.get(sym)
    const q = this.fan.quotes.get(sym)
    const price = q?.[side]
    if (!st || st.gen !== this.gen || price === undefined || !(price > 0)) return { reason: 'missing' }
    const at = side === 'bid' ? st.bidAt : st.askAt
    const ex = side === 'bid' ? st.bidEx : st.askEx
    if (!at) return { reason: 'missing' }
    const bid = q?.bid
    const ask = q?.ask
    // A crossed book (bid above ask) prices nothing; a one-sided book cannot be crossed.
    const crossed = bid !== undefined && ask !== undefined && bid > 0 && ask > 0 && bid > ask
    if (ex > now + FUTURE_SKEW_MS) return { reason: 'no_timestamp' }
    if (!(ex > 0)) return crossed || now - at > maxAgeMs ? { reason: 'no_timestamp' } : { reason: 'no_timestamp', arrived: { price, ageMs: Math.max(0, now - at) } }
    if (crossed) return { reason: 'crossed' }
    // Exchange time, but never older than when it reached us.
    const age = now - Math.min(ex, at)
    if (age > maxAgeMs) return { reason: 'stale', ageMs: age }
    return { price, ageMs: Math.max(0, age) }
  }

  get subscriptionCount() {
    return this.dx.subscriptionCount
  }

  get connState() {
    return this.dx.connState
  }

  setFlushInterval(ms: number) {
    this.flushIntervalMs = Math.max(8, ms)
  }

  start() {
    this.dx.start()
    if (!this.statsTimer) this.statsTimer = setInterval(() => this.sampleStats(), 1000)
  }

  stop() {
    if (this.statsTimer) clearInterval(this.statsTimer)
    this.statsTimer = null
    this.dx.stop()
    if (this.flushTimer) clearTimeout(this.flushTimer)
    this.flushTimer = null
  }

  /** Reconnect DXLink with a fresh quote token (e.g. after new credentials). */
  restart() {
    this.dx.stop()
    this.dx.invalidateToken()
    this.dx.start()
  }

  private sampleStats() {
    const now = Date.now()
    const dt = Math.max(1, now - this.sampleAt) / 1000
    this.stats = {
      ticksPerSec: Math.round(this.eventsSinceSample / dt),
      patchesPerSec: Math.round(this.fan.patches / dt),
      dxlinkMsgsPerSec: Math.round((this.dx.msgCount - this.lastMsgCount) / dt)
    }
    this.lastMsgCount = this.dx.msgCount
    this.eventsSinceSample = this.fan.patches = 0
    this.sampleAt = now
    return this.stats
  }

  // ------------------------------------------------------------ interest

  private interest(sink: MarketSink): SinkInterest {
    let w = this.sinks.get(sink)
    if (!w) {
      w = { sink, candles: new Map(), ts: new Map(), pendingCandles: new Map(), pendingTs: new Map() }
      this.sinks.set(sink, w)
    }
    return w
  }

  private retain(subs: DxSub[]) {
    const add: DxSub[] = []
    for (const s of subs) {
      const k = `${s.type}\u0001${s.symbol}`
      const c = this.refs.get(k) ?? 0
      this.refs.set(k, c + 1)
      if (c > 0) continue
      add.push(s)
      // Nothing streamed it until now: what is left of it is old, whoever asks first (a client, a surface, a snapshot).
      if (s.type === 'Quote') this.fan.clearSides(s.symbol)
      else if (s.type === 'Trade') {
        this.fan.ageLast(s.symbol)
        this.trades.delete(s.symbol)
      }
    }
    if (add.length) this.dx.add(add)
  }

  private release(subs: DxSub[]) {
    const remove: DxSub[] = []
    for (const s of subs) {
      const k = `${s.type}\u0001${s.symbol}`
      const c = this.refs.get(k) ?? 0
      if (c <= 1) {
        this.refs.delete(k)
        if (s.type === 'Trade') this.trades.delete(s.symbol)
        if (c === 1) remove.push(s)
      } else this.refs.set(k, c - 1)
    }
    if (remove.length) this.dx.remove(remove)
  }

  private quoteSubs(symbol: string): DxSub[] {
    const subs: DxSub[] = [
      { type: 'Quote', symbol },
      { type: 'Trade', symbol },
      { type: 'Summary', symbol }
    ]
    if (isOptionStreamer(symbol)) subs.push({ type: 'Greeks', symbol })
    return subs
  }

  private quoteSink(sink: MarketSink) {
    return { send: (b: QuoteBatch) => sink.quotes(b), congested: sink.congested ? () => sink.congested!() : undefined }
  }

  subscribeQuotes(sink: MarketSink, symbols: string[]) {
    this.interest(sink)
    // A snapshot nobody streamed since is old: a new watcher must not get its bid and ask as current.
    for (const s of symbols) {
      // before `subscribe` sends what is known
      if (!this.refs.has(`Quote\u0001${s}`)) this.fan.clearSides(s)
      // the server itself streams the quotes of options for a surface, but not their trades
      else if (!this.refs.has(`Trade\u0001${s}`)) this.fan.ageLast(s)
    }
    const { added } = this.fan.subscribe(sink, this.quoteSink(sink), symbols)
    if (added.length) this.retain(added.flatMap((s) => this.quoteSubs(s)))
  }

  unsubscribeQuotes(sink: MarketSink, symbols: string[]) {
    const { removed } = this.fan.unsubscribe(sink, symbols)
    if (removed.length) this.release(removed.flatMap((s) => this.quoteSubs(s)))
    this.gcQuotes()
  }

  /**
   * Headless interest for server analytics (vol surfaces): DXLink Quote (+
   * Greeks for options) without a sink, reference-counted together with every
   * client's subscriptions, so an option a client already streams costs
   * nothing extra. Read the merged snapshot with `peek()`.
   */
  retainHeadless(symbols: string[]) {
    if (symbols.length) this.retain(symbols.flatMap((s) => this.headlessSubs(s)))
  }

  releaseHeadless(symbols: string[]) {
    if (!symbols.length) return
    this.release(symbols.flatMap((s) => this.headlessSubs(s)))
    this.gcQuotes()
  }

  private headlessSubs(symbol: string): DxSub[] {
    return isOptionStreamer(symbol) ? [{ type: 'Quote', symbol }, { type: 'Greeks', symbol }] : [{ type: 'Quote', symbol }, { type: 'Trade', symbol }]
  }

  /**
   * Hear every trade of `symbol`, not the merged quote: a price that was there
   * and gone between two flushes counts. Only live, real-time ones; a first
   * one comes with each connection (the last trade there was). Returns the way
   * to stop. The quote streams with it, as everywhere: a client that asks for
   * the symbol later then finds a snapshot of which every part is current.
   */
  watchTrades(symbol: string, on: (t: LiveTrade) => void): () => void {
    let set = this.tradeWatchers.get(symbol)
    if (!set) this.tradeWatchers.set(symbol, (set = new Set()))
    set.add(on)
    const subs: DxSub[] = [{ type: 'Quote', symbol }, { type: 'Trade', symbol }]
    this.retain(subs)
    return () => {
      if (!set.delete(on)) return
      if (!set.size && this.tradeWatchers.get(symbol) === set) this.tradeWatchers.delete(symbol)
      this.release(subs)
      this.gcQuotes()
    }
  }

  /** The last trade of a symbol whose trades stream, if this connection said one and is real-time. */
  liveTrade(symbol: string): Readonly<LiveTrade> | undefined {
    return this.isRealtime ? this.trades.get(symbol) : undefined
  }

  /** DXLink is connected right now, and its prices are not delayed. */
  get isRealtime() {
    return this.connected && isRealtimeLevel(this.level)
  }

  /** ms epoch of the last Greeks event for an option (IV freshness). */
  greeksTime(sym: string): number | undefined {
    return this.greeksAt.get(sym)
  }

  /** The merged snapshot of a symbol someone (a sink or headless interest) subscribes. Do not mutate. */
  peek(sym: string): Readonly<Quote> | undefined {
    return this.fan.quotes.get(sym)
  }

  /** DXLink is connected right now. */
  get isConnected() {
    return this.connected
  }

  /** A sink's ids were lost (its transport reconnected); the next batch resets them. */
  resetSink(sink: MarketSink) {
    this.fan.resetSink(sink)
  }

  subscribeCandles(sink: MarketSink, symbol: string, period: string, fromTime: number, rth: boolean) {
    const key = candleKey(symbol, period, rth)
    const w = this.interest(sink)
    const c = w.candles.get(key) ?? 0
    w.candles.set(key, c + 1)
    // Already subscribed: a request for an earlier start still has to reach DXLink (M5).
    if (c > 0) return void this.extendKey(w, key, fromTime)
    let series = this.candles.get(key)
    if (!series) {
      if (this.candles.size >= CANDLE_LIMIT) {
        console.warn(`[md] candle subscription limit (${CANDLE_LIMIT}) reached; ignoring ${key}`)
        return
      }
      series = { bars: new Map(), fromTime, snapshotSent: false, dirty: new Map(), lastEventAt: Date.now(), waiters: [] }
      this.candles.set(key, series)
    } else if (!this.backfill(key, series, fromTime) && series.snapshotSent) {
      this.sendCandles(w, { key, snapshot: true, candles: sortedBars(series.bars), partial: series.partial || undefined })
    }
    this.retain([{ type: 'Candle', symbol: key, fromTime }])
    this.scheduleFlush()
  }

  /**
   * A sink that already has this series wants history from `fromTime`:
   * backfill when that is earlier (everyone then gets a new snapshot), else
   * resend what we have to this sink. Does not change subscription counts.
   */
  extendCandles(sink: MarketSink, symbol: string, period: string, fromTime: number, rth: boolean) {
    const w = this.sinks.get(sink)
    const key = candleKey(symbol, period, rth)
    if (!w || !w.candles.has(key)) return
    this.extendKey(w, key, fromTime)
  }

  private extendKey(w: SinkInterest, key: string, fromTime: number) {
    const series = this.candles.get(key)
    if (!series) return
    if (this.backfill(key, series, fromTime)) this.scheduleFlush()
    else if (series.snapshotSent) this.sendCandles(w, { key, snapshot: true, candles: sortedBars(series.bars), partial: series.partial || undefined })
  }

  /**
   * A shared series was loaded from a later start than this request needs:
   * ask DXLink again from the earlier time. Every subscriber then gets a new
   * full snapshot (snapshot: true replaces what they have). Returns true when
   * a backfill started.
   */
  private backfill(key: string, series: CandleSeries, fromTime: number): boolean {
    if (!(fromTime < series.fromTime - 60_000)) return false
    series.fromTime = fromTime
    series.snapshotSent = false
    series.lastEventAt = Date.now()
    if (this.refs.has(`Candle\u0001${key}`)) this.dx.add([{ type: 'Candle', symbol: key, fromTime }])
    return true
  }

  unsubscribeCandles(sink: MarketSink, symbol: string, period: string, rth: boolean) {
    const key = candleKey(symbol, period, rth)
    const w = this.sinks.get(sink)
    if (!w) return
    const c = w.candles.get(key) ?? 0
    if (c > 1) return void w.candles.set(key, c - 1)
    if (c === 0) return
    w.candles.delete(key)
    w.pendingCandles.delete(key)
    this.release([{ type: 'Candle', symbol: key }])
    if (!this.refs.has(`Candle\u0001${key}`)) this.candles.delete(key)
  }

  subscribeTimeSales(sink: MarketSink, symbol: string) {
    const w = this.interest(sink)
    const c = w.ts.get(symbol) ?? 0
    w.ts.set(symbol, c + 1)
    if (c === 0) this.retain([{ type: 'TimeAndSale', symbol }])
  }

  unsubscribeTimeSales(sink: MarketSink, symbol: string) {
    const w = this.sinks.get(sink)
    if (!w) return
    const c = w.ts.get(symbol) ?? 0
    if (c > 1) return void w.ts.set(symbol, c - 1)
    if (c === 0) return
    w.ts.delete(symbol)
    w.pendingTs.delete(symbol)
    this.release([{ type: 'TimeAndSale', symbol }])
  }

  /** Forget everything a sink subscribed to (window closed, client disconnected). */
  dropSink(sink: MarketSink) {
    const w = this.sinks.get(sink)
    const { removed } = this.fan.drop(sink)
    const subs: DxSub[] = removed.flatMap((s) => this.quoteSubs(s))
    if (w) {
      this.sinks.delete(sink)
      for (const key of w.candles.keys()) subs.push({ type: 'Candle', symbol: key })
      for (const sym of w.ts.keys()) subs.push({ type: 'TimeAndSale', symbol: sym })
    }
    this.release(subs)
    if (w) for (const key of w.candles.keys()) if (!this.refs.has(`Candle\u0001${key}`)) this.candles.delete(key)
    this.gcQuotes()
  }

  private gcQuotes() {
    this.fan.gc((sym) => this.refs.has(`Quote\u0001${sym}`))
    for (const sym of this.greeksAt.keys()) if (!this.refs.has(`Greeks\u0001${sym}`)) this.greeksAt.delete(sym)
  }

  // ------------------------------------------------------------ events

  private markDirty(sym: string, mask: number) {
    this.fan.touch(sym, mask)
    if (this.waiters.size) this.waiters.get(sym)?.forEach((cb) => cb(sym))
    this.scheduleFlush()
  }

  private onTrade(sym: string, price: number, time: number) {
    if (!Number.isFinite(price)) return void this.trades.delete(sym)
    const at = Number.isFinite(time) && time > 0 ? time : Date.now()
    let t = this.trades.get(sym)
    if (!t) this.trades.set(sym, (t = { price, at }))
    t.price = price
    t.at = at
    if (!this.tradeWatchers.size || !this.isRealtime) return
    for (const on of [...(this.tradeWatchers.get(sym) ?? [])]) on(t)
  }

  // ------------------------------------------------------------ headless snapshots

  private waiters = new Map<string, Set<(sym: string) => void>>()

  /**
   * One-shot quote snapshot for callers without a stream (MCP tools, jobs).
   * Subscribes internally, waits until every symbol has fresh data (options
   * also greeks) or `timeoutMs` passes, then releases the subscription.
   */
  async snapshotQuotes(symbols: string[], timeoutMs = 2000): Promise<Map<string, Quote>> {
    const syms = [...new Set(symbols.filter(Boolean))]
    const out = new Map<string, Quote>()
    if (!syms.length) return out
    const quotes = this.fan.quotes
    // Symbols someone already streams have a live snapshot, but only while
    // DXLink is connected and the data came from this connection.
    const fresh = new Set(
      syms.filter((s) => this.connected && this.refs.has(`Quote\u0001${s}`) && quotes.has(s) && this.sides.get(s)?.gen === this.gen)
    )
    const subs = syms.flatMap((s) => this.quoteSubs(s))
    this.retain(subs)
    const ready = (s: string) => {
      if (!fresh.has(s)) return false
      const q = quotes.get(s)
      if (!q || (q.bid === undefined && q.ask === undefined && q.last === undefined)) return false
      return !isOptionStreamer(s) || q.delta !== undefined
    }
    try {
      await new Promise<void>((resolve) => {
        const pending = new Set(syms.filter((s) => !ready(s)))
        if (!pending.size) return resolve()
        const done = () => {
          clearTimeout(timer)
          for (const s of syms) {
            const set = this.waiters.get(s)
            set?.delete(onEvent)
            if (set && !set.size) this.waiters.delete(s)
          }
          resolve()
        }
        const onEvent = (s: string) => {
          fresh.add(s)
          if (ready(s)) pending.delete(s)
          if (!pending.size) done()
        }
        const timer = setTimeout(done, timeoutMs)
        for (const s of syms) {
          let set = this.waiters.get(s)
          if (!set) this.waiters.set(s, (set = new Set()))
          set.add(onEvent)
        }
      })
    } finally {
      this.release(subs)
    }
    for (const s of syms) {
      const q = quotes.get(s)
      if (q && fresh.has(s)) out.set(s, { ...q })
    }
    return out
  }

  /**
   * One-shot candle history (for jobs): subscribes, waits for the history
   * snapshot or `timeoutMs`, releases, and returns the bars sorted by time.
   */
  async fetchCandles(symbol: string, period: string, fromTime: number, rth = false, timeoutMs = 10_000): Promise<Candle[]> {
    const key = candleKey(symbol, period, rth)
    let series = this.candles.get(key)
    if (series?.snapshotSent && series.fromTime <= fromTime + 60_000) return sortedBars(series.bars).filter((b) => b.time * 1000 >= fromTime)
    if (!series) {
      series = { bars: new Map(), fromTime, snapshotSent: false, dirty: new Map(), lastEventAt: Date.now(), waiters: [] }
      this.candles.set(key, series)
    } else this.backfill(key, series, fromTime)
    const s = series
    this.retain([{ type: 'Candle', symbol: key, fromTime }])
    try {
      return await new Promise<Candle[]>((resolve) => {
        const timer = setTimeout(() => resolve(sortedBars(s.bars)), timeoutMs)
        s.waiters.push((c) => {
          clearTimeout(timer)
          resolve(c)
        })
        this.scheduleFlush()
      })
    } finally {
      this.release([{ type: 'Candle', symbol: key }])
      if (!this.refs.has(`Candle\u0001${key}`)) this.candles.delete(key)
    }
  }

  private onRow = (type: string, row: unknown[], o: number, col: Record<string, number>) => {
    const sym = row[o + col.eventSymbol] as string
    switch (type) {
      case 'Quote': {
        const q = this.fan.snapshot(sym)
        const now = Date.now()
        const m =
          setField(q, 'bid', QF_BID, row[o + col.bidPrice]) |
          setField(q, 'ask', QF_ASK, row[o + col.askPrice]) |
          setField(q, 'bidSize', QF_BID_SIZE, row[o + col.bidSize]) |
          setField(q, 'askSize', QF_ASK_SIZE, row[o + col.askSize])
        let st = this.sides.get(sym)
        if (!st || st.gen !== this.gen) this.sides.set(sym, (st = { gen: this.gen, bidAt: 0, askAt: 0, bidEx: 0, askEx: 0 }))
        const bidEx = col.bidTime !== undefined ? num(row[o + col.bidTime]) : NaN
        const askEx = col.askTime !== undefined ? num(row[o + col.askTime]) : NaN
        // Every Quote event re-confirms both sides, changed or not.
        if (q.bid !== undefined) {
          st.bidAt = now
          st.bidEx = Number.isFinite(bidEx) && bidEx > 0 ? bidEx : 0
        } else st.bidAt = st.bidEx = 0
        if (q.ask !== undefined) {
          st.askAt = now
          st.askEx = Number.isFinite(askEx) && askEx > 0 ? askEx : 0
        } else st.askAt = st.askEx = 0
        if (m) {
          q.ts = now
          this.markDirty(sym, m | QF_TS)
        }
        return
      }
      case 'Trade':
      case 'TradeETH': {
        const q = this.fan.snapshot(sym)
        const m =
          setField(q, 'last', QF_LAST, row[o + col.price]) |
          // the same price again, after the stream was lost: it is current now
          (this.fan.hasOldLast(sym) ? QF_LAST : 0) |
          setField(q, 'change', QF_CHANGE, row[o + col.change]) |
          setField(q, 'lastSize', QF_LAST_SIZE, row[o + col.size]) |
          setField(q, 'volume', QF_VOLUME, row[o + col.dayVolume])
        if (m) {
          q.ts = Date.now()
          this.markDirty(sym, m | QF_TS)
        }
        if (type === 'Trade') this.onTrade(sym, num(row[o + col.price]), col.time !== undefined ? num(row[o + col.time]) : NaN)
        return
      }
      case 'Summary': {
        const q = this.fan.snapshot(sym)
        const m =
          setField(q, 'open', QF_OPEN, row[o + col.dayOpenPrice]) |
          setField(q, 'high', QF_HIGH, row[o + col.dayHighPrice]) |
          setField(q, 'low', QF_LOW, row[o + col.dayLowPrice]) |
          setField(q, 'prevClose', QF_PREV_CLOSE, row[o + col.prevDayClosePrice]) |
          setField(q, 'dayClose', QF_DAY_CLOSE, row[o + col.dayClosePrice]) |
          setField(q, 'openInterest', QF_OPEN_INTEREST, row[o + col.openInterest])
        if (m) this.markDirty(sym, m)
        return
      }
      case 'Greeks': {
        const q = this.fan.snapshot(sym)
        const m =
          setField(q, 'iv', QF_IV, row[o + col.volatility]) |
          setField(q, 'delta', QF_DELTA, row[o + col.delta]) |
          setField(q, 'gamma', QF_GAMMA, row[o + col.gamma]) |
          setField(q, 'theta', QF_THETA, row[o + col.theta]) |
          setField(q, 'rho', QF_RHO, row[o + col.rho]) |
          setField(q, 'vega', QF_VEGA, row[o + col.vega]) |
          setField(q, 'theo', QF_THEO, row[o + col.price])
        this.greeksAt.set(sym, Date.now())
        if (m) this.markDirty(sym, m)
        return
      }
      case 'Candle': {
        // dxFeed can return {=d} for {=1d}. Keep the requested key for sinks and the daily cache.
        if (typeof sym !== 'string') return
        const key = this.candles.has(sym) ? sym : sym.replace(/\{=(mo|[smhdw])(?=,|\})/, '{=1$1')
        const series = this.candles.get(key)
        if (!series) return
        const flags = Number(row[o + col.eventFlags] ?? 0)
        const t = num(row[o + col.time])
        if (!Number.isFinite(t)) return
        const time = Math.floor(t / 1000)
        const close = num(row[o + col.close])
        if (flags & FLAG_REMOVE || !Number.isFinite(close)) {
          series.bars.delete(time)
        } else {
          const bar: Candle = {
            time,
            open: num(row[o + col.open]),
            high: num(row[o + col.high]),
            low: num(row[o + col.low]),
            close,
            volume: num(row[o + col.volume]) || 0
          }
          const iv = col.impVolatility !== undefined ? num(row[o + col.impVolatility]) : NaN
          if (Number.isFinite(iv) && iv > 0) bar.iv = iv
          series.bars.set(time, bar)
          if (series.bars.size > MAX_BARS + 1000) {
            const keep = [...series.bars.keys()].sort((a, b) => a - b).slice(-MAX_BARS)
            const next = new Map<number, Candle>()
            for (const t of keep) next.set(t, series.bars.get(t)!)
            series.bars = next
          }
          if (series.snapshotSent) series.dirty.set(time, bar)
        }
        series.lastEventAt = Date.now()
        if (flags & (FLAG_SNAPSHOT_END | FLAG_SNAPSHOT_SNIP) && !series.snapshotSent) this.sendCandleSnapshot(key, series, !(flags & FLAG_SNAPSHOT_END) || !!(flags & FLAG_SNAPSHOT_SNIP))
        this.scheduleFlush()
        return
      }
      case 'TimeAndSale': {
        const price = num(row[o + col.price])
        if (!Number.isFinite(price)) return
        let buf = this.tsBuf.get(sym)
        if (!buf) this.tsBuf.set(sym, (buf = []))
        buf.push({
          time: num(row[o + col.time]),
          price,
          size: num(row[o + col.size]) || 0,
          bid: num(row[o + col.bidPrice]),
          ask: num(row[o + col.askPrice]),
          side: (row[o + col.aggressorSide] as TimeSale['side']) ?? 'UNDEFINED',
          exchange: String(row[o + col.exchangeCode] ?? '')
        })
        if (buf.length > TS_KEEP) buf.splice(0, buf.length - TS_KEEP)
        this.scheduleFlush()
        return
      }
    }
  }

  // ------------------------------------------------------------ delivery

  private sendCandles(w: SinkInterest, u: CandleUpdate) {
    if (!w.sink.congested?.() && !w.pendingCandles.has(u.key)) return w.sink.candles(u)
    let p = w.pendingCandles.get(u.key)
    if (u.snapshot || !p) {
      // A snapshot replaces anything held; a lone update starts a held patch.
      p = { snapshot: u.snapshot || (p?.snapshot ?? false), bars: u.snapshot ? new Map() : (p?.bars ?? new Map()), partial: u.snapshot ? u.partial : p?.partial }
      w.pendingCandles.set(u.key, p)
    }
    for (const c of u.candles) p.bars.set(c.time, c)
  }

  private sendTimeSales(w: SinkInterest, u: TimeSaleUpdate) {
    if (!w.sink.congested?.() && !w.pendingTs.has(u.symbol)) return w.sink.timesales(u)
    let buf = w.pendingTs.get(u.symbol)
    if (!buf) w.pendingTs.set(u.symbol, (buf = []))
    buf.push(...u.items)
    if (buf.length > TS_KEEP) buf.splice(0, buf.length - TS_KEEP)
  }

  /** Send what a sink held back while it was congested. Returns true if still held. */
  private drainHeld(w: SinkInterest): boolean {
    if (!w.pendingCandles.size && !w.pendingTs.size) return false
    if (w.sink.congested?.()) return true
    const candles = w.pendingCandles
    const ts = w.pendingTs
    w.pendingCandles = new Map()
    w.pendingTs = new Map()
    for (const [key, p] of candles) w.sink.candles({ key, snapshot: p.snapshot, candles: sortedBars(p.bars), partial: p.partial })
    for (const [symbol, items] of ts) w.sink.timesales({ symbol, items })
    return false
  }

  /** `partial`: the history was truncated or cut off by a quiet period, not ended explicitly (M5). */
  private sendCandleSnapshot(key: string, series: CandleSeries, partial = false) {
    series.snapshotSent = true
    series.partial = partial
    series.dirty.clear()
    const candles = sortedBars(series.bars)
    for (const w of this.sinks.values()) if (w.candles.has(key)) this.sendCandles(w, { key, snapshot: true, candles, partial: partial || undefined })
    const waiters = series.waiters
    series.waiters = []
    for (const cb of waiters) cb(candles)
    // Only complete history may be cached as coverage.
    if (candles.length && !partial) this.hooks.onCandleSnapshot?.(key, candles)
  }

  private scheduleFlush(ms = this.flushIntervalMs) {
    if (this.flushTimer) return
    this.flushTimer = setTimeout(this.flush, ms)
  }

  private flush = () => {
    this.flushTimer = null
    const now = Date.now()
    let again = this.fan.flush(now)

    let pendingCandles = false
    for (const [key, series] of this.candles) {
      if (!series.snapshotSent) {
        // No explicit snapshot end yet: send once the history burst goes quiet.
        if (series.bars.size && now - series.lastEventAt > 250) this.sendCandleSnapshot(key, series, true)
        else pendingCandles = true
        continue
      }
      if (!series.dirty.size) continue
      const payload = { key, snapshot: false, candles: sortedBars(series.dirty) }
      series.dirty.clear()
      for (const w of this.sinks.values()) if (w.candles.has(key)) this.sendCandles(w, payload)
    }

    if (this.tsBuf.size) {
      for (const [symbol, items] of this.tsBuf) {
        for (const w of this.sinks.values()) if (w.ts.has(symbol)) this.sendTimeSales(w, { symbol, items })
      }
      this.tsBuf.clear()
    }

    for (const w of this.sinks.values()) if (this.drainHeld(w)) again = true

    if (pendingCandles || again) this.scheduleFlush(100)
  }
}

/**
 * Apply one field. A non-finite value (DXLink sends NaN when a side or stat
 * goes away) clears the field instead of keeping the old number.
 */
function setField(q: Quote, k: keyof Quote, bit: number, v: unknown): number {
  const x = num(v)
  if (!Number.isFinite(x)) {
    if (q[k] === undefined) return 0
    ;(q as Record<string, number | undefined>)[k] = undefined
    return bit
  }
  if (q[k] === x) return 0
  ;(q as Record<string, number>)[k] = x
  return bit
}

function sortedBars(m: Map<number, Candle>): Candle[] {
  return [...m.values()].sort((a, b) => a.time - b.time)
}
