/**
 * The only surface the engine draws through. Coordinates are media units (CSS px on the
 * web, points on iOS); `pixelRatio` tells the engine how many device pixels one unit is,
 * so it can snap lines and bodies to the device grid (see `crisp*` helpers below).
 *
 * The contract is deliberately small so it maps 1:1 onto Canvas 2D and onto Skia's
 * DrawingContext (One `UI.Drawing`). Rules for implementers:
 * - State set by the setFill, setStroke, setLineWidth, setLineDash, setFont and setAlpha calls persists
 *   until changed or until `restore()` pops it.
 * - `beginPath` starts an empty path; moveTo/lineTo/rect/arc/closePath append to it;
 *   `fill()`/`stroke()` paint it with the current fill/stroke and keep it (like Canvas).
 * - `fillRect` paints immediately with the current fill and does not touch the path.
 * - Text is single-line. `measureText` returns the advance width in media units for the
 *   current font. Implementations should cache; the engine calls it for axis labels.
 * - Hot loops never allocate on the engine side; adapters should avoid per-call
 *   allocation too (cache colors and paints).
 */
export type TextAlign = 'left' | 'center' | 'right'
export type TextBaseline = 'top' | 'middle' | 'bottom'

export interface TextMeasurer {
  setFont(size: number, weight?: number): void
  measureText(text: string): number
}

export interface Painter extends TextMeasurer {
  readonly pixelRatio: number
  /** Start a frame for this layer: reset state and clear to transparent. */
  beginFrame(width: number, height: number): void
  endFrame(): void
  save(): void
  restore(): void
  translate(x: number, y: number): void
  clipRect(x: number, y: number, w: number, h: number): void
  /** Subtract a floating axis from the current clip. */
  clipOutRect?(x: number, y: number, w: number, h: number): void

  setFillColor(color: string): void
  /** Vertical/linear gradient fill between two colors. */
  setFillLinearGradient(x0: number, y0: number, x1: number, y1: number, c0: string, c1: string): void
  setStrokeColor(color: string): void
  setLineWidth(width: number): void
  /** Dash pattern in media units; empty for solid. */
  setLineDash(dash: readonly number[]): void
  setAlpha(alpha: number): void

  beginPath(): void
  moveTo(x: number, y: number): void
  lineTo(x: number, y: number): void
  rect(x: number, y: number, w: number, h: number): void
  /** Full or partial circle, angles in radians, clockwise from +x. */
  arc(cx: number, cy: number, r: number, start: number, end: number): void
  closePath(): void
  fill(): void
  stroke(): void
  fillRect(x: number, y: number, w: number, h: number): void

  fillText(text: string, x: number, y: number, align: TextAlign, baseline: TextBaseline): void
}

export const SOLID: readonly number[] = Object.freeze([])
export const DASHED: readonly number[] = Object.freeze([4, 4])
export const DOTTED: readonly number[] = Object.freeze([1, 3])
export const LONG_DASH: readonly number[] = Object.freeze([8, 4])

export type DashStyle = 'solid' | 'dashed' | 'dotted' | 'long-dash'
export function dashArray(d: DashStyle | undefined): readonly number[] {
  switch (d) {
    case 'dashed':
      return DASHED
    case 'dotted':
      return DOTTED
    case 'long-dash':
      return LONG_DASH
    default:
      return SOLID
  }
}

/**
 * Coordinate of the centre of a device-pixel-aligned line of `width` media units at `v`.
 * A 1px line at DPR 2 is 2 device px wide and lands on a pixel boundary; at DPR 1 it lands
 * on a pixel centre. This is what makes lines crisp at any DPR.
 */
export function crispLine(v: number, width: number, pr: number): number {
  const w = Math.max(1, Math.round(width * pr))
  const d = Math.round(v * pr)
  return (w % 2 === 1 ? d + 0.5 : d) / pr
}

/** Device-snapped width (in media units) for a line of `width`. */
export function crispWidth(width: number, pr: number): number {
  return Math.max(1, Math.round(width * pr)) / pr
}

/** Snap an edge to the device grid. */
export function snap(v: number, pr: number): number {
  return Math.round(v * pr) / pr
}
