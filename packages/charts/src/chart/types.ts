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
  /** Phone look: its tag, at the last price (undefined before there is one). */
  words?(last: number | undefined): string
  /** Phone look: what follows the tag's words, muted or in the warning colour. */
  note?: { text: string; warn?: boolean }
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
  /** Phone look: its tag, at a price it stands at or is dragged to. */
  words?(price: number): string
  /** Phone look: the name on the tag at the edge while its price is out of view ("Stop"). Without it there is none. */
  name?: string
  /** Phone look: its colour, when that is not the side's (a stop is red and a target green). */
  tone?: 'up' | 'down' | 'muted'
  /** Phone look: a line of an order still being written. It can always be dragged, and stays in the fitted range. */
  draft?: boolean
}

export interface AlertLine {
  id: string
  price: number
  label?: string
  draggable?: boolean
  /** Phone look: the price was reached: a solid line, not a dashed one. */
  reached?: boolean
}

/** A band of prices behind the bars, over the whole width. A side left out has no end. */
export interface PriceZone {
  from?: number
  to?: number
  color: string
}

/** A thin line at a price with small words over its left end. It only marks: nothing takes hold of it. */
export interface PriceLevel {
  price: number
  text: string
  color: string
  dash?: readonly number[]
}

/**
 * The rows of a table beside the chart, whose prices the chart's own heights follow. `prices` runs from the top row
 * down, and `prices[i]` stands at y = offset + (i + 0.5) × rowHeight, in the chart's points.
 */
export interface FollowedRows {
  prices: readonly number[]
  rowHeight: number
  offset: number
}

/** Something of the chart itself that a finger tapped, in the phone look. */
export interface ChartTap {
  /**
   * The tag or line of a position, an order or an alert; a tag at the edge for lines out of view (they come into view
   * by themselves); an indicator's name in the legend, or "+3", those that did not fit.
   */
  kind: 'position' | 'order' | 'alert' | 'edge' | 'indicator' | 'more'
  /** `ids[0]` is on top; more than one where they stand at one spot. */
  ids: string[]
  x: number
  y: number
  /** The line was in hand already. */
  again: boolean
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

/** Phone look: where a finger that held the chart was lifted. The crosshair stands there until it is tapped away or moved. */
export interface ChartHold {
  x: number
  y: number
  /** One an order can have, and the one the crosshair is drawn at. */
  price: number
  time: number
}

/** Phone look: from the close of one bar to that of a later one. */
export interface ChartMeasure {
  change: number
  /** Of the first close. */
  percent: number
  seconds: number
  bars: number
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
  /** Live preview while dragging. */
  onAlertDragPreview?(id: string, price: number): void
  onDrawingsChange?(drawings: Drawing[]): void
  onDrawingDoubleClick?(id: string): void
  onSelectionChange?(drawingId: string | null): void
  /** A one-shot drawing tool finished (reset the toolbar). */
  onToolDone?(type: DrawingType): void
  /** The pointer moved, or the bars moved under it. */
  onCrosshairMove?(info: CrosshairInfo | null): void
  /** The latest bar went out of view, or came back. */
  onLatestInView?(inView: boolean): void
  /** Phone look: a tag, a line or a name was tapped. */
  onTap?(tap: ChartTap): void
  /** Phone look: the line in hand changed. It shows a handle, and only it can be dragged. */
  onLineSelect?(id: string | null): void
  /** Phone look: a finger held the bars and was lifted; null once the crosshair moves on or goes. endHold() takes it away. */
  onHold?(hold: ChartHold | null): void
  /** Phone look: two fingers held still measure between their bars, until one is lifted (null). */
  onMeasure?(measure: ChartMeasure | null): void
  /** Phone look: a point being drawn or dragged caught a bar's high or low. */
  onSnap?(): void
  /** While rows are followed (followRows): a finger on the plot moved up or down by `dy` points, for the table to scroll by. */
  onRowsDrag?(dy: number): void
  /** It was lifted, at `velocity` points a second downwards. */
  onRowsDragEnd?(velocity: number): void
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
  /**
   * `phone`: for a small screen held in the hand. The legend wraps and folds into two rows, lines carry rounded tags
   * with words, a line out of view keeps a tag at the edge, a line moves only after a tap on it, and study panes
   * share the bottom of the plot, two at a time.
   */
  look?: 'desk' | 'phone'
  /** Phone look: a small outlined tag at the start of the legend ("SIM"). */
  legendTag?: string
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
