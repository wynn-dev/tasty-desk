// Pushed option data by underlying; written by the client's events (conn.ts),
// read through lib/analytics.ts.
import type { MarketMetrics, VolSurface } from '@tasty-desk/core/types'
import { createStore } from './store'

export const metricsStore = createStore<Record<string, MarketMetrics>>({})
export const surfaceStore = createStore<Record<string, VolSurface>>({})

export const setMetrics = (m: MarketMetrics) => metricsStore.set((s) => ({ ...s, [m.symbol]: m }))
export const setSurface = (v: VolSurface) => surfaceStore.set((s) => ({ ...s, [v.symbol]: v }))

/** The connection is gone: no surface on screen is live any more. The server sends each one again after a reconnect. */
export const markSurfacesStale = () =>
  surfaceStore.set((s) => Object.fromEntries(Object.entries(s).map(([k, v]) => [k, v.state === 'live' ? { ...v, state: 'stale' as const } : v])))

/** Another server: its options are its own. */
export function clearOptionsData() {
  metricsStore.set({})
  surfaceStore.set({})
}
