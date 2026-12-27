/**
 * Drawing geometry: rendering, hit testing and handle editing for every tool. Stateless;
 * the chart supplies coordinate conversion through `DrawingCoords`.
 */
import { crispLine, dashArray, type Painter, SOLID } from '../render/painter.ts'
import type { ChartTheme } from '../render/theme.ts'
import { type Drawing, type DrawingPoint, FIB_EXTENSION_LEVELS, FIB_RETRACEMENT_LEVELS } from './types.ts'

export interface DrawingCoords {
  x(time: number): number
  y(price: number): number
  /** Fractional bar count between two times. */
  bars(t0: number, t1: number): number
  /** Main pane plot rectangle. */
  left: number
  right: number
  top: number
  bottom: number
  /** Price axis box (labels for horizontal lines). */
  axisLeft: number
  axisWidth: number
  formatPrice(p: number): string
}

export const HIT_NONE = -1
export const HIT_BODY = -2

const HANDLE = 4 // half size in media px
const scratch = new Float64Array(8)

// ---------------------------------------------------------------------------
// Geometry helpers

function distToSegment(px: number, py: number, x0: number, y0: number, x1: number, y1: number): number {
  const dx = x1 - x0, dy = y1 - y0
  const len2 = dx * dx + dy * dy
  let t = len2 > 0 ? ((px - x0) * dx + (py - y0) * dy) / len2 : 0
  t = t < 0 ? 0 : t > 1 ? 1 : t
  const cx = x0 + t * dx - px, cy = y0 + t * dy - py
  return Math.sqrt(cx * cx + cy * cy)
}

/**
 * Extend the segment p0→p1 to the plot edges. Writes x0,y0,x1,y1 to `scratch`.
 */
function extend(x0: number, y0: number, x1: number, y1: number, c: DrawingCoords, back: boolean, fwd: boolean): void {
  let ax = x0, ay = y0, bx = x1, by = y1
  const dx = x1 - x0, dy = y1 - y0
  if (Math.abs(dx) < 1e-9) {
    if (back) ay = dy >= 0 ? c.top : c.bottom
    if (fwd) by = dy >= 0 ? c.bottom : c.top
  } else {
    const k = dy / dx
    const edgeFwd = dx > 0 ? c.right : c.left
    const edgeBack = dx > 0 ? c.left : c.right
    if (fwd) {
      bx = edgeFwd
      by = y0 + k * (edgeFwd - x0)
    }
    if (back) {
      ax = edgeBack
      ay = y0 + k * (edgeBack - x0)
    }
  }
  scratch[0] = ax
  scratch[1] = ay
  scratch[2] = bx
  scratch[3] = by
}

function seg(p: Painter, x0: number, y0: number, x1: number, y1: number): void {
  p.beginPath()
  p.moveTo(x0, y0)
  p.lineTo(x1, y1)
  p.stroke()
}

function hline(p: Painter, x0: number, x1: number, y: number, width: number): void {
  const cy = crispLine(y, width, p.pixelRatio)
  seg(p, x0, cy, x1, cy)
}

function vline(p: Painter, x: number, y0: number, y1: number, width: number): void {
  const cx = crispLine(x, width, p.pixelRatio)
  seg(p, cx, y0, cx, y1)
}

/** Label with background box. Returns its width. */
export function labelBox(p: Painter, text: string, x: number, y: number, align: 'left' | 'center' | 'right', bg: string, fg: string, fontSize = 11): number {
  p.setFont(fontSize, 500)
  const w = p.measureText(text) + 10
  const h = fontSize + 7
  const left = align === 'left' ? x : align === 'right' ? x - w : x - w / 2
  p.setFillColor(bg)
  p.fillRect(Math.round(left), Math.round(y - h / 2), Math.round(w), h)
  p.setFillColor(fg)
  p.fillText(text, left + w / 2, y, 'center', 'middle')
  return w
}

function pct(a: number, b: number): string {
  if (a === 0) return ''
  const v = ((b - a) / Math.abs(a)) * 100
  return `${v >= 0 ? '+' : ''}${v.toFixed(2)}%`
}

function signed(v: number, fmt: (p: number) => string): string {
  return v >= 0 ? `+${fmt(v)}` : `−${fmt(-v)}`
}

export function formatSpan(seconds: number): string {
  const s = Math.abs(seconds)
  if (s >= 86400 * 2) return `${Math.round(s / 86400)}d`
  if (s >= 3600) return `${Math.floor(s / 3600)}h ${Math.round((s % 3600) / 60)}m`
  if (s >= 60) return `${Math.round(s / 60)}m`
  return `${Math.round(s)}s`
}

export const formatBarsSpan = (bars: number, seconds: number): string => `${Math.round(bars)} bars, ${formatSpan(seconds)}`

function levelsOf(d: Drawing): number[] {
  return d.style?.levels ?? (d.type === 'fib-extension' ? FIB_EXTENSION_LEVELS : FIB_RETRACEMENT_LEVELS)
}

/** Price at a fib level. Retracement: 0 at the end point, 1 at the start. */
export function fibPrice(d: Drawing, level: number): number {
  const [a, b, c] = d.points as [DrawingPoint, DrawingPoint, DrawingPoint | undefined]
  if (d.type === 'fib-extension' && c) return c.price + (b.price - a.price) * level
  return b.price + (a.price - b.price) * level
}

/** Risk/reward of a long/short position drawing (reward / risk, absolute). */
export function riskReward(d: Drawing): number {
  const [e, t, s] = d.points as [DrawingPoint, DrawingPoint, DrawingPoint]
  const risk = Math.abs(e.price - s.price)
  return risk > 0 ? Math.abs(t.price - e.price) / risk : 0
}

// ---------------------------------------------------------------------------
// Handles

/** Writes handle positions (x,y pairs) into `out`; returns the count. */
export function handlePositions(d: Drawing, c: DrawingCoords, out: Float64Array): number {
  const pts = d.points
  switch (d.type) {
    case 'hline':
      out[0] = Math.min(Math.max(c.x(pts[0]!.time), c.left + 20), c.right - 20)
      out[1] = c.y(pts[0]!.price)
      return 1
    case 'vline':
      out[0] = c.x(pts[0]!.time)
      out[1] = (c.top + c.bottom) / 2
      return 1
    default:
      for (let k = 0; k < pts.length; k++) {
        out[2 * k] = c.x(pts[k]!.time)
        out[2 * k + 1] = c.y(pts[k]!.price)
      }
      return pts.length
  }
}

/**
 * Move handle `k` to `pt`, honouring per-tool constraints. Mutates the drawing.
 */
export function applyHandle(d: Drawing, k: number, pt: DrawingPoint): void {
  const pts = d.points
  switch (d.type) {
    case 'hline':
    case 'hray':
      pts[0]!.price = pt.price
      if (d.type === 'hray') pts[0]!.time = pt.time
      return
    case 'vline':
      pts[0]!.time = pt.time
      return
    case 'long':
    case 'short':
      if (k === 0) {
        pts[0]!.price = pt.price
        pts[0]!.time = Math.min(pt.time, pts[1]!.time)
      } else {
        pts[k]!.price = pt.price
        pts[1]!.time = pts[2]!.time = Math.max(pt.time, pts[0]!.time)
      }
      return
    default:
      pts[k]!.time = pt.time
      pts[k]!.price = pt.price
  }
}

// ---------------------------------------------------------------------------
// Hit testing

/** Returns a handle index, HIT_BODY, or HIT_NONE. Handles only count when `selected`. `tol`, `grip`: how far off its lines and handles still counts. */
export function hitTestDrawing(d: Drawing, c: DrawingCoords, x: number, y: number, selected: boolean, tol = 5, grip = HANDLE + 3): number {
  if (d.hidden) return HIT_NONE
  if (selected) {
    const n = handlePositions(d, c, scratch)
    let best = HIT_NONE, far = grip
    for (let k = 0; k < n; k++) {
      const off = Math.max(Math.abs(scratch[2 * k]! - x), Math.abs(scratch[2 * k + 1]! - y))
      if (off < far || (off === far && best === HIT_NONE)) [best, far] = [k, off]
    }
    if (best !== HIT_NONE) return best
  }
  const p = d.points
  const x0 = c.x(p[0]!.time), y0 = c.y(p[0]!.price)
  const x1 = p[1] ? c.x(p[1].time) : x0, y1 = p[1] ? c.y(p[1].price) : y0
  const near = (ax: number, ay: number, bx: number, by: number) => distToSegment(x, y, ax, ay, bx, by) <= tol
  const inBox = (ax: number, ay: number, bx: number, by: number) =>
    x >= Math.min(ax, bx) - tol && x <= Math.max(ax, bx) + tol && y >= Math.min(ay, by) - tol && y <= Math.max(ay, by) + tol
  switch (d.type) {
    case 'trend':
    case 'arrow':
      return near(x0, y0, x1, y1) ? HIT_BODY : HIT_NONE
    case 'ray':
    case 'extended':
      extend(x0, y0, x1, y1, c, d.type === 'extended', true)
      return near(scratch[0]!, scratch[1]!, scratch[2]!, scratch[3]!) ? HIT_BODY : HIT_NONE
    case 'hline':
      return Math.abs(y - y0) <= tol && x >= c.left && x <= c.right ? HIT_BODY : HIT_NONE
    case 'hray':
      return Math.abs(y - y0) <= tol && x >= x0 - tol ? HIT_BODY : HIT_NONE
    case 'vline':
      return Math.abs(x - x0) <= tol ? HIT_BODY : HIT_NONE
    case 'channel': {
      const off = channelOffset(d, c)
      if (near(x0, y0, x1, y1) || near(x0, y0 + off, x1, y1 + off)) return HIT_BODY
      return HIT_NONE
    }
    case 'rect':
    case 'price-range':
    case 'date-range':
    case 'measure':
      return inBox(x0, y0, x1, y1) ? HIT_BODY : HIT_NONE
    case 'fib-retracement':
    case 'fib-extension': {
      const xa = d.type === 'fib-extension' ? Math.min(x1, c.x(p[2]!.time)) : Math.min(x0, x1)
      const xb = d.type === 'fib-extension' ? Math.max(x1, c.x(p[2]!.time)) + 60 : Math.max(x0, x1)
      for (const lv of levelsOf(d)) {
        const ly = c.y(fibPrice(d, lv))
        if (Math.abs(y - ly) <= tol && x >= xa - tol && x <= xb + tol) return HIT_BODY
      }
      if (near(x0, y0, x1, y1)) return HIT_BODY
      if (d.type === 'fib-extension' && near(x1, y1, c.x(p[2]!.time), c.y(p[2]!.price))) return HIT_BODY
      return HIT_NONE
    }
    case 'long':
    case 'short': {
      const ys = c.y(p[2]!.price)
      return x >= Math.min(x0, x1) - tol && x <= Math.max(x0, x1) + tol && y >= Math.min(y1, ys) - tol && y <= Math.max(y1, ys) + tol ? HIT_BODY : HIT_NONE
    }
    case 'text': {
      const fs = d.style?.fontSize ?? 12
      const w = (d.text ?? '').length * fs * 0.6 + 12
      return x >= x0 - 2 && x <= x0 + w && y >= y0 - fs - 6 && y <= y0 + 6 ? HIT_BODY : HIT_NONE
    }
  }
}

function channelOffset(d: Drawing, c: DrawingCoords): number {
  const p = d.points
  const x0 = c.x(p[0]!.time), y0 = c.y(p[0]!.price)
  const x1 = c.x(p[1]!.time), y1 = c.y(p[1]!.price)
  const x2 = c.x(p[2]!.time), y2 = c.y(p[2]!.price)
  const yAt = Math.abs(x1 - x0) < 1e-9 ? y0 : y0 + ((y1 - y0) * (x2 - x0)) / (x1 - x0)
  return y2 - yAt
}

// ---------------------------------------------------------------------------
// Rendering

export interface DrawState {
  selected: boolean
  hovered: boolean
}

export function renderDrawing(p: Painter, d: Drawing, c: DrawingCoords, theme: ChartTheme, st: DrawState): void {
  if (d.hidden || d.points.length === 0) return
  const color = d.style?.color ?? theme.drawing
  const width = (d.style?.width ?? 1) + (st.hovered && !st.selected ? 0.5 : 0)
  const fill = d.style?.fill ?? theme.drawingFill
  const pts = d.points
  const x0 = c.x(pts[0]!.time), y0 = c.y(pts[0]!.price)
  const x1 = pts[1] ? c.x(pts[1].time) : x0, y1 = pts[1] ? c.y(pts[1].price) : y0
  p.setStrokeColor(color)
  p.setLineWidth(width)
  p.setLineDash(dashArray(d.style?.dash))

  switch (d.type) {
    case 'trend':
      seg(p, x0, y0, x1, y1)
      break
    case 'arrow': {
      seg(p, x0, y0, x1, y1)
      const a = Math.atan2(y1 - y0, x1 - x0)
      const s = 9 + width * 2
      p.setFillColor(color)
      p.beginPath()
      p.moveTo(x1, y1)
      p.lineTo(x1 - s * Math.cos(a - 0.45), y1 - s * Math.sin(a - 0.45))
      p.lineTo(x1 - s * Math.cos(a + 0.45), y1 - s * Math.sin(a + 0.45))
      p.closePath()
      p.fill()
      break
    }
    case 'ray':
    case 'extended':
      extend(x0, y0, x1, y1, c, d.type === 'extended', true)
      seg(p, scratch[0]!, scratch[1]!, scratch[2]!, scratch[3]!)
      break
    case 'hline':
      hline(p, c.left, c.right, y0, width)
      axisTag(p, c, pts[0]!.price, color, theme)
      break
    case 'hray':
      hline(p, x0, c.right, y0, width)
      axisTag(p, c, pts[0]!.price, color, theme)
      break
    case 'vline':
      vline(p, x0, c.top, c.bottom, width)
      break
    case 'rect':
      p.setFillColor(fill)
      p.fillRect(Math.min(x0, x1), Math.min(y0, y1), Math.abs(x1 - x0), Math.abs(y1 - y0))
      p.beginPath()
      p.rect(Math.min(x0, x1), Math.min(y0, y1), Math.abs(x1 - x0), Math.abs(y1 - y0))
      p.stroke()
      break
    case 'channel': {
      const off = channelOffset(d, c)
      p.setFillColor(fill)
      p.beginPath()
      p.moveTo(x0, y0)
      p.lineTo(x1, y1)
      p.lineTo(x1, y1 + off)
      p.lineTo(x0, y0 + off)
      p.closePath()
      p.fill()
      seg(p, x0, y0, x1, y1)
      seg(p, x0, y0 + off, x1, y1 + off)
      p.setLineDash(dashArray('dashed'))
      seg(p, x0, y0 + off / 2, x1, y1 + off / 2)
      break
    }
    case 'fib-retracement':
    case 'fib-extension':
      renderFib(p, d, c, theme, color, width)
      break
    case 'price-range':
    case 'date-range':
    case 'measure':
      renderMeasure(p, d, c, theme, x0, y0, x1, y1)
      break
    case 'long':
    case 'short':
      renderPosition(p, d, c, theme)
      break
    case 'text': {
      const fs = d.style?.fontSize ?? 12
      const text = d.text ?? 'Text'
      p.setFont(fs, 500)
      if (d.style?.box) {
        const w = p.measureText(text) + 12
        p.setFillColor(theme.labelBackground)
        p.fillRect(x0 - 2, y0 - fs - 6, w, fs + 10)
        p.setStrokeColor(color)
        p.setLineWidth(1)
        p.setLineDash(SOLID)
        p.beginPath()
        p.rect(x0 - 2, y0 - fs - 6, w, fs + 10)
        p.stroke()
      }
      p.setFillColor(color)
      p.fillText(text, x0 + 4, y0 - fs / 2 - 1, 'left', 'middle')
      break
    }
  }
  p.setLineDash(SOLID)
  if (st.selected) renderHandles(p, d, c, theme)
}

function axisTag(p: Painter, c: DrawingCoords, price: number, color: string, theme: ChartTheme): void {
  const y = c.y(price)
  if (y < c.top || y > c.bottom) return
  p.setFont(theme.fontSize, 500)
  p.setFillColor(color)
  p.fillRect(c.axisLeft, Math.round(y - 9), c.axisWidth, 18)
  p.setFillColor(theme.background)
  p.fillText(c.formatPrice(price), c.axisLeft + 6, y, 'left', 'middle')
}

function renderHandles(p: Painter, d: Drawing, c: DrawingCoords, theme: ChartTheme): void {
  const n = handlePositions(d, c, scratch)
  p.setLineWidth(1)
  p.setLineDash(SOLID)
  p.setStrokeColor(theme.selection)
  p.setFillColor(theme.background)
  for (let k = 0; k < n; k++) {
    const hx = Math.round(scratch[2 * k]!), hy = Math.round(scratch[2 * k + 1]!)
    p.fillRect(hx - HANDLE, hy - HANDLE, HANDLE * 2, HANDLE * 2)
    p.beginPath()
    p.rect(hx - HANDLE + 0.5, hy - HANDLE + 0.5, HANDLE * 2 - 1, HANDLE * 2 - 1)
    p.stroke()
  }
}

function renderFib(p: Painter, d: Drawing, c: DrawingCoords, theme: ChartTheme, color: string, width: number): void {
  const pts = d.points
  const ext = d.type === 'fib-extension'
  const xa = c.x(pts[0]!.time), ya = c.y(pts[0]!.price)
  const xb = c.x(pts[1]!.time), yb = c.y(pts[1]!.price)
  const left = ext ? Math.min(xb, c.x(pts[2]!.time)) : Math.min(xa, xb)
  const right = ext ? Math.max(xb, c.x(pts[2]!.time)) + Math.abs(xb - xa) : Math.max(xa, xb)
  const levels = levelsOf(d)
  // faint bands between consecutive levels
  for (let k = 0; k + 1 < levels.length; k++) {
    const y0 = c.y(fibPrice(d, levels[k]!)), y1 = c.y(fibPrice(d, levels[k + 1]!))
    p.setFillColor(k % 2 === 0 ? 'rgba(224,163,54,0.05)' : 'rgba(200,200,200,0.035)')
    p.fillRect(left, Math.min(y0, y1), right - left, Math.abs(y1 - y0))
  }
  p.setLineDash(SOLID)
  p.setFont(10, 500)
  for (const lv of levels) {
    const price = fibPrice(d, lv)
    const y = c.y(price)
    p.setStrokeColor(lv === 0.5 || lv === 0.618 ? theme.accent : color)
    hline(p, left, right, y, width)
    p.setFillColor(color)
    p.fillText(`${lv} (${c.formatPrice(price)})`, left - 4, y, 'right', 'middle')
  }
  p.setStrokeColor(color)
  p.setLineDash(dashArray('dashed'))
  seg(p, xa, ya, xb, yb)
  if (ext) seg(p, xb, yb, c.x(pts[2]!.time), c.y(pts[2]!.price))
  p.setLineDash(SOLID)
}

function renderMeasure(p: Painter, d: Drawing, c: DrawingCoords, theme: ChartTheme, x0: number, y0: number, x1: number, y1: number): void {
  const a = d.points[0]!, b = d.points[1]!
  const up = b.price >= a.price
  const tint = d.type === 'measure' ? (up ? theme.profitFill : theme.lossFill) : theme.drawingFill
  const edge = d.type === 'measure' ? (up ? theme.up : theme.down) : (d.style?.color ?? theme.drawing)
  const left = Math.min(x0, x1), right = Math.max(x0, x1)
  const top = Math.min(y0, y1), bottom = Math.max(y0, y1)
  p.setFillColor(tint)
  if (d.type === 'price-range') p.fillRect(left, top, right - left, bottom - top)
  else if (d.type === 'date-range') p.fillRect(left, top, right - left, bottom - top)
  else p.fillRect(left, top, right - left, bottom - top)
  p.setStrokeColor(edge)
  p.setLineWidth(1)
  p.setLineDash(SOLID)
  const mx = (left + right) / 2, my = (top + bottom) / 2
  if (d.type !== 'date-range') arrowLine(p, mx, y0, mx, y1)
  if (d.type !== 'price-range') arrowLine(p, x0, my, x1, my)
  const dp = b.price - a.price
  const bars = c.bars(a.time, b.time)
  const parts: string[] = []
  if (d.type !== 'date-range') parts.push(`${signed(dp, c.formatPrice)} (${pct(a.price, b.price)})`)
  if (d.type !== 'price-range') parts.push(formatBarsSpan(bars, b.time - a.time))
  const text = parts.join('  ·  ')
  const ly = up || d.type === 'date-range' ? top - 14 : bottom + 14
  labelBox(p, text, mx, ly, 'center', d.type === 'measure' ? edge : theme.labelBackground, d.type === 'measure' ? theme.background : theme.labelText)
}

function arrowLine(p: Painter, x0: number, y0: number, x1: number, y1: number): void {
  seg(p, x0, y0, x1, y1)
  const a = Math.atan2(y1 - y0, x1 - x0)
  const s = 6
  p.beginPath()
  p.moveTo(x1 - s * Math.cos(a - 0.5), y1 - s * Math.sin(a - 0.5))
  p.lineTo(x1, y1)
  p.lineTo(x1 - s * Math.cos(a + 0.5), y1 - s * Math.sin(a + 0.5))
  p.stroke()
}

function renderPosition(p: Painter, d: Drawing, c: DrawingCoords, theme: ChartTheme): void {
  const [e, t, s] = d.points as [DrawingPoint, DrawingPoint, DrawingPoint]
  const xl = c.x(e.time), xr = c.x(t.time)
  const left = Math.min(xl, xr), w = Math.abs(xr - xl)
  const ye = c.y(e.price), yt = c.y(t.price), ys = c.y(s.price)
  p.setFillColor(theme.profitFill)
  p.fillRect(left, Math.min(ye, yt), w, Math.abs(yt - ye))
  p.setFillColor(theme.lossFill)
  p.fillRect(left, Math.min(ye, ys), w, Math.abs(ys - ye))
  p.setLineWidth(1)
  p.setLineDash(SOLID)
  p.setStrokeColor(theme.textStrong)
  hline(p, left, left + w, ye, 1)
  p.setStrokeColor(theme.up)
  hline(p, left, left + w, yt, 1)
  p.setStrokeColor(theme.down)
  hline(p, left, left + w, ys, 1)
  const qty = d.quantity
  const tgt = t.price - e.price, stp = s.price - e.price
  const dir = d.type === 'long' ? 1 : -1
  const money = (v: number) => (qty ? `  ${v * dir * qty >= 0 ? '+' : '−'}${Math.abs(v * dir * qty).toFixed(2)}` : '')
  const cx = left + w / 2
  const tOff = yt < ye ? -12 : 12, sOff = ys < ye ? -12 : 12
  labelBox(p, `Target ${c.formatPrice(Math.abs(tgt))} (${pct(e.price, t.price)})${money(tgt)}`, cx, yt + tOff, 'center', theme.up, theme.background, 10)
  labelBox(p, `Stop ${c.formatPrice(Math.abs(stp))} (${pct(e.price, s.price)})${money(stp)}`, cx, ys + sOff, 'center', theme.down, theme.background, 10)
  const rr = riskReward(d)
  const label = `${d.type === 'long' ? 'Long' : 'Short'}${qty ? ' ' + qty : ''}  ·  R:R ${rr.toFixed(2)}`
  labelBox(p, label, cx, ye, 'center', theme.labelBackground, theme.labelText, 10)
}
