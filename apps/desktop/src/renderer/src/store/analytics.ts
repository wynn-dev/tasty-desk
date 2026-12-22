import { useCallback, useSyncExternalStore } from 'react'
import type { MarketMetrics, VolSurface } from '@shared/types'
import { tasty } from '../api'

// Market metrics and volatility surfaces from the server, shared by every
// panel in this window. Subscriptions are refcounted here and in main.

const metrics = new Map<string, MarketMetrics>()
const metricListeners = new Map<string, Set<() => void>>()
const surfaces = new Map<string, VolSurface>()
const surfaceListeners = new Map<string, Set<(s: VolSurface) => void>>()
let wired = false

function wire() {
  if (wired) return
  wired = true
  tasty.on('metrics', (m) => {
    if (!metricListeners.has(m.symbol)) return
    metrics.set(m.symbol, m)
    metricListeners.get(m.symbol)?.forEach((l) => l())
  })
  tasty.on('surface', (s) => {
    if (!surfaceListeners.has(s.symbol)) return
    const prev = surfaces.get(s.symbol)
    if (prev && prev.seq > s.seq && s.state !== 'error' && prev.asOf > s.asOf) return
    surfaces.set(s.symbol, s)
    surfaceListeners.get(s.symbol)?.forEach((l) => l(s))
  })
}

export function getMetrics(symbol: string | undefined): MarketMetrics | undefined {
  return symbol ? metrics.get(symbol.toUpperCase()) : undefined
}

/** Market metrics for a symbol (equities, ETFs, indexes), live while mounted. */
export function useMetrics(symbol: string | undefined): MarketMetrics | undefined {
  const sym = symbol && !symbol.startsWith('/') ? symbol.toUpperCase() : undefined
  const subscribe = useCallback((listener: () => void) => {
    if (!sym) return () => {}
    wire()
    let set = metricListeners.get(sym)
    if (!set) {
      metricListeners.set(sym, (set = new Set()))
      tasty.subscribeMetrics([sym])
    }
    set.add(listener)
    return () => {
      set.delete(listener)
      if (set.size) return
      metricListeners.delete(sym)
      metrics.delete(sym)
      tasty.unsubscribeMetrics([sym])
    }
  }, [sym])
  return useSyncExternalStore(subscribe, () => (sym ? metrics.get(sym) : undefined))
}

/** Latest surface for an underlying (undefined until the first event). */
export function getSurface(symbol: string | undefined): VolSurface | undefined {
  return symbol ? surfaces.get(symbol.toUpperCase()) : undefined
}

/**
 * Watch a surface: `cb` runs on every update (outside React, so a canvas can
 * redraw without re-rendering the panel). Returns the unsubscribe.
 */
export function watchSurface(symbol: string, cb: (s: VolSurface) => void): () => void {
  wire()
  const sym = symbol.toUpperCase()
  let set = surfaceListeners.get(sym)
  if (!set) surfaceListeners.set(sym, (set = new Set()))
  set.add(cb)
  tasty.subscribeSurface(sym)
  const cur = surfaces.get(sym)
  if (cur) queueMicrotask(() => set!.has(cb) && cb(cur))
  return () => {
    set!.delete(cb)
    // Nobody keeps it current any more: the next watcher waits for a fresh one.
    if (!set!.size) {
      surfaceListeners.delete(sym)
      surfaces.delete(sym)
    }
    tasty.unsubscribeSurface(sym)
  }
}
