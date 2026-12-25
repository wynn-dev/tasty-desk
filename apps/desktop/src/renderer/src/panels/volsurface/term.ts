import { decimalsOf, ivAtStrike, nearestQuoted, niceScale, skewByExpiry, SURFACE_FLAG, termStructure, timeDomain, timePos, unit, type Slice } from '@shared/options'
import type { SurfaceModel } from './model'
import { clear, css, dateText, dot, FONT, FONT_BOLD, FONT_TITLE, hatch, ink, Labels, line, noRoom, pct, px, rgbOf, setFont, SHORT, signed, strikeText, tag, text, yAxis, type Box } from './plot'
import type { View } from './stage'
import { badgeE } from './surface3d'

/** Range of the values, at least a tenth of their level: a flat curve should look flat. */
function atLeast(v: readonly number[]): [number, number] {
  const lo = Math.min(...v)
  const hi = Math.max(...v)
  const pad = Math.max(0, (0.1 * (lo + hi)) / 2 - (hi - lo)) / 2
  return [lo - pad, hi + pad]
}

/** Shared expiration axis of the term and skew charts: log time, one tick per expiration. */
abstract class ByExpiry implements View {
  readonly expiryOnly = true
  protected xs: { s: Slice; x: number }[] = []
  /** little height: one row of labels below the plot */
  protected short = false
  constructor(
    protected m: SurfaceModel,
    protected compact = false
  ) {}
  abstract draw(ctx: CanvasRenderingContext2D, w: number, h: number): void

  protected place(b: Box, inset = 0) {
    const [t0, t1] = timeDomain(this.m.slices)
    const pad = (inset * (t1 - t0)) / Math.max(1, b.x1 - b.x0 - 2 * inset)
    const dom: [number, number] = [t0 - pad, t1 + pad]
    this.xs = this.m.slices.map((s) => ({ s, x: b.x0 + unit(timePos(s.days), dom) * (b.x1 - b.x0) }))
    return dom
  }

  protected nearest(x: number) {
    let best: { s: Slice; x: number } | undefined
    for (const q of this.xs) if (q.s.state !== 'empty' && (!best || Math.abs(q.x - x) < Math.abs(best.x - x))) best = q
    return best && Math.abs(best.x - x) < 60 ? best : undefined
  }

  /** The option the selection would move to: its strike, or the one at the money, in the expiration under the pointer. */
  pick(x: number, _y: number) {
    const q = this.nearest(x)
    const want = q && (this.m.sel.strike ?? q.s.spot)
    const p = want === undefined ? undefined : nearestQuoted(q!.s, want)
    return q && { key: q.s.key, strike: p?.strike }
  }

  /** Dates below the plot, earnings through it, and columns for the selected and hovered expiration. */
  protected frame(ctx: CanvasRenderingContext2D, b: Box, w: number, dom: readonly [number, number], bands: Box[]) {
    const c = ink()
    const m = this.m
    const sel = m.selected()?.slice
    const hover = m.hover?.key
    const taken = new Labels()
    for (const q of this.xs) {
      const on = q.s === sel
      for (const p of bands) {
        if (q.s.state === 'empty') {
          ctx.fillStyle = hatch(ctx, c.veil(0.08), 6)
          ctx.fillRect(q.x - 5, p.y0, 10, p.y1 - p.y0)
        } else line(ctx, px(q.x), p.y0, px(q.x), p.y1, on ? css(rgbOf(c.accent), 0.45) : q.s.key === hover ? c.columnHover : c.column)
      }
      line(ctx, px(q.x), b.y1, px(q.x), b.y1 + 4, on ? c.accent : c.strong)
    }
    const label = (q: { s: Slice; x: number }) => {
      const on = q.s === sel
      const s = this.compact ? `${q.s.dte}d` : dateText(q.s.date, q.s.dte)
      setFont(ctx, on ? FONT_BOLD : FONT)
      const half = ctx.measureText(s).width / 2
      const x = Math.min(w - half - 4, Math.max(half + 2, q.x))
      if (!taken.text(ctx, s, x, b.y1 + 12, 'center', on ? FONT_BOLD : FONT, 5)) return
      text(ctx, s, x, b.y1 + 12, on ? c.accent : q.s.state === 'empty' ? c.dim : c.muted, 'center', on ? FONT_BOLD : FONT)
      if (!this.compact && !this.short) text(ctx, q.s.state === 'empty' ? 'no quotes' : `${q.s.dte}d`, x, b.y1 + 25, on ? c.accent : c.dim, 'center')
    }
    const at = (s: Slice | undefined) => this.xs.find((q) => q.s === s)
    for (const q of [at(sel), this.xs[0], this.xs[this.xs.length - 1], ...this.xs]) if (q) label(q)
    const e = m.earnings
    if (e) {
      const u = unit(timePos(e.days), dom)
      if (u > 0 && u < 1) {
        const x = b.x0 + u * (b.x1 - b.x0)
        for (const p of bands) line(ctx, px(x), p.y0, px(x), p.y1, c.earningsFaint, 1, [5, 4])
        badgeE(ctx, x, bands[0].y0 - 9)
        if (!this.compact) text(ctx, `${dateText(e.date)}${e.when ? ' ' + e.when : ''}${e.estimated ? ' est.' : ''}`, x + 12, bands[0].y0 - 9, c.muted)
      }
    }
  }
}

/** ATM volatility by expiration, the forward volatility between them, and tastytrade's own figure as a check. */
export class TermView extends ByExpiry {
  draw(ctx: CanvasRenderingContext2D, w: number, h: number) {
    clear(ctx, w, h)
    const m = this.m
    const c = ink()
    const small = this.compact || w < 420
    this.short = !this.compact && h < SHORT
    const b: Box = { x0: small ? 40 : 46, y0: this.compact ? 34 : this.short ? 24 : 40, x1: w - (small ? 14 : 34), y1: h - (this.compact || this.short ? 22 : 38) }
    if (this.compact) text(ctx, 'Term structure  ATM', 12, 14, c.muted, 'left', FONT_TITLE)
    const pts = termStructure(m.slices)
    const k = m.sel.strike
    const row = k === undefined ? [] : m.slices.map((s) => ivAtStrike(s, k))
    const values = [...pts.flatMap((p) => [p.iv, this.compact ? undefined : p.forward]), ...(this.compact ? [] : m.slices.map((s) => (s.state === 'empty' ? undefined : s.metricsIv))), ...row.map((r) => r?.iv)].filter((v) => v !== undefined)
    if (!values.length) return
    if (b.x1 - b.x0 < 40 || b.y1 - b.y0 < 30) return noRoom(ctx, w, h)
    const scale = niceScale(...atLeast(values), Math.max(2, Math.min(7, (b.y1 - b.y0) / 50)))
    const y = yAxis(ctx, b, scale)
    if (!small) text(ctx, 'IV %', b.x0 - 7, b.y0 - 14, c.text, 'right', FONT_TITLE)
    const dom = this.place(b, this.compact ? 0 : 12)
    this.frame(ctx, b, w, dom, [b])
    const X = this.xs

    if (!this.compact) {
      // forward volatility holds between two expirations: steps
      let from = -1
      pts.forEach((p, i) => {
        if (p.iv === undefined) return
        if (from >= 0 && p.forward !== undefined) {
          line(ctx, X[from].x, y(p.forward), X[i].x, y(p.forward), c.dim)
        }
        from = i
      })
      m.slices.forEach((s, i) => s.metricsIv !== undefined && s.state !== 'empty' && diamond(ctx, X[i].x, y(s.metricsIv), c.mid))
    }
    if (row.length) this.path(ctx, X.map((q, i) => ({ x: q.x, y: row[i] && y(row[i].iv), flag: row[i]?.flag })), c.mid, 1.25)
    this.path(ctx, X.map((q, i) => ({ x: q.x, y: pts[i].iv === undefined ? undefined : y(pts[i].iv!), flag: pts[i].flag })), c.bone, 1.75)

    X.forEach((q, i) => {
      const r = row[i]
      if (r) dot(ctx, q.x, y(r.iv), 2, c.mid, !r.quoted || r.flag !== SURFACE_FLAG.live)
      const iv = pts[i].iv
      if (iv !== undefined) dot(ctx, q.x, y(iv), 3, c.bone, pts[i].flag !== SURFACE_FLAG.live)
    })
    const sel = m.selected()
    const i = m.slices.indexOf(sel!.slice)
    const show = (j: number, fg: string, ringColor: string) => {
      const v = row[j]?.iv ?? pts[j]?.iv
      if (v === undefined) return
      ctx.beginPath()
      ctx.arc(X[j].x, y(v), 6, 0, Math.PI * 2)
      ctx.strokeStyle = ringColor
      ctx.lineWidth = 1.75
      ctx.stroke()
      tag(ctx, `${pct(v)}`, X[j].x, y(v) - 17, { fg, bg: ringColor, x0: 2, x1: w - 2 })
    }
    show(i, c.plateInk, c.accent)
    const hi = m.slices.findIndex((s) => s.key === m.hover?.key)
    if (hi >= 0 && hi !== i) show(hi, c.plateInk, c.plate)
    if (row.length && !this.compact) {
      const last = row.reduce((a, r, j) => (r ? j : a), -1)
      if (last >= 0) text(ctx, `K ${strikeText(k!)}`, X[last].x, y(row[last]!.iv) + (row[last]!.iv > (pts[last].iv ?? 0) ? -12 : 13), c.mid, 'right', FONT_BOLD)
      const pl = pts.reduce((a, p, j) => (p.iv !== undefined ? j : a), -1)
      if (pl >= 0) text(ctx, 'ATM', X[pl].x, y(pts[pl].iv!) + (row[pl] && row[pl]!.iv > pts[pl].iv! ? 13 : -12), c.bone, 'right', FONT_BOLD)
    }
  }

  /** Solid between neighbours; dashed over an expiration without quotes. */
  private path(ctx: CanvasRenderingContext2D, pts: { x: number; y?: number; flag?: number }[], color: string, width: number) {
    let prev = -1
    pts.forEach((p, i) => {
      if (p.y === undefined) return
      if (prev >= 0) line(ctx, pts[prev].x, pts[prev].y!, p.x, p.y, color, width, i - prev > 1 ? [3, 4] : undefined)
      prev = i
    })
  }
}

function diamond(ctx: CanvasRenderingContext2D, x: number, y: number, color: string) {
  ctx.beginPath()
  ctx.moveTo(x, y - 4)
  ctx.lineTo(x + 4, y)
  ctx.lineTo(x, y + 4)
  ctx.lineTo(x - 4, y)
  ctx.closePath()
  ctx.strokeStyle = color
  ctx.lineWidth = 1.1
  ctx.stroke()
}

/** 25Δ skew by expiration: the put, ATM and call vols it comes from above, put minus call below. */
export class SkewView extends ByExpiry {
  draw(ctx: CanvasRenderingContext2D, w: number, h: number) {
    clear(ctx, w, h)
    const m = this.m
    const c = ink()
    const pts = skewByExpiry(m.slices)
    const small = w < 420
    const short = (this.short = h < SHORT)
    const top = short ? 24 : 40
    const bottom = h - (short ? 22 : 38)
    const gap = short ? 12 : 16
    const split = top + (bottom - top) * 0.52
    const a: Box = { x0: small ? 34 : 46, y0: top, x1: w - (small ? 14 : 62), y1: split - gap }
    const b: Box = { ...a, y0: split + gap, y1: bottom }
    const ivs = pts.flatMap((p) => [p.put, p.call, p.atm]).filter((v) => v !== undefined)
    if (!ivs.length) return
    if (a.x1 - a.x0 < 40 || a.y1 - a.y0 < (short ? 20 : 30)) return noRoom(ctx, w, h)
    const dom = this.place(a, small ? 10 : 18)
    const ys = niceScale(...atLeast(ivs), Math.max(2, Math.min(5, (a.y1 - a.y0) / 40)))
    const y = yAxis(ctx, a, ys)
    const sk = pts.map((p) => p.skew).filter((v) => v !== undefined)
    const ss = niceScale(Math.min(0, ...sk), Math.max(0, ...sk), Math.max(2, Math.min(4, (b.y1 - b.y0) / 50)))
    const z = yAxis(ctx, b, ss, (v) => signed(v, decimalsOf(ss.step * 100)))
    text(ctx, 'IV %', 12, a.y0 - (short ? 14 : 24), c.text, 'left', FONT_TITLE)
    text(ctx, '25Δ put − call, vol points', 12, b.y0 - (short ? 12 : 14), c.text, 'left', FONT_TITLE)
    this.frame(ctx, b, w, dom, [a, b])
    const X = this.xs

    const series = (get: (i: number) => number | undefined, color: string, dash: number[] | undefined, name: string, dy: number) => {
      let prev = -1
      X.forEach((q, i) => {
        const v = get(i)
        if (v === undefined) return
        if (prev >= 0) line(ctx, X[prev].x, y(get(prev)!), q.x, y(v), color, 1.6, i - prev > 1 ? [2, 5] : dash)
        prev = i
      })
      X.forEach((q, i) => {
        const v = get(i)
        if (v !== undefined) dot(ctx, q.x, y(v), 2.4, color, pts[i].flag !== SURFACE_FLAG.live)
      })
      if (prev >= 0) text(ctx, name, small ? X[prev].x : X[prev].x + 9, y(get(prev)!) + (small ? dy : 0), color, small ? 'right' : 'left', FONT_BOLD)
    }
    series((i) => pts[i].atm, c.faint, [4, 3], short ? '' : 'ATM', 0)
    series((i) => pts[i].call, c.mid, undefined, '25Δ call', 11)
    series((i) => pts[i].put, c.bone, undefined, '25Δ put', -11)

    const sel = m.selected()?.slice.key
    const gaps = X.slice(1).map((q, i) => q.x - X[i].x)
    const bar = Math.max(4, Math.min(22, Math.min(...gaps, 40) - 3))
    line(ctx, b.x0, px(z(0)), b.x1, px(z(0)), c.strong)
    const taken = new Labels()
    const draw = (i: number) => {
      const v = pts[i].skew
      const { x, s } = X[i]
      if (v === undefined) {
        if (s.state !== 'empty') text(ctx, '—', x, z(0) - 8, c.dim, 'center')
        return
      }
      const on = s.key === sel
      const y0 = Math.min(z(0), z(v))
      const len = Math.abs(z(v) - z(0))
      ctx.fillStyle = on ? c.accent : s.key === m.hover?.key ? c.bone : c.bar
      if (pts[i].flag === SURFACE_FLAG.live) ctx.fillRect(x - bar / 2, y0, bar, len)
      else {
        // rests on interpolated or stale points
        ctx.strokeStyle = ctx.fillStyle
        ctx.lineWidth = 1.25
        ctx.strokeRect(x - bar / 2 + 0.5, y0 + 0.5, bar - 1, len - 1)
      }
      const label = signed(v)
      const ty = v >= 0 ? y0 - 8 : y0 + len + 8
      if (!taken.text(ctx, label, x, ty, 'center', on ? FONT_BOLD : FONT)) return
      ctx.fillStyle = c.panel
      ctx.fillRect(x - 14, ty - 6, 28, 12)
      text(ctx, label, x, ty, on ? c.accent : c.text, 'center', on ? FONT_BOLD : FONT)
    }
    const first = X.findIndex((q) => q.s.key === sel)
    if (first >= 0) draw(first)
    X.forEach((_, i) => i !== first && draw(i))
  }
}
