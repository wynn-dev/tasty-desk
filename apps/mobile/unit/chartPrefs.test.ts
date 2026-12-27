import { ChartEngine } from '@tasty-desk/charts'
import { beforeEach, expect, it, vi } from 'vitest'

const disk = vi.hoisted(() => new Map<string, string>())
vi.mock('../lib/persist', () => ({
  readJson: (k: string) => (disk.has(k) ? JSON.parse(disk.get(k)!) : undefined),
  writeJson: (k: string, v: unknown) => void disk.set(k, JSON.stringify(v))
}))

const load = () => {
  vi.resetModules()
  return import('../lib/chartPrefs')
}
beforeEach(() => {
  vi.useFakeTimers()
  disk.clear()
})
const kinds = (e: ChartEngine) => e.getIndicators().map((i) => i.type)

it('gives the next chart of the symbol its look at once, and the next launch too', async () => {
  let prefs = await load()
  const first = new ChartEngine({ interval: '5m' })
  expect(prefs.applyLook('SPY', first, '5m')).toBe(false)
  first.addIndicator('rsi')
  first.setSeriesType('line')
  prefs.keepLook('SPY', first)
  prefs.keepInterval('SPY', '1h')

  // the interval was changed right after: nothing waited for a timer
  const next = new ChartEngine({ interval: '1h' })
  expect(prefs.applyLook('SPY', next, '1h')).toBe(true)
  expect([kinds(next), next.getState().seriesType, next.getState().interval]).toEqual([['rsi'], 'line', '1h'])
  expect(prefs.chartPrefs('QQQ')).toEqual({})

  vi.runAllTimers()
  prefs = await load()
  const relaunched = new ChartEngine({ interval: '1h' })
  expect(prefs.applyLook('SPY', relaunched, '1h')).toBe(true)
  expect([kinds(relaunched), prefs.chartPrefs('SPY').interval]).toEqual([['rsi'], '1h'])
})

it('leaves drawings to the drawings book, also those an older version kept here', async () => {
  const line = { id: 'a', type: 'hline', points: [{ time: 1, price: 2 }] }
  disk.set('td.chart.SPY', JSON.stringify({ interval: '5m', state: { seriesType: 'line', drawings: [line] } }))
  const prefs = await load()
  const e = new ChartEngine({ interval: '5m' })
  prefs.applyLook('SPY', e, '5m')
  expect([e.getState().seriesType, e.getDrawings()]).toEqual(['line', []])
  e.addDrawing({ id: 'b', type: 'hline', points: [{ time: 1, price: 2 }] })
  prefs.keepLook('SPY', e)
  vi.runAllTimers()
  expect(JSON.parse(disk.get('td.chart.SPY')!).state.drawings).toBeUndefined()
})

it('a chart that comes back from out of sight takes what another one of the symbol was given, and keeps its place', async () => {
  const prefs = await load()
  const kept = new ChartEngine({ interval: '5m' })
  kept.addIndicator('ema')
  kept.on({ onStateChange: () => prefs.keepLook('SPY', kept) })
  prefs.keepLook('SPY', kept)
  const other = new ChartEngine({ interval: '5m' })
  prefs.applyLook('SPY', other, '5m')
  other.addIndicator('rsi')
  other.addIndicator('macd')
  other.setSeriesType('line')
  prefs.keepLook('SPY', other)
  kept.timeScale.barSpacing = 3
  prefs.matchLook('SPY', kept)
  expect([kinds(kept), kept.getState().seriesType, kept.timeScale.barSpacing]).toEqual([['ema', 'rsi', 'macd'], 'line', 3])
  // nothing half applied was kept on the way
  expect(prefs.chartPrefs('SPY').state).toMatchObject({ seriesType: 'line', panes: other.getState().panes, indicators: other.getIndicators() })
  // taken off on the other one
  for (const i of other.getIndicators()) other.removeIndicator(i.id)
  prefs.keepLook('SPY', other)
  prefs.matchLook('SPY', kept)
  expect(kinds(kept)).toEqual([])
})
