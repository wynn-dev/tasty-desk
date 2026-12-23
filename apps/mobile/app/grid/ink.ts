// Small drawing helpers shared by the canvases: lines, dashes, paths, labels.
// Paints and dash paths are kept, everything else is freed after its draw.
import * as UI from 'one/ui'
import type { SkContext } from './CanvasGrid'
import { color, textCache } from './textCache'

type Paint = ReturnType<typeof UI.Drawing.Paint>
type Path = NonNullable<ReturnType<typeof UI.Drawing.Path.MakeFromSVGString>>

const D = UI.Drawing
const STROKE = 1 as const
const ROUND = 1 as const

let strokePaint: Paint | null = null
function stroke(col: string, width: number, alpha = 1): Paint {
  if (!strokePaint) {
    strokePaint = D.Paint()
    strokePaint.setAntiAlias(true)
    strokePaint.setStyle(STROKE)
    strokePaint.setStrokeJoin(ROUND)
    strokePaint.setStrokeCap(ROUND)
  }
  strokePaint.setColor(color(col))
  strokePaint.setStrokeWidth(width)
  if (alpha < 1) strokePaint.setAlphaf(alpha)
  return strokePaint
}

const strokes = new Map<string, Paint>()
/** A kept stroke paint, for drawing the same line many times a frame. */
export function strokeOf(col: string, width: number, alpha = 1): Paint {
  const key = `${col}|${width}|${alpha}`
  let p = strokes.get(key)
  if (!p) {
    p = D.Paint()
    p.setAntiAlias(true)
    p.setStyle(STROKE)
    p.setStrokeWidth(width)
    p.setColor(color(col))
    if (alpha < 1) p.setAlphaf(alpha)
    strokes.set(key, p)
  }
  return p
}

function fill(col: string, alpha = 1): Paint {
  const p = textCache.fillPaint()
  p.setColor(color(col))
  if (alpha < 1) p.setAlphaf(alpha)
  return p
}

export function box(c: SkContext, x: number, y: number, w: number, h: number, col: string, alpha = 1) {
  c.drawRect(D.XYWHRect(x, y, w, h), fill(col, alpha))
}

export function rbox(c: SkContext, x: number, y: number, w: number, h: number, r: number, col: string, outline?: string) {
  const rr = D.RRectXY(D.XYWHRect(x, y, w, h), r, r)
  c.drawRRect(rr, fill(col))
  if (outline) c.drawRRect(D.RRectXY(D.XYWHRect(x + 0.5, y + 0.5, w - 1, h - 1), r, r), stroke(outline, 1))
}

export function line(c: SkContext, x0: number, y0: number, x1: number, y1: number, col: string, width = 1, alpha = 1) {
  c.drawLine(x0, y0, x1, y1, stroke(col, width, alpha))
}

export function dot(c: SkContext, x: number, y: number, r: number, col: string, alpha = 1) {
  c.drawCircle(x, y, r, fill(col, alpha))
}

export function ring(c: SkContext, x: number, y: number, r: number, col: string, width = 1.5) {
  c.drawCircle(x, y, r, stroke(col, width))
}

const dashes = new Map<string, Path>()
/** A dashed line; its path is kept per length and pattern. */
export function dash(c: SkContext, x: number, y: number, length: number, vertical: boolean, col: string, on = 4, off = 3, width = 1, alpha = 1) {
  const n = Math.round(length)
  if (n < 1) return
  const key = `${n}|${vertical}|${on}|${off}`
  let p = dashes.get(key)
  if (!p) {
    const b = D.PathBuilder.Make()
    for (let i = 0; i < n; i += on + off) {
      const e = Math.min(n, i + on)
      if (vertical) b.moveTo(0, i).lineTo(0, e)
      else b.moveTo(i, 0).lineTo(e, 0)
    }
    p = b.build()
    b.dispose()
    if (dashes.size > 60) {
      for (const d of dashes.values()) d.dispose()
      dashes.clear()
    }
    dashes.set(key, p)
  }
  c.save()
  c.translate(x, y)
  c.drawPath(p, stroke(col, width, alpha))
  c.restore()
}

/** Points as x, y pairs; `null` breaks the line. */
export type Points = readonly (readonly [number, number] | null)[]

/** The same points cut into dashes along the line. */
export function dashed(pts: Points, on = 5, off = 4): Points {
  const out: ([number, number] | null)[] = []
  let left = on
  let pen = true
  let prev: readonly [number, number] | null = null
  for (const p of pts) {
    if (!p) {
      out.push(null)
      prev = null
      continue
    }
    if (!prev) {
      out.push([p[0], p[1]])
      left = on
      pen = true
    } else {
      const len = Math.hypot(p[0] - prev[0], p[1] - prev[1])
      let at = 0
      while (len - at > left) {
        at += left
        const q: [number, number] = [prev[0] + ((p[0] - prev[0]) * at) / len, prev[1] + ((p[1] - prev[1]) * at) / len]
        if (pen) out.push(q, null)
        else out.push(q)
        pen = !pen
        left = pen ? on : off
      }
      left -= len - at
      if (pen) out.push([p[0], p[1]])
    }
    prev = p
  }
  return out
}

export function polyline(c: SkContext, pts: Points, col: string, width = 1.5, alpha = 1) {
  const b = D.PathBuilder.Make()
  let pen = false
  let any = false
  for (const p of pts) {
    if (!p) {
      pen = false
      continue
    }
    if (pen) {
      b.lineTo(p[0], p[1])
      any = true
    } else b.moveTo(p[0], p[1])
    pen = true
  }
  if (any) {
    const path = b.build()
    c.drawPath(path, stroke(col, width, alpha))
    path.dispose()
  }
  b.dispose()
}

export function polygon(c: SkContext, pts: readonly (readonly [number, number])[], col: string, alpha = 1) {
  if (pts.length < 3) return
  const b = D.PathBuilder.Make()
  b.moveTo(pts[0][0], pts[0][1])
  for (let i = 1; i < pts.length; i++) b.lineTo(pts[i][0], pts[i][1])
  b.close()
  const path = b.build()
  c.drawPath(path, fill(col, alpha))
  path.dispose()
  b.dispose()
}

type Align = 'left' | 'right' | 'center'
/** Text with its box's vertical middle at `y`. */
export function label(c: SkContext, t: string, x: number, y: number, col: string, size = 10, align: Align = 'left', weight = 500) {
  const w = 200
  textCache.draw(c, t, col, size, weight, align === 'left' ? x : align === 'right' ? x - w : x - w / 2, w, y - 8, 16, align)
}

export const textWidth = (t: string, size: number, weight = 500) => textCache.measure(t, size, weight)
/** About what the same text takes on the page, where small letters stand further apart. */
export const pageWidth = (t: string, size: number, weight = 500) => textWidth(t, size, weight) * 1.15

/** Text on a small filled box, centred on (x, y). Returns its half width. */
export function tag(c: SkContext, t: string, x: number, y: number, ink: string, bg: string, outline?: string, size = 10, weight = 700): number {
  const w = textWidth(t, size, weight) + 8
  rbox(c, x - w / 2, y - size * 0.7, w, size * 1.4, 2, bg, outline)
  label(c, t, x, y, ink, size, 'center', weight)
  return w / 2
}
