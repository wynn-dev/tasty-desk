import { axisDomain, axisTicks, isQuoted, pointPos, SURFACE_FLAG, timePos, unit, type Slice, type SlicePoint, type SurfaceAxis } from '@shared/options'
import type { SurfaceModel } from './model'
import { clear, dateText, FONT, FONT_BOLD, FONT_TITLE, hatch, ink, inkOn, ivCss, line, noRoom, pct, px, strikeText, tag, text, type Box } from './plot'
import type { View } from './stage'
import { badgeE } from './surface3d'

interface Cell {
  key: string
  p: SlicePoint
  x0: number
  x1: number
  y0: number
  y1: number
}

const MAX_ZOOM = 40

/**
 * Strike by expiration, coloured by IV. A cell is one option in the plan, at
 * its own place on the axis and reaching half way to its neighbours; nothing
 * is resampled. Cells without a live quote are hatched, and past the last
 * quoted strike there is no cell.
 */
export class HeatmapView implements View {
  private cells: Cell[] = []
  private box: Box = { x0: 0, y0: 0, x1: 0, y1: 0 }
  private zoom = 1
  /** centre of the window, 0..1 of the full axis */
  private at = 0.5
  private axis?: SurfaceAxis

  constructor(private m: SurfaceModel) {}

  get zoomed() {
    return this.zoom > 1
  }

  pick(x: number, y: number) {
    const c = this.cells.find((c) => x >= c.x0 && x < c.x1 && y >= c.y0 && y < c.y1)
    if (c) return { key: c.key, strike: isQuoted(c.p.flag) ? c.p.strike : undefined }
    const row = this.rows.find((r) => y >= r.y0 && y < r.y1 && x < this.box.x0)
    return row && { key: row.s.key }
  }

  drag(dx: number) {
    if (this.zoom === 1) return
    this.at -= dx / ((this.box.x1 - this.box.x0) * this.zoom)
    this.clamp()
  }

  wheel(delta: number, x: number) {
    const w = this.box.x1 - this.box.x0
    if (w <= 0) return false
    const u = (x - this.box.x0) / w - 0.5
    const under = this.at + u / this.zoom
    this.zoom = Math.min(MAX_ZOOM, Math.max(1, this.zoom * Math.exp(-delta * 0.0018)))
    this.at = under - u / this.zoom
    this.clamp()
    return true
  }

  reset() {
    this.zoom = 1
    this.at = 0.5
  }

  private clamp() {
    const half = 0.5 / this.zoom
    this.at = Math.min(1 - half, Math.max(half, this.at))
  }

  private rows: { s: Slice; y0: number; y1: number }[] = []

  draw(ctx: CanvasRenderingContext2D, w: number, h: number) {
    clear(ctx, w, h)
    const m = this.m
    const c = ink()
    this.cells = []
    this.rows = []
    if (m.axis !== this.axis) {
      this.axis = m.axis
      this.reset()
    }
    const n = m.slices.length
    if (!n || !m.scale) return
    const small = w < 460
    const b: Box = (this.box = { x0: small ? 40 : 106, y0: 34, x1: w - 14, y1: h - 14 })
    if (b.x1 - b.x0 < 40 || b.y1 - b.y0 < 24) return noRoom(ctx, w, h)
    const rowH = Math.min(54, (b.y1 - b.y0) / n)
    b.y1 = b.y0 + rowH * n
    const live = m.slices.filter((s) => s.pts.length)
    const full = axisDomain(m.axis, live)
    const edge = (full[1] - full[0]) * 0.012
    const lo = full[0] - edge
    const span = full[1] + edge - lo
    const dom: [number, number] = [lo + (this.at - 0.5 / this.zoom) * span, lo + (this.at + 0.5 / this.zoom) * span]
    const X = (v: number) => b.x0 + unit(v, dom) * (b.x1 - b.x0)

    const sel = m.selected()
    const tagged = [sel?.point && { s: sel.slice, p: sel.point }, m.hover && { s: m.slice(m.hover.key), p: m.at(m.hover)?.point }].map((q) => {
      const v = q && q.s && q.p && pointPos(m.axis, q.p, q.s.spot)
      return v === undefined ? NaN : X(v)
    })
    for (const t of axisTicks(m.axis, dom, Math.max(2, (b.x1 - b.x0) / 78))) {
      const x = X(t.pos)
      line(ctx, px(x), b.y0 - 4, px(x), b.y1, '#1d1d1d')
      if (x > b.x0 + 8 && x < b.x1 - 8 && !tagged.some((v) => Math.abs(v - x) < 32)) text(ctx, t.label, x, b.y0 - 13, c.muted, 'center')
    }

    const gap = rowH > 12 ? 1 : 0.5
    m.slices.forEach((s, r) => {
      const y0 = b.y0 + r * rowH
      const y1 = y0 + rowH
      const mid = (y0 + y1) / 2
      this.rows.push({ s, y0, y1 })
      const on = s === sel?.slice
      const dim = s.state === 'empty'
      if (rowH >= 11 || on || r % Math.ceil(11 / rowH) === 0) {
        const color = on ? c.accent : dim ? c.dim : c.text
        if (small) text(ctx, `${s.dte}d`, b.x0 - 8, mid, color, 'right', on ? FONT_BOLD : FONT)
        else {
          text(ctx, dateText(s.date, s.dte), 12, mid, color, 'left', on ? FONT_BOLD : FONT)
          text(ctx, `${s.dte}d`, b.x0 - 8, mid, on ? c.accent : c.muted, 'right')
        }
      }
      if (dim) {
        ctx.fillStyle = hatch(ctx, 'rgba(255, 255, 255, 0.06)', 6)
        ctx.fillRect(b.x0, y0 + gap, b.x1 - b.x0, rowH - gap * 2)
        text(ctx, 'No quotes', (b.x0 + b.x1) / 2, mid, c.dim, 'center')
        return
      }
      const pts = s.pts.flatMap((p) => {
        const v = pointPos(m.axis, p, s.spot)
        return v === undefined ? [] : [{ p, x: X(v) }]
      })
      pts.forEach(({ p, x }, i) => {
        const l = pts[i - 1]?.x
        const q = pts[i + 1]?.x
        const x0 = l === undefined ? x - ((q ?? x + 12) - x) / 2 : (l + x) / 2
        const x1 = q === undefined ? x + (x - (l ?? x - 12)) / 2 : (x + q) / 2
        if (x1 < b.x0 || x0 > b.x1 || x1 <= x0) return
        this.cells.push({ key: s.key, p, x0: Math.max(b.x0, x0), x1: Math.min(b.x1, x1), y0, y1 })
      })
    })

    for (const q of this.cells) {
      const wide = q.x1 - q.x0
      const g = wide > 5 ? gap : wide > 2 ? 0.5 : 0
      const x = q.x0 + g / 2
      const y = q.y0 + gap / 2
      const cw = Math.max(0.5, wide - g)
      const ch = rowH - gap
      const quoted = q.p.flag === SURFACE_FLAG.live
      if (quoted) {
        ctx.fillStyle = ivCss(q.p.iv, m.scale)
        ctx.fillRect(x, y, cw, ch)
      } else {
        // not a live quote: the tone shows only through a hatch
        ctx.fillStyle = '#151515'
        ctx.fillRect(x, y, cw, ch)
        ctx.fillStyle = hatch(ctx, ivCss(q.p.iv, m.scale), q.p.flag === SURFACE_FLAG.stale ? 3 : 6, q.p.flag === SURFACE_FLAG.stale)
        ctx.fillRect(x, y, cw, ch)
      }
      if (quoted && wide >= 26 && rowH >= 15) text(ctx, pct(q.p.iv), (q.x0 + q.x1) / 2, (q.y0 + q.y1) / 2 + 0.5, inkOn(q.p.iv, m.scale), 'center')
    }

    const e = m.earnings
    if (e) {
      const i = m.slices.findIndex((s) => timePos(s.days) > timePos(e.days))
      if (i > 0) {
        const y = b.y0 + i * rowH
        line(ctx, small ? 0 : 12, y, b.x1, y, '#111111', 4)
        line(ctx, small ? 0 : 12, y, b.x1, y, '#b5b0a6', 1, [5, 4])
        badgeE(ctx, small ? 8 : b.x1 - 9, y)
      }
    }
    // the spot, notched into every row
    for (const r of this.rows) {
      const spot = r.s.spot
      if (!spot || r.s.state === 'empty') continue
      const x = X(m.axis === 'strike' ? spot : 0)
      if (x < b.x0 || x > b.x1) continue
      const n = Math.min(6, rowH * 0.2)
      for (const [y0, y1] of [[r.y0, r.y0 + n], [r.y1 - n, r.y1]]) {
        line(ctx, x, y0, x, y1, '#0d0d0d', 4)
        line(ctx, x, y0, x, y1, '#f2eee5', 1.5)
      }
    }

    const box = (key: string, strike: number, color: string, plate: string, label: boolean) => {
      const q = this.cells.find((c) => c.key === key && c.p.strike === strike)
      if (!q) return
      ctx.strokeStyle = '#0d0d0d'
      ctx.lineWidth = 4
      ctx.strokeRect(q.x0, q.y0 + 0.5, Math.max(2, q.x1 - q.x0), rowH - 1)
      ctx.strokeStyle = color
      ctx.lineWidth = 2
      ctx.strokeRect(q.x0, q.y0 + 0.5, Math.max(2, q.x1 - q.x0), rowH - 1)
      const x = (q.x0 + q.x1) / 2
      tag(ctx, strikeText(strike), x, b.y0 - 13, { fg: '#111111', bg: plate, x0: 2, x1: w - 2 })
      if (label && q.x1 - q.x0 < 28) tag(ctx, `${pct(q.p.iv)}%`, x, q.y0 > b.y0 + 18 ? q.y0 - 9 : q.y1 + 9, { fg: '#111111', bg: plate, x0: 2, x1: w - 2 })
    }
    if (sel?.point) box(sel.slice.key, sel.point.strike, c.accent, c.accent, !m.hover)
    if (m.hover) box(m.hover.key, m.hover.strike, c.bright, '#f0f0f0', true)
    if (!small) text(ctx, m.axis === 'strike' ? 'Strike' : m.axis === 'delta' ? 'Delta' : 'Moneyness', 12, b.y0 - 13, c.text, 'left', FONT_TITLE)
  }
}
