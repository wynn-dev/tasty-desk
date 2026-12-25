import {
  axisDomain,
  axisTicks,
  buildSheet,
  CELL,
  ivAtStrike,
  ivColor,
  isQuoted,
  pointPos,
  SURFACE_FLAG,
  timeDomain,
  timePos,
  unit,
  type Sheet,
  type SheetNode,
  type SurfaceAxis
} from '@shared/options'
import { lookBox } from '../../look'
import { DEFAULT_POSE, makeCamera, nearCorner, project, turn, zoomBy, type Camera, type Pose, type Vec3 } from './camera'
import { DOT_STRIDE, GlHold, LINE_STRIDE, SHEET_STRIDE, type Scene } from './gl'
import type { PointRef, SurfaceModel } from './model'
import { clear, colorBar, css, dateText, expiryText, FONT, FONT_BOLD, FONT_TITLE, ink, ivTick, Labels, line, pct, rgbOf, setFont, strikeText, tag, text, type Align, type Font } from './plot'
import type { Stage, View } from './stage'

const MORPH_MS = 240
const HALF_Y = 0.46
/** Between the IV labels and the edge of the box they name. */
const IV_GAP = 8

const AXIS_TITLE: Record<SurfaceAxis, string> = { strike: 'Strike', moneyness: 'Moneyness', delta: 'Delta' }

interface Geometry {
  key: string
  xDomain: [number, number]
  tDomain: [number, number]
  sheet: Sheet
  /** positions of the sheet, x y z per node, for picking and drawing */
  nodes: Float32Array
  rows: number
  cols: number
  scene: Scene
  /** quoted points in world space */
  points: { ref: PointRef; at: Vec3 }[]
}

/** The rotatable 3D surface. Quotes are the ribs and dots; the sheet between them is interpolated. */
export class Surface3D implements View {
  pose: Pose = DEFAULT_POSE
  private hold?: GlHold
  private failed?: string
  private geo?: Geometry
  private cam?: Camera
  private half: Vec3 = [1.2, HALF_Y, 1]
  private shownAxis?: SurfaceAxis
  private morph?: { from: SurfaceAxis; start: number }

  constructor(
    private m: SurfaceModel,
    private redraw: () => void,
    private onPose: (p: Pose) => void
  ) {}

  destroy() {
    this.hold?.release()
    this.hold = undefined
    this.geo = undefined
  }

  // ---------------------------------------------------------------- input

  drag(dx: number, dy: number) {
    this.setPose(turn(this.pose, dx, dy))
  }
  turn(dx: number, dy: number) {
    this.setPose(turn(this.pose, dx * 16, -dy * 12))
  }
  wheel(delta: number) {
    this.setPose(zoomBy(this.pose, Math.exp(-delta * 0.0015)))
    return true
  }
  reset() {
    this.setPose(DEFAULT_POSE)
  }
  private setPose(p: Pose) {
    this.pose = p
    this.onPose(p)
  }

  pick(x: number, y: number) {
    const g = this.geo
    const cam = this.cam
    if (!g || !cam) return undefined
    const near = g.points
      .map((p) => {
        const s = project(cam, p.at)
        return { p, s, d: Math.hypot(s[0] - x, s[1] - y) }
      })
      .filter((c) => c.d < 26)
      .sort((a, b) => a.d - b.d)
      .slice(0, 8)
    return (near.find((c) => !this.covered(c.s)) ?? undefined)?.p.ref
  }

  /** Is a projected point behind the sheet? */
  private covered([x, y, depth]: readonly [number, number, number]): boolean {
    const g = this.geo!
    const cam = this.cam!
    const n = g.rows * g.cols
    const s = new Float32Array(n * 3)
    for (let i = 0; i < n; i++) s.set(project(cam, [g.nodes[i * 3], g.nodes[i * 3 + 1], g.nodes[i * 3 + 2]]), i * 3)
    const hit = (a: number, b: number, c: number) => {
      const ax = s[a * 3], ay = s[a * 3 + 1], bx = s[b * 3], by = s[b * 3 + 1], cx = s[c * 3], cy = s[c * 3 + 1]
      const det = (by - cy) * (ax - cx) + (cx - bx) * (ay - cy)
      if (Math.abs(det) < 1e-6) return false
      const u = ((by - cy) * (x - cx) + (cx - bx) * (y - cy)) / det
      const v = ((cy - ay) * (x - cx) + (ax - cx) * (y - cy)) / det
      const w = 1 - u - v
      return u >= 0 && v >= 0 && w >= 0 && u * s[a * 3 + 2] + v * s[b * 3 + 2] + w * s[c * 3 + 2] > depth + 0.045
    }
    for (let r = 0; r + 1 < g.rows; r++)
      for (let c = 0; c + 1 < g.cols; c++) {
        if (g.sheet.cells[r][c] === CELL.hole || g.sheet.cells[r][c] === CELL.none) continue // one can look through
        const i = r * g.cols + c
        if (hit(i, i + 1, i + g.cols) || hit(i + 1, i + g.cols + 1, i + g.cols)) return true
      }
    return false
  }

  // ---------------------------------------------------------------- geometry

  /** World position along the expiration axis: the nearest expiration in front. */
  private z(days: number, d: readonly [number, number]) {
    return this.half[2] * (1 - 2 * unit(timePos(days), d))
  }
  private y(iv: number) {
    const s = this.m.scale!
    return HALF_Y * (2 * ((iv - s.lo) / (s.hi - s.lo)) - 1)
  }

  private build(aspect: number, roomy: boolean): Geometry | undefined {
    const m = this.m
    if (!m.scale) return undefined
    const axis = m.axis
    let mix = 1
    const now = performance.now()
    if (this.shownAxis !== axis) {
      if (this.shownAxis && !matchMedia('(prefers-reduced-motion: reduce)').matches) this.morph = { from: this.shownAxis, start: now }
      this.shownAxis = axis
    }
    if (this.morph) {
      const t = (now - this.morph.start) / MORPH_MS
      if (t >= 1) this.morph = undefined
      else mix = 1 - (1 - t) ** 3
    }
    const sel = m.selected()
    const key = [lookBox.get(), m.dataVersion, axis, mix, aspect, roomy, sel?.slice.key, m.selectedStrike(), m.compare.join()].join('|')
    if (this.geo?.key === key) return this.geo

    this.half = [Math.min(1.75, Math.max(1.05, aspect * 0.86)), HALF_Y, 1.05]
    const hx = this.half[0]
    const c3 = ink()
    const pick = rgbOf(c3.accent).map((v) => v / 255)
    const live = m.slices.filter((s) => s.pts.length)
    const xDomain = axisDomain(axis, live)
    const from = this.morph?.from
    const fromDomain = from && axisDomain(from, live)
    const tDomain = timeDomain(m.slices)
    const x = (p: { strike: number; delta?: number }, spot: number | undefined): number | undefined => {
      const b = pointPos(axis, p, spot)
      if (b === undefined) return undefined
      const at = hx * (2 * unit(b, xDomain) - 1)
      if (!from || !fromDomain) return at
      const a = pointPos(from, p, spot)
      return a === undefined ? at : at * mix + (1 - mix) * hx * (2 * unit(a, fromDomain) - 1)
    }

    const sheet = buildSheet(m.slices)
    const rows = sheet.nodes.length
    const cols = rows ? sheet.nodes[0].length : 0
    const s = m.scale
    const nodes = new Float32Array(rows * cols * 3)
    const span = tDomain[1] - tDomain[0]
    sheet.nodes.forEach((row, r) =>
      row.forEach((n: SheetNode, c) => {
        nodes.set([x(n, n.strike / (1 + n.money))!, this.y(n.iv), this.half[2] * (1 - (2 * (n.pos - tDomain[0])) / span)], (r * cols + c) * 3)
      })
    )
    const scene: Scene = {
      sheet: this.sheetBuffer(sheet, nodes, rows, cols),
      contours: s.ticks.length - 1,
      lines: new Float32Array(),
      over: new Float32Array(),
      dots: new Float32Array()
    }
    const lines: number[] = []
    const over: number[] = []
    const dots: number[] = []
    const points: Geometry['points'] = []
    const compared = new Set(m.compared().map((c) => c.key))
    for (const sl of m.slices) {
      const z = this.z(sl.days, tDomain)
      const on = sl.key === sel?.slice.key
      const mark = on || compared.has(sl.key)
      const under = sheetReach(sheet, timePos(sl.days))
      let prev: { at: Vec3; flag: number; strike: number } | undefined
      for (const p of sl.pts) {
        const px = x(p, sl.spot)
        if (px === undefined) continue
        const at: Vec3 = [px, this.y(p.iv), z]
        if (prev) {
          const solid = isQuoted(p.flag) && isQuoted(prev.flag)
          const c = on ? pick : compared.has(sl.key) ? c3.ribCompared : bare(prev.strike, p.strike, under) ? c3.ribBare : c3.dark
          ;(mark ? over : lines).push(...prev.at, ...at, c[0], c[1], c[2], mark ? 1 : 0.85, on ? 2 : mark ? 1.5 : 1.25, solid ? 0 : 0.01 + prev.at[0] * 18 + 1000, solid ? 0 : 0.01 + px * 18 + 1000)
        }
        prev = { at, flag: p.flag, strike: p.strike }
        if (isQuoted(p.flag)) {
          points.push({ ref: { key: sl.key, strike: p.strike }, at })
          const t = ivColor((p.iv - s.lo) / (s.hi - s.lo), c3.ramp).map((v) => Math.min(1, v / 255 + 0.16))
          const c = on ? pick : t
          dots.push(...at, c[0], c[1], c[2], 1, (on ? 4.6 : 3) * (roomy ? 1 : 0.7), p.flag === SURFACE_FLAG.stale ? 1 : 0)
        }
      }
    }
    // the selected strike across expirations
    const k = m.selectedStrike()
    if (k !== undefined) {
      let prev: Vec3 | undefined
      for (const sl of m.slices) {
        const at = ivAtStrike(sl, m.sel.strike === undefined ? (sl.spot ?? k) : k)
        const px = at && x(at, sl.spot)
        if (px === undefined) {
          if (sl.state !== 'empty') prev = undefined
          continue
        }
        const to: Vec3 = [px, this.y(at!.iv), this.z(sl.days, tDomain)]
        if (prev) over.push(...prev, ...to, pick[0], pick[1], pick[2], 0.95, 1.25, 1000 + prev[2] * 16, 1000 + to[2] * 16)
        prev = to
      }
    }
    scene.lines = new Float32Array(lines)
    scene.over = new Float32Array(over)
    scene.dots = new Float32Array(dots)
    if (lines.length % LINE_STRIDE || over.length % LINE_STRIDE || dots.length % DOT_STRIDE) throw new Error('bad geometry')
    return (this.geo = { key, xDomain, tDomain, sheet, nodes, rows, cols, scene, points })
  }

  private sheetBuffer(sheet: Sheet, pos: Float32Array, rows: number, cols: number): Float32Array {
    if (rows < 2) return new Float32Array()
    const normals = new Float32Array(rows * cols * 3)
    const p = (r: number, c: number, k: number) => pos[(Math.min(rows - 1, Math.max(0, r)) * cols + Math.min(cols - 1, Math.max(0, c))) * 3 + k]
    for (let r = 0; r < rows; r++)
      for (let c = 0; c < cols; c++) {
        const dx = p(r, c + 1, 0) - p(r, c - 1, 0)
        const dz = p(r + 1, c, 2) - p(r - 1, c, 2)
        const sx = Math.abs(dx) > 1e-4 ? (p(r, c + 1, 1) - p(r, c - 1, 1)) / dx : 0
        const sz = Math.abs(dz) > 1e-4 ? (p(r + 1, c, 1) - p(r - 1, c, 1)) / dz : 0
        const l = Math.hypot(sx, 1, sz)
        normals.set([-sx / l, 1 / l, -sz / l], (r * cols + c) * 3)
      }
    const s = this.m.scale!
    const drawn = sheet.cells.reduce((n, strip) => n + strip.filter((c) => c !== CELL.none).length, 0)
    const out = new Float32Array(drawn * 6 * SHEET_STRIDE)
    let o = 0
    for (let r = 0; r + 1 < rows; r++)
      for (let c = 0; c + 1 < cols; c++) {
        if (sheet.cells[r][c] === CELL.none) continue
        for (const [i, j] of [[0, 0], [0, 1], [1, 0], [0, 1], [1, 1], [1, 0]]) {
          const n = ((r + i) * cols + c + j) * 3
          out[o] = pos[n]
          out[o + 1] = pos[n + 1]
          out[o + 2] = pos[n + 2]
          out[o + 3] = normals[n]
          out[o + 4] = normals[n + 1]
          out[o + 5] = normals[n + 2]
          out[o + 6] = (sheet.nodes[r + i][c + j].iv - s.lo) / (s.hi - s.lo)
          out[o + 7] = sheet.cells[r][c]
          o += SHEET_STRIDE
        }
      }
    return out
  }

  // ---------------------------------------------------------------- drawing

  draw(ctx: CanvasRenderingContext2D, w: number, h: number, _stage: Stage) {
    clear(ctx, w, h)
    const c = ink()
    if (!this.hold && !this.failed) {
      try {
        this.hold = new GlHold(() => this.redraw())
      } catch (e) {
        this.failed = e instanceof Error ? e.message : String(e)
      }
    }
    if (!this.hold) {
      text(ctx, 'The 3D view needs WebGL 2, which this computer does not offer.', w / 2, h / 2 - 8, c.text, 'center')
      text(ctx, 'Smile, term, skew and heatmap work without it.', w / 2, h / 2 + 8, c.muted, 'center')
      return
    }
    const roomy = w > 520 && h > 300
    const g = this.build(Math.round((w / Math.max(1, h)) * 20) / 20, roomy)
    if (!g) return
    // however the box is turned, its IV labels fit beside it
    setFont(ctx, FONT)
    const scale = this.m.scale!
    const ivW = Math.ceil(Math.max(...scale.ticks.map((t) => ctx.measureText(ivTick(t, scale) + '%').width))) + IV_GAP + 4
    const cam = (this.cam = makeCamera(this.pose, this.half, w, h, roomy ? { left: Math.max(52, ivW), right: 84, top: 24, bottom: 24 } : { left: Math.max(38, ivW), right: 38, top: 14, bottom: 22 }))
    const turning = !!this.morph
    this.room(ctx, cam, g, turning)
    if (!this.hold.draw(ctx, g.scene, cam, w, h)) text(ctx, 'Restoring the graphics context…', w / 2, h / 2, c.muted, 'center')
    this.axes(ctx, cam, g, w, h, turning, roomy)
    if (!turning) this.marks(ctx, cam, g, w, h)
    if (w > 420 && h > 240) {
      const m = this.m
      const at = (m.hover && m.at(m.hover)?.point) ?? m.selected()?.point
      colorBar(ctx, w - 22, 30, 30 + Math.min(130, h * 0.32), m.scale!, at && { iv: at.iv, color: m.hover ? c.bright : c.accent })
    }
    if (turning) this.redraw()
  }

  /** Floor and back walls with their grid, and the selected slices thrown onto the walls. */
  private room(ctx: CanvasRenderingContext2D, cam: Camera, g: Geometry, turning: boolean) {
    const c = ink()
    const m = this.m
    const s = m.scale!
    const [hx, hy, hz] = this.half
    const [nx, nz] = nearCorner(cam)
    const poly = (pts: Vec3[], fill: string) => {
      ctx.beginPath()
      pts.forEach((p, i) => {
        const [x, y] = project(cam, p)
        if (i) ctx.lineTo(x, y)
        else ctx.moveTo(x, y)
      })
      ctx.closePath()
      ctx.fillStyle = fill
      ctx.fill()
    }
    const seg = (a: Vec3, b: Vec3, color: string, width = 1, dash?: number[]) => {
      const p = project(cam, a)
      const q = project(cam, b)
      line(ctx, p[0], p[1], q[0], q[1], color, width, dash)
    }
    poly([[-hx, -hy, -hz], [hx, -hy, -hz], [hx, -hy, hz], [-hx, -hy, hz]], c.floor)
    poly([[-hx, -hy, -nz * hz], [hx, -hy, -nz * hz], [hx, hy, -nz * hz], [-hx, hy, -nz * hz]], c.back)
    poly([[-nx * hx, -hy, -hz], [-nx * hx, -hy, hz], [-nx * hx, hy, hz], [-nx * hx, hy, -hz]], c.side)
    for (const v of s.ticks) {
      const y = this.y(v)
      seg([-hx, y, -nz * hz], [hx, y, -nz * hz], c.wallGrid)
      seg([-nx * hx, y, -hz], [-nx * hx, y, hz], c.wallGrid)
    }
    if (!turning)
      for (const t of axisTicks(m.axis, g.xDomain, 7)) {
        const x = hx * (2 * unit(t.pos, g.xDomain) - 1)
        const mid = Math.abs(t.pos - (m.axis === 'strike' ? (m.spot ?? NaN) : 0)) < 1e-9
        seg([x, -hy, -hz], [x, -hy, hz], mid ? c.middle : c.floorGrid)
        seg([x, -hy, -nz * hz], [x, hy, -nz * hz], mid ? c.middle : c.wallLine)
      }
    for (const sl of m.slices) {
      const z = this.z(sl.days, g.tDomain)
      const dash = sl.state === 'empty' ? [2, 4] : undefined
      seg([-hx, -hy, z], [hx, -hy, z], c.floorGrid, 1, dash)
      seg([-nx * hx, -hy, z], [-nx * hx, hy, z], c.wallLine, 1, dash)
    }
    const e = m.earnings
    if (e && unit(timePos(e.days), g.tDomain) > 0 && unit(timePos(e.days), g.tDomain) < 1) {
      const z = this.z(e.days, g.tDomain)
      seg([-hx, -hy, z], [hx, -hy, z], c.faint, 1, [5, 4])
      seg([-nx * hx, -hy, z], [-nx * hx, hy, z], c.faint, 1, [5, 4])
    }
    if (turning) return
    // Slices on the walls: the selected smile on the back, the selected strike's term structure on the side.
    const sel = m.selected()
    if (!sel) return
    ctx.save()
    ctx.globalAlpha = 0.5
    const wall = (pts: (Vec3 | undefined)[]) => {
      ctx.beginPath()
      let pen = false
      for (const p of pts) {
        if (!p) {
          pen = false
          continue
        }
        const [x, y] = project(cam, p)
        if (pen) ctx.lineTo(x, y)
        else ctx.moveTo(x, y)
        pen = true
      }
      ctx.strokeStyle = c.accent
      ctx.lineWidth = 1.25
      ctx.stroke()
    }
    wall(
      sel.slice.pts.map((p) => {
        const v = pointPos(m.axis, p, sel.slice.spot)
        return v === undefined ? undefined : ([hx * (2 * unit(v, g.xDomain) - 1), this.y(p.iv), -nz * hz] as Vec3)
      })
    )
    const k = m.sel.strike
    wall(
      m.slices.map((sl) => {
        const strike = k ?? sl.spot
        const at = strike === undefined ? undefined : ivAtStrike(sl, strike)
        return at && ([-nx * hx, this.y(at.iv), this.z(sl.days, g.tDomain)] as Vec3)
      })
    )
    ctx.restore()
  }

  private axes(ctx: CanvasRenderingContext2D, cam: Camera, g: Geometry, w: number, h: number, turning: boolean, roomy: boolean) {
    const c = ink()
    const m = this.m
    const [hx, hy, hz] = this.half
    const [nx, nz] = nearCorner(cam)
    const taken = new Labels()
    /** Text just outside an edge: `at` on the edge, `out` a step away from the box. */
    const label = (s: string, at: Vec3, out: Vec3, gap: number, color: string, font?: Font, force = false) => {
      const p = project(cam, at)
      const q = project(cam, out)
      const len = Math.hypot(q[0] - p[0], q[1] - p[1]) || 1
      const ux = (q[0] - p[0]) / len
      const uy = (q[1] - p[1]) / len
      const align: Align = Math.abs(ux) < 0.35 ? 'center' : ux > 0 ? 'left' : 'right'
      setFont(ctx, font ?? FONT)
      const tw = ctx.measureText(s).width
      let x = p[0] + ux * gap
      if (align === 'left') x = Math.min(x, w - 4 - tw)
      if (align === 'right') x = Math.max(x, 4 + tw)
      const y = p[1] + uy * gap + (align === 'center' ? uy * 4 : 0)
      if (x < 4 || x > w - 4 || y < 6 || y > h - 6) return
      if (!taken.text(ctx, s, x, y, align, font) && !force) return
      line(ctx, p[0], p[1], p[0] + ux * 4, p[1] + uy * 4, c.strong)
      text(ctx, s, x, y, color, align, font)
    }
    // edges nearest to the eye carry the horizontal axes
    const edge = (a: Vec3, b: Vec3) => {
      const p = project(cam, a)
      const q = project(cam, b)
      line(ctx, p[0], p[1], q[0], q[1], c.edge)
    }
    edge([-hx, -hy, nz * hz], [hx, -hy, nz * hz])
    edge([nx * hx, -hy, -hz], [nx * hx, -hy, hz])

    // IV on the outer left edge of the box
    const left = project(cam, [nx * hx, 0, -nz * hz])[0] < project(cam, [-nx * hx, 0, nz * hz])[0]
    const v: [number, number] = left ? [nx, -nz] : [-nx, nz]
    const tall = Math.abs(project(cam, [v[0] * hx, hy, v[1] * hz])[1] - project(cam, [v[0] * hx, -hy, v[1] * hz])[1])
    if (tall > 46) {
      const s = m.scale!
      const every = Math.max(1, Math.ceil((s.ticks.length * 13) / tall))
      edge([v[0] * hx, -hy, v[1] * hz], [v[0] * hx, hy, v[1] * hz])
      // whole or not at all: zoomed in, the box reaches past the panel
      const iv = (name: string, x: number, y: number, color: string, font = FONT) => {
        setFont(ctx, font)
        if (x - ctx.measureText(name).width < 2 || x > w - 2 || y < 6 || y > h - 6) return
        if (taken.text(ctx, name, x, y, 'right', font)) text(ctx, name, x, y, color, 'right', font)
      }
      s.ticks.forEach((t, i) => {
        if (i % every || (i === 0 && s.ticks.length > 3)) return
        const p = project(cam, [v[0] * hx, this.y(t), v[1] * hz])
        line(ctx, p[0] - 4, p[1], p[0], p[1], c.strong)
        iv(ivTick(t, s) + '%', p[0] - IV_GAP, p[1], c.muted)
      })
      const top = project(cam, [v[0] * hx, hy, v[1] * hz])
      if (roomy) iv('IV', top[0] - IV_GAP, top[1] - 15, c.text, FONT_TITLE)
    }

    // expirations, the selected one first so it always has its label
    const sel = m.selected()?.slice
    const ends = [m.slices[0], m.slices[m.slices.length - 1]]
    const order = [...new Set([sel, ...m.compared(), ...ends, ...m.slices])].filter((s) => s !== undefined)
    for (const sl of order) {
      const z = this.z(sl.days, g.tDomain)
      const color = sl === sel ? c.accent : sl.state === 'empty' ? c.dim : c.muted
      const s = sl.state === 'empty' ? `${dateText(sl.date, sl.dte)} · no quotes` : roomy ? expiryText(sl) : `${sl.dte}d`
      label(s, [nx * hx, -hy, z], [nx * hx * 1.2, -hy, z], 9, color, sl === sel ? FONT_BOLD : undefined)
    }
    const e = m.earnings
    if (e) {
      const u = unit(timePos(e.days), g.tDomain)
      if (u > 0 && u < 1) {
        const p = project(cam, [-nx * hx, hy, this.z(e.days, g.tDomain)])
        badgeE(ctx, p[0], p[1] - 9)
      }
    }
    if (!turning) {
      const title: Vec3 = [0, -hy, nz * hz]
      for (const t of axisTicks(m.axis, g.xDomain, 7)) {
        const x = hx * (2 * unit(t.pos, g.xDomain) - 1)
        label(t.label, [x, -hy, nz * hz], [x, -hy, nz * hz * 1.2], 9, c.muted)
      }
      if (roomy) label(AXIS_TITLE[m.axis], title, [0, -hy, nz * hz * 1.2], 40, c.text, FONT_TITLE)
    }
  }

  /** The selected point, and the hovered one with lines down to the axes it is read from. */
  private marks(ctx: CanvasRenderingContext2D, cam: Camera, g: Geometry, w: number, h: number) {
    const c = ink()
    const m = this.m
    const [hx, hy, hz] = this.half
    const [nx, nz] = nearCorner(cam)
    const where = (ref: PointRef) => g.points.find((p) => p.ref.key === ref.key && p.ref.strike === ref.strike)?.at
    const ring = (at: Vec3, color: string) => {
      const [x, y] = project(cam, at)
      ctx.beginPath()
      ctx.arc(x, y, 5.5, 0, Math.PI * 2)
      ctx.strokeStyle = c.halo
      ctx.lineWidth = 4
      ctx.stroke()
      ctx.strokeStyle = color
      ctx.lineWidth = 1.75
      ctx.stroke()
      return [x, y]
    }
    const drop = (at: Vec3, color: string) => {
      const seg = (a: Vec3, b: Vec3, dash: number[]) => {
        const p = project(cam, a)
        const q = project(cam, b)
        line(ctx, p[0], p[1], q[0], q[1], color, 1, dash)
      }
      const floor: Vec3 = [at[0], -hy, at[2]]
      seg(at, floor, [])
      seg(floor, [at[0], -hy, nz * hz], [3, 3])
      seg(floor, [nx * hx, -hy, at[2]], [3, 3])
    }
    const sel = m.selected()
    const on = sel?.point && where({ key: sel.slice.key, strike: sel.point.strike })
    const hover = m.hover && m.at(m.hover)
    const over = m.hover && where(m.hover)
    if (on && sel?.point) {
      drop(on, css(rgbOf(c.accent), 0.5))
      const [x, y] = ring(on, c.accent)
      // out of the picture, zoomed in: its tag would be cut
      if (!over && y > 0 && y < h) tag(ctx, `${strikeText(sel.point.strike)}  ${pct(sel.point.iv)}%`, x, y < 27 ? Math.min(y + 19, h - 9) : y - 19, { fg: c.plateInk, bg: c.accent, x0: 4, x1: w - 4 })
    }
    if (over && hover) {
      drop(over, c.veil(0.55))
      const [x, y] = ring(over, c.bright)
      tag(ctx, `${dateText(hover.slice.date, hover.slice.dte)}  ${strikeText(hover.point.strike)}  ${pct(hover.point.iv)}%`, x, y < 27 ? Math.min(y + 19, h - 9) : y - 19, { fg: c.plateInk, bg: c.plate, x0: 4, x1: w - 4 })
    }
  }
}

/** The strikes of a quoted row that the sheet touches. */
function sheetReach(sheet: Sheet, pos: number): [number, number] | undefined {
  const r = sheet.nodes.findIndex((row) => row[0].pos === pos)
  const touched = (c: number) => [r - 1, r].some((i) => (sheet.cells[i]?.[c] ?? CELL.none) !== CELL.none)
  let reach: [number, number] | undefined
  if (r >= 0) sheet.nodes[r].slice(1).forEach((n, c) => touched(c) && (reach = [reach?.[0] ?? sheet.nodes[r][c].strike, n.strike]))
  return reach
}
/** Does a rib run past the sheet, over the dark room? It needs a lighter line there. */
const bare = (a: number, b: number, reach: [number, number] | undefined) => !reach || (a + b) / 2 < reach[0] || (a + b) / 2 > reach[1]

/** The earnings badge, as on the option chain. */
export function badgeE(ctx: CanvasRenderingContext2D, x: number, y: number) {
  const c = ink()
  ctx.fillStyle = c.panel2
  ctx.fillRect(Math.round(x) - 7, Math.round(y) - 7, 14, 14)
  ctx.strokeStyle = c.muted
  ctx.lineWidth = 1
  ctx.strokeRect(Math.round(x) - 6.5, Math.round(y) - 6.5, 13, 13)
  text(ctx, 'E', Math.round(x) + 0.5, Math.round(y) + 0.5, c.text, 'center', FONT_BOLD)
}
