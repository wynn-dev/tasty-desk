// The quote book: binary batches from the server, applied off React and
// published once per frame. Rows subscribe per symbol; canvas grids redraw from
// one `quoteTick` value with no React render at all.
import { quoteMid } from '@tasty-desk/core/orders'
import { applyQuoteMask, QF_LAST, QF_OLD_LAST } from '@tasty-desk/core/quoteCodec'
import type { Quote, QuoteBatch } from '@tasty-desk/core/types'
import { Values } from 'one/values'
import { useCallback, useEffect, useState, useSyncExternalStore } from 'react'
import { noteServerTime } from './serverClock'
import { noCanvas } from './testing'

export interface Moves {
  /** +1 / -1: direction of the last change of last, bid, ask */
  last: number
  bid: number
  ask: number
  /** performance.now() of that change, for the flash */
  at: number
}

const quotes = new Map<string, Quote>()
const moves = new Map<string, Moves>()
/** Prices received on this subscription. A snapshot can include an older trade. */
const streamed = new Map<string, 'current' | 'oldLast'>()
const listeners = new Map<string, Set<() => void>>()
const dirty = new Set<string>()
let ids = new Map<number, string>()
let scheduled = false

/** Bumped once per frame in which any quote changed. Canvas grids use it as a signal. */
export const quoteTick = Values.value(0)
/** Bumped when the set of fresh symbols changes as a whole (connect, disconnect). */
export const freshTick = Values.value(0)

export const stats = { batches: 0, updates: 0, flushes: 0, lastFlushMs: 0 }

/** The quote book as of one moment, to read while rendering. */
export interface QuoteBook {
  quote: (sym: string | undefined) => Quote | undefined
  fresh: (sym: string) => boolean
}
const readBook = (): QuoteBook => ({ quote: (sym) => getQuote(sym), fresh: (sym) => isFresh(sym) })

/**
 * Many quotes in one render, again every `ms` ms while they move. Read them from
 * the book this returns, never with getQuote(): the React Compiler keeps what
 * was worked out from unchanged values, and only the book is new each time.
 */
export function useQuoteBook(ms = 250): QuoteBook {
  const [book, set] = useState(readBook)
  useEffect(() => {
    let last = 0
    let t: ReturnType<typeof setTimeout> | null = null
    const read = () => {
      if (t) clearTimeout(t)
      t = null
      last = Date.now()
      set(readBook())
    }
    const update = () => {
      if (Date.now() - last >= ms) read()
      else t ??= setTimeout(read, ms)
    }
    const offs = [quoteTick.subscribe(update), freshTick.subscribe(read)]
    return () => {
      offs.forEach((off) => off())
      if (t) clearTimeout(t)
    }
  }, [ms])
  return book
}

const raf: (cb: () => void) => unknown =
  typeof requestAnimationFrame === 'function' ? (cb) => requestAnimationFrame(cb) : (cb) => setTimeout(cb, 16)

/** A simulator suite waits for a moment in which nothing on the screen changes (lib/testing.ts), so quotes leave it one. */
const QUIET = 1500
let flushed = 0

function schedule() {
  if (scheduled) return
  scheduled = true
  if (noCanvas.get()) setTimeout(flush, Math.max(0, flushed + QUIET - Date.now()))
  else raf(flush)
}

function flush() {
  scheduled = false
  if (!dirty.size) return
  flushed = Date.now()
  const t0 = performance.now()
  const syms = [...dirty]
  dirty.clear()
  for (const s of syms) {
    const set = listeners.get(s)
    if (set) for (const l of set) l()
  }
  quoteTick.set(quoteTick.get() + 1)
  stats.flushes++
  stats.lastFlushMs = performance.now() - t0
}

const dirOf = (a: number | undefined, b: number | undefined) => (a === undefined || b === undefined || a === b ? 0 : b > a ? 1 : -1)

/** Apply a binary quote batch (per-connection symbol ids; see PROTOCOL.md §4). */
export function applyBatch(b: QuoteBatch) {
  stats.batches++
  noteServerTime(b.ts)
  if (b.reset) ids = new Map()
  if (b.defs) for (const [id, s] of b.defs) ids.set(id, s)
  const data = b.data
  const now = performance.now()
  let i = 0
  while (i < data.length) {
    const id = data[i++]
    const mask = data[i++]
    const sym = ids.get(id)
    const prev = sym ? quotes.get(sym) : undefined
    const next: Quote = { ...prev }
    // A feed reconnect sends only changed fields. Keep the summary and greeks,
    // but no price from the cache may make the first patch look live.
    if (sym && !streamed.has(sym)) {
      next.bid = next.ask = next.last = next.ts = undefined
      next.bidSize = next.askSize = next.lastSize = undefined
    }
    i = applyQuoteMask(next, data, i, mask, b.ts)
    if (!sym) continue
    stats.updates++
    if (quoteMid(next) !== undefined) {
      // Only a new trade clears the flag. A live spread can disappear again.
      const old = mask & QF_OLD_LAST || (!(mask & QF_LAST) && streamed.get(sym) === 'oldLast')
      streamed.set(sym, old ? 'oldLast' : 'current')
    } else {
      streamed.delete(sym)
      // No new mark yet. Keep the last one for display only.
      next.bid = prev?.bid
      next.ask = prev?.ask
      next.last = prev?.last
      next.ts = prev?.ts
    }
    quotes.set(sym, next)
    const dl = dirOf(prev?.last, next.last)
    const db = dirOf(prev?.bid, next.bid)
    const da = dirOf(prev?.ask, next.ask)
    if (dl || db || da) {
      const m = moves.get(sym)
      moves.set(sym, { last: dl || (m?.last ?? 0), bid: db || (m?.bid ?? 0), ask: da || (m?.ask ?? 0), at: now })
    }
    dirty.add(sym)
  }
  schedule()
}

/** Cached quotes from the last session: shown at once, marked stale until live. */
export function seedQuotes(cached: Record<string, Quote> | undefined) {
  if (!cached) return
  for (const [s, q] of Object.entries(cached)) if (!quotes.has(s)) quotes.set(s, q)
}

/** The last consumer left. Ignore patches still in flight until the next subscription defines its id. */
export function releaseQuotes(symbols: string[]) {
  const gone = new Set(symbols)
  for (const [id, sym] of ids) if (gone.has(sym)) ids.delete(id)
  for (const sym of gone) {
    if (streamed.delete(sym)) dirty.add(sym)
  }
  if (dirty.size) schedule()
}

/** The connection went away: every quote is stale again. */
export function markAllStale() {
  if (!streamed.size) return
  for (const s of streamed.keys()) dirty.add(s)
  streamed.clear()
  freshTick.set(freshTick.get() + 1)
  schedule()
}

export const getQuote = (sym: string | undefined) => (sym ? quotes.get(sym) : undefined)
export const getMoves = (sym: string) => moves.get(sym)
export function isFresh(sym: string): boolean {
  const state = streamed.get(sym)
  if (state !== 'oldLast') return state === 'current'
  const q = quotes.get(sym)
  return quoteMid(q) === quoteMid({ bid: q?.bid, ask: q?.ask })
}

export function subscribeSymbol(sym: string, cb: () => void): () => void {
  let set = listeners.get(sym)
  if (!set) listeners.set(sym, (set = new Set()))
  set.add(cb)
  return () => {
    set!.delete(cb)
    if (!set!.size) listeners.delete(sym)
  }
}

const noop = () => () => {}

/** Live quote for one streamer symbol (re-renders at most once per frame). */
export function useQuote(sym: string | undefined): Quote | undefined {
  const sub = useCallback((cb: () => void) => (sym ? subscribeSymbol(sym, cb) : noop()), [sym])
  return useSyncExternalStore(sub, () => (sym ? quotes.get(sym) : undefined))
}

export function useFresh(sym: string | undefined): boolean {
  const sub = useCallback((cb: () => void) => (sym ? subscribeSymbol(sym, cb) : noop()), [sym])
  return useSyncExternalStore(sub, () => (sym ? isFresh(sym) : false))
}

/** Snapshot of the given symbols' quotes, for the launch cache. */
export function snapshotQuotes(symbols: Iterable<string>): Record<string, Quote> {
  const out: Record<string, Quote> = {}
  for (const s of symbols) {
    const q = quotes.get(s)
    if (q) out[s] = q
  }
  return out
}

/** Test and benchmark hook: feed a quote as if it came from the server. */
export function injectQuote(sym: string, q: Quote) {
  const prev = quotes.get(sym)
  const next = { ...prev, ...q }
  quotes.set(sym, next)
  const dl = dirOf(prev?.last, next.last)
  const db = dirOf(prev?.bid, next.bid)
  const da = dirOf(prev?.ask, next.ask)
  if (dl || db || da) moves.set(sym, { last: dl, bid: db, ask: da, at: performance.now() })
  streamed.set(sym, 'current')
  dirty.add(sym)
  stats.updates++
  schedule()
}
