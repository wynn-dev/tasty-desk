import { ChartEngine, DEFAULT_SYMBOL_STATE, type SymbolChartState } from '@tasty-desk/charts'
import { expect, it } from 'vitest'
import { shareCrosshair } from '../src/renderer/src/panels/chart/crosshairs'
import { applySetup, isSetup, pickSetup, setupOf } from '../src/renderer/src/panels/chart/setup'

it('a setup is all of a symbol\'s saved state but the drawings, and comes back as it was', () => {
  const doc: SymbolChartState = {
    ...DEFAULT_SYMBOL_STATE,
    seriesType: 'hollow',
    priceMode: 'log',
    indicators: [{ id: 'a', type: 'ema', params: { length: 34 } }, { id: 'b', type: 'rsi' }] as SymbolChartState['indicators'],
    panes: [3, 1],
    drawings: [{ id: 'd', type: 'hline', points: [{ time: 1, price: 2 }] }]
  }
  const e = new ChartEngine({})
  applySetup(e, pickSetup(doc))
  expect(e.getDrawings()).toEqual([])
  const saved: unknown = JSON.parse(JSON.stringify(setupOf(e)))
  expect(isSetup(saved)).toBe(true)
  expect(saved).toMatchObject({ seriesType: 'hollow', priceMode: 'log', panes: [3, 1], indicators: [{ type: 'ema', params: { length: 34 } }, { type: 'rsi' }] })
  const other = new ChartEngine({})
  applySetup(other, saved as never)
  expect(setupOf(other)).toEqual(setupOf(e))
})

it('a damaged setup in the layout is none', () => {
  const ok = setupOf(new ChartEngine({}))
  expect(isSetup(ok)).toBe(true)
  for (const bad of [undefined, null, 'x', {}, { ...ok, seriesType: 'pie' }, { ...ok, indicators: [null] }, { ...ok, panes: ['1'] }, { ...ok, priceMode: undefined }]) expect(isSetup(bad)).toBe(false)
})

it('a crosshair is shown on the group\'s other charts, and goes with its chart', () => {
  const charts = [0, 1, 2].map(() => ({ at: null as unknown, setSharedCrosshair(at: unknown) { this.at = at } }))
  const [a, b, c] = charts.map((x, i) => shareCrosshair(i < 2 ? 'red/SPY' : 'red/QQQ', x as never))
  const at = { time: 1, daily: false, price: 2 }
  a!.show(at)
  expect(charts.map((x) => x.at)).toEqual([null, at, null])
  a!.leave()
  expect(charts[1]!.at).toBeNull()
  b!.show(at)
  c!.show(at)
  expect(charts.map((x) => x.at)).toEqual([null, null, null])
})
