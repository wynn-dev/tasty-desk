import type { DashStyle } from '../render/painter.ts'

export type DrawingType =
  | 'trend'
  | 'ray'
  | 'extended'
  | 'hline'
  | 'hray'
  | 'vline'
  | 'channel'
  | 'rect'
  | 'fib-retracement'
  | 'fib-extension'
  | 'price-range'
  | 'date-range'
  | 'measure'
  | 'long'
  | 'short'
  | 'text'
  | 'arrow'

/** Anchored in data space (UTC seconds, price), so drawings survive zoom, interval and device changes. */
export interface DrawingPoint {
  time: number
  price: number
}

export interface DrawingStyle {
  color?: string
  width?: number
  dash?: DashStyle
  fill?: string
  fontSize?: number
  /** Fib levels override. */
  levels?: number[]
  /** Text tool: draw a box behind the text (a "note"). */
  box?: boolean
}

/**
 * Plain JSON. `points` meaning per type:
 * - 1 point: hline, hray, vline, text
 * - 2 points: trend, ray, extended, rect, fib-retracement, price-range, date-range, measure, arrow
 * - 3 points: channel (p2 sets the parallel offset), fib-extension (A, B, C),
 *   long/short (entry; [time end, target]; [time end, stop])
 */
export interface Drawing {
  id: string
  type: DrawingType
  points: DrawingPoint[]
  style?: DrawingStyle
  text?: string
  /** Position tool quantity for P&L labels. */
  quantity?: number
  locked?: boolean
  hidden?: boolean
}

export const POINT_COUNT: Record<DrawingType, number> = {
  trend: 2,
  ray: 2,
  extended: 2,
  hline: 1,
  hray: 1,
  vline: 1,
  channel: 3,
  rect: 2,
  'fib-retracement': 2,
  'fib-extension': 3,
  'price-range': 2,
  'date-range': 2,
  measure: 2,
  long: 3,
  short: 3,
  text: 1,
  arrow: 2
}

export const DRAWING_TYPES = Object.keys(POINT_COUNT) as DrawingType[]

export const FIB_RETRACEMENT_LEVELS = [0, 0.236, 0.382, 0.5, 0.618, 0.786, 1]
export const FIB_EXTENSION_LEVELS = [0, 0.618, 1, 1.272, 1.618, 2.618]

export function isDrawing(v: unknown): v is Drawing {
  if (!v || typeof v !== 'object') return false
  const d = v as Drawing
  return (
    typeof d.id === 'string' &&
    typeof d.type === 'string' &&
    d.type in POINT_COUNT &&
    Array.isArray(d.points) &&
    d.points.length === POINT_COUNT[d.type] &&
    d.points.every((p) => p && Number.isFinite(p.time) && Number.isFinite(p.price))
  )
}
