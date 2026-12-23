import { QF_ASK, QF_ASK_SIZE, QF_BID, QF_BID_SIZE, QF_LAST, QF_MAX_FLOATS_PER_QUOTE, QF_OLD_LAST, encodeQuote, quoteFieldMask } from '../quoteCodec'
import type { Quote, QuoteBatch } from '../types'

/** Where packed quote batches go: a renderer window, a network connection, ... */
export interface QuoteSink {
  send(batch: QuoteBatch): void
  /**
   * True while the sink cannot take more data right now (socket backpressure).
   * Updates for it are then coalesced per symbol (bitmask OR) instead of queued,
   * so a slow sink costs at most one entry per subscribed symbol.
   */
  congested?(): boolean
}

interface SinkState {
  sink: QuoteSink
  /** symbol -> refcount within this sink */
  quotes: Map<string, number>
  symToId: Map<string, number>
  freeIds: number[]
  nextId: number
  needReset: boolean
  /** coalesced updates held back while congested */
  pending: Map<string, number> | null
}

export interface InterestChange {
  /** symbols nobody watched before this call */
  added: string[]
  /** symbols nobody watches after this call */
  removed: string[]
}

/**
 * Merged quote snapshots plus per-sink interest and symbol ids. Callers apply
 * field updates to `snapshot(sym)`, call `touch(sym, mask)`, and `flush()` on a
 * timer: each sink then gets at most one batch per flush with only the fields
 * that changed for the symbols it watches.
 */
export class QuoteFanout {
  readonly quotes = new Map<string, Quote>()
  private sinks = new Map<unknown, SinkState>()
  /** symbol -> number of sinks watching it */
  private watchers = new Map<string, number>()
  private dirty = new Map<string, number>()
  /** snapshots whose last trade is from before the stream was lost or started again */
  private oldLast = new WeakSet<Quote>()
  private scratch = new Float64Array(4096)
  /** quote entries sent since the counter was last reset (perf stats) */
  patches = 0

  get sinkCount() {
    return this.sinks.size
  }

  snapshot(sym: string): Quote {
    let q = this.quotes.get(sym)
    if (!q) this.quotes.set(sym, (q = {}))
    return q
  }

  /** Mark fields of `sym` as changed since the last flush. */
  touch(sym: string, mask: number) {
    if (!mask) return
    if (mask & QF_OLD_LAST) this.oldLast.add(this.snapshot(sym))
    else if (mask & QF_LAST) this.oldLast.delete(this.snapshot(sym))
    this.dirty.set(sym, (this.dirty.get(sym) ?? 0) | mask)
  }

  /** The last trade of `sym` is kept, but nothing streams it any more: it is marked old until the stream says it again. */
  ageLast(sym: string) {
    const q = this.quotes.get(sym)
    if (q?.last !== undefined && !this.oldLast.has(q)) this.touch(sym, QF_OLD_LAST)
  }

  hasOldLast(sym: string) {
    const q = this.quotes.get(sym)
    return !!q && this.oldLast.has(q)
  }

  /** Forget the bid and ask of `sym`: nothing streams them any more, so they must not look current. */
  clearSides(sym: string) {
    this.ageLast(sym)
    const q = this.quotes.get(sym)
    if (!q || (q.bid === undefined && q.ask === undefined && q.bidSize === undefined && q.askSize === undefined)) return
    q.bid = q.ask = q.bidSize = q.askSize = undefined
    this.touch(sym, QF_BID | QF_ASK | QF_BID_SIZE | QF_ASK_SIZE)
  }

  get hasDirty() {
    return this.dirty.size > 0
  }

  isWatched(sym: string) {
    return this.watchers.has(sym)
  }

  /** Symbols a sink currently watches (used to replay interest after a reconnect). */
  watched(): string[] {
    return [...this.watchers.keys()]
  }

  private state(key: unknown, sink: QuoteSink): SinkState {
    let s = this.sinks.get(key)
    if (!s) {
      s = { sink, quotes: new Map(), symToId: new Map(), freeIds: [], nextId: 0, needReset: true, pending: null }
      this.sinks.set(key, s)
    }
    return s
  }

  /** Mark a sink's id table as stale: its next batch carries `reset` and fresh defs. */
  resetSink(key: unknown) {
    const s = this.sinks.get(key)
    if (!s) return
    s.symToId.clear()
    s.freeIds = []
    s.nextId = 0
    s.needReset = true
    s.pending = null
  }

  subscribe(key: unknown, sink: QuoteSink, symbols: string[]): InterestChange {
    const s = this.state(key, sink)
    const added: string[] = []
    const snap: string[] = []
    for (const sym of symbols) {
      if (!sym) continue
      const c = s.quotes.get(sym) ?? 0
      s.quotes.set(sym, c + 1)
      if (c > 0) continue
      const w = this.watchers.get(sym) ?? 0
      this.watchers.set(sym, w + 1)
      if (w === 0) added.push(sym)
      if (this.quotes.has(sym)) snap.push(sym)
    }
    if (snap.length) {
      // Send what we already know right away.
      const m = new Map<string, number>()
      for (const sym of snap) {
        const q = this.quotes.get(sym)
        const mask = q ? quoteFieldMask(q) : 0
        if (mask) m.set(sym, mask)
      }
      if (m.size) this.deliver(s, m, Date.now())
    }
    return { added, removed: [] }
  }

  unsubscribe(key: unknown, symbols: string[]): InterestChange {
    const s = this.sinks.get(key)
    const removed: string[] = []
    if (!s) return { added: [], removed }
    for (const sym of symbols) {
      const c = s.quotes.get(sym) ?? 0
      if (c > 1) {
        s.quotes.set(sym, c - 1)
        continue
      }
      if (c === 0) continue
      s.quotes.delete(sym)
      s.pending?.delete(sym)
      const id = s.symToId.get(sym)
      if (id !== undefined) {
        s.symToId.delete(sym)
        s.freeIds.push(id)
      }
      if (this.release(sym)) removed.push(sym)
    }
    this.gc()
    return { added: [], removed }
  }

  /** Forget a sink entirely (window closed, connection dropped). */
  drop(key: unknown): InterestChange {
    const s = this.sinks.get(key)
    const removed: string[] = []
    if (!s) return { added: [], removed }
    this.sinks.delete(key)
    for (const sym of s.quotes.keys()) if (this.release(sym)) removed.push(sym)
    this.gc()
    return { added: [], removed }
  }

  private release(sym: string): boolean {
    const w = this.watchers.get(sym) ?? 0
    if (w <= 1) {
      this.watchers.delete(sym)
      return w === 1
    }
    this.watchers.set(sym, w - 1)
    return false
  }

  /** Drop cached snapshots nobody watches so memory stays bounded. */
  gc(keep?: (sym: string) => boolean) {
    if (this.quotes.size < 5000) return
    for (const sym of this.quotes.keys()) if (!this.watchers.has(sym) && !keep?.(sym)) this.quotes.delete(sym)
  }

  private ensureScratch(minLen: number): Float64Array {
    if (this.scratch.length < minLen) {
      let cap = this.scratch.length
      while (cap < minLen) cap *= 2
      this.scratch = new Float64Array(cap)
    }
    return this.scratch
  }

  /** Encode `entries` (symbol -> mask) for one sink and send it. */
  private deliver(s: SinkState, entries: Map<string, number>, ts: number): number {
    const buf = this.ensureScratch(entries.size * QF_MAX_FLOATS_PER_QUOTE)
    let pos = 0
    let count = 0
    let defs: [number, string][] | undefined
    for (const [sym, mask] of entries) {
      const q = this.quotes.get(sym)
      if (!q || !mask) continue
      let id = s.symToId.get(sym)
      if (id === undefined) {
        id = s.freeIds.length ? s.freeIds.pop()! : s.nextId++
        s.symToId.set(sym, id)
        ;(defs ??= []).push([id, sym])
      }
      // as it is now: it can have changed since it was marked
      const old = mask & (QF_LAST | QF_OLD_LAST) && this.oldLast.has(q) ? QF_OLD_LAST : 0
      pos = encodeQuote(buf, pos, id, (mask & ~QF_OLD_LAST) | old, q)
      count++
    }
    if (!count) return 0
    const batch: QuoteBatch = { ts, data: buf.slice(0, pos) }
    if (s.needReset) {
      batch.reset = true
      s.needReset = false
    }
    if (defs) batch.defs = defs
    s.sink.send(batch)
    this.patches += count
    return count
  }

  /**
   * Send every sink its share of the changes since the last flush.
   * Returns true when some sink still holds coalesced updates (call again soon).
   */
  flush(now = Date.now()): boolean {
    const dirty = this.dirty
    let held = false
    for (const s of this.sinks.values()) {
      if (!s.quotes.size) continue
      const congested = s.sink.congested?.() ?? false
      if (!s.pending && !congested) {
        if (!dirty.size) continue
        // Fast path: iterate the smaller set.
        const mine = new Map<string, number>()
        if (dirty.size <= s.quotes.size) {
          for (const [sym, mask] of dirty) if (s.quotes.has(sym)) mine.set(sym, mask)
        } else {
          for (const sym of s.quotes.keys()) {
            const mask = dirty.get(sym)
            if (mask) mine.set(sym, mask)
          }
        }
        if (mine.size) this.deliver(s, mine, now)
        continue
      }
      const pending = s.pending ?? new Map<string, number>()
      for (const [sym, mask] of dirty) if (s.quotes.has(sym)) pending.set(sym, (pending.get(sym) ?? 0) | mask)
      if (congested) {
        s.pending = pending.size ? pending : null
        if (s.pending) held = true
        continue
      }
      s.pending = null
      if (pending.size) this.deliver(s, pending, now)
    }
    dirty.clear()
    return held
  }
}
