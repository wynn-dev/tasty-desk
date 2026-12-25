import { decimalsOf, ivColor, luminance, type Scale, type Slice } from '@shared/options'
import { getGridTheme } from '../../components/canvasGrid'
import { palette } from './palette'

// Drawing helpers shared by the views: ink, text, tags, hatching and the frame
// of a flat chart. All coordinates are CSS pixels.

/** Fonts of the look, by use. */
export type Font = 'text' | 'bold' | 'title'
export const FONT: Font = 'text'
export const FONT_BOLD: Font = 'bold'
export const FONT_TITLE: Font = 'title'
export const setFont = (ctx: CanvasRenderingContext2D, f: Font) => void (ctx.font = palette().font[f])

export function ink() {
  const t = getGridTheme()
  return { ...palette(), panel: t.panel, panel2: t.panel2, line: t.line, strong: t.lineStrong, text: t.text, bright: t.textStrong, muted: t.muted, accent: t.pick }
}

/** "#rrggbb" as numbers 0..255. */
export const rgbOf = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)) as [number, number, number]
export const css = (c: readonly [number, number, number], a = 1) => `rgba(${c[0]}, ${c[1]}, ${c[2]}, ${a})`
const toned = (iv: number, s: Scale) => ivColor((iv - s.lo) / (s.hi - s.lo), palette().ramp)
export const ivCss = (iv: number, s: Scale) => css(toned(iv, s))
/** Text colour on a cell of the ramp. */
export const inkOn = (iv: number, s: Scale) => (luminance(toned(iv, s)) > 0.2 ? '#0d0d0d' : '#ededed')

export const pct = (v: number | undefined | null, d = 1) => (v === undefined || v === null || !Number.isFinite(v) ? '—' : (v * 100).toFixed(d))
export const signed = (v: number | undefined, d = 1) => (v === undefined ? '—' : `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v * 100).toFixed(d)}`)
export const strikeText = (k: number) => (Number.isInteger(k) ? String(k) : String(Number(k.toFixed(4))))

/** An IV tick with just the decimals its scale needs. */
export const ivTick = (v: number, s: Scale) => pct(v, decimalsOf(s.step * 100))

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
/** "Jan 16", with the year once it is more than 300 days out. */
export function dateText(date: string, dte = 0): string {
  const [y, m, d] = date.split('-').map(Number)
  return `${MONTHS[m - 1]} ${d}${dte > 300 ? ` ’${String(y).slice(2)}` : ''}`
}
export const expiryText = (s: Pick<Slice, 'date' | 'dte'>) => `${dateText(s.date, s.dte)} · ${s.dte}d`

export type Align = 'left' | 'right' | 'center'

export function text(ctx: CanvasRenderingContext2D, s: string, x: number, y: number, color: string, align: Align = 'left', font = FONT) {
  setFont(ctx, font)
  ctx.fillStyle = color
  ctx.textAlign = align
  ctx.textBaseline = 'middle'
  ctx.fillText(s, x, y)
}

/** Text on a solid plate, kept inside x0..x1. */
export function tag(ctx: CanvasRenderingContext2D, s: string, x: number, y: number, o: { fg: string; bg: string; border?: string; align?: Align; x0?: number; x1?: number }) {
  setFont(ctx, FONT_BOLD)
  const w = Math.ceil(ctx.measureText(s).width) + 9
  const h = 15
  let l = o.align === 'right' ? x - w : o.align === 'left' ? x : x - w / 2
  l = Math.round(Math.max(o.x0 ?? -Infinity, Math.min((o.x1 ?? Infinity) - w, l)))
  const t = Math.round(y - h / 2)
  ctx.fillStyle = o.bg
  ctx.fillRect(l, t, w, h)
  if (o.border) {
    ctx.strokeStyle = o.border
    ctx.lineWidth = 1
    ctx.strokeRect(l + 0.5, t + 0.5, w - 1, h - 1)
  }
  text(ctx, s, l + w / 2, y + 0.5, o.fg, 'center', FONT_BOLD)
}

export function line(ctx: CanvasRenderingContext2D, x0: number, y0: number, x1: number, y1: number, color: string, width = 1, dash?: number[]) {
  ctx.beginPath()
  ctx.moveTo(x0, y0)
  ctx.lineTo(x1, y1)
  ctx.strokeStyle = color
  ctx.lineWidth = width
  if (dash) ctx.setLineDash(dash)
  ctx.stroke()
  if (dash) ctx.setLineDash([])
}

/** Crisp 1px coordinate. */
export const px = (v: number) => Math.round(v) + 0.5

export function dot(ctx: CanvasRenderingContext2D, x: number, y: number, r: number, color: string, hollow = false) {
  ctx.beginPath()
  ctx.arc(x, y, r, 0, Math.PI * 2)
  if (hollow) {
    ctx.fillStyle = ink().panel
    ctx.fill()
    ctx.strokeStyle = color
    ctx.lineWidth = 1.25
    ctx.stroke()
  } else {
    ctx.fillStyle = color
    ctx.fill()
  }
}

const patterns = new Map<string, CanvasPattern>()
/** Diagonal hatch: what is not a live quote. */
export function hatch(ctx: CanvasRenderingContext2D, color: string, gap = 5, back = false): CanvasPattern {
  const dpr = ctx.getTransform().a || 1
  const key = `${color}|${gap}|${back}|${dpr}`
  let p = patterns.get(key)
  if (!p) {
    const n = Math.round(gap * dpr)
    const c = document.createElement('canvas')
    c.width = c.height = n
    const x = c.getContext('2d')!
    x.strokeStyle = color
    x.lineWidth = Math.max(1, dpr)
    x.beginPath()
    for (const o of [-n, 0, n]) {
      x.moveTo(o, back ? 0 : n)
      x.lineTo(o + n, back ? n : 0)
    }
    x.stroke()
    p = ctx.createPattern(c, 'repeat')!
    p.setTransform(new DOMMatrix().scale(1 / dpr))
    if (patterns.size > 64) patterns.clear()
    patterns.set(key, p)
  }
  return p
}

/** Boxes already taken by labels; `fits` claims the box when it is free. */
export class Labels {
  private boxes: [number, number, number, number][] = []
  fits(x0: number, y0: number, x1: number, y1: number): boolean {
    for (const b of this.boxes) if (x0 < b[2] && x1 > b[0] && y0 < b[3] && y1 > b[1]) return false
    this.boxes.push([x0, y0, x1, y1])
    return true
  }
  /** Claim room for text; false when it would touch another label. */
  text(ctx: CanvasRenderingContext2D, s: string, x: number, y: number, align: Align = 'center', font = FONT, pad = 3): boolean {
    setFont(ctx, font)
    const w = ctx.measureText(s).width
    const l = align === 'right' ? x - w : align === 'left' ? x : x - w / 2
    return this.fits(l - pad, y - 6, l + w + pad, y + 6)
  }
}

export interface Box {
  x0: number
  y0: number
  x1: number
  y1: number
}

/** Horizontal grid lines and IV labels; returns the y of a value. */
export function yAxis(ctx: CanvasRenderingContext2D, b: Box, s: Scale, format: (v: number) => string = (v) => ivTick(v, s), tags: readonly (number | undefined)[] = []): (v: number) => number {
  const c = ink()
  const y = (v: number) => b.y1 - ((v - s.lo) / (s.hi - s.lo)) * (b.y1 - b.y0)
  const every = Math.max(1, Math.ceil((16 * s.ticks.length) / Math.max(1, b.y1 - b.y0)))
  s.ticks.forEach((v, i) => {
    if (i % every) return
    line(ctx, b.x0, px(y(v)), b.x1, px(y(v)), i === 0 ? c.line : c.grid)
    // a tag of its own marks a value on the axis: no tick label under it
    if (!tags.some((t) => t !== undefined && Math.abs(y(t) - y(v)) < 14)) text(ctx, format(v), b.x0 - 7, y(v), c.muted, 'right')
  })
  return y
}

/** A canvas lower than this gets tight margins and one row of labels (the default lower docks leave 100 to 160px). */
export const SHORT = 200

/** Said instead of leaving a blank canvas. */
export const noRoom = (ctx: CanvasRenderingContext2D, w: number, h: number) => text(ctx, 'Not enough room for this view', w / 2, h / 2, ink().muted, 'center')

export function clear(ctx: CanvasRenderingContext2D, w: number, h: number) {
  ctx.fillStyle = ink().panel
  ctx.fillRect(0, 0, w, h)
}

/** Vertical IV colour bar with its ticks; `mark` points at one value. */
export function colorBar(ctx: CanvasRenderingContext2D, x: number, y0: number, y1: number, s: Scale, mark?: { iv: number; color: string }) {
  const c = ink()
  const W = 8
  const g = ctx.createLinearGradient(0, y1, 0, y0)
  for (let i = 0; i <= 10; i++) g.addColorStop(i / 10, css(ivColor(i / 10, c.ramp)))
  ctx.fillStyle = g
  ctx.fillRect(x, y0, W, y1 - y0)
  const y = (v: number) => y1 - ((v - s.lo) / (s.hi - s.lo)) * (y1 - y0)
  const every = Math.max(1, Math.ceil((s.ticks.length * 13) / (y1 - y0)))
  s.ticks.forEach((v, i) => i % every === 0 && text(ctx, ivTick(v, s), x - 5, y(v), c.muted, 'right'))
  text(ctx, 'IV %', x + W, y0 - 13, c.muted, 'right', FONT_TITLE)
  if (mark) {
    const m = y(mark.iv)
    ctx.fillStyle = mark.color
    ctx.beginPath()
    ctx.moveTo(x + W + 1, m)
    ctx.lineTo(x + W + 7, m - 4)
    ctx.lineTo(x + W + 7, m + 4)
    ctx.fill()
    ctx.fillRect(x, Math.round(m) - 0.5, W, 1)
  }
}
