// Pushed option data by underlying; written by the client's events (conn.ts),
// read through lib/analytics.ts.
import type { MarketMetrics, VolSurface } from '@tasty-desk/core/types'
import { createStore } from './store'

export const metricsStore = createStore<Record<string, MarketMetrics>>({})
export const surfaceStore = createStore<Record<string, VolSurface>>({})

export const setMetrics = (m: MarketMetrics) => metricsStore.set((s) => ({ ...s, [m.symbol]: m }))
export const setSurface = (v: VolSurface) => surfaceStore.set((s) => ({ ...s, [v.symbol]: v }))
