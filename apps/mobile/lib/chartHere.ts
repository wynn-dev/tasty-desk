// The chart on the screen, for the controls that are not drawn on it: the
// tab's toolbar and the bar's menu. Null while no chart is up.
import type { SeriesType } from '@tasty-desk/charts'
import { createStore } from './store'

export interface ChartControls {
  seriesType: SeriesType
  seriesTypes: readonly { id: SeriesType; label: string }[]
  setSeriesType(type: SeriesType): void
  /** the price scale fits the bars by itself: off once it was stretched by hand */
  autoScale: boolean
  setAutoScale(on: boolean): void
  /** the server was asked for bars, and the chart has none yet */
  loading: boolean
  drawing: boolean
  openIndicators(): void
  /** choose a drawing tool, or put the one in hand away */
  draw(): void
}

export const chartHere = createStore<ChartControls | null>(null)
