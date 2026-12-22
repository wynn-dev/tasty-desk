// The quote book: binary batches from the server, applied off React and
// published once per frame. Rows subscribe per symbol; canvas grids redraw from
// one `quoteTick` value with no React render at all.
import { applyQuoteMask } from '@tasty-desk/core/quoteCodec'
import type { Quote, QuoteBatch } from '@tasty-desk/core/types'
import { Values } from 'one/values'
import { useCallback, useEffect, useState, useSyncExternalStore } from 'react'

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
/** symbols updated since the connection came up (everything else is cached and stale) */
const fresh = new Set<string>()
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
 * Many quotes in one render, again every `ms` while they move. Read them from
 * the book this returns, never with getQuote(): the React Compiler keeps what
 * was worked out from unchanged values, and only the book is new each time.
 */
export function useQuoteBook(ms = 250): QuoteBook {
  const [book, set] = useState(readBook)
  useEffect(() => {
    let last = 0
    let t: ReturnType<typeof setTimeout> | null = null
    const read = () => {
      t = null
      last = Date.now()
      set(readBook())
    }
    const update = () => {
      if (Date.now() - last >= ms) read()
      else t ??= setTimeout(read, ms)
    }
    const offs = [quoteTick.subscribe(update), freshTick.subscribe(update)]
    return () => {
      offs.forEach((off) => off())
      if (t) clearTimeout(t)
    }
  }, [ms])
  return book
}

const raf: (cb: () => void) => unknown =
  typeof requestAnimationFrame === 'function' ? (cb) => requestAnimationFrame(cb) : (cb) => setTimeout(cb, 16)

function schedule() {
  if (scheduled) return
  scheduled = true
  raf(flush)
}

function flush() {
  scheduled = false
  if (!dirty.size) return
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
    // The first update since connecting: a cached bid or ask it does not carry is not a live one.
    if (sym && !fresh.has(sym)) next.bid = next.ask = next.bidSize = next.askSize = undefined
    i = applyQuoteMask(next, data, i, mask, b.ts)
    if (!sym) continue
    stats.updates++
    quotes.set(sym, next)
    const dl = dirOf(prev?.last, next.last)
    const db = dirOf(prev?.bid, next.bid)
    const da = dirOf(prev?.ask, next.ask)
    if (dl || db || da) {
      const m = moves.get(sym)
      moves.set(sym, { last: dl || (m?.last ?? 0), bid: db || (m?.bid ?? 0), ask: da || (m?.ask ?? 0), at: now })
    }
    if (!fresh.has(sym)) fresh.add(sym)
    dirty.add(sym)
  }
  schedule()
}

/** Cached quotes from the last session: shown at once, marked stale until live. */
export function seedQuotes(cached: Record<string, Quote> | undefined) {
  if (!cached) return
  for (const [s, q] of Object.entries(cached)) if (!quotes.has(s)) quotes.set(s, q)
}

/** The connection went away: every quote is stale again. */
export function markAllStale() {
  if (!fresh.size) return
  for (const s of fresh) dirty.add(s)
  fresh.clear()
  freshTick.set(freshTick.get() + 1)
  schedule()
}

export const getQuote = (sym: string | undefined) => (sym ? quotes.get(sym) : undefined)
export const getMoves = (sym: string) => moves.get(sym)
export const isFresh = (sym: string) => fresh.has(sym)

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
  return useSyncExternalStore(sub, () => (sym ? fresh.has(sym) : false))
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
  fresh.add(sym)
  dirty.add(sym)
  stats.updates++
  schedule()
}
