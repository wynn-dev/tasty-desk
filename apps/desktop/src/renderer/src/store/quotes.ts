import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react'
import { QF_ASK, QF_BID, QF_LAST, QF_OLD_LAST, applyQuoteMask, skipQuoteMask } from '@shared/ipc'
import { quoteMid } from '@shared/orders'
import type { Quote, QuoteBatch } from '@shared/types'
import { tasty } from '../api'

// Per-symbol quote store. Each row subscribes only to its own symbol, so a
// tick re-renders exactly the cells that changed.

const quotes = new Map<string, Quote>()
const listeners = new Map<string, Set<() => void>>()
const directListeners = new Map<string, Set<(q: Quote | undefined) => void>>()
const refs = new Map<string, number>()
let pendingSub = new Set<string>()
let pendingUnsub = new Set<string>()
let flushQueued = false
export const perfCounters = { patchApplyMs: 0, patches: 0 }

function queueFlush() {
  if (flushQueued) return
  flushQueued = true
  queueMicrotask(() => {
    flushQueued = false
    for (const s of pendingUnsub) liveSides.delete(s)
    if (pendingUnsub.size) {
      tasty.unsubscribeQuotes([...pendingUnsub])
      // A chain scan can visit hundreds of contracts at a time. As in QuoteFanout,
      // prune only inactive snapshots, and only when the cache is large.
      if (quotes.size >= 5000) {
        for (const sym of quotes.keys()) {
          if (!refs.has(sym) && !listeners.has(sym) && !directListeners.has(sym)) quotes.delete(sym)
        }
      }
    }
    if (pendingSub.size) tasty.subscribeQuotes([...pendingSub])
    pendingSub = new Set()
    pendingUnsub = new Set()
  })
}

export function retain(symbols: string[]) {
  for (const s of symbols) {
    if (!s) continue
    const c = refs.get(s) ?? 0
    refs.set(s, c + 1)
    if (c === 0) {
      if (pendingUnsub.has(s)) pendingUnsub.delete(s)
      else pendingSub.add(s)
    }
  }
  queueFlush()
}

export function release(symbols: string[]) {
  for (const s of symbols) {
    if (!s) continue
    const c = refs.get(s) ?? 0
    if (c <= 1) {
      refs.delete(s)
      if (c === 1) {
        if (pendingSub.has(s)) pendingSub.delete(s)
        else pendingUnsub.add(s)
      }
    } else refs.set(s, c - 1)
  }
  queueFlush()
}

/**
 * Which sides (QF_BID / QF_ASK), and whether a last trade (QF_LAST), of each watched symbol came from the stream
 * since it was subscribed on this connection. Everything else in `quotes` may
 * be old (startup cache, an earlier subscription): display only, it never
 * prices an order (H3).
 */
const liveSides = new Map<string, number>()

/** The quote that may price an order: only the sides that are live now. Undefined when nothing live arrived. */
export function getLiveQuote(sym: string | undefined): Quote | undefined {
  const sides = sym ? liveSides.get(sym) : undefined
  const q = sides === undefined ? undefined : quotes.get(sym!)
  return q && { ...q, bid: sides! & QF_BID ? q.bid : undefined, ask: sides! & QF_ASK ? q.ask : undefined }
}

/**
 * Whether the price shown for `sym` came from the stream since it was
 * subscribed. Its age says nothing: in a quiet or closed market the last quote
 * stands. A last trade counts where there is no quote.
 */
export function isLiveQuote(sym: string | undefined): boolean {
  const q = getQuote(sym)
  const shown = quoteMid(q)
  const live = getLiveQuote(sym)
  return shown !== undefined && shown === quoteMid(live && { ...live, last: liveSides.get(sym!)! & QF_LAST ? live.last : undefined })
}

/**
 * Implied volatility of a contract that is streaming now. The last one known is
 * sent again when a contract is subscribed again; its bid and ask are not, so
 * one of those has to have arrived first.
 */
export function getLiveIv(sym: string | undefined): number | undefined {
  const q = getLiveQuote(sym)
  return q && (q.bid !== undefined || q.ask !== undefined) ? q.iv : undefined
}

/** After the main process rebuilt its streams, ask for everything again. */
export function resubscribeAll() {
  liveSides.clear()
  pendingSub = new Set(refs.keys())
  pendingUnsub = new Set()
  queueFlush()
}

/** Last known quotes (startup cache) so rows show numbers before the socket is up. */
export function seedQuotes(list: [string, Quote][]) {
  for (const [sym, q] of list) if (!quotes.has(sym)) quotes.set(sym, q)
}

let firstLive = true

export function getQuote(sym: string | undefined): Quote | undefined {
  return sym ? quotes.get(sym) : undefined
}

const NOTIFY_INTERVAL_MS = 50
const TRAILING_SYNC_MS = 45
const dirtySyms = new Set<string>()
let notifyTimer: number | null = null
let microQueued = false
let lastFlushAt = 0
const batchHooks = new Set<() => void>()
const flushHooks = new Set<() => void>()
const trailingHooks = new Set<() => void>()
let trailingTimer: number | null = null

/** Includes contracts sampled outside the visible grid, which have no row listeners. */
export function onQuoteBatch(cb: () => void): () => void {
  batchHooks.add(cb)
  return () => batchHooks.delete(cb)
}

/** Register a callback invoked once at the end of each coalesced quote flush (e.g. flash sweep). */
export function onQuoteFlush(cb: () => void): () => void {
  flushHooks.add(cb)
  return () => {
    flushHooks.delete(cb)
  }
}

function runTrailingHooks() {
  if (trailingTimer !== null) {
    clearTimeout(trailingTimer)
    trailingTimer = null
  }
  if (!trailingHooks.size) return
  const cbs = [...trailingHooks]
  trailingHooks.clear()
  for (let i = 0; i < cbs.length; i++) cbs[i]()
}

/**
 * Queue a one-shot callback to piggyback on the next quote flush (or run within
 * 45 ms if no quotes arrive), aligning Chart/T&S to the same compositor frame
 * without triggering an extra leading-edge flush.
 */
export function scheduleTrailingFlush(cb: () => void) {
  trailingHooks.add(cb)
  if (trailingTimer === null) trailingTimer = window.setTimeout(runTrailingHooks, TRAILING_SYNC_MS)
}

export function cancelTrailingFlush(cb: () => void) {
  trailingHooks.delete(cb)
}

/** Subscribe directly to coalesced 50 ms quote flushes without triggering React re-renders. */
export function subscribeQuote(sym: string, cb: (q: Quote | undefined) => void): () => void {
  let set = directListeners.get(sym)
  if (!set) directListeners.set(sym, (set = new Set()))
  set.add(cb)
  return () => {
    set!.delete(cb)
    if (!set!.size) directListeners.delete(sym)
  }
}

function flushNotifications() {
  notifyTimer = null
  microQueued = false
  lastFlushAt = performance.now()
  if (dirtySyms.size) {
    const syms = [...dirtySyms]
    dirtySyms.clear()
    for (let i = 0; i < syms.length; i++) {
      const sym = syms[i]
      const dl = directListeners.get(sym)
      if (dl) {
        const q = quotes.get(sym)
        for (const l of dl) l(q)
      }
      const set = listeners.get(sym)
      if (set) for (const l of set) l()
    }
  }
  runTrailingHooks()
  for (const h of flushHooks) h()
}

function notify(sym: string) {
  if (!directListeners.has(sym) && !listeners.has(sym)) return
  dirtySyms.add(sym)
  if (microQueued || notifyTimer !== null) return
  const elapsed = performance.now() - lastFlushAt
  if (elapsed >= NOTIFY_INTERVAL_MS) {
    microQueued = true
    queueMicrotask(flushNotifications)
  } else {
    notifyTimer = window.setTimeout(flushNotifications, NOTIFY_INTERVAL_MS - elapsed)
  }
}

tasty.on(
  'quotes',
  (() => {
    const syms: string[] = []
    return (batch: QuoteBatch) => {
      const t0 = performance.now()
      if (firstLive) {
        firstLive = false
        tasty.mark('first-live-quote', Date.now())
      }
      if (batch.reset) syms.length = 0
      const defs = batch.defs
      if (defs) for (let k = 0; k < defs.length; k++) syms[defs[k][0]] = defs[k][1]
      const data = batch.data
      const ts = batch.ts
      let i = 0
      let count = 0
      while (i < data.length) {
        const sym = syms[data[i++]]
        const mask = data[i++]
        if (!sym) {
          i = skipQuoteMask(i, mask)
          continue
        }
        const prev = quotes.get(sym)
        // Only clone when React useSyncExternalStore listeners need a fresh object identity.
        if (prev && !listeners.has(sym)) {
          i = applyQuoteMask(prev, data, i, mask, ts)
        } else {
          const next: Quote = prev ? { ...prev } : {}
          i = applyQuoteMask(next, data, i, mask, ts)
          quotes.set(sym, next)
        }
        if (refs.has(sym)) {
          const sides = (liveSides.get(sym) ?? 0) | (mask & (QF_BID | QF_ASK | QF_LAST))
          liveSides.set(sym, mask & QF_OLD_LAST ? sides & ~QF_LAST : sides)
        }
        notify(sym)
        count++
      }
      for (const h of batchHooks) h()
      perfCounters.patchApplyMs += performance.now() - t0
      perfCounters.patches += count
    }
  })()
)

function subscribeTo(sym: string) {
  return (cb: () => void) => {
    let set = listeners.get(sym)
    if (!set) listeners.set(sym, (set = new Set()))
    set.add(cb)
    return () => {
      set!.delete(cb)
      if (!set!.size) {
        listeners.delete(sym)
        subscribeCache.delete(sym)
      }
    }
  }
}

const subscribeCache = new Map<string, (cb: () => void) => () => void>()
function subscriber(sym: string) {
  let s = subscribeCache.get(sym)
  if (!s) subscribeCache.set(sym, (s = subscribeTo(sym)))
  return s
}
const noop = () => () => {}

/** Live quote for one streamer symbol; manages the feed subscription. */
export function useQuote(sym: string | undefined): Quote | undefined {
  useEffect(() => {
    if (!sym) return
    retain([sym])
    return () => release([sym])
  }, [sym])
  return useSyncExternalStore(sym ? subscriber(sym) : noop, () => (sym ? quotes.get(sym) : undefined))
}

/** Read a live quote without managing its feed subscription (parent holds `useQuoteSubscriptions`). */
export function useQuoteValue(sym: string | undefined): Quote | undefined {
  return useSyncExternalStore(sym ? subscriber(sym) : noop, () => (sym ? quotes.get(sym) : undefined))
}

/** Subscribe to a derived value of one quote; only re-renders when `select(quote)` changes by `Object.is`. */
export function useQuoteSelector<T>(sym: string | undefined, select: (q: Quote | undefined) => T): T {
  useEffect(() => {
    if (!sym) return
    retain([sym])
    return () => release([sym])
  }, [sym])
  return useSyncExternalStore(sym ? subscriber(sym) : noop, () => select(sym ? quotes.get(sym) : undefined))
}

/** Subscribe a set of symbols without reading them (e.g. a table body whose rows read individually). */
export function useQuoteSubscriptions(symbols: string[]) {
  const key = symbols.join('\u0001')
  useEffect(() => {
    const list = key ? key.split('\u0001') : []
    retain(list)
    return () => release(list)
  }, [key])
}

/**
 * Re-render at most every `ms` when any of `symbols` changes. Used for
 * aggregates (portfolio totals) that don't need tick-by-tick updates.
 */
export function useThrottledQuotes(symbols: string[], ms = 250): number {
  const key = symbols.join('\u0001')
  const version = useRef(0)
  const subscribe = useCallback(
    (cb: () => void) => {
      const list = key ? key.split('\u0001') : []
      let timer: number | null = null
      const fire = () => {
        if (timer !== null) return
        timer = window.setTimeout(() => {
          timer = null
          version.current++
          cb()
        }, ms)
      }
      const unsubs = list.map((s) => subscriber(s)(fire))
      return () => {
        unsubs.forEach((u) => u())
        if (timer !== null) clearTimeout(timer)
      }
    },
    [key, ms]
  )
  const now = () => version.current
  return useSyncExternalStore(subscribe, now, now)
}
