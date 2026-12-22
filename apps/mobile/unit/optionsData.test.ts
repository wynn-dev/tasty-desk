import type { MarketMetrics, VolSurface } from '@tasty-desk/core/types'
import { expect, it } from 'vitest'
import { clearOptionsData, markSurfacesStale, metricsStore, setMetrics, setSurface, surfaceStore } from '../lib/optionsData'

const surface = (symbol: string, state: VolSurface['state']) => ({ symbol, state, expiries: [] }) as unknown as VolSurface

it('a surface is not live once the connection drops, until the server sends it again', () => {
  setSurface(surface('SPY', 'live'))
  setSurface(surface('QQQ', 'loading'))
  markSurfacesStale()
  expect(surfaceStore.get().SPY.state).toBe('stale')
  expect(surfaceStore.get().QQQ.state).toBe('loading')
  setSurface(surface('SPY', 'live'))
  expect(surfaceStore.get().SPY.state).toBe('live')
})

it("another server never shows the last one's surfaces or metrics", () => {
  setSurface(surface('SPY', 'live'))
  setMetrics({ symbol: 'SPY' } as MarketMetrics)
  clearOptionsData()
  expect(surfaceStore.get()).toEqual({})
  expect(metricsStore.get()).toEqual({})
})
