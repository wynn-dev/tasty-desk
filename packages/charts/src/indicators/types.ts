import type { BarColumns } from '../core/series.ts'
import type { Painter } from '../render/painter.ts'
import type { ChartTheme } from '../render/theme.ts'

export type Source = 'open' | 'high' | 'low' | 'close' | 'hl2' | 'hlc3' | 'ohlc4'
export type ParamValue = number | string | boolean
export type Params = Record<string, ParamValue>

export interface ParamSpec {
  key: string
  label: string
  kind: 'int' | 'float' | 'source' | 'bool'
  min?: number
  max?: number
  step?: number
}

export type OutputStyle = 'line' | 'histogram' | 'dots' | 'step'

export interface OutputSpec {
  key: string
  name: string
  style: OutputStyle
  color: string
  width?: number
  /** Draw value i at bar i + offset (Ichimoku spans/chikou). */
  offset?: number
  /** Histogram colors for >= 0 and < 0. */
  colorUp?: string
  colorDown?: string
  /** Hidden from the legend (helper outputs). */
  legend?: boolean
}

/** Fill between two outputs (by index); `colorAlt` when the second is above the first. */
export interface FillSpec {
  a: number
  b: number
  color: string
  colorAlt?: string
}

export interface Level {
  value: number
  color?: string
}

export interface ComputeContext<P extends Params = Params> {
  bars: BarColumns
  /** Session flags per bar (FLAG_RTH | FLAG_SESSION_START). */
  flags: Uint8Array
  /** Recompute [from, bars.length). Outputs/states before `from` are valid. */
  from: number
  params: P
  out: Float64Array[]
  state: Float64Array[]
}

/** Context for indicators that draw themselves (e.g. visible-range volume profile). */
export interface IndicatorDrawContext<P extends Params = Params> {
  painter: Painter
  theme: ChartTheme
  bars: BarColumns
  params: P
  /** Visible bar index range, inclusive. */
  from: number
  to: number
  left: number
  right: number
  top: number
  bottom: number
  toY(price: number): number
  colors: readonly string[]
}

export interface IndicatorDef<P extends Params = Params> {
  type: string
  name: string
  placement: 'overlay' | 'pane'
  defaults: P
  params: ParamSpec[]
  /** Short legend label, e.g. "BB 20 2". */
  label(p: P): string
  outputs(p: P, theme: ChartTheme): OutputSpec[]
  fills?(p: P, theme: ChartTheme): FillSpec[]
  levels?(p: P): Level[]
  /** Fixed scale range for pane indicators (RSI 0–100). */
  range?: [number, number]
  /** Number of internal per-bar state arrays. */
  states?: number
  /** Value format in legends/axis. */
  format?: 'price' | 'volume' | 'fixed2'
  compute(ctx: ComputeContext<P>): void
  draw?(ctx: IndicatorDrawContext<P>): void
}
