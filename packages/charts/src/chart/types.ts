import type { PriceScaleMode } from '../core/priceScale.ts'
import type { SessionSpec } from '../core/time.ts'
import type { Drawing, DrawingType } from '../drawings/types.ts'
import type { IndicatorConfig } from '../indicators/registry.ts'
import type { ChartTheme } from '../render/theme.ts'
import type { SeriesType } from './renderSeries.ts'

/** Paint layers, separately invalidated (see ChartEngine.frame). */
export const LAYER_BACKGROUND = 1
export const LAYER_MAIN = 2
export const LAYER_OVERLAY = 4
export const LAYER_ALL = 7
export type LayerId = typeof LAYER_BACKGROUND | typeof LAYER_MAIN | typeof LAYER_OVERLAY

export type MagnetMode = 'off' | 'weak' | 'strong'

/** Average-price line for an open position. */
export interface PositionLine {
  id: string
  price: number
  /** Signed: positive long, negative short. */
  quantity: number
  /** Contract multiplier for the P&L label (100 for equity options). */
  multiplier?: number
  label?: string
  /** Not known to be current: drawn in the muted colour. */
  stale?: boolean
}

/** A working order. The engine only displays it and reports drags; it never sends orders. */
export interface OrderLine {
  id: string
  price: number
  quantity: number
  unconfirmed?: boolean
  side: 'buy' | 'sell'
  /** e.g. "LMT", "STP", "STP LMT". */
  label?: string
  /** For a second line of one order, as a stop-limit's trigger: the id of that order's own line. */
  order?: string
  draggable?: boolean
  cancellable?: boolean
}

export interface AlertLine {
  id: string
  price: number
  label?: string
  draggable?: boolean
}

export interface CrosshairInfo {
  x: number
  y: number
  /** Logical bar index under the cursor (may be outside the data). */
  index: number
  time: number
  /** The pointer's own price. */
  price: number
  /** The price the line is drawn at, which the magnet can hold at a bar's. */
  line: number
  pane: number
  /** `time` is a date (00:00 UTC): bars of a day or longer. */
  daily: boolean
}

/** The bar and price another chart's crosshair is at. `daily`: `time` is a date, as in CrosshairInfo. */
export interface SharedCrosshair {
  time: number
  daily: boolean
  price?: number
}

export interface ChartCallbacks {
  /** The host should schedule a frame (rAF / One signal). */
  onRequestRender?(): void
  /**
   * Final price after dragging a working order line (snapped to tickSize, or by setPriceSnap): the price the line is
   * drawn at. `at` is every order drawn where the line was taken, or that the label there counts, topmost (`id`) first: with more than one, ask which
   * (the line is back at its order's own price).
   */
  onOrderDrag?(id: string, price: number, at: string[]): void
  /** Live preview while dragging. */
  onOrderDragPreview?(id: string, price: number): void
  /** The × was pressed and let go: every order whose × is at that spot, topmost first. With more than one, ask which. */
  onOrderCancel?(ids: string[]): void
  onAlertDrag?(id: string, price: number): void
  onDrawingsChange?(drawings: Drawing[]): void
  onDrawingDoubleClick?(id: string): void
  onSelectionChange?(drawingId: string | null): void
  /** A one-shot drawing tool finished (reset the toolbar). */
  onToolDone?(type: DrawingType): void
  /** The pointer moved, or the bars moved under it. */
  onCrosshairMove?(info: CrosshairInfo | null): void
  /** The latest bar went out of view, or came back. */
  onLatestInView?(inView: boolean): void
  /** Indicators, scales, series type, drawings changed: persist getState(). */
  onStateChange?(): void
}

/** Space covered by floating controls, in the same units as resize(). */
export interface ChartInsets {
  top: number
  right: number
  bottom: number
  left: number
}

export interface ChartOptions extends ChartCallbacks {
  theme?: ChartTheme
  /** "1s".."1M"; bars are supplied by the app at this interval. */
  interval?: string
  /** Session/timezone for axis labels, RTH shading and VWAP anchoring. */
  session?: SessionSpec | null
  seriesType?: SeriesType
  symbol?: string
  /** Minimum price increment; order drags snap to it and it sets the price precision. */
  tickSize?: number
  /** Override price decimals. */
  priceDecimals?: number
  showVolume?: boolean
  /** Paint faint volume behind the price series without reserving a band. */
  volumeOverlay?: boolean
  insets?: Partial<ChartInsets>
  sessionShading?: boolean
  magnet?: MagnetMode
  showLastPrice?: boolean
  showCountdown?: boolean
  /** Coast after a mouse drag too (touch always coasts). */
  kineticMouse?: boolean
  /** Clock in ms (tests inject a fixed one). */
  now?: () => number
}

/** Everything a user customises, as plain JSON (sync across devices). */
export interface ChartState {
  version: 1
  seriesType: SeriesType
  interval: string
  showVolume: boolean
  sessionShading: boolean
  magnet: MagnetMode
  priceScale: { mode: PriceScaleMode; autoScale: boolean; min?: number; max?: number }
  timeScale: { barSpacing: number; rightOffset: number; followLatest: boolean }
  indicators: IndicatorConfig[]
  /** Relative pane heights, main pane first. */
  panes: number[]
  drawings: Drawing[]
}

export type HitTarget =
  /** `id` is the order painted on top there, `ids` every one at that spot, topmost first. */
  | { kind: 'order'; id: string; ids: string[] }
  | { kind: 'order-cancel'; id: string; ids: string[] }
  | { kind: 'alert'; id: string }
  | { kind: 'drawing'; id: string; handle: number }
  | { kind: 'separator'; index: number }
  | { kind: 'price-axis'; pane: number }
  | { kind: 'time-axis' }
  | { kind: 'pane'; pane: number }
  | { kind: 'none' }
