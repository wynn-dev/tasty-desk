import type { WebContents } from 'electron'
import { EVT, candleKey } from '@shared/ipc'
import type { Candle, ConnState, Quote, QuotePatch, TimeSale } from '@shared/types'
import { num } from './compact'
import { DxLinkClient, type DxSub, type QuoteTokenInfo } from './dxlink'

const FLAG_REMOVE = 0x02
const FLAG_SNAPSHOT_END = 0x08
const FLAG_SNAPSHOT_SNIP = 0x10
const CANDLE_LIMIT = 100

interface WindowInterest {
  wc: WebContents
  quotes: Map<string, number>
  candles: Map<string, number>
  ts: Map<string, number>
  /** quote symbols that changed since last flush, restricted to this window */
}

interface CandleSeries {
  bars: Map<number, Candle>
  snapshotSent: boolean
  dirty: Map<number, Candle>
  lastEventAt: number
}

const isOptionStreamer = (s: string) => s.startsWith('.')

/**
 * Fan-out hub between the single DXLink socket and every renderer.
 * Ticks are merged into per-symbol snapshots and flushed on a timer, so a
 * burst of 1,000 quote events costs each window at most one IPC message.
 */
export class MarketDataHub {
  private dx: DxLinkClient
  private quotes = new Map<string, Quote>()
  private dirtyQuotes = new Map<string, Partial<Quote>>()
  private refs = new Map<string, number>() // dx sub key -> refcount
  private windows = new Map<number, WindowInterest>()
  private candles = new Map<string, CandleSeries>()
  private tsBuf = new Map<string, TimeSale[]>()
  private flushTimer: NodeJS.Timeout | null = null
  private eventsSinceSample = 0
  private patchesSinceSample = 0
  private sampleAt = Date.now()
  stats = { ticksPerSec: 0, patchesPerSec: 0, dxlinkMsgsPerSec: 0 }
  private lastMsgCount = 0

  constructor(
    getToken: () => Promise<QuoteTokenInfo>,
    onState: (s: ConnState, info?: { level?: string; error?: string }) => void,
    private flushIntervalMs = 33
  ) {
    this.dx = new DxLinkClient(getToken, this.onRow, onState, (n) => (this.eventsSinceSample += n))
  }

  get subscriptionCount() {
    return this.dx.subscriptionCount
  }

  setFlushInterval(ms: number) {
    this.flushIntervalMs = Math.max(8, ms)
  }

  private statsTimer: NodeJS.Timeout | null = null

  start() {
    this.dx.start()
    this.statsTimer = setInterval(() => this.sampleStats(), 1000)
  }

  stop() {
    if (this.statsTimer) clearInterval(this.statsTimer)
    this.dx.stop()
    if (this.flushTimer) clearTimeout(this.flushTimer)
    this.flushTimer = null
  }

  private sampleStats() {
    const now = Date.now()
    const dt = Math.max(1, now - this.sampleAt) / 1000
    this.stats = {
      ticksPerSec: Math.round(this.eventsSinceSample / dt),
      patchesPerSec: Math.round(this.patchesSinceSample / dt),
      dxlinkMsgsPerSec: Math.round((this.dx.msgCount - this.lastMsgCount) / dt)
    }
    this.lastMsgCount = this.dx.msgCount
    this.eventsSinceSample = this.patchesSinceSample = 0
    this.sampleAt = now
    return this.stats
  }

  // ------------------------------------------------------------ interest

  private interest(wc: WebContents): WindowInterest {
    let w = this.windows.get(wc.id)
    if (!w) {
      w = { wc, quotes: new Map(), candles: new Map(), ts: new Map() }
      this.windows.set(wc.id, w)
      wc.once('destroyed', () => this.dropWindow(wc.id))
    }
    return w
  }

  private retain(subs: DxSub[]) {
    const add: DxSub[] = []
    for (const s of subs) {
      const k = `${s.type}\u0001${s.symbol}`
      const c = this.refs.get(k) ?? 0
      this.refs.set(k, c + 1)
      if (c === 0) add.push(s)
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

  subscribeQuotes(wc: WebContents, symbols: string[]) {
    const w = this.interest(wc)
    const fresh: DxSub[] = []
    const snapshot: QuotePatch[] = []
    for (const sym of symbols) {
      if (!sym) continue
      const c = w.quotes.get(sym) ?? 0
      w.quotes.set(sym, c + 1)
      if (c > 0) continue
      fresh.push(...this.quoteSubs(sym))
      const q = this.quotes.get(sym)
      if (q) snapshot.push([sym, q])
    }
    if (fresh.length) this.retain(fresh)
    if (snapshot.length && !wc.isDestroyed()) wc.send(EVT.quotes, snapshot)
  }

  unsubscribeQuotes(wc: WebContents, symbols: string[]) {
    const w = this.windows.get(wc.id)
    if (!w) return
    const gone: DxSub[] = []
    for (const sym of symbols) {
      const c = w.quotes.get(sym) ?? 0
      if (c <= 1) {
        if (c === 1) {
          w.quotes.delete(sym)
          gone.push(...this.quoteSubs(sym))
        }
      } else w.quotes.set(sym, c - 1)
    }
    if (gone.length) this.release(gone)
    this.gcQuotes()
  }

  subscribeCandles(wc: WebContents, symbol: string, period: string, fromTime: number, rth: boolean) {
    const key = candleKey(symbol, period, rth)
    const w = this.interest(wc)
    const c = w.candles.get(key) ?? 0
    w.candles.set(key, c + 1)
    if (c > 0) return
    let series = this.candles.get(key)
    if (!series) {
      if (this.candles.size >= CANDLE_LIMIT) {
        console.warn(`[md] candle subscription limit (${CANDLE_LIMIT}) reached; ignoring ${key}`)
        return
      }
      series = { bars: new Map(), snapshotSent: false, dirty: new Map(), lastEventAt: Date.now() }
      this.candles.set(key, series)
    } else if (series.snapshotSent && !wc.isDestroyed()) {
      wc.send(EVT.candles, { key, snapshot: true, candles: sortedBars(series.bars) })
    }
    this.retain([{ type: 'Candle', symbol: key, fromTime }])
    this.scheduleFlush()
  }

  unsubscribeCandles(wc: WebContents, symbol: string, period: string, rth: boolean) {
    const key = candleKey(symbol, period, rth)
    const w = this.windows.get(wc.id)
    if (!w) return
    const c = w.candles.get(key) ?? 0
    if (c > 1) return void w.candles.set(key, c - 1)
    if (c === 0) return
    w.candles.delete(key)
    this.release([{ type: 'Candle', symbol: key }])
    if (!this.refs.has(`Candle\u0001${key}`)) this.candles.delete(key)
  }

  subscribeTimeSales(wc: WebContents, symbol: string) {
    const w = this.interest(wc)
    const c = w.ts.get(symbol) ?? 0
    w.ts.set(symbol, c + 1)
    if (c === 0) this.retain([{ type: 'TimeAndSale', symbol }])
  }

  unsubscribeTimeSales(wc: WebContents, symbol: string) {
    const w = this.windows.get(wc.id)
    if (!w) return
    const c = w.ts.get(symbol) ?? 0
    if (c > 1) return void w.ts.set(symbol, c - 1)
    if (c === 0) return
    w.ts.delete(symbol)
    this.release([{ type: 'TimeAndSale', symbol }])
  }

  private dropWindow(id: number) {
    const w = this.windows.get(id)
    if (!w) return
    this.windows.delete(id)
    const subs: DxSub[] = []
    for (const sym of w.quotes.keys()) subs.push(...this.quoteSubs(sym))
    for (const key of w.candles.keys()) subs.push({ type: 'Candle', symbol: key })
    for (const sym of w.ts.keys()) subs.push({ type: 'TimeAndSale', symbol: sym })
    this.release(subs)
    for (const key of w.candles.keys()) if (!this.refs.has(`Candle\u0001${key}`)) this.candles.delete(key)
    this.gcQuotes()
  }

  /** Drop cached snapshots nobody watches so memory stays bounded. */
  private gcQuotes() {
    if (this.quotes.size < 5000) return
    for (const sym of this.quotes.keys()) if (!this.refs.has(`Quote\u0001${sym}`)) this.quotes.delete(sym)
  }

  // ------------------------------------------------------------ events

  private patch(sym: string): Partial<Quote> {
    let p = this.dirtyQuotes.get(sym)
    if (!p) {
      p = {}
      this.dirtyQuotes.set(sym, p)
    }
    return p
  }

  private onRow = (type: string, row: unknown[], o: number, col: Record<string, number>) => {
    const sym = row[o + col.eventSymbol] as string
    const now = Date.now()
    switch (type) {
      case 'Quote': {
        const q = this.snap(sym)
        const p = this.patch(sym)
        setNum(q, p, 'bid', row[o + col.bidPrice])
        setNum(q, p, 'ask', row[o + col.askPrice])
        setNum(q, p, 'bidSize', row[o + col.bidSize])
        setNum(q, p, 'askSize', row[o + col.askSize])
        q.ts = p.ts = now
        break
      }
      case 'Trade':
      case 'TradeETH': {
        const q = this.snap(sym)
        const p = this.patch(sym)
        setNum(q, p, 'last', row[o + col.price])
        setNum(q, p, 'change', row[o + col.change])
        setNum(q, p, 'lastSize', row[o + col.size])
        setNum(q, p, 'volume', row[o + col.dayVolume])
        q.ts = p.ts = now
        break
      }
      case 'Summary': {
        const q = this.snap(sym)
        const p = this.patch(sym)
        setNum(q, p, 'open', row[o + col.dayOpenPrice])
        setNum(q, p, 'high', row[o + col.dayHighPrice])
        setNum(q, p, 'low', row[o + col.dayLowPrice])
        setNum(q, p, 'prevClose', row[o + col.prevDayClosePrice])
        setNum(q, p, 'dayClose', row[o + col.dayClosePrice])
        setNum(q, p, 'openInterest', row[o + col.openInterest])
        break
      }
      case 'Greeks': {
        const q = this.snap(sym)
        const p = this.patch(sym)
        setNum(q, p, 'iv', row[o + col.volatility])
        setNum(q, p, 'delta', row[o + col.delta])
        setNum(q, p, 'gamma', row[o + col.gamma])
        setNum(q, p, 'theta', row[o + col.theta])
        setNum(q, p, 'rho', row[o + col.rho])
        setNum(q, p, 'vega', row[o + col.vega])
        setNum(q, p, 'theo', row[o + col.price])
        break
      }
      case 'Candle': {
        const series = this.candles.get(sym)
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
          series.bars.set(time, bar)
          if (series.snapshotSent) series.dirty.set(time, bar)
        }
        series.lastEventAt = now
        if (flags & (FLAG_SNAPSHOT_END | FLAG_SNAPSHOT_SNIP) && !series.snapshotSent) this.sendCandleSnapshot(sym, series)
        break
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
        if (buf.length > 1000) buf.splice(0, buf.length - 1000)
        break
      }
    }
    this.scheduleFlush()
  }

  private snap(sym: string): Quote {
    let q = this.quotes.get(sym)
    if (!q) this.quotes.set(sym, (q = {}))
    return q
  }

  private sendCandleSnapshot(key: string, series: CandleSeries) {
    series.snapshotSent = true
    series.dirty.clear()
    const payload = { key, snapshot: true, candles: sortedBars(series.bars) }
    for (const w of this.windows.values()) if (w.candles.has(key) && !w.wc.isDestroyed()) w.wc.send(EVT.candles, payload)
  }

  private scheduleFlush() {
    if (this.flushTimer) return
    this.flushTimer = setTimeout(this.flush, this.flushIntervalMs)
  }

  private flush = () => {
    this.flushTimer = null
    const now = Date.now()

    if (this.dirtyQuotes.size) {
      const dirty = this.dirtyQuotes
      this.dirtyQuotes = new Map()
      for (const w of this.windows.values()) {
        if (w.wc.isDestroyed() || !w.quotes.size) continue
        const out: QuotePatch[] = []
        // Iterate the smaller set.
        if (dirty.size <= w.quotes.size) {
          for (const [sym, p] of dirty) if (w.quotes.has(sym)) out.push([sym, p])
        } else {
          for (const sym of w.quotes.keys()) {
            const p = dirty.get(sym)
            if (p) out.push([sym, p])
          }
        }
        if (out.length) {
          this.patchesSinceSample += out.length
          w.wc.send(EVT.quotes, out)
        }
      }
    }

    let pendingCandles = false
    for (const [key, series] of this.candles) {
      if (!series.snapshotSent) {
        // No explicit snapshot end yet: send once the history burst goes quiet.
        if (series.bars.size && now - series.lastEventAt > 250) this.sendCandleSnapshot(key, series)
        else pendingCandles = true
        continue
      }
      if (!series.dirty.size) continue
      const payload = { key, snapshot: false, candles: sortedBars(series.dirty) }
      series.dirty.clear()
      for (const w of this.windows.values()) if (w.candles.has(key) && !w.wc.isDestroyed()) w.wc.send(EVT.candles, payload)
    }

    if (this.tsBuf.size) {
      for (const [sym, items] of this.tsBuf) {
        for (const w of this.windows.values())
          if (w.ts.has(sym) && !w.wc.isDestroyed()) w.wc.send(EVT.timesales, { symbol: sym, items })
      }
      this.tsBuf.clear()
    }

    if (pendingCandles) this.flushTimer = setTimeout(this.flush, 100)
  }
}

function setNum<K extends keyof Quote>(q: Quote, p: Partial<Quote>, k: K, v: unknown) {
  const x = num(v)
  if (!Number.isFinite(x)) return
  if (q[k] === x) return
  ;(q as Record<string, number>)[k] = x
  ;(p as Record<string, number>)[k] = x
}

function sortedBars(m: Map<number, Candle>): Candle[] {
  return [...m.values()].sort((a, b) => a.time - b.time)
}
