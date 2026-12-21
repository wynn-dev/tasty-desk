import type { WebContents } from 'electron'
import {
  EVT,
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
  QF_MAX_FLOATS_PER_QUOTE,
  QF_OPEN,
  QF_OPEN_INTEREST,
  QF_PREV_CLOSE,
  QF_RHO,
  QF_THEO,
  QF_THETA,
  QF_TS,
  QF_VEGA,
  QF_VOLUME,
  candleKey,
  encodeQuote,
  quoteFieldMask
} from '@shared/ipc'
import type { Candle, ConnState, Quote, QuoteBatch, TimeSale } from '@shared/types'
import { num } from './compact'
import { DxLinkClient, type DxSub, type QuoteTokenInfo } from './dxlink'

const FLAG_REMOVE = 0x02
const FLAG_SNAPSHOT_END = 0x08
const FLAG_SNAPSHOT_SNIP = 0x10
const CANDLE_LIMIT = 100

interface WindowInterest {
  wc: WebContents
  quotes: Map<string, number>
  symToId: Map<string, number>
  freeIds: number[]
  nextId: number
  needReset: boolean
  candles: Map<string, number>
  ts: Map<string, number>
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
  private dirtyQuotes = new Map<string, number>()
  private scratch = new Float64Array(4096)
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
      w = { wc, quotes: new Map(), symToId: new Map(), freeIds: [], nextId: 0, needReset: true, candles: new Map(), ts: new Map() }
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

  private ensureScratch(minLen: number): Float64Array {
    if (this.scratch.length < minLen) {
      let cap = this.scratch.length
      while (cap < minLen) cap *= 2
      this.scratch = new Float64Array(cap)
    }
    return this.scratch
  }

  private sendBatch(w: WindowInterest, buf: Float64Array, pos: number, defs: [number, string][] | undefined, ts: number) {
    const batch: QuoteBatch = { ts, data: buf.slice(0, pos) }
    if (w.needReset) {
      batch.reset = true
      w.needReset = false
    }
    if (defs) batch.defs = defs
    w.wc.send(EVT.quotes, batch)
  }

  subscribeQuotes(wc: WebContents, symbols: string[]) {
    const w = this.interest(wc)
    const fresh: DxSub[] = []
    let snapSyms: string[] | undefined
    for (const sym of symbols) {
      if (!sym) continue
      const c = w.quotes.get(sym) ?? 0
      w.quotes.set(sym, c + 1)
      if (c > 0) continue
      fresh.push(...this.quoteSubs(sym))
      if (this.quotes.has(sym)) (snapSyms ??= []).push(sym)
    }
    if (fresh.length) this.retain(fresh)
    if (snapSyms && !wc.isDestroyed()) {
      const buf = this.ensureScratch(snapSyms.length * QF_MAX_FLOATS_PER_QUOTE)
      let pos = 0
      let defs: [number, string][] | undefined
      for (const sym of snapSyms) {
        const q = this.quotes.get(sym)
        if (!q) continue
        const mask = quoteFieldMask(q)
        if (!mask) continue
        let id = w.symToId.get(sym)
        if (id === undefined) {
          id = w.freeIds.length ? w.freeIds.pop()! : w.nextId++
          w.symToId.set(sym, id)
          ;(defs ??= []).push([id, sym])
        }
        pos = encodeQuote(buf, pos, id, mask, q)
      }
      if (pos) this.sendBatch(w, buf, pos, defs, Date.now())
    }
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
          const id = w.symToId.get(sym)
          if (id !== undefined) {
            w.symToId.delete(sym)
            w.freeIds.push(id)
          }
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

  private markDirty(sym: string, mask: number) {
    this.dirtyQuotes.set(sym, (this.dirtyQuotes.get(sym) ?? 0) | mask)
    if (this.waiters.size) this.waiters.get(sym)?.forEach((cb) => cb(sym))
    this.scheduleFlush()
  }

  // ------------------------------------------------------------ headless snapshots

  private waiters = new Map<string, Set<(sym: string) => void>>()

  /**
   * One-shot quote snapshot for callers without a window (the MCP server).
   * Subscribes internally, waits until every symbol has fresh data (options
   * also greeks) or `timeoutMs` passes, then releases the subscription.
   */
  async snapshotQuotes(symbols: string[], timeoutMs = 2000): Promise<Map<string, Quote>> {
    const syms = [...new Set(symbols.filter(Boolean))]
    const out = new Map<string, Quote>()
    if (!syms.length) return out
    // Symbols a window already streams have a live snapshot.
    const fresh = new Set(syms.filter((s) => this.refs.has(`Quote\u0001${s}`) && this.quotes.has(s)))
    const subs = syms.flatMap((s) => this.quoteSubs(s))
    this.retain(subs)
    const ready = (s: string) => {
      if (!fresh.has(s)) return false
      const q = this.quotes.get(s)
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
      const q = this.quotes.get(s)
      if (q && fresh.has(s)) out.set(s, { ...q })
    }
    return out
  }

  private onRow = (type: string, row: unknown[], o: number, col: Record<string, number>) => {
    const sym = row[o + col.eventSymbol] as string
    switch (type) {
      case 'Quote': {
        const q = this.snap(sym)
        const m =
          setField(q, 'bid', QF_BID, row[o + col.bidPrice]) |
          setField(q, 'ask', QF_ASK, row[o + col.askPrice]) |
          setField(q, 'bidSize', QF_BID_SIZE, row[o + col.bidSize]) |
          setField(q, 'askSize', QF_ASK_SIZE, row[o + col.askSize])
        if (m) {
          q.ts = Date.now()
          this.markDirty(sym, m | QF_TS)
        }
        return
      }
      case 'Trade':
      case 'TradeETH': {
        const q = this.snap(sym)
        const m =
          setField(q, 'last', QF_LAST, row[o + col.price]) |
          setField(q, 'change', QF_CHANGE, row[o + col.change]) |
          setField(q, 'lastSize', QF_LAST_SIZE, row[o + col.size]) |
          setField(q, 'volume', QF_VOLUME, row[o + col.dayVolume])
        if (m) {
          q.ts = Date.now()
          this.markDirty(sym, m | QF_TS)
        }
        return
      }
      case 'Summary': {
        const q = this.snap(sym)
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
        const q = this.snap(sym)
        const m =
          setField(q, 'iv', QF_IV, row[o + col.volatility]) |
          setField(q, 'delta', QF_DELTA, row[o + col.delta]) |
          setField(q, 'gamma', QF_GAMMA, row[o + col.gamma]) |
          setField(q, 'theta', QF_THETA, row[o + col.theta]) |
          setField(q, 'rho', QF_RHO, row[o + col.rho]) |
          setField(q, 'vega', QF_VEGA, row[o + col.vega]) |
          setField(q, 'theo', QF_THEO, row[o + col.price])
        if (m) this.markDirty(sym, m)
        return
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
        series.lastEventAt = Date.now()
        if (flags & (FLAG_SNAPSHOT_END | FLAG_SNAPSHOT_SNIP) && !series.snapshotSent) this.sendCandleSnapshot(sym, series)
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
        if (buf.length > 1000) buf.splice(0, buf.length - 1000)
        this.scheduleFlush()
        return
      }
    }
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
      for (const w of this.windows.values()) {
        if (w.wc.isDestroyed() || !w.quotes.size) continue
        const buf = this.ensureScratch(Math.min(dirty.size, w.quotes.size) * QF_MAX_FLOATS_PER_QUOTE)
        let pos = 0
        let count = 0
        let defs: [number, string][] | undefined
        // Iterate the smaller set.
        if (dirty.size <= w.quotes.size) {
          for (const [sym, mask] of dirty) {
            if (!w.quotes.has(sym)) continue
            const q = this.quotes.get(sym)
            if (!q) continue
            let id = w.symToId.get(sym)
            if (id === undefined) {
              id = w.freeIds.length ? w.freeIds.pop()! : w.nextId++
              w.symToId.set(sym, id)
              ;(defs ??= []).push([id, sym])
            }
            pos = encodeQuote(buf, pos, id, mask, q)
            count++
          }
        } else {
          for (const sym of w.quotes.keys()) {
            const mask = dirty.get(sym)
            if (!mask) continue
            const q = this.quotes.get(sym)
            if (!q) continue
            let id = w.symToId.get(sym)
            if (id === undefined) {
              id = w.freeIds.length ? w.freeIds.pop()! : w.nextId++
              w.symToId.set(sym, id)
              ;(defs ??= []).push([id, sym])
            }
            pos = encodeQuote(buf, pos, id, mask, q)
            count++
          }
        }
        if (count) {
          this.patchesSinceSample += count
          this.sendBatch(w, buf, pos, defs, now)
        }
      }
      dirty.clear()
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

function setField(q: Quote, k: keyof Quote, bit: number, v: unknown): number {
  const x = num(v)
  if (!Number.isFinite(x) || q[k] === x) return 0
  ;(q as Record<string, number>)[k] = x
  return bit
}

function sortedBars(m: Map<number, Candle>): Candle[] {
  return [...m.values()].sort((a, b) => a.time - b.time)
}
