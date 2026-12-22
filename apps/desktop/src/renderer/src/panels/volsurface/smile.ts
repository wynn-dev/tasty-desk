import {
  axisDomain,
  axisTicks,
  ivAtStrike,
  isQuoted,
  niceScale,
  pointPos,
  SURFACE_FLAG,
  sviVol,
  unit,
  type Slice,
  type SlicePoint
} from '@shared/options'
import type { SurfaceModel } from './model'
import { clear, dateText, dot, expiryText, FONT_BOLD, FONT_TITLE, hatch, ink, Labels, line, noRoom, pct, SHORT, px, strikeText, tag, text, yAxis, type Box } from './plot'
import type { View } from './stage'

/** Grey tones and dashes of the compared expirations, in the order they were added. */
export const COMPARE_STYLE = [
  { color: '#d8d3c8', dash: [] as number[] },
  { color: '#9a958c', dash: [7, 3] },
  { color: '#77736c', dash: [2, 3] }
]

interface Placed {
  key: string
  p: SlicePoint
  x: number
  y: number
}

/** Smile of the selected expiration, with up to three others: quotes as marks, the fit as a line. */
export class SmileView implements View {
  private placed: Placed[] = []
  constructor(
    private m: SurfaceModel,
    private compact = false
  ) {}

  pick(x: number, y: number) {
    // the selected smile answers first: its nearest strike under the pointer
    let best: Placed | undefined
    let bd = Infinity
    const on = this.m.selected()?.slice.key
    for (const q of this.placed) {
      const d = Math.abs(q.x - x) + Math.abs(q.y - y) * 0.6 + (q.key === on ? 0 : 8)
      if (d < bd) [bd, best] = [d, q]
    }
    return best && bd < 90 ? { key: best.key, strike: best.p.strike } : undefined
  }

  draw(ctx: CanvasRenderingContext2D, w: number, h: number) {
    clear(ctx, w, h)
    this.placed = []
    const m = this.m
    const c = ink()
    const sel = m.selected()
    if (!sel) return
    const others = this.compact ? [] : m.compared()
    const all = [...others, sel.slice]
    const small = this.compact || w < 420
    const short = !this.compact && h < SHORT
    const b: Box = { x0: small ? 34 : 46, y0: this.compact ? 30 : short ? 22 : 34, x1: w - (small ? 12 : 26), y1: h - (small || short ? 22 : 40) }
    if (this.compact) text(ctx, `Smile  ${expiryText(sel.slice)}`, 12, 14, c.muted, 'left', FONT_TITLE)
    if (sel.slice.state === 'empty' && !others.length) {
      text(ctx, `No quotes for ${dateText(sel.slice.date, sel.slice.dte)}`, w / 2, h / 2, c.muted, 'center')
      return
    }
    if (b.x1 - b.x0 < 40 || b.y1 - b.y0 < (short ? 20 : 30)) return noRoom(ctx, w, h)

    let lo = Infinity
    let hi = -Infinity
    for (const s of all)
      for (const p of s.pts) {
        lo = Math.min(lo, p.iv, p.bid ?? p.iv)
        hi = Math.max(hi, p.iv, p.ask ?? p.iv)
      }
    const scale = niceScale(lo, hi, Math.max(2, Math.min(8, (b.y1 - b.y0) / 46)))
    // the hovered point, when its expiration is on this chart
    const over = m.hover && m.at(m.hover)
    const hv = over && all.includes(over.slice) ? over : undefined
    const y = yAxis(ctx, b, scale, undefined, [sel.point?.iv, hv?.point.iv])
    const raw = axisDomain(m.axis, all)
    const pad = (raw[1] - raw[0]) * 0.02
    const dom: [number, number] = [raw[0] - pad, raw[1] + pad]
    const X = (pos: number) => b.x0 + unit(pos, dom) * (b.x1 - b.x0)
    const xOf = (s: Slice, p: { strike: number; delta?: number }) => {
      const v = pointPos(m.axis, p, s.spot)
      return v === undefined ? undefined : X(v)
    }
    const taken = new Labels()
    const reserve = (q: { slice: Slice; point: SlicePoint } | undefined) => {
      return q && xOf(q.slice, q.point)
    }

    // spot and one expected move either side, where they fall on this axis
    const s0 = sel.slice
    if (s0.spot) {
      const guide = (strike: number, label: string, color: string, dash?: number[]) => {
        const at = ivAtStrike(s0, strike)
        const x = xOf(s0, { strike, delta: at?.delta })
        if (x === undefined || x < b.x0 || x > b.x1) return
        line(ctx, px(x), b.y0 - 4, px(x), b.y1, color, 1, dash)
        if (!this.compact && taken.text(ctx, label, x, b.y0 - 12)) text(ctx, label, x, b.y0 - 12, c.muted, 'center')
      }
      if (s0.expectedMove && !this.compact) {
        const l = s0.spot - s0.expectedMove
        const r = s0.spot + s0.expectedMove
        const xl = xOf(s0, { strike: l, delta: ivAtStrike(s0, l)?.delta })
        const xr = xOf(s0, { strike: r, delta: ivAtStrike(s0, r)?.delta })
        if (xl !== undefined && xr !== undefined) {
          ctx.fillStyle = 'rgba(255, 255, 255, 0.018)'
          const from = Math.max(b.x0, xl)
          ctx.fillRect(from, b.y0, Math.min(b.x1, xr) - from, b.y1 - b.y0)
        }
        guide(s0.spot, `Spot ${s0.spot.toFixed(2)}`, c.strong)
        guide(l, '−1σ', c.line, [2, 3])
        guide(r, '+1σ', c.line, [2, 3])
      } else guide(s0.spot, `Spot ${s0.spot.toFixed(2)}`, c.strong)
    }

    // x labels; the selected and hovered strikes get their own tags later
    const tags = [reserve(sel.point && { slice: s0, point: sel.point }), reserve(hv)]
    for (const t of axisTicks(m.axis, dom, Math.max(2, (b.x1 - b.x0) / 74))) {
      const x = X(t.pos)
      line(ctx, px(x), b.y1, px(x), b.y1 + 4, c.strong)
      if (!tags.some((v) => v !== undefined && Math.abs(v - x) < 34) && taken.text(ctx, t.label, x, b.y1 + 12)) text(ctx, t.label, x, b.y1 + 12, c.muted, 'center')
    }
    if (!small && !short) text(ctx, m.axis === 'strike' ? 'Strike' : m.axis === 'delta' ? 'Delta' : 'Moneyness', (b.x0 + b.x1) / 2, h - 11, c.text, 'center', FONT_TITLE)
    if (!small) text(ctx, 'IV %', b.x0 - 7, b.y0 - 14, c.text, 'right', FONT_TITLE)

    ctx.save()
    ctx.beginPath()
    ctx.rect(b.x0 - 6, b.y0 - 6, b.x1 - b.x0 + 12, b.y1 - b.y0 + 8)
    ctx.clip()
    others.forEach((s, i) => this.smile(ctx, s, xOf, y, { ...COMPARE_STYLE[i % COMPARE_STYLE.length], on: false }, b))
    this.smile(ctx, s0, xOf, y, { color: c.accent, dash: [], on: true }, b)
    ctx.restore()

    // names at the right end of each smile
    if (!this.compact && others.length)
      for (const [s, color] of [[s0, c.accent], ...others.map((o, i) => [o, COMPARE_STYLE[i % COMPARE_STYLE.length].color])] as [Slice, string][]) {
        const p = s.pts[s.pts.length - 1]
        const x = p && xOf(s, p)
        if (x === undefined) continue
        const label = expiryText(s)
        for (const dy of [-10, 12, -24, 26, -38, 40]) {
          const at = Math.min(b.x1, x)
          if (!taken.text(ctx, label, at, y(p.iv) + dy, 'right', FONT_BOLD)) continue
          text(ctx, label, at, y(p.iv) + dy, color, 'right', FONT_BOLD)
          break
        }
      }

    const mark = (s: Slice, p: SlicePoint, color: string, fill: string, plate: string) => {
      const x = xOf(s, p)
      if (x === undefined) return
      line(ctx, px(x), y(p.iv) + 7, px(x), b.y1, color, 1, [3, 3])
      line(ctx, b.x0, px(y(p.iv)), x - 7, px(y(p.iv)), color, 1, [3, 3])
      ctx.beginPath()
      ctx.arc(x, y(p.iv), 5.5, 0, Math.PI * 2)
      ctx.strokeStyle = fill
      ctx.lineWidth = 1.75
      ctx.stroke()
      tag(ctx, strikeText(p.strike), x, b.y1 + 12, { fg: '#111111', bg: plate, x0: 2, x1: w - 2 })
      tag(ctx, pct(p.iv), b.x0 - 2, y(p.iv), { fg: '#111111', bg: plate, align: 'right', x0: 0 })
    }
    if (sel.point) mark(s0, sel.point, 'rgba(224, 163, 54, 0.4)', c.accent, c.accent)
    if (hv) mark(hv.slice, hv.point, 'rgba(255, 255, 255, 0.4)', c.bright, '#f0f0f0')
  }

  private smile(
    ctx: CanvasRenderingContext2D,
    s: Slice,
    xOf: (s: Slice, p: { strike: number; delta?: number }) => number | undefined,
    y: (iv: number) => number,
    o: { color: string; dash: number[]; on: boolean },
    b: Box
  ) {
    const c = ink()
    const pts = s.pts.flatMap((p) => {
      const x = xOf(s, p)
      return x === undefined ? [] : [{ p, x }]
    })
    // runs of strikes without a quote: hatched, never drawn as data
    for (let i = 0; i < pts.length; i++) {
      if (pts[i].p.flag !== SURFACE_FLAG.interpolated) continue
      let j = i
      while (j + 1 < pts.length && pts[j + 1].p.flag === SURFACE_FLAG.interpolated) j++
      const l = pts[Math.max(0, i - 1)].x
      const r = pts[Math.min(pts.length - 1, j + 1)].x
      if (o.on) {
        ctx.fillStyle = hatch(ctx, 'rgba(255, 255, 255, 0.07)', 6)
        ctx.fillRect(l, b.y0, r - l, b.y1 - b.y0)
      }
      i = j
    }
    const step = pts.length > 1 ? (pts[pts.length - 1].x - pts[0].x) / (pts.length - 1) : 20
    // bid to ask, a tick at each end
    if (o.on || step > 9)
      for (const { p, x } of pts) {
        if (p.bid === undefined && p.ask === undefined) continue
        const color = o.on ? '#8d8a84' : '#4d4b48'
        const top = y(p.ask ?? p.iv)
        const bot = y(p.bid ?? p.iv)
        const half = Math.min(3.5, Math.max(1.5, step * 0.28))
        if (bot - top > 1) line(ctx, x, top, x, bot, color)
        if (p.ask !== undefined) line(ctx, x - half, top, x + half, top, color)
        if (p.bid !== undefined) line(ctx, x - half, bot, x + half, bot, color)
      }
    // the fit, only between the first and last quote; dashed where no quotes support it
    const fit = this.m.fit(s)
    if (fit) {
      const quoted = pts.filter((q) => isQuoted(q.p.flag))
      for (let i = 1; i < quoted.length; i++) {
        const a = quoted[i - 1]
        const z = quoted[i]
        if (a.p.k < fit.kMin - 1e-9 || z.p.k > fit.kMax + 1e-9) continue
        const hole = pts.indexOf(z) - pts.indexOf(a) > 1
        const n = Math.max(2, Math.ceil((z.x - a.x) / 4))
        ctx.beginPath()
        for (let j = 0; j <= n; j++) {
          const f = j / n
          const k = a.p.k + f * (z.p.k - a.p.k)
          const x = a.x + f * (z.x - a.x)
          if (j) ctx.lineTo(x, y(sviVol(fit, k)))
          else ctx.moveTo(x, y(sviVol(fit, k)))
        }
        ctx.strokeStyle = o.color
        ctx.lineWidth = o.on ? 1.75 : 1.4
        ctx.setLineDash(hole ? [3, 4] : o.dash)
        ctx.lineDashOffset = -a.x
        ctx.stroke()
      }
      ctx.setLineDash([])
      ctx.lineDashOffset = 0
    }
    for (const { p, x } of pts) {
      if (!isQuoted(p.flag)) continue
      if (o.on || step > 5) dot(ctx, x, y(p.iv), o.on ? Math.min(2.6, Math.max(1.6, step * 0.22)) : 1.6, o.on ? c.bright : o.color, p.flag === SURFACE_FLAG.stale)
      this.placed.push({ key: s.key, p, x, y: y(p.iv) })
    }
  }
}
