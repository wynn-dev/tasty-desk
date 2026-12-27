// The names of the chart's own things, as the app writes them.
import type { DrawingType, SeriesType } from '@tasty-desk/charts'
import type { IntervalId } from './intervals'

/** The engine's name of an interval. */
export const engineInterval = (id: IntervalId) => (id === '1D' ? '1d' : id === '1W' ? '1w' : id)

export const SERIES_LABEL: Record<SeriesType, string> = {
  candles: 'Candles',
  hollow: 'Hollow',
  'heikin-ashi': 'Heikin Ashi',
  bars: 'OHLC bars',
  line: 'Line',
  area: 'Area',
  baseline: 'Baseline'
}

export const TOOL_LABEL: Record<DrawingType, string> = {
  trend: 'Trend line',
  ray: 'Ray',
  extended: 'Extended line',
  hline: 'Horizontal line',
  hray: 'Horizontal ray',
  vline: 'Vertical line',
  channel: 'Parallel channel',
  rect: 'Rectangle',
  'fib-retracement': 'Fib retracement',
  'fib-extension': 'Fib extension',
  'price-range': 'Price range',
  'date-range': 'Date range',
  measure: 'Measure',
  long: 'Long position',
  short: 'Short position',
  text: 'Note',
  arrow: 'Arrow'
}
