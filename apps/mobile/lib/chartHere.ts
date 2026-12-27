// The chart on the screen, for the controls that are not drawn on it: the
// tab's toolbar and the bar's menu. Null while no chart is up.
import type { SeriesType } from '@tasty-desk/charts'
import { createStore } from './store'

export interface ChartControls {
  seriesType: SeriesType
  seriesTypes: readonly { id: SeriesType; label: string }[]
  setSeriesType(type: SeriesType): void
  drawing: boolean
  openIndicators(): void
  /** choose a drawing tool, or put the one in hand away */
  draw(): void
}

export const chartHere = createStore<ChartControls | null>(null)
