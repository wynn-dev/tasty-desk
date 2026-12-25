/**
 * Hot-path renderers. Each batches all bars of one color into a single path, snaps to the
 * device pixel grid and allocates nothing per bar.
 */
import type { BarColumns } from '../core/series.ts'
import type { PriceScale } from '../core/priceScale.ts'
import type { TimeScale } from '../core/timeScale.ts'
import type { FillSpec, OutputSpec } from '../indicators/types.ts'
import { type Painter, SOLID } from '../render/painter.ts'

const BASE_DASH: readonly number[] = Object.freeze([2, 3])

export type SeriesType = 'candles' | 'hollow' | 'heikin-ashi' | 'bars' | 'line' | 'area' | 'baseline'
export const SERIES_TYPES: readonly SeriesType[] = ['candles', 'hollow', 'heikin-ashi', 'bars', 'line', 'area', 'baseline']

/** Body and wick widths in device px for the current spacing (same parity, so wicks centre). */
function barWidths(spacing: number, pr: number, out: Int32Array): void {
  const wick = Math.max(1, Math.floor(pr))
  let body = Math.max(1, Math.floor(spacing * pr * 0.78))
  if (body > wick && (body - wick) % 2 !== 0) body--
  if (spacing * pr < 2.5) body = Math.max(1, Math.floor(spacing * pr)) // packed: no gap
  out[0] = body
  out[1] = Math.min(wick, body)
}
const widths = new Int32Array(2)

export function drawCandles(
  p: Painter,
  b: BarColumns,
  i0: number,
  i1: number,
  ts: TimeScale,
  ps: PriceScale,
  up: string,
  down: string
): void {
  const pr = p.pixelRatio
  barWidths(ts.barSpacing, pr, widths)
  const body = widths[0]!, wick = widths[1]!
  const bh = body >> 1, wh = wick >> 1
  for (let pass = 0; pass < 2; pass++) {
    const wantUp = pass === 0
    p.setFillColor(wantUp ? up : down)
    p.beginPath()
    for (let i = i0; i <= i1; i++) {
      const o = b.open[i]!, c = b.close[i]!
      if (c >= o !== wantUp) continue
      const xc = Math.round(ts.x(i) * pr)
      const yh = Math.round(ps.toY(b.high[i]!) * pr)
      const yl = Math.round(ps.toY(b.low[i]!) * pr)
      const yo = Math.round(ps.toY(o) * pr)
      const yc = Math.round(ps.toY(c) * pr)
      const top = yo < yc ? yo : yc
      const bot = yo < yc ? yc : yo
      if (body > wick) p.rect((xc - wh) / pr, yh / pr, wick / pr, Math.max(1, yl - yh) / pr)
      p.rect((xc - bh) / pr, top / pr, body / pr, Math.max(1, bot - top) / pr)
    }
    p.fill()
  }
}

/** Hollow candles: color by close vs previous close; hollow when close ≥ open. */
export function drawHollowCandles(p: Painter, b: BarColumns, i0: number, i1: number, ts: TimeScale, ps: PriceScale, up: string, down: string): void {
  const pr = p.pixelRatio
  barWidths(ts.barSpacing, pr, widths)
  const body = widths[0]!, wick = widths[1]!
  const bh = body >> 1, wh = wick >> 1
  const line = Math.max(1, Math.floor(pr))
  for (let pass = 0; pass < 2; pass++) {
    const wantUp = pass === 0
    p.setFillColor(wantUp ? up : down)
    p.beginPath()
    for (let i = i0; i <= i1; i++) {
      const o = b.open[i]!, c = b.close[i]!
      const prev = i > 0 ? b.close[i - 1]! : o
      if (c >= prev !== wantUp) continue
      const xc = Math.round(ts.x(i) * pr)
      const yh = Math.round(ps.toY(b.high[i]!) * pr)
      const yl = Math.round(ps.toY(b.low[i]!) * pr)
      const yo = Math.round(ps.toY(o) * pr)
      const yc = Math.round(ps.toY(c) * pr)
      const top = yo < yc ? yo : yc
      const bot = Math.max(top + 1, yo < yc ? yc : yo)
      const left = xc - bh
      if (c < o || body <= 2 * line + 1) {
        if (body > wick) p.rect((xc - wh) / pr, yh / pr, wick / pr, Math.max(1, yl - yh) / pr)
        p.rect(left / pr, top / pr, body / pr, (bot - top) / pr)
      } else {
        if (top > yh) p.rect((xc - wh) / pr, yh / pr, wick / pr, (top - yh) / pr)
        if (yl > bot) p.rect((xc - wh) / pr, bot / pr, wick / pr, (yl - bot) / pr)
        p.rect(left / pr, top / pr, body / pr, line / pr)
        p.rect(left / pr, (bot - line) / pr, body / pr, line / pr)
        p.rect(left / pr, top / pr, line / pr, (bot - top) / pr)
        p.rect((left + body - line) / pr, top / pr, line / pr, (bot - top) / pr)
      }
    }
    p.fill()
  }
}

export function drawOhlcBars(p: Painter, b: BarColumns, i0: number, i1: number, ts: TimeScale, ps: PriceScale, up: string, down: string): void {
  const pr = p.pixelRatio
  barWidths(ts.barSpacing, pr, widths)
  const wick = Math.max(1, Math.floor(pr * (ts.barSpacing > 12 ? 1.5 : 1)))
  const tick = Math.max(1, (widths[0]! >> 1) - (wick >> 1))
  const wh = wick >> 1
  for (let pass = 0; pass < 2; pass++) {
    const wantUp = pass === 0
    p.setFillColor(wantUp ? up : down)
    p.beginPath()
    for (let i = i0; i <= i1; i++) {
      const o = b.open[i]!, c = b.close[i]!
      if (c >= o !== wantUp) continue
      const xc = Math.round(ts.x(i) * pr)
      const yh = Math.round(ps.toY(b.high[i]!) * pr)
      const yl = Math.round(ps.toY(b.low[i]!) * pr)
      const yo = Math.round(ps.toY(o) * pr)
      const yc = Math.round(ps.toY(c) * pr)
      p.rect((xc - wh) / pr, yh / pr, wick / pr, Math.max(1, yl - yh) / pr)
      if (ts.barSpacing * pr >= 4) {
        p.rect((xc - wh - tick) / pr, (yo - wh) / pr, tick / pr, wick / pr)
        p.rect((xc - wh + wick) / pr, (yc - wh) / pr, tick / pr, wick / pr)
      }
    }
    p.fill()
  }
}

/** Polyline through `values` (NaN breaks the line). `offset` shifts value j to bar j + offset. */
export function tracePolyline(p: Painter, values: ArrayLike<number>, j0: number, j1: number, offset: number, ts: TimeScale, ps: PriceScale, step: boolean): void {
  let pen = false
  let lastY = 0
  for (let j = j0; j <= j1; j++) {
    const v = values[j]!
    if (v !== v) {
      pen = false
      continue
    }
    const x = ts.x(j + offset)
    const y = ps.toY(v)
    if (!pen) {
      p.moveTo(x, y)
      pen = true
    } else if (step) {
      p.lineTo(x, lastY)
      p.lineTo(x, y)
    } else p.lineTo(x, y)
    lastY = y
  }
}

export function drawLine(p: Painter, values: ArrayLike<number>, j0: number, j1: number, offset: number, ts: TimeScale, ps: PriceScale, color: string, width: number, step = false): void {
  p.setStrokeColor(color)
  p.setLineWidth(width)
  p.setLineDash(SOLID)
  p.beginPath()
  tracePolyline(p, values, j0, j1, offset, ts, ps, step)
  p.stroke()
}

export function drawArea(p: Painter, values: ArrayLike<number>, i0: number, i1: number, ts: TimeScale, ps: PriceScale, line: string, top: string, bottom: string, baseY: number): void {
  if (i1 < i0) return
  p.setFillLinearGradient(0, ps.top, 0, baseY, top, bottom)
  p.beginPath()
  let first = -1
  let last = -1
  for (let i = i0; i <= i1; i++) {
    const v = values[i]!
    if (v !== v) continue
    const x = ts.x(i), y = ps.toY(v)
    if (first < 0) {
      p.moveTo(x, baseY)
      p.lineTo(x, y)
      first = i
    } else p.lineTo(x, y)
    last = i
  }
  if (first >= 0) {
    p.lineTo(ts.x(last), baseY)
    p.closePath()
    p.fill()
  }
  drawLine(p, values, i0, i1, 0, ts, ps, line, 2)
}

/** Baseline: area above `base` in `up`, below in `down`, split by clipping. */
export function drawBaseline(p: Painter, values: ArrayLike<number>, i0: number, i1: number, ts: TimeScale, ps: PriceScale, base: number, up: string, down: string, upFill: string, downFill: string, left: number, width: number, level = 'rgba(255,255,255,0.25)'): void {
  const by = ps.toY(base)
  for (let pass = 0; pass < 2; pass++) {
    p.save()
    if (pass === 0) p.clipRect(left, ps.top, width, by - ps.top)
    else p.clipRect(left, by, width, ps.top + ps.height - by)
    const fill = pass === 0 ? upFill : downFill
    p.setFillColor(fill)
    p.beginPath()
    let first = -1, last = -1
    for (let i = i0; i <= i1; i++) {
      const v = values[i]!
      if (v !== v) continue
      const x = ts.x(i), y = ps.toY(v)
      if (first < 0) {
        p.moveTo(x, by)
        p.lineTo(x, y)
        first = i
      } else p.lineTo(x, y)
      last = i
    }
    if (first >= 0) {
      p.lineTo(ts.x(last), by)
      p.closePath()
      p.fill()
    }
    drawLine(p, values, i0, i1, 0, ts, ps, pass === 0 ? up : down, 2)
    p.restore()
  }
  p.setStrokeColor(level)
  p.setLineWidth(1)
  p.setLineDash(BASE_DASH)
  p.beginPath()
  const y = Math.round(by * p.pixelRatio) / p.pixelRatio + 0.5 / p.pixelRatio
  p.moveTo(left, y)
  p.lineTo(left + width, y)
  p.stroke()
  p.setLineDash(SOLID)
}

/** Volume columns against their own scale (`vs.min` = 0). */
export function drawVolume(p: Painter, b: BarColumns, i0: number, i1: number, ts: TimeScale, vs: PriceScale, up: string, down: string): void {
  const pr = p.pixelRatio
  barWidths(ts.barSpacing, pr, widths)
  const body = widths[0]!
  const bh = body >> 1
  const base = Math.round(vs.toY(0) * pr)
  for (let pass = 0; pass < 2; pass++) {
    const wantUp = pass === 0
    p.setFillColor(wantUp ? up : down)
    p.beginPath()
    for (let i = i0; i <= i1; i++) {
      if (b.close[i]! >= b.open[i]! !== wantUp) continue
      const v = b.volume[i]!
      if (!(v > 0)) continue
      const xc = Math.round(ts.x(i) * pr)
      const y = Math.round(vs.toY(v) * pr)
      p.rect((xc - bh) / pr, y / pr, body / pr, Math.max(1, base - y) / pr)
    }
    p.fill()
  }
}

export function drawHistogram(p: Painter, values: ArrayLike<number>, j0: number, j1: number, offset: number, ts: TimeScale, ps: PriceScale, up: string, down: string): void {
  const pr = p.pixelRatio
  barWidths(ts.barSpacing, pr, widths)
  const body = widths[0]!
  const bh = body >> 1
  const zero = Math.round(ps.toY(0) * pr)
  for (let pass = 0; pass < 2; pass++) {
    p.setFillColor(pass === 0 ? up : down)
    p.beginPath()
    for (let j = j0; j <= j1; j++) {
      const v = values[j]!
      if (v !== v || v >= 0 !== (pass === 0)) continue
      const xc = Math.round(ts.x(j + offset) * pr)
      const y = Math.round(ps.toY(v) * pr)
      const top = y < zero ? y : zero
      p.rect((xc - bh) / pr, top / pr, body / pr, Math.max(1, Math.abs(zero - y)) / pr)
    }
    p.fill()
  }
}

export function drawDots(p: Painter, values: ArrayLike<number>, j0: number, j1: number, offset: number, ts: TimeScale, ps: PriceScale, color: string): void {
  const r = Math.max(1, Math.min(2.5, ts.barSpacing * 0.3))
  p.setFillColor(color)
  p.beginPath()
  for (let j = j0; j <= j1; j++) {
    const v = values[j]!
    if (v !== v) continue
    p.rect(ts.x(j + offset) - r, ps.toY(v) - r, r * 2, r * 2)
  }
  p.fill()
}

/** Fill between two outputs, switching color where they cross (`colorAlt`). */
export function drawFill(p: Painter, a: Float64Array, b: Float64Array, j0: number, j1: number, offset: number, ts: TimeScale, ps: PriceScale, f: FillSpec): void {
  let start = -1
  let sign = 0
  for (let j = j0; j <= j1 + 1; j++) {
    const va = j <= j1 ? a[j]! : NaN, vb = j <= j1 ? b[j]! : NaN
    const valid = va === va && vb === vb
    const s = valid ? (f.colorAlt && va < vb ? 1 : 0) : -1
    if (start >= 0 && (s !== sign || !valid)) {
      // close the run [start, end]; include j when only the sign changed so runs touch
      const end = valid ? j : j - 1
      p.setFillColor(sign === 1 ? f.colorAlt! : f.color)
      p.beginPath()
      for (let k = start; k <= end; k++) {
        const x = ts.x(k + offset), y = ps.toY(a[k]!)
        if (k === start) p.moveTo(x, y)
        else p.lineTo(x, y)
      }
      for (let k = end; k >= start; k--) p.lineTo(ts.x(k + offset), ps.toY(b[k]!))
      p.closePath()
      p.fill()
      start = -1
    }
    if (valid && start < 0) {
      start = j
      sign = s
    }
  }
}

export function drawOutput(p: Painter, o: OutputSpec, values: Float64Array, j0: number, j1: number, ts: TimeScale, ps: PriceScale): void {
  const off = o.offset ?? 0
  switch (o.style) {
    case 'histogram':
      drawHistogram(p, values, j0, j1, off, ts, ps, o.colorUp ?? o.color, o.colorDown ?? o.color)
      break
    case 'dots':
      drawDots(p, values, j0, j1, off, ts, ps, o.color)
      break
    default:
      drawLine(p, values, j0, j1, off, ts, ps, o.color, o.width ?? 1, o.style === 'step')
  }
}
