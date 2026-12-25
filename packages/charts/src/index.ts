// Engine (no DOM dependency)
export { ChartEngine, Pane, newId } from './chart/chart.ts'
export * from './chart/types.ts'
export { SERIES_TYPES, type SeriesType } from './chart/renderSeries.ts'
export { DEFAULT_SYMBOL_STATE, isSymbolState, mergeDrawings, mergeSymbolState, type SymbolChartState } from './chart/symbolState.ts'

// Core
export { BarSeries, heikinAshi, type Bar, type BarColumns, type UpdateResult } from './core/series.ts'
export { PriceScale, type PriceScaleMode, niceStep, decimalsFor, formatVolume } from './core/priceScale.ts'
export { TimeScale, Kinetic } from './core/timeScale.ts'
export {
  TimeZone,
  parseInterval,
  intervalSeconds,
  barCloseTime,
  formatCountdown,
  monthIndex,
  US_EQUITY_SESSION,
  CME_SESSION,
  FLAG_RTH,
  FLAG_SESSION_START,
  type Interval,
  type SessionSpec
} from './core/time.ts'

// Indicators
export { registerIndicator, getIndicator, listIndicators, computeIndicator, IndicatorInstance, type IndicatorConfig, type OutputStyleOverride } from './indicators/registry.ts'
export type { IndicatorDef, ComputeContext, IndicatorDrawContext, OutputSpec, FillSpec, ParamSpec, Params, Source, Level } from './indicators/types.ts'
export { computeVolumeProfile, emptyVolumeProfile, type VolumeProfileResult } from './indicators/builtins.ts'
export * as indicatorMath from './indicators/math.ts'

// Drawings
export { DRAWING_TYPES, POINT_COUNT, FIB_RETRACEMENT_LEVELS, FIB_EXTENSION_LEVELS, isDrawing, type Drawing, type DrawingPoint, type DrawingStyle, type DrawingType } from './drawings/types.ts'
export { fibPrice, riskReward, hitTestDrawing, renderDrawing, HIT_BODY, HIT_NONE, type DrawingCoords } from './drawings/tools.ts'

// Rendering
export { crispLine, crispWidth, snap, dashArray, SOLID, DASHED, DOTTED, type Painter, type TextMeasurer, type TextAlign, type TextBaseline, type DashStyle } from './render/painter.ts'
export { RecordingPainter, NullPainter, type RenderOp } from './render/recording.ts'
export { darkTheme, lightTheme, type ChartTheme } from './render/theme.ts'
export { CanvasPainter } from './adapters/canvas/canvasPainter.ts'

// Input
export type { GestureEvent, PointerKind, Cursor, Modifiers } from './input/gestures.ts'
