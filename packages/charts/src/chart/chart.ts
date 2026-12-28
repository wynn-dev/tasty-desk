/**
 * ChartEngine: the platform-independent chart. It owns the data, scales, panes,
 * indicators, drawings and trading overlays, consumes abstract gestures and paints three
 * independently invalidated layers through the Painter interface:
 *
 *   LAYER_BACKGROUND  background, session shading, grid, axes labels   (viewport changes)
 *   LAYER_MAIN        volume, series, indicators, drawings, order lines (data changes)
 *   LAYER_OVERLAY     crosshair, legends, price tags + countdown,
 *                     the drawing/order currently being dragged         (every pointer move)
 *
 * Host loop: on onRequestRender, schedule a frame; in the frame call `frame(now)` to get
 * the dirty layer mask, then `paint(layer, painter)` for each dirty layer. Keep calling
 * while `animating` is true (kinetic scroll or inset transition).
 */
import { decimalsFor, formatVolume, PriceScale, type PriceScaleMode } from '../core/priceScale.ts'
import { type Bar, BarSeries, heikinAshi } from '../core/series.ts'
import {
  barCloseTime,
  FLAG_RTH,
  formatCountdown,
  formatCrosshairTime,
  formatTickLabel,
  type Interval,
  intervalSeconds,
  isIntraday,
  monthIndex,
  monthStart,
  parseInterval,
  type SessionSpec,
  TimeZone,
  W_DAY
} from '../core/time.ts'
import { placeTags } from '../core/priceTags.ts'
import { Kinetic, NARROW_PLOT, TimeScale } from '../core/timeScale.ts'
import { applyHandle, type DrawingCoords, formatSpan, handlePositions, HIT_BODY, HIT_NONE, hitTestDrawing, labelBox, renderDrawing } from '../drawings/tools.ts'
import { type Drawing, type DrawingPoint, type DrawingType, isDrawing, POINT_COUNT } from '../drawings/types.ts'
import type { Cursor, GestureEvent } from '../input/gestures.ts'
import { getIndicator, type IndicatorConfig, IndicatorInstance, type OutputStyleOverride } from '../indicators/registry.ts'
import type { Params } from '../indicators/types.ts'
import { crispLine, DASHED, DOTTED, type Painter, SOLID } from '../render/painter.ts'
import { darkTheme, type ChartTheme } from '../render/theme.ts'
import { boxAt, LEGEND_FOOT, type LegendItem, paintClock, paintLegend, paintLines, paintMeasure, paintPrices, PHONE, type PhoneBox, type PhoneLine, type PhonePlace, type PlotBox, settle } from './phoneLook.ts'
import {
  drawArea,
  drawBaseline,
  drawCandles,
  drawFill,
  drawHollowCandles,
  drawLine,
  drawOhlcBars,
  drawOutput,
  drawVolume,
  type SeriesType
} from './renderSeries.ts'
import {
  type AlertLine,
  type ChartCallbacks,
  type ChartInsets,
  type ChartMeasure,
  type ChartOptions,
  type ChartState,
  type ChartTap,
  type CrosshairInfo,
  type FollowedRows,
  type HitTarget,
  LAYER_ALL,
  LAYER_BACKGROUND,
  LAYER_MAIN,
  LAYER_OVERLAY,
  type LayerId,
  type MagnetMode,
  type OrderLine,
  type PositionLine,
  type PriceLevel,
  type PriceZone,
  type SharedCrosshair
} from './types.ts'

const TIME_AXIS_H = 24
const MIN_AXIS_W = 58
const TAG_H = 18
const LEGEND_TOP = 6
/** How much of another symbol's bars is covered while they stand in for the next chart. */
const BACKDROP_VEIL = 0.68
const LEGEND_ROW = 15
/** The name of a level: its middle from the line, and half its ground. */
const LEVEL = { off: 9, half: 8 }
const MIN_PANE_H = 40

export class Pane {
  readonly scale = new PriceScale()
  top = 0
  height = 0
  indicators: IndicatorInstance[] = []
  prevMin = NaN
  prevMax = NaN
  decimals = 2
  stretch: number
  readonly main: boolean
  constructor(stretch: number, main: boolean) {
    this.stretch = stretch
    this.main = main
  }
  get bottom(): number {
    return this.top + this.height
  }
}

interface CompareSeries {
  series: BarSeries
  aligned: Float64Array
  symbol: string
  color: string
}

type DragState =
  /** `rows`: up or down, which scrolls the rows it follows and not the chart */
  | { kind: 'pan'; lastX: number; lastY: number; pane: number; moved: boolean; pointer: string; rows?: boolean }
  | { kind: 'price-axis'; pane: number; lastY: number; moved: boolean }
  | { kind: 'time-axis'; lastX: number }
  | { kind: 'separator'; index: number; lastY: number }
  /** `grab`: how far from the line it was taken hold of (a finger), so the line does not jump */
  | { kind: 'order'; id: string; at: string[]; alert: boolean; price: number; moved: boolean; startY: number; grab: number }
  /** a finger down near a line: moving up or down takes the line, anything else does what `other` does */
  | { kind: 'line-touch'; id: string; at: string[]; alert: boolean; price: number; downX: number; downY: number; grab: number; other: DragState | null }
  /** pressed on a ×: it cancels when let go there, with the same orders still at that spot */
  | { kind: 'order-cancel'; ids: string[] }
  | { kind: 'drawing'; id: string; handle: number; startIndex: number; startPrice: number; orig: DrawingPoint[]; moved: boolean }
  /** `place`: a finger only aims, and what is under the crosshair is placed as it lifts */
  | { kind: 'create'; downX: number; downY: number; moved: boolean; place: boolean }
  | { kind: 'touch-crosshair'; moved: boolean }

interface Creating {
  drawing: Drawing
  next: number
}

/** One drawing in one edit: as it was, as it became, and its place in the list. Missing: it was not there. */
interface DrawingChange {
  id: string
  at: number
  before?: Drawing
  after?: Drawing
}
const UNDO_STEPS = 100
const sameDrawing = (a: Drawing | undefined, b: Drawing | undefined) => JSON.stringify(a) === JSON.stringify(b)

/** An arrow key moves the chart by this part of its width, and zooms by this much. */
const KEY_SCROLL = 0.05
const KEY_ZOOM = 1.2

/** How far from an order or alert line a finger still takes hold of it: a 44 pt target. */
const TOUCH_REACH = 22
/** The same for a mouse. */
const MOUSE_REACH = 4
/** Order lines drawn this close to one another look like one. */
const SAME_SPOT = 2
/** An order's label, and the room between two that stand side by side. */
const ORDER_LABEL_H = 18
const ORDER_LABEL_GAP = 2
/** The part of the plot that order labels side by side leave to the candles. */
const ORDER_LABEL_FREE = 0.25

let idCounter = 0
export function newId(prefix = 'd'): string {
  idCounter = (idCounter + 1) % 1e6
  return `${prefix}${Date.now().toString(36)}${idCounter.toString(36)}${Math.floor(Math.random() * 1296).toString(36)}`
}

const tickValues = new Float64Array(64)
const UTC = new TimeZone('UTC')
/** The latest a month's first trading day comes after its 1st: a weekend and a holiday. */
const MONTH_OPEN = 5 * 86400
const LONGEST_MONTH = 31 * 86400
const timeTicks = new Int32Array(96)
const timeTickX = new Float64Array(96)
const range = new Int32Array(2)
const handles = new Float64Array(8)
const OHLC_KEYS = ['O ', 'H ', 'L ', 'C ']

export class ChartEngine {
  // data
  readonly series = new BarSeries()
  private readonly ha = new BarSeries()
  private compare: CompareSeries | null = null
  private tz: TimeZone
  private session: SessionSpec | null
  private interval: Interval
  private intervalText: string
  private step: number

  // view
  readonly timeScale = new TimeScale()
  readonly panes: Pane[] = [new Pane(3, true)]
  private readonly volScale = new PriceScale()
  private readonly priceLabelYs: number[] = []
  private insets: ChartInsets = { top: 0, right: 0, bottom: 0, left: 0 }
  private transition?: { from: ChartInsets; to: ChartInsets; start?: number }
  private readonly kinetic = new Kinetic()
  width = 0
  height = 0
  axisWidth = MIN_AXIS_W
  private i0 = 0
  private i1 = -1

  // content
  private indicators: IndicatorInstance[] = []
  private drawings: Drawing[] = []
  /** Edits of the drawings made here that undo() takes back, and those it took back. Each is one gesture or call. */
  private done: DrawingChange[][] = []
  private undone: DrawingChange[][] = []
  private positions: PositionLine[] = []
  private orders: OrderLine[] = []
  private alerts: AlertLine[] = []
  private pending = new Map<string, number>() // dragged order/alert id → price until the app confirms

  // interaction
  private crosshair = { visible: false, x: 0, y: 0, pane: 0 }
  /** what onCrosshairMove last got: data moving under a still pointer tells it again */
  private told = { time: NaN, price: NaN }
  private shared: SharedCrosshair | null = null
  private latestInView = true
  private drag: DragState | null = null
  private creating: Creating | null = null
  private tool: DrawingType | null = null
  private toolSticky = false
  private selectedId: string | null = null
  private hoverId: string | null = null
  private touchCrosshair = false
  private pinchPrev = 1
  private pinchFocalX = 0
  cursor: Cursor = 'crosshair'
  /** Rows of the main pane's legend that name an indicator, as painted. */
  private legendRows: { id: string; x1: number; y: number }[] = []
  /** Where the orders' labels and × are painted; a × stands for every order beside it, topmost first. */
  private orderBoxes: { ids: string[]; x0: number; x1: number; y: number; cancel: boolean }[] = []

  // the phone look
  readonly phone: boolean
  /** The line in hand: it shows a handle, and only it can be dragged. */
  private lineId: string | null = null
  /** Every line with a name of its own is in the fitted range, not only the bars. */
  private wide = false
  /** The price range on its way to a new one, and since when. */
  private refit?: { min: number; max: number; start?: number }
  private motion = true
  private tagScale = 1
  private titled = false
  private trouble?: string
  private quoted?: number
  /** The first study pane that shows; `PHONE.studies` do. */
  private firstStudy = 1
  private lineBoxes: PhoneBox[] = []
  private priceBoxes: PhoneBox[] = []
  private legendBoxes: PhoneBox[] = []
  private frameAt = 0
  /** Lifted: the crosshair stays with this price and bar, whatever moves under it. */
  private held: { price: number; time: number } | null = null
  /** The bars two fingers hold, the earlier one first. */
  private measured: { a: number; b: number } | null = null
  /** The high or low a point being drawn is at, so that it is told once. */
  private caught: string | null = null
  private waiting: ReadonlySet<string> = new Set()

  /** The rows whose heights the prices stand at, and the range there was before. */
  private rows: (FollowedRows & { min: number; max: number }) | null = null
  private zones: readonly PriceZone[] = []
  private levels: readonly PriceLevel[] = []
  private legendRoom = 0
  private legendFoot = 0
  private over?: PlotBox

  // options
  theme: ChartTheme
  seriesType: SeriesType
  symbol: string
  showVolume: boolean
  sessionShading: boolean
  magnet: MagnetMode
  showLastPrice: boolean
  showCountdown: boolean
  tickSize: number
  private priceSnap: ((price: number) => number) | null = null
  private decimalsOverride: number | undefined
  private opts: ChartOptions
  private now: () => number

  // frame state
  private dirty = LAYER_ALL
  private pendingShowLast = 0
  /** Phone look: shown with fewer bars than it asked for, the first of them from then. */
  private shownShort?: { bars: number; from: number }
  private lastSecond = -1
  private userMode: PriceScaleMode = 'normal'
  private legend: 'always' | 'crosshair' = 'always'
  /** The chart this one stands behind, and for that one, this. */
  private front?: ChartEngine
  private behind?: ChartEngine
  readonly coords: DrawingCoords

  constructor(options: ChartOptions = {}) {
    this.opts = options
    this.phone = options.look === 'phone'
    if (options.insets) this.setInsets(options.insets)
    this.theme = options.theme ?? darkTheme
    this.intervalText = options.interval ?? '5m'
    this.interval = parseInterval(this.intervalText)
    this.step = intervalSeconds(this.interval)
    this.session = options.session === undefined ? null : options.session
    this.tz = new TimeZone(this.session?.timeZone ?? 'UTC')
    this.seriesType = options.seriesType ?? 'candles'
    this.symbol = options.symbol ?? ''
    this.showVolume = options.showVolume ?? true
    this.sessionShading = options.sessionShading ?? true
    this.magnet = options.magnet ?? 'off'
    this.showLastPrice = options.showLastPrice ?? true
    this.showCountdown = options.showCountdown ?? true
    this.tickSize = options.tickSize ?? 0.01
    this.decimalsOverride = options.priceDecimals
    this.now = options.now ?? Date.now
    const self = this
    this.coords = {
      x: (t) => self.timeScale.x(self.indexOf(t)),
      y: (p) => self.mainScale.toY(p),
      bars: (t0, t1) => self.indexOf(t1) - self.indexOf(t0),
      left: 0,
      right: 0,
      top: 0,
      bottom: 0,
      axisLeft: 0,
      axisWidth: 0,
      formatPrice: (p) => self.formatPrice(p)
    }
  }

  /** Merge callbacks (hosts add onRequestRender; apps add order/drawing handlers). */
  on(callbacks: ChartCallbacks): void {
    const prev = this.opts
    const merged: ChartOptions = { ...prev }
    for (const [k, fn] of Object.entries(callbacks) as [keyof ChartCallbacks, ((...a: unknown[]) => void) | undefined][]) {
      if (!fn) continue
      const old = prev[k] as ((...a: unknown[]) => void) | undefined
      ;(merged as Record<string, unknown>)[k] = old ? (...a: unknown[]) => (old(...a), fn(...a)) : fn
    }
    this.opts = merged
  }

  get mainPane(): Pane {
    return this.panes[0]!
  }

  get mainScale(): PriceScale {
    return this.panes[0]!.scale
  }

  get plotWidth(): number {
    return Math.max(1, this.width - this.axisWidth - this.insets.right)
  }

  private get timeAxisY(): number {
    return this.height - TIME_AXIS_H - this.insets.bottom
  }

  /** True while the host should keep calling frame(). */
  get animating(): boolean {
    return this.kinetic.active || !!this.transition || !!this.refit
  }

  /** True while interactive overlay elements (crosshair, drag, drawing creation) are active. */
  get hasActiveOverlay(): boolean {
    return this.crosshair.visible || this.drag !== null || this.creating !== null
  }

  /** Where a bar's date is read: a bar of a day or longer is stamped 00:00 UTC of its date, whatever the session's zone. */
  private get barZone(): TimeZone {
    return isIntraday(this.interval) ? this.tz : UTC
  }

  /**
   * Logical index of a time. Months differ in length, and a month's bar can be
   * stamped with its 1st or with its first trading day (the Mac app once used the
   * second day), so on a monthly chart a time in the first days of a month is on
   * that month's bar: drawings stay on it.
   */
  private indexOf(t: number): number {
    const s = this.series
    if (this.interval.unit !== 'M' || s.length === 0) return s.timeToIndex(t, this.step)
    const last = s.length - 1
    const month = monthIndex(t)
    const start = monthStart(month)
    const ahead = month - monthIndex(s.time[last]!)
    if (ahead > 0) return last + (ahead + (t - start <= MONTH_OPEN ? 0 : (t - start) / LONGEST_MONTH)) / this.interval.count
    const i = s.lowerBound(start)
    if (i <= last && monthIndex(s.time[i]!) === month && Math.abs(t - s.time[i]!) <= MONTH_OPEN) return i
    return s.timeToIndex(t, this.step)
  }

  /** Inverse of indexOf: past the last bar of a monthly chart come calendar months. */
  private timeAt(index: number): number {
    const s = this.series
    const last = s.length - 1
    const months = (index - last) * this.interval.count
    const whole = Math.floor(months)
    if (this.interval.unit !== 'M' || last < 0 || whole < 1) return s.indexToTime(index, this.step)
    return monthStart(monthIndex(s.time[last]!) + whole) + (months - whole) * LONGEST_MONTH
  }

  // -------------------------------------------------------------------------
  // Data

  setBars(bars: ArrayLike<Bar>): void {
    this.series.setBars(bars)
    this.pending.clear()
    this.invalidate(LAYER_ALL)
  }

  /** Stream one bar (same time = update last bar, later = append, earlier = merge). */
  updateBar(bar: Bar): void {
    this.series.update(bar)
    this.invalidate(LAYER_MAIN | LAYER_OVERLAY)
  }

  /** Overlay a second symbol; the price scale switches to percent mode. Pass null to remove. */
  setCompare(bars: ArrayLike<Bar> | null, opts: { symbol?: string; color?: string } = {}): void {
    if (!bars) {
      if (this.compare) this.mainScale.mode = this.userMode
      this.compare = null
    } else {
      const s = new BarSeries()
      s.setBars(bars)
      if (!this.compare) this.userMode = this.mainScale.mode
      this.compare = { series: s, aligned: new Float64Array(0), symbol: opts.symbol ?? 'Compare', color: opts.color ?? this.theme.palette[0]! }
      this.mainScale.mode = 'percent'
    }
    this.invalidate(LAYER_ALL)
  }

  updateCompareBar(bar: Bar): void {
    if (!this.compare) return
    this.compare.series.update(bar)
    this.compare.aligned = new Float64Array(0)
    this.invalidate(LAYER_MAIN | LAYER_OVERLAY)
  }

  setInterval(interval: string): void {
    this.intervalText = interval
    this.interval = parseInterval(interval)
    this.step = intervalSeconds(this.interval)
    this.series.clear()
    this.invalidate(LAYER_ALL)
    this.emitState()
  }

  setSession(session: SessionSpec | null): void {
    this.session = session
    this.tz = new TimeZone(session?.timeZone ?? 'UTC')
    this.series.computeMeta(this.barZone, session, true)
    for (const ind of this.indicators) ind.valid = 0
    this.invalidate(LAYER_ALL)
  }

  setSymbol(symbol: string): void {
    // drawings belong to a symbol, and so does taking them back
    if (symbol !== this.symbol) this.done = this.undone = []
    this.symbol = symbol
    this.invalidate(LAYER_OVERLAY)
  }

  // -------------------------------------------------------------------------
  // Options

  setTheme(theme: ChartTheme): void {
    if (this.compare?.color === this.theme.palette[0]) this.compare!.color = theme.palette[0]!
    this.theme = theme
    for (const ind of this.indicators) {
      ind.refreshOutputs(theme)
    }
    this.invalidate(LAYER_ALL)
  }

  setSeriesType(t: SeriesType): void {
    this.seriesType = t
    if (t === 'heikin-ashi') heikinAshi(this.series, this.ha, 0)
    this.invalidate(LAYER_ALL)
    this.emitState()
  }

  /** The mode that was chosen; a comparison shows in percent meanwhile. */
  get priceMode(): PriceScaleMode {
    return this.compare ? this.userMode : this.mainScale.mode
  }

  setPriceScaleMode(mode: PriceScaleMode): void {
    if (this.compare && mode !== 'percent') return
    this.userMode = mode
    this.mainScale.mode = mode
    this.mainScale.autoScale = true
    this.invalidate(LAYER_ALL)
    this.emitState()
  }

  setAutoScale(on: boolean, pane = 0): void {
    const p = this.panes[pane]
    if (!p) return
    p.scale.autoScale = on
    this.invalidate(LAYER_ALL)
    this.emitState()
  }

  /** Replace the covered edges. Before the first layout they apply immediately. */
  setInsets({ top = 0, right = 0, bottom = 0, left = 0 }: Partial<ChartInsets>): void {
    const prev = this.transition?.to ?? this.insets
    if (prev.top === top && prev.right === right && prev.bottom === bottom && prev.left === left) return
    const to = { top: Math.max(0, top), right: Math.max(0, right), bottom: Math.max(0, bottom), left: Math.max(0, left) }
    if (this.mainPane.height && this.series.length) {
      this.transition = { from: { ...this.insets }, to }
    } else {
      this.insets = to
      this.transition = undefined
    }
    this.invalidate(LAYER_ALL)
  }

  setShowVolume(on: boolean): void {
    this.showVolume = on
    this.invalidate(LAYER_ALL)
    this.emitState()
  }

  setSessionShading(on: boolean): void {
    this.sessionShading = on
    this.invalidate(LAYER_BACKGROUND)
    this.emitState()
  }

  /** `crosshair`: the main pane's legend shows only while the crosshair is out (a plot too small to give it room). */
  setLegend(mode: 'always' | 'crosshair'): void {
    if (this.legend === mode) return
    this.legend = mode
    this.invalidate(LAYER_MAIN | LAYER_OVERLAY)
  }

  setMagnet(m: MagnetMode): void {
    this.magnet = m
    this.emitState()
  }

  setTickSize(tick: number): void {
    this.tickSize = tick
    this.invalidate(LAYER_ALL)
  }

  /**
   * Where a dragged line may go when one tick size does not say it (tick tables
   * change with the price): the valid price nearest to the pointer's. The line
   * is drawn at that price and the drag callbacks get it. Null: `tickSize`.
   */
  setPriceSnap(snap: ((price: number) => number) | null): void {
    this.priceSnap = snap
  }

  scrollToLatest(): void {
    this.kinetic.reset()
    this.timeScale.scrollToLatest()
    this.invalidate(LAYER_ALL)
  }

  /** Scroll by one key press: whole bars, to the left (-1) or right (1). To the right it ends where the latest bar has its usual margin. */
  private keyScroll(dir: number): void {
    const ts = this.timeScale
    this.kinetic.reset()
    const latest = this.series.length - 1 + ts.rightMargin
    let bars = dir * Math.max(1, Math.round(ts.visibleBars * KEY_SCROLL))
    if (dir > 0) bars = Math.min(bars, latest - ts.rightIndex)
    if (dir > 0 && bars <= 0) return
    ts.scrollBy(-bars * ts.barSpacing)
    this.invalidate(LAYER_ALL)
  }

  /** Zoom by one key press: about the latest bar while it is in view, else about the middle. */
  private keyZoom(factor: number): void {
    const ts = this.timeScale
    this.kinetic.reset()
    const last = ts.x(this.series.length - 1)
    ts.zoomAt(last >= 0 && last <= this.plotWidth ? last : this.plotWidth / 2, factor)
    this.invalidate(LAYER_ALL)
  }

  /** Show the last `bars` bars. */
  showLast(bars: number): void {
    // applied in frame(), after layout and data preparation, so width and last index are current
    this.pendingShowLast = bars
    this.shownShort = undefined
    this.invalidate(LAYER_ALL)
  }

  // -------------------------------------------------------------------------
  // Indicators

  addIndicator(type: string, params?: Params, opts: { id?: string; style?: Record<string, OutputStyleOverride>; hidden?: boolean; stretch?: number } = {}): string {
    const def = getIndicator(type)
    if (!def) throw new Error(`Unknown indicator: ${type}`)
    const id = opts.id ?? newId('i')
    const inst = new IndicatorInstance(id, def, params, opts.style, opts.hidden, this.theme)
    this.indicators.push(inst)
    if (def.placement === 'pane') {
      const pane = new Pane(opts.stretch ?? 1, false)
      if (def.range) pane.scale.fixed = def.range
      pane.scale.marginTop = pane.scale.marginBottom = 0.1
      pane.indicators.push(inst)
      this.panes.push(pane)
    } else this.mainPane.indicators.push(inst)
    this.invalidate(LAYER_ALL)
    this.emitState()
    return id
  }

  updateIndicator(id: string, params: Params, style?: Record<string, OutputStyleOverride>): void {
    const inst = this.indicators.find((i) => i.id === id)
    if (!inst) return
    if (style) inst.style = { ...style }
    inst.setParams({ ...inst.params, ...params }, this.theme)
    this.invalidate(LAYER_ALL)
    this.emitState()
  }

  setIndicatorHidden(id: string, hidden: boolean): void {
    const inst = this.indicators.find((i) => i.id === id)
    if (!inst) return
    inst.hidden = hidden
    this.invalidate(LAYER_ALL)
    this.emitState()
  }

  removeIndicator(id: string): void {
    const inst = this.indicators.find((i) => i.id === id)
    if (!inst) return
    this.indicators = this.indicators.filter((i) => i !== inst)
    for (let k = this.panes.length - 1; k >= 0; k--) {
      const p = this.panes[k]!
      p.indicators = p.indicators.filter((i) => i !== inst)
      if (!p.main && p.indicators.length === 0) this.panes.splice(k, 1)
    }
    this.invalidate(LAYER_ALL)
    this.emitState()
  }

  getIndicators(): IndicatorConfig[] {
    return this.indicators.map((i) => i.config())
  }

  /** Computed outputs of an indicator (views over the internal buffers). */
  getIndicatorValues(id: string): Float64Array[] | undefined {
    this.prepare()
    const inst = this.indicators.find((i) => i.id === id)
    return inst?.out.map((a) => a.subarray(0, this.series.length))
  }

  // -------------------------------------------------------------------------
  // Drawings

  getDrawings(): Drawing[] {
    return this.drawings.map((d) => structuredClone(d))
  }

  setDrawings(list: Drawing[]): void {
    this.drawings = list.filter(isDrawing).map((d) => structuredClone(d))
    if (this.selectedId && !this.drawings.some((d) => d.id === this.selectedId)) this.select(null)
    this.invalidate(LAYER_MAIN | LAYER_OVERLAY)
  }

  addDrawing(d: Drawing): void {
    if (!isDrawing(d)) throw new Error('Invalid drawing')
    this.drawings.push(structuredClone(d))
    this.record([{ id: d.id, at: this.drawings.length - 1, after: structuredClone(d) }])
    this.invalidate(LAYER_MAIN)
    this.emitDrawings()
  }

  /** `sameStep`: finishes what the last edit began (the words of a new note), and undo takes both back at once. */
  updateDrawing(id: string, patch: Partial<Omit<Drawing, 'id'>>, opts: { sameStep?: boolean } = {}): void {
    const at = this.drawings.findIndex((x) => x.id === id)
    const d = this.drawings[at]
    if (!d) return
    const before = structuredClone(d)
    Object.assign(d, structuredClone(patch))
    const after = structuredClone(d)
    const last = opts.sameStep ? this.done.at(-1)?.find((c) => c.id === id && sameDrawing(c.after, before)) : undefined
    if (last) last.after = after
    else this.record([{ id, at, before, after }])
    this.invalidate(LAYER_MAIN | LAYER_OVERLAY)
    this.emitDrawings()
  }

  removeDrawing(id: string): void {
    this.remove((d) => d.id === id)
  }

  /** Remove every drawing, or only these, as one edit. */
  clearDrawings(ids?: readonly string[]): void {
    this.remove((d) => !ids || ids.includes(d.id))
  }

  private remove(which: (d: Drawing) => boolean): void {
    const gone = this.drawings.flatMap((d, at) => (which(d) ? [{ id: d.id, at, before: d }] : []))
    if (!gone.length) return
    this.drawings = this.drawings.filter((d) => !which(d))
    this.record(gone)
    if (gone.some((c) => c.id === this.selectedId)) this.select(null)
    this.invalidate(LAYER_MAIN | LAYER_OVERLAY)
    this.emitDrawings()
  }

  private record(step: DrawingChange[]): void {
    if (step.every((c) => sameDrawing(c.before, c.after))) return
    this.done.push(step)
    if (this.done.length > UNDO_STEPS) this.done.shift()
    this.undone = []
  }

  /**
   * Take back the last edit of the drawings made on this chart: one added, moved, changed or removed, or all
   * removed at once. A drawing that another chart or device changed since stays as it is. Returns false with
   * nothing to take back. Orders and their lines are never part of it.
   */
  undo(): boolean {
    // half placed: the points so far go (on a phone the last one), the tool stays
    if (this.creating) {
      const { drawing: d, next } = this.creating
      if (this.phone && next > 1) {
        this.creating.next--
        for (let k = next - 1; k < d.points.length; k++) d.points[k] = { ...d.points[next - 2]! }
      } else this.creating = null
      this.invalidate(LAYER_OVERLAY)
      return true
    }
    return this.retrace(this.done, this.undone, 'after', 'before')
  }

  /** There is something undo() may take back. */
  get canUndo(): boolean {
    return !!this.creating || this.done.length > 0
  }

  redo(): boolean {
    return !this.creating && this.retrace(this.undone, this.done, 'before', 'after')
  }

  private retrace(from: DrawingChange[][], to: DrawingChange[][], was: 'before' | 'after', now: 'before' | 'after'): boolean {
    if (this.drag) return false // let go first
    for (let step = from.pop(); step; step = from.pop()) {
      let changed = false
      for (const c of step) {
        const k = this.drawings.findIndex((d) => d.id === c.id)
        if (!sameDrawing(this.drawings[k], c[was])) continue
        const next = structuredClone(c[now])
        if (k < 0) this.drawings.splice(c.at, 0, next!)
        else if (next) this.drawings[k] = next
        else this.drawings.splice(k, 1)
        changed = true
      }
      if (!changed) continue
      to.push(step)
      if (this.selectedId && !this.drawings.some((d) => d.id === this.selectedId)) this.select(null)
      this.invalidate(LAYER_MAIN | LAYER_OVERLAY)
      this.emitDrawings()
      return true
    }
    return false
  }

  get selectedDrawing(): string | null {
    return this.selectedId
  }

  select(id: string | null): void {
    if (this.selectedId === id) return
    this.selectedId = id
    this.invalidate(LAYER_MAIN | LAYER_OVERLAY)
    this.opts.onSelectionChange?.(id)
  }

  /** Arm a drawing tool (null = pointer). Sticky tools stay armed after each drawing. */
  setDrawingTool(tool: DrawingType | null, sticky = false): void {
    this.tool = tool
    this.toolSticky = sticky
    this.creating = null
    if (tool) {
      this.select(null)
      this.endHold()
    }
    this.cursor = 'crosshair'
    this.invalidate(LAYER_OVERLAY | LAYER_MAIN)
  }

  /** Phone look: these drawings wear a small clock: they are not saved everywhere yet. */
  setWaiting(ids: ReadonlySet<string>): void {
    if (ids.size === this.waiting.size && [...ids].every((id) => this.waiting.has(id))) return
    this.waiting = ids
    this.invalidate(LAYER_MAIN)
  }

  get drawingTool(): DrawingType | null {
    return this.tool
  }

  // -------------------------------------------------------------------------
  // Trading overlays

  setPositions(list: PositionLine[]): void {
    this.positions = list.slice()
    this.invalidate(LAYER_MAIN | LAYER_OVERLAY)
  }

  setOrders(list: OrderLine[]): void {
    this.orders = list.slice()
    // the app confirmed (or rejected) the replacement: drop stale previews
    for (const id of [...this.pending.keys()]) if (!(this.drag?.kind === 'order' && this.drag.id === id)) this.pending.delete(id)
    this.invalidate(LAYER_MAIN | LAYER_OVERLAY)
  }

  setAlerts(list: AlertLine[]): void {
    this.alerts = list.slice()
    // as for orders: the app took the drag, or gave the price back
    for (const a of list) if (!(this.drag?.kind === 'order' && this.drag.id === a.id)) this.pending.delete(a.id)
    this.invalidate(LAYER_MAIN | LAYER_OVERLAY)
  }

  /** Bands of prices behind the bars, over the whole width. */
  setZones(list: readonly PriceZone[]): void {
    this.zones = list
    this.invalidate(LAYER_MAIN)
  }

  /** Thin lines with small words, which nothing takes hold of. */
  setLevels(list: readonly PriceLevel[]): void {
    this.levels = list
    // the legend has a ground where one runs through it
    this.invalidate(LAYER_MAIN | LAYER_OVERLAY)
  }

  /**
   * Phone look: stand every price at the height of its row in a table beside the chart, which scrolls. The chart has
   * no price axis, study panes or range of its own meanwhile, and up and down on the plot go to `onRowsDrag`.
   * Null, or fewer than two prices: its own range again. None of it is in getState().
   */
  followRows(rows: FollowedRows | null): void {
    const sc = this.mainScale
    if (rows && rows.prices.length > 1) {
      if (!this.rows) this.axisWidth = 0
      const { min, max } = this.rows ?? sc
      this.rows = { ...rows, min, max }
      sc.rows = rows.prices
      this.refit = undefined
    } else {
      if (!this.rows) return
      ;[sc.min, sc.max] = [this.rows.min, this.rows.max]
      this.rows = sc.rows = null
      this.axisWidth = MIN_AXIS_W
    }
    this.invalidate(LAYER_ALL)
  }

  // -------------------------------------------------------------------------
  // State

  getState(): ChartState {
    const ms = this.mainScale
    const { min, max } = this.rows ?? ms
    return {
      version: 1,
      seriesType: this.seriesType,
      interval: this.intervalText,
      showVolume: this.showVolume,
      sessionShading: this.sessionShading,
      magnet: this.magnet,
      priceScale: {
        mode: this.priceMode,
        autoScale: ms.autoScale,
        ...(ms.autoScale ? {} : { min: ms.toPrice(min), max: ms.toPrice(max) })
      },
      timeScale: {
        barSpacing: this.timeScale.barSpacing,
        rightOffset: this.timeScale.rightIndex - (this.series.length - 1),
        followLatest: this.timeScale.followLatest
      },
      indicators: this.getIndicators(),
      panes: this.panes.map((p) => p.stretch),
      drawings: this.getDrawings()
    }
  }

  setState(s: Partial<ChartState>): void {
    if (s.seriesType) this.seriesType = s.seriesType
    if (s.seriesType === 'heikin-ashi') heikinAshi(this.series, this.ha, 0)
    if (s.showVolume !== undefined) this.showVolume = s.showVolume
    if (s.sessionShading !== undefined) this.sessionShading = s.sessionShading
    if (s.magnet) this.magnet = s.magnet
    if (s.interval && s.interval !== this.intervalText) {
      this.intervalText = s.interval
      this.interval = parseInterval(s.interval)
      this.step = intervalSeconds(this.interval)
      this.series.computeMeta(this.barZone, this.session, true)
    }
    if (s.indicators) {
      this.indicators = []
      this.panes.splice(1)
      this.mainPane.indicators = []
      for (const c of s.indicators) if (getIndicator(c.type)) this.addIndicator(c.type, c.params, { id: c.id, style: c.style, hidden: c.hidden })
    }
    if (s.panes) s.panes.forEach((st, k) => this.panes[k] && (this.panes[k].stretch = st))
    if (s.priceScale) {
      this.userMode = s.priceScale.mode
      if (!this.compare) this.mainScale.mode = s.priceScale.mode
      this.mainScale.autoScale = s.priceScale.autoScale
      if (!s.priceScale.autoScale && s.priceScale.min !== undefined && s.priceScale.max !== undefined) {
        const range = this.rows ?? this.mainScale
        range.min = this.mainScale.ofPrice(s.priceScale.min)
        range.max = this.mainScale.ofPrice(s.priceScale.max)
      }
    }
    if (s.timeScale) {
      this.timeScale.barSpacing = s.timeScale.barSpacing
      this.timeScale.followLatest = s.timeScale.followLatest
      this.timeScale.rightIndex = this.series.length - 1 + s.timeScale.rightOffset
    }
    if (s.drawings) this.setDrawings(s.drawings)
    this.invalidate(LAYER_ALL)
  }

  // -------------------------------------------------------------------------
  // Frame loop

  invalidate(mask: number): void {
    const was = this.dirty
    this.dirty |= mask
    this.behind?.invalidate(LAYER_OVERLAY)
    if (was === 0 || mask & ~was) this.opts.onRequestRender?.()
  }

  resize(width: number, height: number): void {
    if (width === this.width && height === this.height) return
    const move = this.transition
    if (move && width !== this.width) {
      // another place altogether (the Duo folds): the bars keep their distance from the edge, not their spot
      this.timeScale.moveRightEdge(this.insets.right - move.from.right)
      this.insets = move.to
      this.transition = undefined
    }
    this.width = width
    this.height = height
    this.invalidate(LAYER_ALL)
  }

  /**
   * Advance animations, bring data and scales up to date, and return the mask of layers
   * that need painting.
   */
  frame(now: number = this.now()): number {
    this.frameAt = now
    this.behind = undefined
    if (this.refit) this.dirty |= LAYER_ALL
    const move = this.transition
    if (move) {
      move.start ??= now
      const t = Math.min(1, Math.max(0, (now - move.start) / (this.phone ? 350 : 200)))
      const f = this.phone ? settle(now - move.start, 350) : t * t * (3 - 2 * t)
      const right = this.insets.right
      for (const edge of ['top', 'right', 'bottom', 'left'] as const) {
        this.insets[edge] = move.from[edge] + (move.to[edge] - move.from[edge]) * f
      }
      if (right !== this.insets.right) this.timeScale.moveRightEdge(right - this.insets.right)
      if (t === 1) this.transition = undefined
      this.dirty |= LAYER_ALL
    }
    if (this.kinetic.active) {
      const dx = this.kinetic.step(now)
      if (dx !== 0) {
        this.timeScale.scrollBy(dx)
        this.dirty |= LAYER_ALL
      }
    }
    if (this.showCountdown && this.showLastPrice && isIntraday(this.interval)) {
      const sec = Math.floor(now / 1000)
      if (sec !== this.lastSecond) {
        this.lastSecond = sec
        this.dirty |= LAYER_OVERLAY
      }
    }
    if (this.dirty & (LAYER_BACKGROUND | LAYER_MAIN)) {
      this.sync()
      this.tellCrosshair()
      this.tellLatest()
    }
    return this.dirty
  }

  private tellLatest(): void {
    const last = this.series.length - 1
    const x = this.timeScale.x(last)
    const inView = last < 0 || (x >= 0 && x <= this.plotWidth)
    if (inView === this.latestInView) return
    this.latestInView = inView
    this.opts.onLatestInView?.(inView)
  }

  /** Layout, data and scales up to date (frame() does this; input may arrive before a frame). */
  private sync(): void {
    this.layout()
    this.prepare()
    this.timeScale.keepLatest()
    // the history came after the live bar, as a stream: the chart opens again
    const short = this.shownShort
    if (short && this.series.time[0]! < short.from) {
      if (this.timeScale.followLatest) this.pendingShowLast = short.bars
      this.shownShort = undefined
    }
    if (this.pendingShowLast > 0 && this.width > 0) {
      const bars = this.pendingShowLast
      const last = this.series.length - 1
      let from = Math.max(0, last - bars + 1)
      if (this.phone && last >= 0 && last < bars - 1) {
        this.shownShort = { bars, from: this.series.time[0]! }
        // a few bars stand at the right, no wider than a quarter of them would be
        from = Math.min(from, last - Math.floor(bars / 4) + 1)
      }
      this.timeScale.setVisibleRange(from, last + this.timeScale.rightMargin)
      this.pendingShowLast = 0
      this.updateVisible()
    }
    this.autoscale()
  }

  /** Paint one layer. Call after frame(). */
  paint(layer: LayerId, p: Painter): void {
    p.beginFrame(this.width, this.height)
    if (layer === LAYER_BACKGROUND) this.paintBackground(p)
    else if (layer === LAYER_MAIN) this.paintMain(p)
    else this.paintOverlay(p)
    p.endFrame()
    this.dirty &= ~layer
  }

  /** Convenience: run frame() and paint every dirty layer (single-surface hosts). */
  render(painters: { background: Painter; main: Painter; overlay: Painter }, now?: number): number {
    const mask = this.frame(now)
    if (mask & LAYER_BACKGROUND) this.paint(LAYER_BACKGROUND, painters.background)
    if (mask & LAYER_MAIN) this.paint(LAYER_MAIN, painters.main)
    if (mask & LAYER_OVERLAY) this.paint(LAYER_OVERLAY, painters.overlay)
    return mask
  }

  // -------------------------------------------------------------------------
  // Layout and data preparation

  private layout(): void {
    const plotH = Math.max(1, this.timeAxisY - this.insets.top)
    if (this.phone) return this.layoutPhone(plotH)
    const minTotal = this.panes.length * MIN_PANE_H
    let total = 0
    for (const p of this.panes) total += p.stretch
    let y = 0
    for (let k = 0; k < this.panes.length; k++) {
      const p = this.panes[k]!
      const h = k === this.panes.length - 1 ? plotH - y : Math.round((p.stretch / total) * plotH)
      p.top = this.insets.top + y + (k > 0 ? 1 : 0)
      p.height = Math.max(plotH < minTotal ? 1 : MIN_PANE_H / 2, h - (k > 0 ? 1 : 0))
      p.scale.top = p.top
      p.scale.height = p.height
      y += h
    }
    this.place()
    const mp = this.mainPane
    this.volScale.top = mp.top + mp.height * 0.8
    this.volScale.height = mp.height * 0.2
  }

  /** The bars above, and at the bottom the study panes whose turn it is, each a fixed part of the plot. */
  private layoutPhone(plotH: number): void {
    const studies = this.panes.length - 1
    if (this.firstStudy > studies) this.firstStudy = 1
    const last = Math.min(studies, this.firstStudy + PHONE.studies - 1)
    // over a sheet the bars need what little there is
    const h = plotH < PHONE.studyRoom ? 0 : Math.round(plotH * PHONE.study)
    let y = this.timeAxisY
    for (let k = studies; k > 0; k--) {
      const p = this.panes[k]!
      p.height = !this.rows && k >= this.firstStudy && k <= last ? h : 0
      y -= p.height
      p.top = p.scale.top = y
      p.scale.height = p.height || 1
    }
    const mp = this.mainPane
    mp.top = this.insets.top
    mp.height = Math.max(1, y - mp.top)
    this.place()
    this.volScale.height = mp.height * PHONE.volume
    this.volScale.top = mp.bottom - this.volScale.height
  }

  private place(): void {
    this.timeScale.width = this.plotWidth
    const c = this.coords
    c.left = 0
    c.right = this.plotWidth
    c.top = this.mainPane.top
    c.bottom = this.mainPane.bottom
    c.axisLeft = this.plotWidth
    c.axisWidth = this.axisWidth
    const mp = this.mainPane
    // Fit into the uncovered pane but map prices across the whole surface.
    // In particular a manually zoomed price stays at exactly the same y.
    mp.scale.top = 0
    mp.scale.height = this.panes.length === 1 ? Math.max(1, this.height - TIME_AXIS_H) : mp.bottom
  }

  private prepare(): void {
    const s = this.series
    if (s.dirtyFrom < s.length || s.length === 0) {
      const from = s.dirtyFrom
      s.computeMeta(this.barZone, this.session)
      if (this.seriesType === 'heikin-ashi') heikinAshi(s, this.ha, from)
      for (const ind of this.indicators) ind.update(s, s.flags, from)
      if (this.compare) this.compare.aligned = new Float64Array(0)
      this.timeScale.setLastIndex(s.length - 1)
      s.markClean()
    } else {
      for (const ind of this.indicators) if (ind.valid < s.length) ind.update(s, s.flags, ind.valid)
    }
    if (this.compare && this.compare.aligned.length !== s.capacity) this.alignCompare()
    this.updateVisible()
  }

  private updateVisible(): void {
    if (this.timeScale.visibleRange(range)) {
      this.i0 = range[0]!
      this.i1 = range[1]!
      // Include bars revealed when a right-hand control goes away. Fit the
      // same bars while it is present so a new high cannot jump into scale.
      const right = this.width - this.axisWidth
      if (right > this.timeScale.width) this.i1 = Math.min(this.series.length - 1, Math.ceil(this.timeScale.indexAt(right)))
    } else {
      this.i0 = 0
      this.i1 = -1
    }
  }

  private alignCompare(): void {
    const c = this.compare!
    const s = this.series
    const out = new Float64Array(s.capacity).fill(NaN)
    const cs = c.series
    let j = 0
    for (let i = 0; i < s.length; i++) {
      const t = s.time[i]!
      while (j + 1 < cs.length && cs.time[j + 1]! <= t) j++
      out[i] = cs.length > 0 && cs.time[j]! <= t ? cs.close[j]! : NaN
    }
    c.aligned = out
  }

  private get display(): BarSeries {
    return this.seriesType === 'heikin-ashi' ? this.ha : this.series
  }

  private autoscale(): void {
    const i0 = this.i0, i1 = this.i1
    const disp = this.display
    for (let k = 0; k < this.panes.length; k++) {
      const pane = this.panes[k]!
      const sc = pane.scale
      if (pane.main) {
        if (sc.mode === 'percent' && i1 >= i0) sc.base = disp.close[i0]! || 1
        if (this.rows) {
          sc.max = this.rows.offset / this.rows.rowHeight + 0.5
          sc.min = sc.max - sc.height / this.rows.rowHeight
        } else if (sc.autoScale && i1 >= i0) {
          const ohlc = this.seriesType !== 'line' && this.seriesType !== 'area' && this.seriesType !== 'baseline'
          let lo = Infinity, hi = -Infinity
          for (let i = i0; i <= i1; i++) {
            const l = ohlc ? disp.low[i]! : disp.close[i]!
            const h = ohlc ? disp.high[i]! : disp.close[i]!
            if (l < lo) lo = l
            if (h > hi) hi = h
          }
          let a = sc.transform(lo), b = sc.transform(hi)
          for (const ind of pane.indicators) {
            if (ind.hidden) continue
            for (let o = 0; o < ind.outputs.length; o++) {
              const off = ind.outputs[o]!.offset ?? 0
              const vals = ind.out[o]
              if (!vals) continue
              const j0 = Math.max(0, i0 - off), j1 = Math.min(this.series.length - 1, i1 - off)
              for (let j = j0; j <= j1; j++) {
                const v = vals[j]!
                if (v !== v) continue
                const t = sc.transform(v)
                if (t < a) a = t
                if (t > b) b = t
              }
            }
          }
          if (this.compare && sc.mode === 'percent') {
            const al = this.compare.aligned
            const base = al[i0]!
            if (base === base && base !== 0) {
              for (let i = i0; i <= i1; i++) {
                const v = al[i]!
                if (v !== v) continue
                const t = (v / base - 1) * 100
                if (t < a) a = t
                if (t > b) b = t
              }
            }
          }
          if (this.phone) {
            for (const price of this.fittedPrices()) {
              const t = sc.transform(price)
              if (t < a) a = t
              if (t > b) b = t
            }
            sc.marginTop = Math.min(0.3, (this.tagsFrom() + 4 - this.mainPane.top) / pane.height)
            sc.marginBottom = Math.min(0.3, PHONE.footroom / pane.height)
          } else sc.marginBottom = this.showVolume && !this.opts.volumeOverlay ? 0.2 : 0.08
          const { min, max } = sc
          fitScaleSpace(sc, a, b)
          if (pane.top || sc.height !== pane.height) {
            const perPoint = (sc.max - sc.min) / pane.height
            sc.max += pane.top * perPoint
            sc.min -= (sc.height - pane.bottom) * perPoint
          }
          // a line in hand keeps the prices where they are
          if (this.phone && this.drag?.kind === 'order' && this.drag.moved && max > min) [sc.min, sc.max] = [min, max]
          if (this.refit) this.refitStep(sc)
        } else this.refit = undefined
        if (this.showVolume && i1 >= i0) {
          let vmax = 0
          for (let i = i0; i <= i1; i++) if (this.series.volume[i]! > vmax) vmax = this.series.volume[i]!
          this.volScale.min = 0
          this.volScale.max = vmax > 0 ? vmax / (this.phone ? 1 : 0.92) : 1
        }
        pane.decimals = this.priceDecimals()
      } else if (sc.autoScale) {
        if (sc.fixed) {
          sc.min = sc.fixed[0]
          sc.max = sc.fixed[1]
        } else {
          let a = Infinity, b = -Infinity
          for (const ind of pane.indicators) {
            for (let o = 0; o < ind.outputs.length; o++) {
              const vals = ind.out[o]
              if (!vals) continue
              const off = ind.outputs[o]!.offset ?? 0
              const j0 = Math.max(0, i0 - off), j1 = Math.min(this.series.length - 1, i1 - off)
              for (let j = j0; j <= j1; j++) {
                const v = vals[j]!
                if (v < a) a = v
                if (v > b) b = v
              }
              if (ind.outputs[o]!.style === 'histogram') {
                if (0 < a) a = 0
                if (0 > b) b = 0
              }
            }
            for (const lv of ind.def.levels?.(ind.params) ?? []) {
              if (lv.value < a) a = lv.value
              if (lv.value > b) b = lv.value
            }
          }
          if (a <= b) fitScaleSpace(sc, a, b)
        }
        const step = sc.tickStep(this.labelGap(pane))
        pane.decimals = Math.min(8, decimalsFor(step))
      }
      if (sc.min !== pane.prevMin || sc.max !== pane.prevMax) {
        pane.prevMin = sc.min
        pane.prevMax = sc.max
        this.dirty |= LAYER_BACKGROUND | LAYER_MAIN | LAYER_OVERLAY
      }
    }
  }

  /** Prices besides the bars' that the fitted range holds: of an order being written, and every line's while they are asked for. */
  private fittedPrices(): number[] {
    const orders = this.orders.filter((o) => o.draft || (this.wide && o.name)).map((o) => this.pending.get(o.id) ?? o.price)
    return this.wide ? [...orders, ...this.positions.map((l) => l.price)] : orders
  }

  /** On the way from the range there was to the one that fits now. */
  private refitStep(sc: PriceScale): void {
    const from = this.refit!
    from.start ??= this.frameAt
    const f = settle(this.frameAt - from.start, 450)
    sc.min = from.min + (sc.min - from.min) * f
    sc.max = from.max + (sc.max - from.max) * f
    if (f === 1) this.refit = undefined
  }

  /** Bring the lines with a name, and the position they belong to, into the fitted range; false: only the bars again. */
  showLines(on: boolean): void {
    if (this.rows || (this.wide === on && this.mainScale.autoScale)) return
    this.wide = on
    this.fitAgain()
  }

  /** The price range fits by itself from here on, and moves there. */
  private fitAgain(): void {
    const { min, max } = this.mainScale
    this.mainScale.autoScale = true
    if (this.motion && this.series.length) this.refit = { min, max }
    this.invalidate(LAYER_ALL)
    this.emitState()
  }

  /** Off: the plot and its prices jump where they would move (iOS's Reduce Motion). */
  setMotion(on: boolean): void {
    this.motion = on
  }

  /** Phone look: how large the tags are, 1 to 1.3. The chart's other words keep their size. */
  setTagScale(scale: number): void {
    if (this.tagScale === scale) return
    this.tagScale = scale
    this.invalidate(LAYER_MAIN | LAYER_OVERLAY)
  }

  /** Phone look: the legend names the symbol, its price and the interval, for a chart alone on the screen. `trouble`: why that price may be old. `price`: its quote, until there are bars. */
  setTitled(on: boolean, trouble?: string, price?: number): void {
    if (this.titled === on && this.trouble === trouble && this.quoted === price) return
    this.titled = on
    this.quoted = price
    this.trouble = trouble
    this.invalidate(LAYER_OVERLAY)
  }

  /** Phone look: a small outlined tag at the start of the legend ("SIM"), or none. */
  setLegendTag(tag: string | undefined): void {
    if (this.opts.legendTag === tag) return
    this.opts.legendTag = tag
    this.invalidate(LAYER_OVERLAY)
  }

  /**
   * Phone look: `front`, another symbol's chart, waits for its bars, and this one stands behind it until then: its
   * bars, pale, and nothing that says a price or a name, and no touch does anything here. What is said is the title of
   * `front`, at full strength. There is no way back from it.
   */
  asBackdrop(front: ChartEngine): void {
    if (this.front === front || !this.phone) return
    this.front = front
    front.behind = this
    this.kinetic.reset()
    this.drag = null
    this.creating = null
    this.measured = null
    this.endHold()
    this.invalidate(LAYER_ALL)
  }

  /** Phone look: this much of the right edge is under buttons at the legend's height, down to `foot`: the legend wraps before them, and tags stand below them. */
  setLegendRoom(room: number, foot = 0): void {
    if (this.legendRoom === room && this.legendFoot === foot) return
    this.legendRoom = room
    this.legendFoot = foot
    this.invalidate(LAYER_ALL)
  }

  /** Phone look: what floats over the chart for a while, in its own points. Nothing moves but the tags at the edge that it would cover. */
  setOver(over?: PlotBox): void {
    const was = this.over
    if (was === over || (was && over && was.x0 === over.x0 && was.x1 === over.x1 && was.y0 === over.y0 && was.y1 === over.y1)) return
    this.over = over
    this.invalidate(LAYER_ALL)
  }

  /** Phone look: the line in hand, which shows a handle and can be dragged. */
  get selectedLine(): string | null {
    return this.lineId
  }

  selectLine(id: string | null): void {
    if (this.lineId === id) return
    this.lineId = id
    this.invalidate(LAYER_MAIN | LAYER_OVERLAY)
    this.opts.onLineSelect?.(id)
  }

  priceDecimals(): number {
    if (this.decimalsOverride !== undefined) return this.decimalsOverride
    const d = decimalsFor(this.tickSize)
    const last = this.lastClose() ?? this.quoted
    if (last === undefined) return d
    return Math.abs(last) < 1 ? Math.max(d, 4) : d
  }

  formatPrice(p: number): string {
    return p.toFixed(this.priceDecimals())
  }

  /** An order's or alert's price: every decimal it has, also when the axis shows fewer. */
  private linePrice(p: number): string {
    const n = Number(p.toFixed(8))
    return n.toFixed(Math.max(this.priceDecimals(), (String(n).split('.')[1] ?? '').length))
  }

  /** Points between two labels of a pane's axis, at least. */
  private labelGap(pane: Pane): number {
    return this.phone && pane.main ? PHONE.labels : 28
  }

  private formatAxis(pane: Pane, v: number): string {
    const sc = pane.scale
    if (pane.main && sc.mode === 'percent') return `${v >= 0 ? '+' : ''}${v.toFixed(2)}%`
    const price = sc.untransform(v)
    if (!pane.main && Math.abs(price) >= 1e5) return formatVolume(price)
    return price.toFixed(pane.decimals)
  }

  private formatIndicator(ind: IndicatorInstance, v: number): string {
    if (v !== v) return '—'
    switch (ind.def.format) {
      case 'volume':
        return formatVolume(v)
      case 'fixed2':
        return v.toFixed(2)
      default:
        return v.toFixed(this.priceDecimals())
    }
  }

  /** A name stands over its line, or under it where another's is; there is none in the legend. */
  private paintLevels(p: Painter, right: number): void {
    const { scale, top, bottom } = this.mainPane
    const levels = this.levels.map((l) => ({ ...l, y: scale.toY(l.price) })).filter((l) => l.y >= top && l.y <= bottom)
    for (const l of levels) this.hLine(p, l.y, l.color, l.dash ?? SOLID, 0, right)
    const from = this.legend === 'always' ? top + LEGEND_FOOT : top
    const x = this.insets.left + 8
    const names: number[] = []
    p.setFont(10, 500)
    for (const l of levels) {
      const y = [l.y - LEVEL.off, l.y + LEVEL.off].find((at) => at - LEVEL.half >= from && at + LEVEL.half <= bottom && names.every((n) => Math.abs(n - at) >= 2 * LEVEL.half))
      if (y === undefined) continue
      names.push(y)
      p.setAlpha(0.85)
      p.setFillColor(this.theme.background)
      p.fillRect(x - 3, y - LEVEL.half, p.measureText(l.text) + 6, 2 * LEVEL.half)
      p.setAlpha(1)
      p.setFillColor(l.color)
      p.fillText(l.text, x, y, 'left', 'middle')
    }
  }

  // -------------------------------------------------------------------------
  // Painting: background

  private paintBackground(p: Painter): void {
    const t = this.theme
    const pr = p.pixelRatio
    const plotW = this.plotWidth
    const gridRight = this.insets.right && !this.phone ? this.width : plotW
    p.setFillColor(t.background)
    p.fillRect(0, 0, this.width, this.height)
    const bars = this.series
    const ts = this.timeScale
    const sp = ts.barSpacing

    // session shading (extended hours)
    if (this.sessionShading && this.session?.rth && isIntraday(this.interval) && this.i1 >= this.i0) {
      p.setFillColor(t.sessionShade)
      p.beginPath()
      let runStart = -1
      for (let i = this.i0; i <= this.i1 + 1; i++) {
        const eth = i <= this.i1 && (bars.flags[i]! & FLAG_RTH) === 0
        if (eth && runStart < 0) runStart = i
        if (!eth && runStart >= 0) {
          const x0 = Math.max(0, ts.x(runStart) - sp / 2)
          const x1 = Math.min(plotW, ts.x(i - 1) + sp / 2)
          for (const pane of this.panes) p.rect(snapPx(x0, pr), pane.top, snapPx(x1, pr) - snapPx(x0, pr), pane.height)
          runStart = -1
        }
      }
      p.fill()
    }

    // without bars there are no prices: a phone's plot stays blank for the words over it
    const blank = this.phone && (!this.series.length || !!this.front)
    // time ticks
    const nTicks = this.front ? 0 : this.computeTimeTicks(p)

    // grid
    p.setStrokeColor(t.grid)
    p.setLineWidth(1)
    p.setLineDash(t.gridDash ?? SOLID)
    p.beginPath()
    for (let k = 0; k < nTicks; k++) {
      const x = crispLine(timeTickX[k]!, 1, pr)
      for (const pane of this.panes) {
        p.moveTo(x, pane.main ? 0 : pane.top)
        p.lineTo(x, this.insets.bottom && pane === this.panes[this.panes.length - 1] ? this.height : pane.bottom)
      }
    }
    let maxLabelW = 0
    p.setFont(t.fontSize, 400)
    for (const pane of this.panes) {
      if (this.rows || blank) break
      const n = pane.scale.ticks(tickValues, this.labelGap(pane))
      for (let k = 0; k < n; k++) {
        const y = pane.scale.yOf(tickValues[k]!)
        if (y < pane.scale.top + 4 || y > pane.scale.top + pane.scale.height - 4) continue
        const cy = crispLine(y, 1, pr)
        p.moveTo(0, cy)
        p.lineTo(gridRight, cy)
      }
    }
    p.stroke()
    p.setLineDash(SOLID)

    // Keep the floating labels legible over the grid.
    if (this.insets.bottom || this.insets.right) {
      p.setFillColor(t.background)
      if (this.insets.bottom) p.fillRect(0, this.timeAxisY, this.width, TIME_AXIS_H)
      if (this.insets.right) p.fillRect(plotW, 0, this.axisWidth, this.timeAxisY)
    }

    // separators and axis borders
    p.setStrokeColor(t.line)
    p.beginPath()
    for (let k = 1; k < this.panes.length; k++) {
      if (!this.panes[k]!.height) continue
      const y = crispLine(this.panes[k]!.top - 1, 1, pr)
      p.moveTo(0, y)
      p.lineTo(this.width, y)
    }
    // on a phone the axes stand on the open ground
    if (this.phone) p.stroke()
    const ax = crispLine(plotW, 1, pr)
    p.moveTo(ax, 0)
    p.lineTo(ax, this.timeAxisY)
    const ty = crispLine(this.timeAxisY, 1, pr)
    p.moveTo(0, ty)
    p.lineTo(this.width, ty)
    if (!this.phone) p.stroke()

    // price labels
    this.priceLabelYs.length = 0
    p.setFillColor(t.text)
    for (const pane of this.panes) {
      if (this.rows || blank) break
      const n = pane.scale.ticks(tickValues, this.labelGap(pane))
      for (let k = 0; k < n; k++) {
        const y = pane.scale.yOf(tickValues[k]!)
        if (y < pane.top + 6 || y > pane.bottom - 6) continue
        // it would show in part beside the buttons
        if (pane.main && y < this.legendFoot) continue
        if (pane.main && (this.insets.top || this.insets.bottom || this.insets.right)) this.priceLabelYs.push(y)
        const label = this.phone && pane.main && pane.scale.mode === 'normal' ? tickValues[k]!.toFixed(decimalsFor(pane.scale.tickStep(PHONE.labels))) : this.formatAxis(pane, tickValues[k]!)
        const w = p.measureText(label)
        if (w > maxLabelW) maxLabelW = w
        if (this.phone) p.fillText(label, plotW + this.axisWidth - 8, y, 'right', 'middle')
        else p.fillText(label, plotW + 7, y, 'left', 'middle')
      }
    }

    // time labels
    const tyMid = this.timeAxisY + TIME_AXIS_H / 2
    for (let k = 0; k < nTicks; k++) {
      const i = timeTicks[k]!
      const wgt = bars.weight[i]!
      p.setFillColor(wgt >= W_DAY ? t.textStrong : t.text)
      p.setFont(t.fontSize, wgt >= W_DAY ? 600 : 400)
      const label = formatTickLabel(this.barZone.local(bars.time[i]!), wgt)
      const x = timeTickX[k]!
      if (this.insets.left || this.insets.right) {
        const half = p.measureText(label) / 2
        if (x - half < this.insets.left || x + half > plotW) continue
      }
      p.fillText(label, x, tyMid, 'center', 'middle')
    }

    // grow/shrink the axis to fit labels (takes effect next frame)
    const need = this.rows ? 0 : Math.max(MIN_AXIS_W, Math.ceil(maxLabelW + 16))
    if (blank) return
    if (need > this.axisWidth || need < this.axisWidth - 12) {
      this.axisWidth = need
      this.invalidate(LAYER_ALL)
    }
  }

  /** Pick time-axis labels: strongest boundaries first, at least ~label width apart. */
  private computeTimeTicks(p: Painter): number {
    const bars = this.series
    const ts = this.timeScale
    if (this.i1 < this.i0) return 0
    p.setFont(this.theme.fontSize, 400)
    const minGap = Math.max(46, p.measureText(this.interval.unit === 's' ? '00:00:00' : '00:00') + 26)
    let n = 0
    for (let w = 13; w >= 1 && n < timeTicks.length; w--) {
      for (let i = this.i0; i <= this.i1 && n < timeTicks.length; i++) {
        if (bars.weight[i] !== w) continue
        const x = ts.x(i)
        if (x < 16 || x > this.plotWidth - 16) continue
        let ok = true
        for (let k = 0; k < n; k++) {
          if (Math.abs(timeTickX[k]! - x) < minGap) {
            ok = false
            break
          }
        }
        if (!ok) continue
        timeTicks[n] = i
        timeTickX[n] = x
        n++
      }
    }
    return n
  }

  // -------------------------------------------------------------------------
  // Painting: main

  private paintMain(p: Painter): void {
    const t = this.theme
    const ts = this.timeScale
    const plotW = this.plotWidth
    const disp = this.display
    const mp = this.mainPane
    const ms = mp.scale
    const n = this.series.length
    const i0 = this.i0
    const bare = !!this.front

    // Keep a simple rectangular clip when the bars already fit. When the
    // user pans past an axis, continue drawing on the far side of it. (On a phone
    // that is a strip under buttons, or below the times, which looks like bars gone astray.)
    const beyond = !this.phone && this.insets.right && p.clipOutRect && ts.x(n - 1) + ts.barSpacing / 2 > plotW + this.axisWidth
    const below = !this.phone && this.insets.bottom && p.clipOutRect && this.panes.length === 1 && (!ms.autoScale || beyond)
    const right = beyond ? this.width : plotW
    const i1 = beyond ? Math.min(n - 1, Math.ceil(ts.indexAt(this.width))) : this.i1
    p.save()
    p.clipRect(0, 0, right, below ? this.height : mp.bottom)
    if (below) p.clipOutRect?.(0, this.timeAxisY, this.width, TIME_AXIS_H)
    if (beyond) p.clipOutRect?.(plotW, 0, this.axisWidth, this.timeAxisY)
    for (const z of bare ? [] : this.zones) {
      const top = Math.max(0, z.to === undefined ? 0 : ms.toY(z.to))
      const bottom = Math.min(this.height, z.from === undefined ? mp.bottom : ms.toY(z.from))
      if (bottom <= top) continue
      p.setFillColor(z.color)
      p.fillRect(0, top, right, bottom - top)
    }
    if (i1 >= i0) {
      if (this.showVolume && !bare) {
        if (this.phone) p.setAlpha(PHONE.volumeAlpha)
        else if (this.opts.volumeOverlay) p.setAlpha(0.5)
        drawVolume(p, this.series, i0, i1, ts, this.volScale, this.phone ? t.up : t.volumeUp, this.phone ? t.down : t.volumeDown)
        if (this.phone || this.opts.volumeOverlay) p.setAlpha(1)
      }
      // indicator fills sit under the price
      for (const ind of mp.indicators) if (!ind.hidden && !bare) this.paintIndicatorFills(p, ind, ms, i1)
      switch (this.seriesType) {
        case 'bars':
          drawOhlcBars(p, disp, i0, i1, ts, ms, t.up, t.down)
          break
        case 'hollow':
          drawHollowCandles(p, disp, i0, i1, ts, ms, t.up, t.down)
          break
        case 'line':
          drawLine(p, disp.close, Math.max(0, i0 - 1), Math.min(n - 1, i1 + 1), 0, ts, ms, t.line1, 2)
          break
        case 'area':
          drawArea(p, disp.close, Math.max(0, i0 - 1), Math.min(n - 1, i1 + 1), ts, ms, t.line1, t.areaTop, t.areaBottom, mp.bottom)
          break
        case 'baseline':
          drawBaseline(p, disp.close, Math.max(0, i0 - 1), Math.min(n - 1, i1 + 1), ts, ms, disp.close[i0]!, t.up, t.down, 'rgba(38,182,124,0.14)', 'rgba(240,68,79,0.14)', 0, right, t.baseline)
          break
        default:
          drawCandles(p, disp, i0, i1, ts, ms, t.up, t.down)
      }
      if (this.compare && ms.mode === 'percent' && !bare) this.paintCompare(p, i1)
      for (const ind of mp.indicators) if (!ind.hidden && !bare) this.paintIndicator(p, ind, mp, i1, right)
    }
    if (bare) {
      p.restore()
      this.lineBoxes = []
      return
    }
    // drawings (the one being edited is drawn on the overlay)
    const active = this.activeDrawingId()
    if (this.phone) {
      // the words of the legend stand clear of them
      const from = this.legendEnd()
      p.save()
      p.clipRect(0, from, right, mp.bottom - from)
    }
    for (const d of this.drawings) {
      if (d.id === active) continue
      renderDrawing(p, d, this.coords, t, { selected: d.id === this.selectedId, hovered: d.id === this.hoverId })
    }
    if (this.phone) p.restore()
    this.paintLevels(p, right)
    if (this.showLastPrice && n > 0) {
      const last = this.series.close[n - 1]!
      const up = n < 2 || last >= this.series.close[n - 2]!
      const y = crispLine(ms.toY(last), 1, p.pixelRatio)
      p.setStrokeColor(t.lastPrice ?? (up ? t.up : t.down))
      p.setLineWidth(1)
      p.setLineDash(DOTTED)
      p.beginPath()
      p.moveTo(this.phone ? Math.min(plotW, Math.max(0, ts.x(n - 1))) : 0, y)
      p.lineTo(plotW, y)
      p.stroke()
      p.setLineDash(SOLID)
    }
    p.restore()

    // indicator panes
    for (let k = 1; k < this.panes.length; k++) {
      const pane = this.panes[k]!
      if (!pane.height) continue
      p.save()
      p.clipRect(0, pane.top, plotW, pane.height)
      for (const ind of pane.indicators) {
        if (ind.hidden) continue
        const levels = ind.def.levels?.(ind.params)
        if (levels) {
          p.setStrokeColor(t.textFaint)
          p.setLineWidth(1)
          p.setLineDash(DASHED)
          p.beginPath()
          for (const lv of levels) {
            const y = crispLine(pane.scale.toY(lv.value), 1, p.pixelRatio)
            p.moveTo(0, y)
            p.lineTo(plotW, y)
          }
          p.stroke()
          p.setLineDash(SOLID)
        }
        this.paintIndicatorFills(p, ind, pane.scale)
        if (i1 >= i0) this.paintIndicator(p, ind, pane)
      }
      p.restore()
    }

    // trading lines
    if (this.phone) {
      if (this.waiting.size) this.paintWaiting(p, active)
      const own = this.phoneLines().filter((l) => !this.isDragging(l.id))
      this.lineBoxes = paintLines(p, this.phonePlace(), own, this.tagScale)
      return
    }
    p.save()
    p.clipRect(0, mp.top, this.width, mp.height)
    for (const pos of this.positions) this.paintPosition(p, pos)
    for (const a of this.alerts) if (!this.isDragging(a.id)) this.paintAlert(p, a)
    const orders = this.orders.filter((o) => !this.isDragging(o.id))
    for (const o of orders) this.paintOrder(p, o)
    this.paintOrderLabels(p, orders)
    p.restore()
  }

  private paintIndicatorFills(p: Painter, ind: IndicatorInstance, sc: PriceScale, i1 = this.i1): void {
    const fills = ind.def.fills?.(ind.params, this.theme)
    if (!fills || i1 < this.i0) return
    for (const f of fills) {
      const oa = ind.outputs[f.a]!
      const off = oa.offset ?? 0
      const j0 = Math.max(0, this.i0 - off - 1), j1 = Math.min(this.series.length - 1, i1 - off + 1)
      if (ind.out[f.a] && ind.out[f.b]) drawFill(p, ind.out[f.a]!, ind.out[f.b]!, j0, j1, off, this.timeScale, sc, f)
    }
  }

  private paintIndicator(p: Painter, ind: IndicatorInstance, pane: Pane, i1 = this.i1, right = this.plotWidth): void {
    if (ind.def.draw) {
      ind.def.draw({
        painter: p,
        theme: this.theme,
        bars: this.series,
        params: ind.params,
        from: this.i0,
        to: i1,
        left: 0,
        right,
        top: pane.top,
        bottom: pane.bottom,
        toY: (v) => pane.scale.toY(v),
        colors: this.theme.palette
      })
      return
    }
    for (let o = 0; o < ind.outputs.length; o++) {
      const spec = ind.outputs[o]!
      const vals = ind.out[o]
      if (!vals || ind.style[spec.key]?.visible === false) continue
      const off = spec.offset ?? 0
      const j0 = Math.max(0, this.i0 - off - 1), j1 = Math.min(this.series.length - 1, i1 - off + 1)
      drawOutput(p, spec, vals, j0, j1, this.timeScale, pane.scale)
    }
  }

  private paintCompare(p: Painter, i1: number): void {
    const c = this.compare!
    const al = c.aligned
    const base = al[this.i0]!
    if (!(base === base) || base === 0) return
    const sc = this.mainScale
    p.setStrokeColor(c.color)
    p.setLineWidth(1.5)
    p.setLineDash(SOLID)
    p.beginPath()
    let pen = false
    for (let i = Math.max(0, this.i0 - 1); i <= Math.min(this.series.length - 1, i1 + 1); i++) {
      const v = al[i]!
      if (v !== v) {
        pen = false
        continue
      }
      const x = this.timeScale.x(i), y = sc.yOf((v / base - 1) * 100)
      if (pen) p.lineTo(x, y)
      else p.moveTo(x, y)
      pen = true
    }
    p.stroke()
  }

  private axisTag(p: Painter, y: number, text: string, bg: string, fg: string): void {
    const t = this.theme
    if (this.insets.top || this.insets.bottom) y = Math.max(this.insets.top + TAG_H / 2, Math.min(this.timeAxisY - TAG_H / 2, y))
    p.setFont(t.fontSize, 500)
    p.setFillColor(bg)
    p.fillRect(this.plotWidth, Math.round(y - TAG_H / 2), this.axisWidth, TAG_H)
    p.setFillColor(fg)
    p.fillText(text, this.plotWidth + 7, y, 'left', 'middle')
  }

  private hLine(p: Painter, y: number, color: string, dash: readonly number[], x0 = 0, x1 = this.plotWidth): void {
    const cy = crispLine(y, 1, p.pixelRatio)
    p.setStrokeColor(color)
    p.setLineWidth(1)
    p.setLineDash(dash)
    p.beginPath()
    p.moveTo(x0, cy)
    p.lineTo(x1, cy)
    p.stroke()
    p.setLineDash(SOLID)
  }

  private paintPosition(p: Painter, pos: PositionLine): void {
    const t = this.theme
    const y = this.mainScale.toY(pos.price)
    const color = pos.stale ? t.text : pos.quantity >= 0 ? t.up : t.down
    this.hLine(p, y, color, DASHED)
    const n = this.series.length
    let text = pos.label ?? `${pos.quantity >= 0 ? 'LONG' : 'SHORT'} ${Math.abs(pos.quantity)} @ ${this.formatPrice(pos.price)}`
    if (n > 0) {
      if (pos.multiplier === undefined) text += '   —'
      else {
        const pnl = (this.series.close[n - 1]! - pos.price) * pos.quantity * pos.multiplier
        text += `   ${pnl >= 0 ? '+' : '−'}${Math.abs(pnl).toFixed(2)}`
      }
    }
    labelBox(p, text, this.insets.left + 8, y, 'left', color, t.background, 10)
  }

  private paintOrder(p: Painter, o: OrderLine, overridePrice?: number): void {
    const price = overridePrice ?? this.pending.get(o.id) ?? o.price
    const y = this.mainScale.toY(price)
    const color = this.sideColor(o.side)
    this.hLine(p, y, color, SOLID)
    if (overridePrice !== undefined) this.paintOrderLabel(p, o, price, this.paintCross(p, [o], y, this.crossApart(p, [o])), y)
  }

  private sideColor(side: OrderLine['side']): string {
    const t = this.theme
    return side === 'buy' ? (t.buy ?? t.up) : (t.sell ?? t.down)
  }

  private orderText(o: OrderLine, price: number): string {
    return `${o.side === 'buy' ? 'BUY' : 'SELL'} ${o.quantity} ${o.label ?? 'LMT'}  ${this.linePrice(price)}`
  }

  /** The order's label, shorter where the plot is too narrow for all of it. Returns its width. */
  private paintOrderLabel(p: Painter, o: OrderLine, price: number, x: number, y: number): number {
    const side = o.side === 'buy' ? 'BUY' : 'SELL'
    const q = `${o.quantity}`
    // When the type and its warning no longer fit, keep the warning on the quantity.
    const suffix = o.unconfirmed ? '?' : ''
    const texts = [this.orderText(o, price), `${side} ${q} ${o.label ?? 'LMT'}`, `${side} ${q}${suffix}`, `${side[0]} ${q}${suffix}`]
    // decimals may be cut, and show it; a whole number never is
    const cut = q.includes('.') ? Array.from({ length: q.length - q.indexOf('.') - 2 }, (_, i) => `${q.slice(0, -1 - i)}…${suffix}`) : []
    texts.push(...cut.map((c) => `${side[0]} ${c}`), q + suffix, ...cut, `${side[0]} …`)
    return this.paintFitting(p, texts, x, y, o.unconfirmed ? this.theme.text : this.sideColor(o.side), this.theme.background)
  }

  /** A label ending at `x` with the first of the texts that is whole there; returns its width, 0 when none is. */
  private paintFitting(p: Painter, texts: string[], x: number, y: number, bg: string, fg: string): number {
    p.setFont(10, 500)
    const text = texts.find((s) => p.measureText(s) + 10 <= x)
    return text === undefined ? 0 : labelBox(p, text, x, y, 'right', bg, fg, 10)
  }

  /** Whether the plot is too narrow for an order's side and quantity beside its ×: the × then has a row of its own. */
  private crossApart(p: Painter, orders: readonly OrderLine[]): boolean {
    p.setFont(11, 500)
    const room = this.plotWidth - 9 - (p.measureText('×') + 10)
    p.setFont(10, 500)
    return orders.some((o) => o.cancellable !== false && p.measureText(`${o.side === 'buy' ? 'B' : 'S'} ${o.quantity}${o.unconfirmed ? '?' : ''}`) + 10 > room)
  }

  /** The × of these orders, if any can be cancelled, beside their label or, `apart` and with room in the pane, on the row under or above it; returns where the label ends. */
  private paintCross(p: Painter, orders: readonly OrderLine[], y: number, apart: boolean, box?: (x0: number, x1: number, y: number) => void): number {
    const right = this.plotWidth - 8
    if (!orders.some((o) => o.cancellable !== false)) return right
    const { top, bottom } = this.mainPane
    const reach = ORDER_LABEL_H * 1.5
    const row = !apart ? 0 : y + reach <= bottom ? ORDER_LABEL_H : y - reach >= top ? -ORDER_LABEL_H : 0
    y += row
    const w = labelBox(p, '×', right, y, 'right', this.theme.labelBackground, this.theme.textStrong, 11)
    box?.(right - w, right, y)
    return row ? right : right - w - 1
  }

  /**
   * Each order's label, on its line. Where lines are too close for labels above one another they stand side by side,
   * the highest price first, with one × that means them all; where that takes too much of the plot, one label counts them.
   */
  private paintOrderLabels(p: Painter, orders: readonly OrderLine[]): void {
    this.orderBoxes = []
    const { top, bottom } = this.mainPane
    const lines = orders.map((o) => ({ o, y: this.lineY(o) })).filter((l) => l.y >= top && l.y <= bottom)
    lines.sort((a, b) => a.y - b.y)
    const apart = this.crossApart(p, orders)
    // room for a × under one label and above the next
    const near = apart ? ORDER_LABEL_H * 3 : ORDER_LABEL_H
    for (let from = 0, to = 1; from < lines.length; from = to++) {
      while (to < lines.length && lines[to]!.y - lines[to - 1]!.y < near) to++
      this.paintOrderGroup(p, lines.slice(from, to), apart)
    }
  }

  private paintOrderGroup(p: Painter, lines: readonly { o: OrderLine; y: number }[], apart: boolean): void {
    const t = this.theme
    const middle = (lines[0]!.y + lines[lines.length - 1]!.y) / 2
    const topmost = this.orders.filter((o) => lines.some((l) => l.o === o)).reverse()
    const cancel = topmost.filter((o) => o.cancellable !== false)
    const end = this.paintCross(p, cancel, middle, apart, (x0, x1, y) => this.orderBoxes.push({ ids: cancel.map((o) => o.id), x0, x1, y, cancel: true }))
    p.setFont(10, 500)
    const placed: { o: OrderLine; x0: number; x1: number; y: number }[] = []
    for (const { o, y } of lines) {
      const w = p.measureText(this.orderText(o, this.pending.get(o.id) ?? o.price)) + 10
      let x1 = end
      // the same subtraction on both sides: rounded any other way, a label already moved aside can seem not to be, for ever
      for (let at; (at = placed.find((b) => y - b.y < ORDER_LABEL_H && b.x0 - ORDER_LABEL_GAP < x1 && b.x1 > x1 - w - ORDER_LABEL_GAP)); ) x1 = at.x0 - ORDER_LABEL_GAP
      placed.push({ o, x0: x1 - w, x1, y })
    }
    if (lines.length > 1 && (apart || placed.some((b) => b.x0 < this.plotWidth * ORDER_LABEL_FREE))) {
      const count = new Set(lines.map((l) => l.o.order ?? l.o.id)).size
      const own = topmost.find((o) => o.order === undefined) ?? topmost[0]!
      const side = lines.every((l) => l.o.side === own.side) ? own.side : undefined
      // the lines of one order are not two of them: its own label stands for both
      const w = count === 1
        ? this.paintOrderLabel(p, own, this.pending.get(own.id) ?? own.price, end, middle)
        : this.paintFitting(p, [`${count} orders`, `${count}`], end, middle, side ? this.sideColor(side) : t.labelBackground, side ? t.background : t.textStrong)
      this.orderBoxes.push({ ids: count === 1 ? [own.id] : topmost.map((o) => o.id), x0: end - w, x1: end, y: middle, cancel: false })
      return
    }
    for (const { o, x1, y } of placed) {
      const w = this.paintOrderLabel(p, o, this.pending.get(o.id) ?? o.price, x1, y)
      this.orderBoxes.push({ ids: [o.id], x0: x1 - w, x1, y, cancel: false })
    }
  }

  private paintAlert(p: Painter, a: AlertLine, overridePrice?: number): void {
    const t = this.theme
    const price = overridePrice ?? this.pending.get(a.id) ?? a.price
    const y = this.mainScale.toY(price)
    this.hLine(p, y, t.alert, DASHED)
    labelBox(p, a.label ?? `ALERT ${this.linePrice(price)}`, this.plotWidth * 0.5, y, 'center', t.labelBackground, t.alert, 10)
  }

  /**
   * The prices of positions, orders, alerts and the last trade on the axis. They are laid out
   * together, so two close prices stand one above the other and both can be read. In a pane too low for all,
   * the last price stays, then positions, orders and alerts in that order.
   */
  private paintPriceTags(p: Painter): void {
    const t = this.theme
    const mp = this.mainPane
    const tags: { y: number; h: number; text: string; bg: string; note?: string }[] = []
    const add = (price: number, text: string, bg: string) => {
      const y = this.mainScale.toY(price)
      if (!(y >= mp.top && y <= mp.bottom)) return
      if (!tags.some((g) => g.text === text && g.bg === bg)) tags.push({ y, h: TAG_H, text, bg })
    }
    const at = (l: { id: string; price: number }) =>
      this.drag?.kind === 'order' && this.isDragging(l.id) ? this.drag.price : (this.pending.get(l.id) ?? l.price)
    for (const pos of this.positions) add(pos.price, this.formatPrice(pos.price), pos.stale ? t.text : pos.quantity >= 0 ? t.up : t.down)
    for (const o of this.orders) add(at(o), this.linePrice(at(o)), this.sideColor(o.side))
    for (const a of this.alerts) add(at(a), this.linePrice(at(a)), t.alert)

    // the last price, with its countdown, is the one the others make room for
    let pin = -1
    const n = this.series.length
    if (this.showLastPrice && n > 0) {
      const last = this.series.close[n - 1]!
      const y = this.mainScale.toY(last)
      if (y >= 0 && y <= mp.scale.height) {
        const remaining = barCloseTime(this.series.time[n - 1]!, this.interval, this.tz) - this.now() / 1000
        const showCd = this.showCountdown && isIntraday(this.interval) && remaining >= 0 && remaining <= this.step && mp.height >= TAG_H + 12
        const up = n < 2 || last >= this.series.close[n - 2]!
        pin = tags.push({
          y,
          h: showCd ? TAG_H + 12 : TAG_H,
          text: this.formatPrice(last),
          bg: t.lastPrice ?? (up ? t.up : t.down),
          note: showCd ? formatCountdown(remaining) : undefined
        }) - 1
      }
    }

    const tops = placeTags(tags, pin, mp.top, mp.bottom)
    const x = this.plotWidth
    // A floating tag can straddle two ticks. Hide both labels in full.
    for (let i = 0; i < tags.length && this.priceLabelYs.length; i++) {
      const top = tops[i]
      if (top == null) continue
      for (const y of this.priceLabelYs) {
        if (y + 6 < top || y - 6 > top + tags[i]!.h) continue
        p.setFillColor(t.background)
        p.fillRect(x + 2, y - 7, this.axisWidth - 2, 14)
      }
    }
    for (let i = 0; i < tags.length; i++) {
      const g = tags[i]!, top = tops[i] ?? null
      if (top === null) continue // no room: its own label still says the price
      p.setFillColor(g.bg)
      p.fillRect(x, top, this.axisWidth, g.h)
      p.setFillColor(t.background)
      p.setFont(t.fontSize, i === pin ? 600 : 500)
      p.fillText(g.text, x + 7, top + TAG_H / 2, 'left', 'middle')
      if (g.note) {
        p.setFont(t.fontSize - 1, 500)
        p.fillText(g.note, x + 7, top + TAG_H / 2 + 12, 'left', 'middle')
      }
    }
  }

  private isDragging(id: string): boolean {
    return this.drag?.kind === 'order' && this.drag.id === id && this.drag.moved
  }

  private activeDrawingId(): string | null {
    if (this.creating) return this.creating.drawing.id
    if (this.drag?.kind === 'drawing' && this.drag.moved) return this.drag.id
    return null
  }

  // -------------------------------------------------------------------------
  // Painting: overlay

  private paintOverlay(p: Painter): void {
    const { front } = this
    if (front) {
      this.priceBoxes = []
      this.legendBoxes = []
      p.setAlpha(BACKDROP_VEIL)
      p.setFillColor(this.theme.background)
      p.fillRect(0, 0, this.width, this.height)
      p.setAlpha(1)
      const { top, left } = front.transition?.to ?? front.insets
      const said = front.legend === 'always' ? front.titleItems(-1) : []
      if (said.length) paintLegend(p, { ...this.phonePlace(), top, left }, said, Math.min(this.plotWidth - 4, this.width - front.legendRoom), 2)
      return
    }
    const t = this.theme
    const pr = p.pixelRatio
    const plotW = this.plotWidth
    const mp = this.mainPane

    // active drawing / dragged order
    p.save()
    p.clipRect(0, mp.top, this.width, mp.height)
    if (this.creating) renderDrawing(p, this.creating.drawing, this.coords, t, { selected: true, hovered: false })
    else if (this.drag?.kind === 'drawing' && this.drag.moved) {
      const d = this.drawings.find((x) => x.id === (this.drag as { id: string }).id)
      if (d) renderDrawing(p, d, this.coords, t, { selected: true, hovered: false })
    }
    if (this.phone) {
      const held = this.phoneLines().filter((l) => this.isDragging(l.id))
      if (held.length) paintLines(p, this.phonePlace(), held, this.tagScale)
    } else if (this.drag?.kind === 'order' && this.drag.moved) {
      const dr = this.drag
      if (dr.alert) {
        const a = this.alerts.find((x) => x.id === dr.id)
        if (a) this.paintAlert(p, a, dr.price)
      } else {
        const o = this.orders.find((x) => x.id === dr.id)
        if (o) this.paintOrder(p, o, dr.price)
      }
    }
    p.restore()

    if (this.phone) this.paintPhonePrices(p)
    else this.paintPriceTags(p)

    // crosshair
    const at = this.pointed()
    if (at) {
      const { idx, cy, pane } = at
      const cx = crispLine(this.timeScale.x(idx), 1, pr)
      p.setStrokeColor(t.crosshair)
      p.setLineWidth(1)
      p.setLineDash(DASHED)
      p.beginPath()
      if (cx >= 0 && cx <= plotW) {
        p.moveTo(cx, 0)
        p.lineTo(cx, this.timeAxisY)
      }
      if (cy === cy && this.phone) {
        p.stroke()
        p.setStrokeColor(t.accent)
        p.setLineDash(SOLID)
        p.beginPath()
      }
      if (cy === cy) {
        const ccy = crispLine(cy, 1, pr)
        p.moveTo(0, ccy)
        p.lineTo(plotW, ccy)
      }
      p.stroke()
      p.setLineDash(SOLID)
      if (cy === cy && this.phone && cx <= plotW) {
        p.setFillColor(t.accent)
        p.beginPath()
        p.arc(cx, cy, 3.5, 0, Math.PI * 2)
        p.fill()
      }
      // price label
      if (cy === cy && this.phone) {
        const text = pane.main && pane.scale.mode !== 'percent' ? this.linePrice(this.held?.price ?? this.crossPrice()) : this.formatAxis(pane, pane.scale.valueAt(cy))
        const place = { ...this.phonePlace(), bottom: this.timeAxisY }
        paintPrices(p, place, [], { y: cy, text, fill: t.accent, ink: t.background, noteColor: t.text }, this.priceLabelYs, this.tagScale)
      } else if (cy === cy) this.axisTag(p, cy, this.formatAxis(pane, pane.scale.valueAt(cy)), t.labelBackground, t.labelText)
      // time label
      if (cx >= 0 && cx <= plotW && this.series.length > 0) {
        const time = this.timeAt(idx)
        const text = formatCrosshairTime(this.barZone.local(time), this.interval)
        p.setFont(t.fontSize, 500)
        const w = p.measureText(text) + 14
        const left = Math.max(this.insets.left, Math.min(plotW - w, cx - w / 2))
        p.setFillColor(t.labelBackground)
        p.fillRect(Math.round(left), this.timeAxisY + 1, Math.round(w), TIME_AXIS_H - 2)
        p.setFillColor(t.labelText)
        p.fillText(text, left + w / 2, this.timeAxisY + TIME_AXIS_H / 2, 'center', 'middle')
      }
    }

    if (this.measured) this.paintMeasured(p, this.measured)
    if (this.phone) this.paintPhoneLegends(p, at?.idx)
    else this.paintLegends(p, at?.idx)
  }

  // -------------------------------------------------------------------------
  // Painting: the phone look

  private phonePlace(): PhonePlace {
    const { top, bottom } = this.mainPane
    return { left: this.insets.left, plotW: this.plotWidth, axisW: this.axisWidth, width: this.width, top, tagsFrom: this.tagsFrom(), bottom, over: this.over, ground: this.theme.background }
  }

  private lastClose(): number | undefined {
    const n = this.series.length
    return n ? this.series.close[n - 1]! : undefined
  }

  private phoneLines(): PhoneLine[] {
    if (!this.series.length) return []
    const t = this.theme
    const sc = this.mainScale
    const last = this.lastClose()
    const now = (l: { id: string; price: number }) => (this.drag?.kind === 'order' && this.isDragging(l.id) ? this.drag.price : (this.pending.get(l.id) ?? l.price))
    const lines: PhoneLine[] = []
    for (const pos of this.positions) {
      const gain = last === undefined ? 0 : (last - pos.price) * pos.quantity
      const color = pos.stale ? t.text : gain >= 0 ? t.up : t.down
      const text = pos.words?.(last) ?? `${Math.abs(pos.quantity)} at ${this.formatPrice(pos.price)}`
      lines.push({
        id: pos.id, kind: 'position', y: sc.toY(pos.price), text, price: this.formatPrice(pos.price), color, fill: color, ink: t.background, dash: DASHED, active: false, handle: false,
        // its words say the price already
        edge: text,
        ...(pos.note ? { note: pos.note.text, noteColor: pos.note.warn ? t.down : t.text } : null)
      })
    }
    const active = (l: { id: string; draft?: boolean }) => l.id === this.lineId
    for (const a of this.alerts) {
      const price = now(a)
      lines.push({ id: a.id, kind: 'alert', y: sc.toY(price), text: a.label ?? 'Alert', price: this.linePrice(price), color: t.alert, fill: t.alert, ink: t.background, dash: a.reached ? SOLID : DASHED, active: active(a), handle: active(a) && a.draggable !== false })
    }
    for (const o of this.orders) {
      const price = now(o)
      const tone = o.unconfirmed ? 'muted' : (o.tone ?? (o.side === 'buy' ? 'up' : 'down'))
      const color = tone === 'muted' ? t.text : tone === 'up' ? t.up : t.down
      const words = `${o.side === 'buy' ? 'Buy' : 'Sell'} ${o.quantity}`
      lines.push({
        id: o.id, kind: 'order', y: sc.toY(price), text: o.words?.(price) ?? words, price: this.linePrice(price), color, fill: tone === 'up' ? (t.buy ?? t.up) : tone === 'down' ? (t.sell ?? t.down) : t.text, ink: tone === 'muted' ? t.background : '#ffffff',
        dash: DASHED, active: active(o), handle: o.draggable !== false && (active(o) || !!o.draft),
        ...(o.name ? { edge: `${o.name} ${this.linePrice(price)}` } : null)
      })
    }
    // Under the legend is out of view too: its tag stands at the edge below. One in hand stays, and the legend makes way.
    const { top } = this.mainPane
    const foot = this.legendEnd()
    for (const l of lines) if (l.y < foot && !l.active && !this.isDragging(l.id) && (l.edge || l.kind === 'alert')) l.y -= foot - top
    return lines
  }

  /** Tags of lines out of view stand from here down: below the legend, and below the buttons beside it. */
  private tagsFrom(): number {
    return Math.max(this.mainPane.top + PHONE.headroom - 4, this.legendFoot)
  }

  /** From here down no words of the legend are in a line's way. */
  private legendEnd(): number {
    return this.legend === 'always' ? this.tagsFrom() : this.mainPane.top
  }

  private paintPhonePrices(p: Painter): void {
    const t = this.theme
    const n = this.series.length
    const last = this.lastClose()
    let mark
    if (this.showLastPrice && last !== undefined) {
      const remaining = barCloseTime(this.series.time[n - 1]!, this.interval, this.tz) - this.now() / 1000
      const up = n < 2 || last >= this.series.close[n - 2]!
      const y = this.mainScale.toY(last)
      const fill = t.lastPrice ?? (up ? (t.buy ?? t.up) : (t.sell ?? t.down))
      mark = {
        y, text: this.formatPrice(last), fill, ink: t.lastPrice ? t.background : '#ffffff', noteColor: t.text,
        note: this.showCountdown && isIntraday(this.interval) && remaining >= 0 && remaining <= this.step ? formatCountdown(remaining) : undefined
      }
      // on past the axis, beside the controls that float there
      if (this.insets.right && y >= this.mainPane.top && y <= this.mainPane.bottom) this.hLine(p, y, t.lastPrice ?? (up ? t.up : t.down), DOTTED, this.plotWidth + this.axisWidth, this.width)
    }
    this.priceBoxes = paintPrices(p, this.phonePlace(), this.phoneLines(), this.rows ? undefined : mark, this.priceLabelYs, this.tagScale)
  }

  /** What the legend starts with: of a chart alone on the screen its symbol, the price of bar `idx` or a quote, and the interval. */
  private titleItems(idx: number): LegendItem[] {
    const t = this.theme
    const items: LegendItem[] = []
    if (this.titled) {
      const price = this.series.length ? this.series.close[idx] : this.quoted
      items.push({ name: this.symbol, value: price === undefined ? '' : this.formatPrice(price), nameColor: t.textStrong, color: this.trouble ? t.text : t.textStrong, strong: true })
      items.push({ name: this.intervalText, nameColor: t.text, color: t.text })
    }
    if (this.opts.legendTag) items.push({ name: this.opts.legendTag, nameColor: t.accent, color: t.accent, boxed: true })
    if (this.titled && this.trouble) items.push({ name: this.trouble, nameColor: t.textStrong, color: t.textStrong })
    return items
  }

  private paintPhoneLegends(p: Painter, at: number | undefined): void {
    const t = this.theme
    const n = this.series.length
    const pointed = at !== undefined
    const idx = pointed ? Math.max(0, Math.min(n - 1, at)) : n - 1
    const place = this.phonePlace()
    this.legendBoxes = []
    const plain = (name: string, value: string, color = t.textStrong): LegendItem => ({ name, value, nameColor: t.text, color })
    const valuesOf = (ind: IndicatorInstance): LegendItem[] => {
      const first: LegendItem = { id: ind.id, name: ind.label, nameColor: ind.hidden ? t.textFaint : t.text, color: t.text }
      if (ind.hidden) return [first]
      const values = ind.outputs.flatMap((spec, o) => {
        const j = idx - (spec.offset ?? 0)
        const v = ind.out[o] && j >= 0 && j < n ? ind.out[o]![j]! : NaN
        if (spec.legend === false || v !== v) return []
        return [{ value: this.formatIndicator(ind, v), color: spec.style === 'histogram' ? (v >= 0 ? t.up : t.down) : spec.color }]
      })
      const [own, ...more] = values
      return [{ ...first, ...own }, ...(pointed || ind.def.placement === 'pane' ? more : []).map((v) => ({ id: ind.id, name: v.value, nameColor: v.color, color: v.color }))]
    }
    const inHand = this.phoneLines().some((l) => l.y >= place.top && l.y < this.legendEnd())
    if (!inHand && (this.legend === 'always' || pointed)) {
      const items = this.titleItems(idx)
      if (n > 0 && (!this.titled || pointed)) {
        const d = this.display
        const c = d.close[idx]!
        items.push(plain('O', this.formatPrice(d.open[idx]!)), plain('H', this.formatPrice(d.high[idx]!)), plain('L', this.formatPrice(d.low[idx]!)), plain('C', this.formatPrice(c)))
        if (pointed) {
          const prev = idx > 0 ? this.series.close[idx - 1]! : this.series.open[idx]!
          const pct = prev ? (this.series.close[idx]! / prev - 1) * 100 : 0
          items.push({ name: `${pct >= 0 ? '+' : '−'}${Math.abs(pct).toFixed(2)}%`, nameColor: pct >= 0 ? t.up : t.down, color: t.text })
          if (this.showVolume) items.push(plain('Vol', formatVolume(this.series.volume[idx]!)))
        }
      }
      if (this.compare) {
        const al = this.compare.aligned
        const base = al[this.i0]!, v = al[Math.min(idx, al.length - 1)]!
        const move = v === v && base ? (v / base - 1) * 100 : NaN
        items.push({ name: this.compare.symbol, value: move === move ? `${move >= 0 ? '+' : '−'}${Math.abs(move).toFixed(2)}%` : '–', nameColor: this.compare.color, color: this.compare.color })
      }
      const own = !n || (this.titled && !pointed) ? [] : this.mainPane.indicators.flatMap(valuesOf)
      if (own[0] && items.length) own[0] = { ...own[0], line: true }
      const rows = pointed ? 3 : 2
      const foot = place.top + rows * LEGEND_FOOT / 2
      const crossed = this.levels.some((l) => {
        const y = this.mainScale.toY(l.price)
        return y >= place.top && y <= foot
      })
      this.legendBoxes.push(...paintLegend(p, place, [...items, ...own], Math.min(this.plotWidth - 4, this.width - this.legendRoom), rows, crossed || (pointed && (this.creating || this.drawings.length)) ? t.background : undefined))
    }
    const studies = this.panes.length - 1
    for (let k = 1; k <= studies; k++) {
      const pane = this.panes[k]!
      if (!pane.height) continue
      const paged = studies > PHONE.studies && k === this.firstStudy
      this.legendBoxes.push(...paintLegend(p, { ...place, top: pane.top, bottom: pane.bottom }, pane.indicators.flatMap(valuesOf), this.plotWidth - (paged ? 48 : 4), 1, t.background))
      if (!paged) continue
      const text = `${Math.ceil(k / PHONE.studies)} of ${Math.ceil(studies / PHONE.studies)}`
      p.setFont(t.fontSize, 600)
      p.setFillColor(t.accent)
      p.fillText(text, this.plotWidth - 6, pane.top + 9, 'right', 'middle')
      this.legendBoxes.push({ kind: 'page', ids: [], x0: this.plotWidth - 46, x1: this.plotWidth, y0: pane.top, y1: pane.top + 18 })
    }
  }

  /** Undefined where one of them has no bar. */
  private measure({ a, b }: { a: number; b: number }): ChartMeasure | undefined {
    const { close, time, length } = this.series
    if (a < 0 || b >= length) return undefined
    const change = close[b]! - close[a]!
    return { change, percent: close[a] ? (change / Math.abs(close[a]!)) * 100 : 0, seconds: time[b]! - time[a]!, bars: b - a }
  }

  /** Beside the last handle of each drawing that waits. */
  private paintWaiting(p: Painter, active: string | null): void {
    const { bottom } = this.mainPane
    const top = this.legendEnd() + 6
    for (const d of this.drawings) {
      if (!this.waiting.has(d.id) || d.id === active || d.hidden) continue
      const n = handlePositions(d, this.coords, handles)
      const x = Math.min(handles[2 * n - 2]! + 16, this.plotWidth - 8), y = handles[2 * n - 1]! - 14
      if (n && x > this.insets.left && y > top && y < bottom) paintClock(p, x, y, this.theme.text, this.theme.background)
    }
  }

  private paintMeasured(p: Painter, m: { a: number; b: number }): void {
    const t = this.theme
    const is = this.measure(m)
    if (!is) return
    const up = is.change >= 0
    const color = up ? t.up : t.down
    const sign = up ? '+' : '−'
    const at = (i: number) => ({ x: this.timeScale.x(i), y: this.mainScale.toY(this.series.close[i]!) })
    const parts = [
      { text: `${sign}${this.formatPrice(Math.abs(is.change))}`, color },
      { text: `${sign}${Math.abs(is.percent).toFixed(2)}%`, color },
      { text: formatSpan(is.seconds), color: t.textStrong }
    ]
    paintMeasure(p, this.phonePlace(), { a: at(m.a), b: at(m.b), parts, band: up ? t.profitFill : t.lossFill, color, panel: t.labelBackground }, this.tagScale)
  }

  /** Two fingers held still: from here the chart stands, and what lies between their bars is said. */
  private onMeasure(e: Extract<GestureEvent, { type: 'measure' }>): void {
    if (e.phase === 'end') {
      if (!this.measured) return
      this.measured = null
      this.opts.onMeasure?.(null)
      return this.invalidate(LAYER_OVERLAY)
    }
    if (!this.phone || !this.series.length) return
    if (e.phase === 'start') {
      this.kinetic.reset()
      this.drag = null
      this.creating = null
      this.endHold()
    } else if (!this.measured) return
    const bar = (x: number) => Math.max(0, Math.min(this.series.length - 1, Math.round(this.timeScale.indexAt(Math.min(x, this.plotWidth)))))
    const [a, b] = [bar(e.a.x), bar(e.b.x)].sort((x, y) => x - y) as [number, number]
    if (this.measured?.a === a && this.measured.b === b) return
    this.measured = { a, b }
    this.opts.onMeasure?.(this.measure(this.measured)!)
    this.invalidate(LAYER_OVERLAY)
  }

  /** A finger lifted where it came down: the tag, name or line there does what it does. */
  private tapPhone(x: number, y: number): void {
    const slack = this.lineId ? 6 : 10
    const box = boxAt(this.legendBoxes, x, y) ?? boxAt([...this.lineBoxes, ...this.priceBoxes], x, y, slack)
    if (box?.kind === 'page') {
      this.firstStudy += PHONE.studies
      if (this.firstStudy >= this.panes.length) this.firstStudy = 1
      this.invalidate(LAYER_ALL)
      return
    }
    if (box && box.kind !== 'handle') {
      if (box.kind === 'edge') this.showLines(true)
      this.tapped(box.kind, box.ids, x, y)
      return
    }
    if (box) return
    if (y < this.mainPane.top || y > this.mainPane.bottom) return this.selectLine(null)
    // the nearest line, whoever it belongs to
    let near: { kind: 'order' | 'alert'; id: string } | undefined
    let far = 14
    const above = new Set(this.phoneLines().flatMap((l) => (l.y < this.mainPane.top ? [l.id] : [])))
    const lines = [...this.orders.map((l) => ({ kind: 'order' as const, l })), ...this.alerts.map((l) => ({ kind: 'alert' as const, l }))].filter(({ l }) => !above.has(l.id))
    for (const { kind, l } of lines) {
      const d = Math.abs(this.lineY(l) - y)
      if (d <= far) [near, far] = [{ kind, id: l.id }, d]
    }
    const drawing = this.drawingAt(x, y)
    if (drawing && (!near || far > MOUSE_REACH)) {
      this.selectLine(null)
      return this.select(drawing.id)
    }
    if (!near) {
      this.selectLine(null)
      this.select(null)
      return
    }
    const there = lines.filter(({ kind, l }) => kind === near.kind && Math.abs(this.lineY(l) - this.lineY(lines.find((o) => o.l.id === near.id)!.l)) <= SAME_SPOT)
    this.tapped(near.kind, there.map(({ l }) => l.id).reverse(), x, y)
  }

  private tapped(kind: ChartTap['kind'], ids: string[], x: number, y: number): void {
    const again = ids.includes(this.lineId ?? '')
    if ((kind === 'order' || kind === 'alert') && ids.length === 1) {
      this.select(null)
      this.selectLine(ids[0]!)
    }
    this.opts.onTap?.({ kind, ids, x, y, again })
  }

  /** The bar and height the crosshair is at: the pointer's own, else the one shared by another chart while its bar is in view (cy: NaN when its price is not). */
  private pointed(): { idx: number; cy: number; pane: Pane } | null {
    const ch = this.crosshair
    if (ch.visible) return { idx: this.held ? this.indexOf(this.held.time) : Math.round(this.timeScale.indexAt(ch.x)), cy: this.crosshairY(), pane: this.panes[ch.pane] ?? this.mainPane }
    if (!this.shared) return null
    const idx = this.sharedIndex(this.shared)
    const x = this.timeScale.x(idx)
    if (!(x >= 0 && x <= this.plotWidth)) return null
    const pane = this.mainPane
    const y = this.shared.price === undefined ? NaN : pane.scale.toY(this.shared.price)
    return { idx, cy: y >= pane.top && y <= pane.bottom ? y : NaN, pane }
  }

  /**
   * The bar here that holds another chart's: a minute is in its hour, and an hour in its day; a day, week or
   * month starts at its first bar. NaN before the first bar.
   */
  private sharedIndex({ time, daily }: SharedCrosshair): number {
    const s = this.series
    if (!s.length) return NaN
    const dayStart = this.session?.dayStart ?? 0
    const early = dayStart > 0 ? 86400 - dayStart * 60 : 0 // an evening that belongs to the next date
    const dateOf = (t: number) => Math.floor((this.tz.local(t) + early) / 86400) * 86400
    const here = !isIntraday(this.interval)
    if (daily && !here) {
      const local = time - early
      const start = local - this.tz.offset(local - this.tz.offset(local))
      const i = s.lowerBound(start)
      if (i === 0 && dateOf(s.time[0]!) > time) return NaN
      return i < s.length ? i : Math.floor(this.indexOf(start) + 1e-6)
    }
    const i = Math.floor(this.indexOf(here && !daily ? dateOf(time) : time) + 1e-6)
    return i < 0 ? NaN : i
  }

  /** Show the crosshair of another chart of this symbol, at its bar and price, while the pointer is not on this one. */
  setSharedCrosshair(at: SharedCrosshair | null): void {
    const was = this.shared
    if (was?.time === at?.time && was?.price === at?.price && was?.daily === at?.daily) return
    this.shared = at
    if (!this.crosshair.visible) this.invalidate(LAYER_OVERLAY)
  }

  /** Phone look: the price the crosshair is drawn at: one an order can have, or where a point being drawn goes. */
  private crossPrice(): number {
    const { x, y } = this.crosshair
    return this.drag?.kind === 'create' || this.drag?.kind === 'drawing' ? this.drawPoint(x, y).price : this.snapTick(this.mainScale.fromY(y))
  }

  private crosshairY(): number {
    const ch = this.crosshair
    if (this.phone && ch.pane === 0 && this.series.length) return this.mainScale.toY(this.held?.price ?? this.crossPrice())
    if (ch.pane !== 0 || this.magnet === 'off' || this.series.length === 0) return ch.y
    const idx = Math.round(this.timeScale.indexAt(ch.x))
    if (idx < 0 || idx >= this.series.length) return ch.y
    const d = this.display
    const sc = this.mainScale
    let best = ch.y, bestD = Infinity
    for (let k = 0; k < 4; k++) {
      const v = k === 0 ? d.open[idx]! : k === 1 ? d.high[idx]! : k === 2 ? d.low[idx]! : d.close[idx]!
      const y = sc.toY(v)
      const dist = Math.abs(y - ch.y)
      if (dist < bestD) {
        bestD = dist
        best = y
      }
    }
    return this.magnet === 'strong' || bestD < 14 ? best : ch.y
  }

  private legendSeg(p: Painter, x: number, y: number, text: string, color: string): number {
    p.setFillColor(color)
    p.fillText(text, x, y, 'left', 'middle')
    return x + p.measureText(text)
  }

  /** The bar's prices (and the compared symbol's change) over the main pane; returns the last row's y. */
  private paintBarLegend(p: Painter, idx: number, pointed: boolean): number {
    const t = this.theme
    const n = this.series.length
    let y = this.mainPane.top + LEGEND_TOP + 6
    const left = this.insets.left + 8
    let x = left
    p.setFont(t.fontSize + 1, 600)
    if (this.symbol) x = this.legendSeg(p, x, y, this.symbol, t.textStrong) + 6
    p.setFont(t.fontSize, 500)
    // A narrow chart wraps its legend: a number never runs over the axis or is cut.
    const part = (key: string, value: string, color: string, gap: number) => {
      const w = p.measureText(key) + p.measureText(value)
      if (left + w > this.plotWidth) return
      if (x > left && x + w > this.plotWidth) {
        x = left
        y += LEGEND_ROW
      }
      if (key) x = this.legendSeg(p, x, y, key, t.text)
      x = this.legendSeg(p, x, y, value, color) + gap
    }
    part('', this.intervalText, t.text, 12)
    if (n > 0 && idx >= 0) {
      const d = this.display
      const o = d.open[idx]!, h = d.high[idx]!, l = d.low[idx]!, c = d.close[idx]!
      const prev = idx > 0 ? this.series.close[idx - 1]! : this.series.open[idx]!
      const col = c >= o ? t.up : t.down
      // The narrowest ones keep the bars in view: the whole bar only under the crosshair.
      const all = this.plotWidth >= NARROW_PLOT || pointed
      for (let k = all ? 0 : 3; k < 4; k++) part(OHLC_KEYS[k]!, this.formatPrice(k === 0 ? o : k === 1 ? h : k === 2 ? l : c), col, 8)
      const rc = this.series.close[idx]!
      const ch = rc - prev
      part('', `${ch >= 0 ? '+' : '−'}${this.formatPrice(Math.abs(ch))} (${ch >= 0 ? '+' : '−'}${prev ? Math.abs((ch / prev) * 100).toFixed(2) : '0.00'}%)`, ch >= 0 ? t.up : t.down, 12)
      if (this.showVolume && all) part('Vol ', formatVolume(this.series.volume[idx]!), t.textStrong, 0)
    }
    if (this.compare) {
      y += LEGEND_ROW
      const al = this.compare.aligned
      const base = al[this.i0]!
      const v = al[Math.min(idx, al.length - 1)]!
      let cx = left
      cx = this.legendSeg(p, cx, y, this.compare.symbol + '  ', this.compare.color)
      if (v === v && base === base && base) this.legendSeg(p, cx, y, `${v >= base ? '+' : '−'}${Math.abs((v / base - 1) * 100).toFixed(2)}%`, this.compare.color)
    }
    return y
  }

  /** `at`: the bar the crosshair is at. */
  private paintLegends(p: Painter, at: number | undefined): void {
    const t = this.theme
    const n = this.series.length
    const pointed = at !== undefined
    const idx = pointed ? Math.max(0, Math.min(n - 1, at)) : n - 1
    const main = this.legend === 'always' || pointed
    let y = main ? this.paintBarLegend(p, idx, pointed) : 0
    this.legendRows = []
    for (const pane of this.panes) {
      if (pane.main && !main) continue
      if (!pane.main) y = pane.top + LEGEND_TOP + 6
      for (const ind of pane.indicators) {
        if (pane.main) y += LEGEND_ROW
        if (this.insets.bottom && y + LEGEND_ROW / 2 > this.timeAxisY) break
        let lx = this.insets.left + 8
        p.setFont(t.fontSize, 500)
        lx = this.legendSeg(p, lx, y, ind.label, ind.hidden ? t.textFaint : t.text) + 8
        const row = { id: ind.id, x1: lx, y }
        if (pane.main) this.legendRows.push(row)
        if (ind.hidden) continue
        for (let o = 0; o < ind.outputs.length; o++) {
          const spec = ind.outputs[o]!
          if (spec.legend === false) continue
          const j = idx - (spec.offset ?? 0)
          const v = ind.out[o] && j >= 0 && j < n ? ind.out[o]![j]! : NaN
          if (v !== v && ind.outputs.length > 1) continue
          const color = spec.style === 'histogram' ? (v >= 0 ? t.up : t.down) : spec.color
          const text = this.formatIndicator(ind, v)
          if (lx + p.measureText(text) > this.plotWidth - 4) break
          row.x1 = lx = this.legendSeg(p, lx, y, text, color) + 8
        }
        if (!pane.main) y += LEGEND_ROW
      }
    }
  }

  // -------------------------------------------------------------------------
  // Hit testing

  private paneAt(y: number): number {
    for (let k = 0; k < this.panes.length; k++) {
      const p = this.panes[k]!
      if (p.height && y >= p.top - 1 && y < p.bottom + 1) return k
    }
    return -1
  }

  hitTest(x: number, y: number): HitTarget {
    if (this.dirty & (LAYER_BACKGROUND | LAYER_MAIN)) this.sync()
    const plotW = this.plotWidth
    const { top, right, bottom, left } = this.insets
    if ((top && y < top) || (bottom && y > this.height - bottom) || (left && x < left) || (right && x > this.width - right)) return { kind: 'none' }
    if (y >= this.timeAxisY) return x < plotW ? { kind: 'time-axis' } : { kind: 'none' }
    if (!this.phone) for (let k = 1; k < this.panes.length; k++) if (Math.abs(y - (this.panes[k]!.top - 1)) <= 3) return { kind: 'separator', index: k }
    const pane = this.paneAt(y)
    if (pane < 0) return { kind: 'none' }
    if (x >= plotW) return { kind: 'price-axis', pane }
    if (pane === 0 && this.phone) {
      const line = this.lineInHand(x, y)
      if (line) return line.alert ? { kind: 'alert', id: line.id } : { kind: 'order', id: line.id, ids: [line.id] }
      const drawing = this.drawingAt(x, y)
      return drawing ? { kind: 'drawing', ...drawing } : { kind: 'pane', pane }
    }
    if (pane === 0) {
      const crosses = this.cancelsAt(x, y)
      if (crosses.length) return { kind: 'order-cancel', id: crosses[0]!, ids: crosses }
      const label = this.labelAt(x, y)
      if (label) return label.length ? { kind: 'order', id: label[0]!, ids: label } : { kind: 'pane', pane }
      const orders = this.ordersNear(y, MOUSE_REACH)
      if (orders.length) return { kind: 'order', id: orders[0]!, ids: orders }
      for (let k = this.alerts.length - 1; k >= 0; k--) {
        const a = this.alerts[k]!
        if (a.draggable === false) continue
        if (Math.abs(this.lineY(a) - y) <= MOUSE_REACH) return { kind: 'alert', id: a.id }
      }
      const drawing = this.drawingAt(x, y)
      if (drawing) return { kind: 'drawing', ...drawing }
    }
    return { kind: 'pane', pane }
  }

  /** The drawing at (x, y), the selected one first, and which of its handles. */
  private drawingAt(x: number, y: number): { id: string; handle: number } | undefined {
    const sel = this.selectedId ? this.drawings.find((d) => d.id === this.selectedId) : undefined
    if (sel) {
      const h = this.phone ? hitTestDrawing(sel, this.coords, x, y, true, PHONE.line, PHONE.grip) : hitTestDrawing(sel, this.coords, x, y, true)
      if (h !== HIT_NONE) return { id: sel.id, handle: h }
    }
    for (let k = this.drawings.length - 1; k >= 0; k--) {
      const d = this.drawings[k]!
      const h = hitTestDrawing(d, this.coords, x, y, d.id === this.selectedId, this.phone ? PHONE.line : undefined)
      if (h !== HIT_NONE) return { id: d.id, handle: h }
    }
    return undefined
  }

  /** Phone look: the line a finger at (x, y) can drag: the one in hand, or one of an order being written. */
  private lineInHand(x: number, y: number): { id: string; at: string[]; alert: boolean; price: number; grab: number } | null {
    const { top, bottom } = this.mainPane
    const near = (l: OrderLine | AlertLine, reach: number) => {
      const at = this.lineY(l)
      return l.draggable !== false && at >= top && at <= bottom && Math.abs(at - y) <= reach
    }
    const order = this.orders.find((o) => o.id === this.lineId && near(o, TOUCH_REACH)) ?? this.orders.filter((o) => o.draft && near(o, TOUCH_REACH)).sort((a, b) => Math.abs(this.lineY(a) - y) - Math.abs(this.lineY(b) - y))[0]
    const line = order ?? this.alerts.find((a) => a.id === this.lineId && near(a, TOUCH_REACH))
    if (!line || x > this.plotWidth) return null
    return { id: line.id, at: order ? [line.id] : [], alert: !order, price: this.pending.get(line.id) ?? line.price, grab: y - this.lineY(line) }
  }

  /**
   * Every order whose line, label or × is at (x, y), topmost first and each once, also those that can't be moved or
   * cancelled: what a menu opened there is about. `hitTest` names only what a press there would take.
   */
  ordersAt(x: number, y: number): string[] {
    if (this.dirty & (LAYER_BACKGROUND | LAYER_MAIN)) this.sync()
    const { top, bottom } = this.mainPane
    if (x >= this.plotWidth || y < top || y > bottom) return []
    let ids = this.orderBoxAt(x, y, true) ?? this.orderBoxAt(x, y, false)
    if (!ids) {
      const lines = this.orders.map((o) => ({ id: o.id, y: this.lineY(o) })).filter((l) => l.y >= top && l.y <= bottom)
      const near = lines.reduce((best, l) => (Math.abs(l.y - y) < Math.abs(best - y) ? l.y : best), Infinity)
      if (Math.abs(near - y) > MOUSE_REACH) return []
      ids = lines.filter((l) => Math.abs(l.y - near) <= SAME_SPOT).map((l) => l.id).reverse()
    }
    return [...new Set(ids.flatMap((id) => this.orders.find((o) => o.id === id) ?? []).map((o) => o.order ?? o.id))]
  }

  /** The indicator at (x, y): its row in the legend, its line over the bars, or the pane it has to itself. */
  indicatorAt(x: number, y: number): string | undefined {
    if (this.dirty & (LAYER_BACKGROUND | LAYER_MAIN)) this.sync()
    if (x >= this.plotWidth || y >= this.timeAxisY) return undefined
    const pane = this.panes[this.paneAt(y)]
    if (!pane) return undefined
    if (!pane.main) return pane.indicators[0]?.id
    const row = this.legendRows.find((r) => x >= this.insets.left + 4 && x <= r.x1 && Math.abs(y - r.y) <= LEGEND_ROW / 2)
    if (row) return row.id
    const at = this.timeScale.indexAt(x)
    const i = Math.floor(at)
    // the last one painted is on top
    for (const ind of [...pane.indicators].reverse()) {
      if (ind.hidden) continue
      for (let o = 0; o < ind.outputs.length; o++) {
        const vals = ind.out[o]
        const j = i - (ind.outputs[o]!.offset ?? 0)
        if (!vals || j < 0 || j >= this.series.length) continue
        const a = this.mainScale.toY(vals[j]!)
        const b = j + 1 < this.series.length ? this.mainScale.toY(vals[j + 1]!) : a
        if (Math.abs(a + (b - a) * (at - i) - y) <= MOUSE_REACH) return ind.id
      }
    }
    return undefined
  }

  private lineY(l: OrderLine | AlertLine): number {
    return this.mainScale.toY(this.pending.get(l.id) ?? l.price)
  }

  private orderBoxAt(x: number, y: number, cancel: boolean): string[] | undefined {
    return this.orderBoxes.find((b) => b.cancel === cancel && x >= b.x0 && x <= b.x1 && Math.abs(y - b.y) <= ORDER_LABEL_H / 2)?.ids
  }

  /** The orders whose × is painted at (x, y), topmost first. */
  private cancelsAt(x: number, y: number): string[] {
    return this.orderBoxAt(x, y, true)?.filter((id) => this.orders.some((o) => o.id === id)) ?? []
  }

  /**
   * What the label painted at (x, y) can move, also with another line under it: its own order, or every one it counts,
   * topmost first. A label that counts orders of which only one can move takes none: it doesn't say which.
   */
  private labelAt(x: number, y: number): string[] | undefined {
    const at = this.orderBoxAt(x, y, false)
    const ids = at?.filter((id) => this.orders.some((o) => o.id === id && o.draggable !== false))
    return ids?.length === 1 && at!.length > 1 ? [] : ids
  }

  /**
   * The draggable order line nearest to `y`, with every other one drawn at the same spot, topmost first. None when
   * the one on top there may not be moved: what shows is what is taken.
   */
  private ordersNear(y: number, reach: number): string[] {
    const { top, bottom } = this.mainPane
    let near = NaN
    for (const o of this.orders) {
      const at = this.lineY(o)
      if (o.draggable === false || at < top || at > bottom || Math.abs(at - y) > reach) continue
      if (!(Math.abs(near - y) < Math.abs(at - y))) near = at
    }
    const there = this.orders.filter((o) => Math.abs(this.lineY(o) - near) <= SAME_SPOT).reverse()
    return there[0]?.draggable === false ? [] : there.filter((o) => o.draggable !== false).map((o) => o.id)
  }

  /** The draggable order or alert line a finger at (x, y) is on or next to: the one whose label it is on, else the nearest. */
  private lineNear(x: number, y: number): { id: string; at: string[]; alert: boolean; price: number; grab: number } | null {
    if (this.phone) return this.lineInHand(x, y)
    const label = this.labelAt(x, y)
    if (label) {
      const top = this.orders.find((o) => o.id === label[0])
      return top ? { id: top.id, at: label, alert: false, price: this.pending.get(top.id) ?? top.price, grab: y - this.lineY(top) } : null
    }
    const at = this.ordersNear(y, TOUCH_REACH)
    let line: OrderLine | AlertLine | undefined = this.orders.find((o) => o.id === at[0])
    let grab = line ? y - this.lineY(line) : NaN
    for (const a of this.alerts) {
      const ay = this.lineY(a)
      if (a.draggable === false || ay < this.mainPane.top || ay > this.mainPane.bottom || Math.abs(y - ay) > TOUCH_REACH) continue
      if (Math.abs(grab) <= Math.abs(y - ay)) continue
      line = a
      grab = y - ay
    }
    if (!line) return null
    const alert = line.id !== at[0]
    return { id: line.id, at: alert ? [] : at, alert, price: this.pending.get(line.id) ?? line.price, grab }
  }

  // -------------------------------------------------------------------------
  // Input

  /** Snapped data point under (x, y) for drawing tools. */
  pointAt(x: number, y: number, magnet = this.magnet): DrawingPoint {
    const idx = Math.round(this.timeScale.indexAt(x))
    const time = this.timeAt(idx)
    let price = this.mainScale.fromY(y)
    if (magnet !== 'off' && idx >= 0 && idx < this.series.length) {
      const d = this.display
      let bestD = Infinity
      let best = price
      for (const v of [d.open[idx]!, d.high[idx]!, d.low[idx]!, d.close[idx]!]) {
        const dist = Math.abs(this.mainScale.toY(v) - y)
        if (dist < bestD) {
          bestD = dist
          best = v
        }
      }
      if (magnet === 'strong' || bestD <= 14) price = best
    }
    return { time, price }
  }

  /** Where a point being drawn goes. A finger covers what it aims at: near a bar's high or low it takes that. */
  private drawPoint(x: number, y: number): DrawingPoint {
    return this.phone ? this.catchAt(x, y).point : this.pointAt(x, y)
  }

  private catchAt(x: number, y: number): { point: DrawingPoint; at: string | null } {
    const point = this.pointAt(x, y, 'off')
    const i = Math.round(this.timeScale.indexAt(x))
    if (i >= 0 && i < this.series.length) {
      const d = this.display
      const off = (v: number) => Math.abs(this.mainScale.toY(v) - y)
      const [high, low] = [d.high[i]!, d.low[i]!]
      const price = off(high) <= off(low) ? high : low
      if (off(price) <= PHONE.snap) return { point: { ...point, price }, at: `${i} ${price}` }
    }
    return { point: { ...point, price: this.snapTick(point.price) }, at: null }
  }

  private tellCatch(x: number, y: number): void {
    if (!this.phone) return
    const { at } = this.catchAt(x, y)
    if (at && at !== this.caught) this.opts.onSnap?.()
    this.caught = at
  }

  /** Phone look: the crosshair a hold left goes. */
  endHold(): void {
    this.touchCrosshair = false
    this.setCrosshair(0, 0, false)
  }

  private snapTick(price: number): number {
    if (this.priceSnap) return this.priceSnap(price)
    const t = this.tickSize
    return t > 0 ? Math.round(price / t) * t : price
  }

  private setCrosshair(x: number, y: number, visible: boolean): void {
    const ch = this.crosshair
    if (this.held) {
      this.held = null
      this.opts.onHold?.(null)
    }
    if (!visible && !ch.visible) return
    ch.visible = visible
    ch.x = x
    ch.y = y
    const pane = this.paneAt(y)
    ch.pane = pane < 0 ? 0 : pane
    this.invalidate(LAYER_OVERLAY)
    this.told.time = NaN
    if (!visible) this.opts.onCrosshairMove?.(null)
    // a stale view (just scrolled) is told by the next frame, where bars and prices are in place again
    else if (!(this.dirty & (LAYER_BACKGROUND | LAYER_MAIN))) this.tellCrosshair()
  }

  /** Tell the host what the crosshair is at, if that changed: the pointer moved, or the chart under it did. */
  private tellCrosshair(): void {
    const { visible, x, y, pane } = this.crosshair
    if (!visible || !this.opts.onCrosshairMove) return
    const index = Math.round(this.timeScale.indexAt(x))
    const time = this.timeAt(index)
    const scale = (this.panes[pane] ?? this.mainPane).scale
    const price = scale.fromY(y)
    if (time === this.told.time && price === this.told.price) return
    this.told.time = time
    this.told.price = price
    this.opts.onCrosshairMove({ x, y, index, time, price, line: scale.fromY(this.crosshairY()), pane, daily: !isIntraday(this.interval) } satisfies CrosshairInfo)
  }

  /**
   * Keys of a selected chart: arrows scroll and zoom, End goes to the latest bar, Delete/Backspace removes the
   * selected drawing, Escape cancels the tool. Returns true if handled.
   */
  handleKey(key: string): boolean {
    switch (key) {
      case 'ArrowLeft':
      case 'ArrowRight':
        this.keyScroll(key === 'ArrowLeft' ? -1 : 1)
        return true
      case 'ArrowUp':
      case 'ArrowDown':
        this.keyZoom(key === 'ArrowUp' ? KEY_ZOOM : 1 / KEY_ZOOM)
        return true
      case 'End':
        this.scrollToLatest()
        return true
    }
    if ((key === 'Delete' || key === 'Backspace') && this.selectedId) {
      const d = this.drawings.find((x) => x.id === this.selectedId)
      if (d && !d.locked) {
        this.removeDrawing(d.id)
        return true
      }
    }
    if (key === 'Escape') {
      if (this.creating || this.tool) {
        this.creating = null
        this.setDrawingTool(null)
        return true
      }
      if (this.selectedId) {
        this.select(null)
        return true
      }
    }
    return false
  }

  handleGesture(e: GestureEvent): void {
    // Hit testing and coordinates need the current layout, even if no frame ran since the
    // last data change (a host that paints lazily, or a window the OS is not painting).
    if (this.dirty & (LAYER_BACKGROUND | LAYER_MAIN)) this.sync()
    // a phone's chart without bars of its own has no scale either: no price is read off it, and nothing moves on it.
    // One that follows a table has the table's.
    if (this.front || (this.phone && !this.series.length && !this.rows && e.type !== 'measure')) {
      this.drag = null
      return this.endHold()
    }
    // the two fingers on it are no pinch, drag or press
    if (this.measured && e.type !== 'measure') return
    switch (e.type) {
      case 'measure':
        return this.onMeasure(e)
      case 'pointer-down':
        return this.onDown(e.x, e.y, e.pointer, e.time, e.button ?? 0)
      case 'pointer-move':
        return this.onMove(e.x, e.y, e.pointer, e.time)
      case 'pointer-up':
        return this.onUp(e.x, e.y, e.pointer, e.time)
      case 'pointer-leave':
        this.endDrawingDrag()
        this.drag = null
        if (!this.touchCrosshair) this.setCrosshair(0, 0, false)
        if (this.hoverId) {
          this.hoverId = null
          this.invalidate(LAYER_MAIN)
        }
        return
      case 'wheel':
        return this.onWheel(e.x, e.y, e.deltaX, e.deltaY, !!e.pinch, !!e.shift)
      case 'pinch':
        return this.onPinch(e.phase, e.scale, e.focalX)
      case 'long-press':
        // with a tool in hand it aims: the point is placed as the finger lifts
        if (this.phone && this.tool) {
          if (!this.drag) this.onDown(e.x, e.y, 'touch', 0, 0)
          return
        }
        // a finger resting on the line in hand is about to drag it
        if (this.phone && this.lineInHand(e.x, e.y)) return
        // touch: long-press shows a crosshair that then follows the finger; a tap hides it
        if (!this.drag || this.drag.kind === 'line-touch' || (this.drag.kind === 'pan' && !this.drag.moved)) {
          this.drag = { kind: 'touch-crosshair', moved: true }
          this.touchCrosshair = true
          this.setCrosshair(e.x, e.y, true)
        }
        return
      case 'double-tap':
        return this.onDoubleTap(e.x, e.y)
    }
  }

  private onDown(x: number, y: number, pointer: string, time: number, button: number): void {
    this.kinetic.reset()
    if (button !== 0) return
    // the finger whose long press shows the crosshair has started to move: it keeps the crosshair
    if (pointer === 'touch' && (this.drag?.kind === 'touch-crosshair' || (this.phone && this.drag?.kind === 'create'))) return
    if (this.tool && y < this.timeAxisY && x < this.plotWidth && this.paneAt(y) === 0) {
      const place = this.phone && (!!this.creating || POINT_COUNT[this.tool] === 1 || this.tool === 'long' || this.tool === 'short')
      this.drag = { kind: 'create', downX: x, downY: y, moved: false, place }
      if (place) this.createMove(x, y)
      else this.createDown(x, y)
      if (this.phone) this.setCrosshair(x, y, true)
      return
    }
    let hit = this.hitTest(x, y)
    if (pointer === 'touch' && (hit.kind === 'order' || hit.kind === 'alert' || (hit.kind === 'pane' && hit.pane === 0))) {
      const line = this.lineNear(x, y)
      if (line) {
        this.startPan(x, y, 0, pointer, time)
        this.drag = { kind: 'line-touch', ...line, downX: x, downY: y, other: this.drag }
        return
      }
      hit = { kind: 'pane', pane: 0 }
    }
    switch (hit.kind) {
      case 'order-cancel':
        this.drag = { kind: 'order-cancel', ids: hit.ids }
        return
      case 'order':
      case 'alert': {
        const line = hit.kind === 'order' ? this.orders.find((o) => o.id === hit.id) : this.alerts.find((a) => a.id === hit.id)
        if (!line) return
        this.drag = { kind: 'order', id: hit.id, at: hit.kind === 'order' ? hit.ids : [], alert: hit.kind === 'alert', price: this.pending.get(hit.id) ?? line.price, moved: false, startY: y, grab: 0 }
        this.cursor = 'ns-resize'
        return
      }
      case 'drawing': {
        const d = this.drawings.find((x) => x.id === hit.id)!
        // a finger moves the chart, also across a drawing: a tap comes first
        if (this.phone && this.selectedId !== d.id) return this.startPan(x, y, 0, pointer, time)
        this.select(d.id)
        if (d.locked) return
        this.drag = {
          kind: 'drawing',
          id: d.id,
          handle: hit.handle === HIT_BODY ? -1 : hit.handle,
          startIndex: Math.round(this.timeScale.indexAt(x)),
          startPrice: this.mainScale.fromY(y),
          orig: d.points.map((p) => ({ ...p })),
          moved: false
        }
        this.cursor = 'move'
        return
      }
      case 'separator':
        this.drag = { kind: 'separator', index: hit.index, lastY: y }
        return
      case 'price-axis':
        this.drag = { kind: 'price-axis', pane: hit.pane, lastY: y, moved: false }
        return
      case 'time-axis':
        this.drag = { kind: 'time-axis', lastX: x }
        return
      case 'pane':
        this.startPan(x, y, hit.pane, pointer, time)
        return
      default:
        return
    }
  }

  private startPan(x: number, y: number, pane: number, pointer: string, time: number): void {
    if (this.selectedId && !this.phone) this.select(null)
    if (this.touchCrosshair && pointer === 'touch') {
      this.drag = { kind: 'touch-crosshair', moved: false }
      return
    }
    this.drag = { kind: 'pan', lastX: x, lastY: y, pane, moved: false, pointer }
    this.kinetic.sample(x, time)
  }

  private onMove(x: number, y: number, pointer: string, time: number): void {
    const d = this.drag
    if (!d) {
      if (pointer === 'mouse' || pointer === 'pen') this.hover(x, y)
      return
    }
    switch (d.kind) {
      case 'line-touch': {
        const dx = Math.abs(x - d.downX), dy = Math.abs(y - d.downY)
        if (dx + dy < 3) return
        this.drag = dy > dx ? { kind: 'order', id: d.id, at: d.at, alert: d.alert, price: d.price, moved: true, startY: d.downY, grab: d.grab } : d.other
        this.onMove(x, y, pointer, time)
        return
      }
      case 'pan': {
        const dx = x - d.lastX, dy = y - d.lastY
        if (!d.moved && Math.abs(dx) + Math.abs(dy) < 3) return
        if (!d.moved && this.rows && Math.abs(dy) > Math.abs(dx)) {
          d.rows = true
          this.kinetic.reset()
        }
        d.moved = true
        this.cursor = 'grabbing'
        if (this.touchCrosshair) {
          this.touchCrosshair = false
          this.setCrosshair(0, 0, false)
        }
        if (d.rows) {
          d.lastY = y
          this.kinetic.sample(y, time)
          this.opts.onRowsDrag?.(dy)
          return
        }
        this.timeScale.scrollBy(dx)
        const sc = this.rows ? undefined : this.panes[d.pane]?.scale
        if (sc && !sc.autoScale) sc.pan(dy)
        d.lastX = x
        d.lastY = y
        this.kinetic.sample(x, time)
        if (pointer === 'mouse') this.setCrosshair(x, y, true)
        this.invalidate(LAYER_ALL)
        return
      }
      case 'touch-crosshair':
        d.moved = true
        this.setCrosshair(x, y, true)
        return
      case 'price-axis': {
        const pane = this.panes[d.pane]
        if (!pane || pane.scale.fixed) return
        if (this.phone && !d.moved && Math.abs(y - d.lastY) < 3) return
        d.moved = true
        // As TradingView does: up stretches the prices and down squeezes them, about the middle, and
        // the same distance does more near the bottom. Each step's ratio multiplies out to the whole drag's.
        const reach = (at: number) => Math.max(0, pane.top + pane.height - at) + pane.height * 0.2
        pane.scale.zoom(reach(y) / reach(d.lastY), pane.top + pane.height / 2)
        d.lastY = y
        this.invalidate(LAYER_ALL)
        this.emitState()
        return
      }
      case 'time-axis':
        this.timeScale.zoomAt(this.plotWidth, Math.exp((d.lastX - x) * -0.006))
        d.lastX = x
        this.invalidate(LAYER_ALL)
        return
      case 'separator': {
        const a = this.panes[d.index - 1]!, b = this.panes[d.index]!
        const dy = y - d.lastY
        const total = a.height + b.height
        const ha = Math.max(MIN_PANE_H, Math.min(total - MIN_PANE_H, a.height + dy))
        const sum = a.stretch + b.stretch
        a.stretch = (sum * ha) / total
        b.stretch = sum - a.stretch
        d.lastY = y
        this.invalidate(LAYER_ALL)
        return
      }
      case 'order': {
        if (!d.moved && Math.abs(y - d.startY) < 2) return
        d.moved = true
        d.price = this.snapTick(this.mainScale.fromY(y - d.grab))
        if (d.alert) this.opts.onAlertDragPreview?.(d.id, d.price)
        else this.opts.onOrderDragPreview?.(d.id, d.price)
        this.invalidate(LAYER_MAIN | LAYER_OVERLAY)
        return
      }
      case 'drawing': {
        const dr = this.drawings.find((x) => x.id === d.id)
        if (!dr) return
        if (!d.moved) this.invalidate(LAYER_MAIN)
        d.moved = true
        if (d.handle >= 0) {
          this.tellCatch(x, y)
          applyHandle(dr, d.handle, this.drawPoint(x, y))
        } else {
          const di = Math.round(this.timeScale.indexAt(x)) - d.startIndex
          const dp = this.mainScale.fromY(y) - d.startPrice
          for (let k = 0; k < dr.points.length; k++) {
            const o = d.orig[k]!
            dr.points[k]!.time = this.timeAt(this.indexOf(o.time) + di)
            dr.points[k]!.price = o.price + dp
          }
        }
        this.setCrosshair(x, y, pointer === 'mouse' || (this.phone && d.handle >= 0))
        this.invalidate(LAYER_OVERLAY)
        return
      }
      case 'create':
        if (Math.abs(x - d.downX) + Math.abs(y - d.downY) > 4) d.moved = true
        this.createMove(x, y)
        this.setCrosshair(x, y, true)
        return
    }
  }

  private onUp(x: number, y: number, pointer: string, time: number): void {
    const d = this.drag?.kind === 'line-touch' ? this.drag.other : this.drag
    this.drag = null
    if (!d) {
      if (this.creating && pointer !== 'mouse') this.createMove(x, y)
      return
    }
    switch (d.kind) {
      case 'pan':
        this.cursor = 'crosshair'
        if (d.rows) {
          const velocity = this.kinetic.release(time) ? this.kinetic.velocity * 1000 : 0
          this.kinetic.reset()
          this.opts.onRowsDragEnd?.(velocity)
          return
        }
        if (d.moved && (pointer === 'touch' || this.opts.kineticMouse !== false)) {
          if (this.kinetic.release(time)) this.invalidate(LAYER_ALL)
        }
        if (!d.moved && pointer === 'touch' && this.touchCrosshair) {
          this.touchCrosshair = false
          this.setCrosshair(0, 0, false)
        } else if (!d.moved && this.phone) this.tapPhone(x, y)
        return
      case 'touch-crosshair':
        if (!d.moved) {
          this.touchCrosshair = false
          this.setCrosshair(0, 0, false)
        } else if (this.phone && this.crosshair.pane === 0 && this.series.length) {
          const hold = { price: this.crossPrice(), time: this.timeAt(Math.round(this.timeScale.indexAt(this.crosshair.x))) }
          this.held = hold
          this.opts.onHold?.({ x: this.crosshair.x, y: this.crosshair.y, ...hold })
        }
        return
      case 'order':
        this.cursor = 'crosshair'
        if (d.moved) {
          // with several orders there nobody knows yet which one moves: the line goes back to where it is
          if (d.at.length < 2) this.pending.set(d.id, d.price)
          if (d.alert) this.opts.onAlertDrag?.(d.id, d.price)
          else this.opts.onOrderDrag?.(d.id, d.price, d.at)
          // the range stood still under the finger: from here it moves to what fits
          if (this.phone && this.motion && this.mainScale.autoScale) this.refit = { min: this.mainScale.min, max: this.mainScale.max }
          this.invalidate(LAYER_MAIN | LAYER_OVERLAY)
        }
        return
      case 'order-cancel': {
        const hit = this.hitTest(x, y)
        if (hit.kind === 'order-cancel' && hit.ids.join() === d.ids.join()) this.opts.onOrderCancel?.(d.ids)
        return
      }
      case 'drawing':
        this.cursor = 'crosshair'
        this.endDrawingDrag(d)
        if (this.phone) this.setCrosshair(0, 0, false)
        return
      case 'create':
        if (d.place) this.createDown(x, y)
        else this.createUp(x, y, d.moved)
        if (this.phone) this.setCrosshair(0, 0, false)
        return
      case 'price-axis':
        // a line's price, or the tag of one out of view, stands over the axis
        if (!d.moved && this.phone) return this.tapPhone(x, y)
        this.emitState()
        return
      case 'time-axis':
      case 'separator':
        this.emitState()
        return
    }
  }

  /** A drawing stays where it was dragged. */
  private endDrawingDrag(d = this.drag): void {
    if (d?.kind !== 'drawing' || !d.moved) return
    const at = this.drawings.findIndex((x) => x.id === d.id)
    const now = this.drawings[at]
    if (now) this.record([{ id: d.id, at, before: { ...structuredClone(now), points: d.orig }, after: structuredClone(now) }])
    this.invalidate(LAYER_MAIN | LAYER_OVERLAY)
    this.emitDrawings()
  }

  private hover(x: number, y: number): void {
    const inPlot = x < this.plotWidth && (!this.insets.top || y >= this.insets.top) && y < this.timeAxisY
    this.setCrosshair(x, y, inPlot)
    if (this.tool) {
      this.cursor = 'crosshair'
      if (this.creating) this.createMove(x, y)
      return
    }
    const hit = this.hitTest(x, y)
    const hid = hit.kind === 'drawing' ? hit.id : null
    if (hid !== this.hoverId) {
      this.hoverId = hid
      this.invalidate(LAYER_MAIN)
    }
    this.cursor =
      hit.kind === 'drawing'
        ? 'pointer'
        : hit.kind === 'order' || hit.kind === 'alert'
          ? 'ns-resize'
          : hit.kind === 'order-cancel'
            ? 'pointer'
            : hit.kind === 'separator'
              ? 'row-resize'
              : hit.kind === 'price-axis'
                ? 'ns-resize'
                : hit.kind === 'time-axis'
                  ? 'ew-resize'
                  : 'crosshair'
  }

  private onWheel(x: number, y: number, dx: number, dy: number, pinch: boolean, shift: boolean): void {
    this.kinetic.reset()
    if (x >= this.plotWidth) {
      const pane = this.panes[this.paneAt(y)]
      if (pane && !pane.scale.fixed) {
        pane.scale.zoom(Math.exp(-dy * 0.002), y)
        this.invalidate(LAYER_ALL)
      }
      return
    }
    if (pinch) this.timeScale.zoomAt(x, Math.exp(-dy * 0.012))
    else if (shift && dx === 0) this.timeScale.scrollBy(-dy)
    else if (Math.abs(dx) > Math.abs(dy)) this.timeScale.scrollBy(-dx)
    else this.timeScale.zoomAt(x, Math.exp(-dy * 0.0025))
    this.setCrosshair(x, y, this.crosshair.visible)
    this.invalidate(LAYER_ALL)
  }

  private onPinch(phase: 'start' | 'change' | 'end', scale: number, focalX: number): void {
    if (phase === 'start') {
      this.kinetic.reset()
      this.pinchPrev = 1
      this.pinchFocalX = focalX
      if (this.phone) this.endHold()
      if (this.drag?.kind === 'pan' || this.drag?.kind === 'line-touch' || this.drag?.kind === 'order-cancel') this.drag = null
      return
    }
    if (phase === 'change') {
      this.timeScale.scrollBy(focalX - this.pinchFocalX)
      this.timeScale.zoomAt(focalX, scale / this.pinchPrev)
      this.pinchPrev = scale
      this.pinchFocalX = focalX
      this.invalidate(LAYER_ALL)
      return
    }
    this.emitState()
  }

  private onDoubleTap(x: number, y: number): void {
    const hit = this.hitTest(x, y)
    if (hit.kind === 'price-axis') {
      const p = this.panes[hit.pane]
      if (p && this.phone && p.main) {
        this.wide = false
        this.fitAgain()
      } else if (p) {
        p.scale.autoScale = true
        this.invalidate(LAYER_ALL)
        this.emitState()
      }
    } else if (hit.kind === 'time-axis') {
      this.timeScale.barSpacing = 7
      this.scrollToLatest()
      this.emitState()
    } else if (hit.kind === 'drawing') this.opts.onDrawingDoubleClick?.(hit.id)
  }

  // -------------------------------------------------------------------------
  // Drawing creation

  private createDown(x: number, y: number): void {
    const tool = this.tool!
    const pt = this.drawPoint(x, y)
    if (!this.creating) {
      const count = POINT_COUNT[tool]
      const d: Drawing = { id: newId('d'), type: tool, points: [] }
      if (tool === 'long' || tool === 'short') {
        const sc = this.mainScale
        const risk = Math.abs(sc.fromY(sc.top + sc.height * 0.45) - sc.fromY(sc.top + sc.height * 0.55))
        const dir = tool === 'long' ? 1 : -1
        const end = this.timeAt(this.indexOf(pt.time) + 24)
        d.points = [
          { ...pt },
          { time: end, price: pt.price + dir * risk * 2 },
          { time: end, price: pt.price - dir * risk }
        ]
        this.finish(d)
        return
      }
      if (tool === 'text') d.text = 'Note'
      for (let k = 0; k < count; k++) d.points.push({ ...pt })
      if (count === 1) {
        this.finish(d)
        return
      }
      this.creating = { drawing: d, next: 1 }
      this.invalidate(LAYER_OVERLAY)
      return
    }
    // click-click mode: place the current point
    const c = this.creating
    c.drawing.points[c.next] = pt
    this.advance()
  }

  private createMove(x: number, y: number): void {
    const c = this.creating
    this.tellCatch(x, y)
    if (!c) return
    const pt = this.drawPoint(x, y)
    for (let k = c.next; k < c.drawing.points.length; k++) c.drawing.points[k] = { ...pt }
    this.invalidate(LAYER_OVERLAY)
  }

  private createUp(x: number, y: number, moved: boolean): void {
    const c = this.creating
    if (!c) return
    if (moved) {
      c.drawing.points[c.next] = this.drawPoint(x, y)
      this.advance()
    }
  }

  private advance(): void {
    const c = this.creating!
    c.next++
    if (c.next >= c.drawing.points.length) this.finish(c.drawing)
    else this.invalidate(LAYER_OVERLAY)
  }

  private finish(d: Drawing): void {
    this.creating = null
    this.drawings.push(d)
    this.record([{ id: d.id, at: this.drawings.length - 1, after: structuredClone(d) }])
    const tool = d.type
    if (!this.toolSticky) this.tool = null
    this.selectedId = d.id
    this.opts.onSelectionChange?.(d.id)
    this.invalidate(LAYER_MAIN | LAYER_OVERLAY)
    this.emitDrawings()
    if (!this.toolSticky) this.opts.onToolDone?.(tool)
  }

  private emitDrawings(): void {
    this.opts.onDrawingsChange?.(this.getDrawings())
    this.emitState()
  }

  private emitState(): void {
    this.opts.onStateChange?.()
  }
}

function fitScaleSpace(sc: PriceScale, a: number, b: number): void {
  if (!(a <= b) || !Number.isFinite(a) || !Number.isFinite(b)) return
  if (b - a < 1e-12) {
    const pad = Math.abs(a) * 0.005 || 0.5
    a -= pad
    b += pad
  }
  const inner = 1 - sc.marginTop - sc.marginBottom
  const span = (b - a) / inner
  sc.min = a - span * sc.marginBottom
  sc.max = b + span * sc.marginTop
}

function snapPx(v: number, pr: number): number {
  return Math.round(v * pr) / pr
}

