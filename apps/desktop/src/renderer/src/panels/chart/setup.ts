import { SERIES_TYPES, type ChartEngine, type SymbolChartState } from '@tasty-desk/charts'

/** How a chart shows its bars. It belongs to the panel, and is saved with it in the layout; drawings belong to the symbol. */
export type ChartSetup = Pick<SymbolChartState, 'seriesType' | 'showVolume' | 'priceMode' | 'indicators' | 'panes'>

const PRICE_MODES = ['normal', 'log', 'percent']

export function isSetup(v: unknown): v is ChartSetup {
  const s = v as ChartSetup
  return (
    !!s && typeof s === 'object' && SERIES_TYPES.includes(s.seriesType) && PRICE_MODES.includes(s.priceMode) && typeof s.showVolume === 'boolean' &&
    Array.isArray(s.indicators) && s.indicators.every((i) => typeof i?.type === 'string') &&
    Array.isArray(s.panes) && s.panes.every((n) => typeof n === 'number' && n > 0)
  )
}

export const pickSetup = (s: SymbolChartState): ChartSetup => ({ seriesType: s.seriesType, showVolume: s.showVolume, priceMode: s.priceMode, indicators: s.indicators, panes: s.panes })

export const setupOf = (e: ChartEngine): ChartSetup => ({ seriesType: e.seriesType, showVolume: e.showVolume, priceMode: e.priceMode, indicators: e.getIndicators(), panes: e.panes.map((p) => p.stretch) })

export const applySetup = (e: ChartEngine, s: ChartSetup) =>
  e.setState({ seriesType: s.seriesType, showVolume: s.showVolume, priceScale: { mode: s.priceMode, autoScale: true }, indicators: s.indicators, panes: s.panes })

/** The setup last made in this window, else one that a chart here has: a chart that is added starts with it. */
export const lastSetup: { current?: ChartSetup } = {}
