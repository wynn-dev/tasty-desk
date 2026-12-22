// The volatility surface as a sheet you turn with a finger. Skia has no depth
// buffer here, so the strips are painted from the far side to the near side;
// neighbouring cells of one shade share a path. Nothing renders in React while
// it turns: the angles are values the draw reads. Frame rates are in
// docs/PERFORMANCE.md.
import { axisPos, axisTicks, buildSheet, CELL, ivRange, stableScale, timePos, type Scale, type Sheet, type Slice, type SlicePoint } from '@tasty-desk/core/options'
import { Gestures, useGesture } from 'one/gestures'
import * as UI from 'one/ui'
import { useValue, type Value } from 'one/values'
import { useEffect, useMemo, useRef } from 'react'
import { order, projector, START_VIEW, turn, type View } from '../../lib/surface3d'
import type { SkContext } from '../grid/CanvasGrid'
import { box, dot, label, line, polyline, ring } from '../grid/ink'
import { color, textCache, type GridPalette } from '../grid/textCache'
import { pctLabel, rampCss } from './paint'

const COLUMNS = 26
const SUB = 3
const SHADES = 28

export interface SurfaceModel {
  sheet: Sheet
  scale: Scale
  /** expiration axis: position range and labels */
  lo: number
  hi: number
  rows: { key: string; pos: number; label: string }[]
  /** delta axis positions */
  left: number
  right: number
}

export function surfaceModel(slices: readonly Slice[], date: (s: Slice) => string, prev?: Scale): SurfaceModel | undefined {
  const sheet = buildSheet(slices, COLUMNS, SUB)
  const r = ivRange(slices)
  if (!sheet.nodes.length || !r) return undefined
  const first = sheet.nodes[0]
  const last = sheet.nodes[sheet.nodes.length - 1]
  let left = Infinity
  let right = -Infinity
  for (const row of sheet.nodes) {
    left = Math.min(left, axisPos('delta', row[0].delta))
    right = Math.max(right, axisPos('delta', row[row.length - 1].delta))
  }
  return {
    sheet,
    scale: stableScale(prev, r[0], r[1], 4),
    lo: first[0].pos,
    hi: last[0].pos,
    rows: slices.filter((s) => s.state !== 'empty').map((s) => ({ key: s.key, pos: timePos(s.days), label: date(s) })),
    left,
    right
  }
}

export function paintSurface(c: SkContext, m: SurfaceModel, view: View, selected: string, sel: SlicePoint | undefined, w: number, h: number, pal: GridPalette, dark: boolean) {
  const D = UI.Drawing
  box(c, 0, 0, w, h, pal.panel)
  const p = projector(view, w, h)
  const U = (delta: number) => (axisPos('delta', delta) - m.left) / (m.right - m.left || 1)
  const V = (pos: number) => (pos - m.lo) / (m.hi - m.lo || 1)
  const Z = (iv: number) => (iv - m.scale.lo) / (m.scale.hi - m.scale.lo)

  // floor, the two walls behind the sheet, and their scales
  const farV = p.rowsDown ? 1 : 0
  const farU = p.colsDown ? 1 : 0
  const nearV = 1 - farV
  const nearU = 1 - farU
  const seg = (a: [number, number], b: [number, number], col: string, width = 1) => line(c, a[0], a[1], b[0], b[1], col, width)
  const ticks = axisTicks('delta', [m.left, m.right])
  for (const t of ticks) {
    const u = (t.pos - m.left) / (m.right - m.left || 1)
    seg(p.at(u, 0, 0), p.at(u, 1, 0), pal.line)
    seg(p.at(u, farV, 0), p.at(u, farV, 1), pal.line)
  }
  for (const r of m.rows) seg(p.at(0, V(r.pos), 0), p.at(1, V(r.pos), 0), pal.line)
  for (const t of m.scale.ticks) {
    const z = Z(t)
    seg(p.at(0, farV, z), p.at(1, farV, z), pal.line)
    seg(p.at(farU, 0, z), p.at(farU, 1, z), pal.line)
  }

  // the sheet, far strips first
  const nodes = m.sheet.nodes
  const screen = nodes.map((row) => row.map((n) => p.at(U(n.delta), V(n.pos), Z(n.iv))))
  const cols = nodes[0].length - 1
  const across = order(cols, p.colsDown)
  const paint = textCache.fillPaint()
  paint.setAntiAlias(false) // no seams between neighbouring cells
  const at = m.rows.findIndex((r) => r.key === selected)
  const selRow = at < 0 ? -1 : nodes.findIndex((row) => Math.abs(row[0].pos - m.rows[at].pos) < 1e-6)
  const mark = () => {
    paint.setAntiAlias(true)
    polyline(c, screen[selRow], pal.accent, 2.25)
    paint.setAntiAlias(false)
  }
  const strips = order(nodes.length - 1, p.rowsDown)
  // the line on the far edge goes under the first strip
  if (selRow >= 0 && selRow === (p.rowsDown ? nodes.length - 1 : 0)) mark()
  for (const r of strips) {
    let b = D.PathBuilder.Make()
    let run = -1
    const flush = () => {
      if (run < 0) return
      const path = b.build()
      const kind = run >> 8
      paint.setColor(color(rampCss((run & 255) / (SHADES - 1), dark)))
      if (kind !== CELL.quoted) paint.setAlphaf(kind === CELL.stale ? 0.55 : 0.3)
      c.drawPath(path, paint)
      path.dispose()
      b.dispose()
      b = D.PathBuilder.Make()
    }
    for (const j of across) {
      const iv = (nodes[r][j].iv + nodes[r][j + 1].iv + nodes[r + 1][j].iv + nodes[r + 1][j + 1].iv) / 4
      const shade = Math.max(0, Math.min(SHADES - 1, Math.round(Z(iv) * (SHADES - 1))))
      const id = (m.sheet.cells[r][j] << 8) | shade
      if (id !== run) {
        flush()
        run = id
      }
      const s0 = screen[r]
      const s1 = screen[r + 1]
      b.moveTo(s0[j][0], s0[j][1]).lineTo(s0[j + 1][0], s0[j + 1][1]).lineTo(s1[j + 1][0], s1[j + 1][1]).lineTo(s1[j][0], s1[j][1]).close()
    }
    flush()
    b.dispose()
    // mesh: lines of constant delta over this strip, and its near edge when that is an expiration
    const near = p.rowsDown ? r : r + 1
    paint.setAntiAlias(true)
    for (let j = 0; j <= cols; j += 2) line(c, screen[r][j][0], screen[r][j][1], screen[r + 1][j][0], screen[r + 1][j][1], pal.panel, 0.75, 0.4)
    if (near % SUB === 0) polyline(c, screen[near], pal.panel, 0.9, 0.7)
    paint.setAntiAlias(false)
    if (near === selRow) mark()
  }
  paint.setAntiAlias(true)
  // over the sheet: the selected strike shows from behind it too
  if (selRow >= 0 && sel?.delta !== undefined) {
    const q = p.at(U(sel.delta), V(nodes[selRow][0].pos), Z(sel.iv))
    dot(c, q[0], q[1], 5, pal.panel)
    ring(c, q[0], q[1], 5, pal.accent, 2)
  }

  // scales on the near edges, over everything
  const push = (q: [number, number], from: [number, number], by: number): [number, number] => {
    const dx = q[0] - from[0]
    const dy = q[1] - from[1]
    const l = Math.hypot(dx, dy) || 1
    return [q[0] + (dx / l) * by, q[1] + (dy / l) * by]
  }
  const names: [number, number][] = []
  // a name is left out where it would run into one already written
  const free = (q: [number, number], dx: number) => {
    if (names.some((n) => Math.abs(n[0] - q[0]) < dx && Math.abs(n[1] - q[1]) < 12)) return false
    names.push(q)
    return true
  }
  const middle = (a: { label: string }, b: { label: string }) => Number(b.label === 'ATM') - Number(a.label === 'ATM')
  for (const t of [...ticks].sort(middle)) {
    const u = (t.pos - m.left) / (m.right - m.left || 1)
    const q = push(p.at(u, nearV, 0), p.at(u, farV, 0), 13)
    if (free(q, 30)) label(c, t.label, q[0], q[1], pal.muted, 9.5, 'center')
  }
  for (const r of [...m.rows].sort((a, b) => Number(b.key === selected) - Number(a.key === selected))) {
    const q = push(p.at(nearU, V(r.pos), 0), p.at(farU, V(r.pos), 0), 18)
    const on = r.key === selected
    if (free(q, 46)) label(c, r.label, q[0], q[1], on ? pal.accent : pal.muted, 9.5, 'center', on ? 700 : 500)
  }
  // IV on the left upright edge of the walls: nothing is ever drawn outside it
  const [su, sv] = p.at(farU, nearV, 0)[0] < p.at(nearU, farV, 0)[0] ? [farU, nearV] : [nearU, farV]
  for (const t of m.scale.ticks) {
    const q = p.at(su, sv, Z(t))
    if (free([q[0] - 18, q[1]], 30)) label(c, pctLabel(t, m.scale.step), q[0] - 6, q[1], pal.muted, 9.5, 'right')
  }
}

export function Surface3D(p: { model: SurfaceModel; selected: string; sel?: SlicePoint; w: number; h: number; pal: GridPalette; dark: boolean; spin?: Value<number> }) {
  const view = useRef<View>(START_VIEW)
  const start = useRef<View>(START_VIEW)
  const turned = useValue(0)
  const props = useRef(p)
  props.current = p
  useEffect(() => {
    turned.set(turned.get() + 1)
  })
  const signals = useMemo(() => (p.spin ? [turned, p.spin] : [turned]), [turned, p.spin])
  const gestures = useGesture(
    useMemo(() => {
      const to = (v: View) => {
        view.current = v
        turned.set(turned.get() + 1)
      }
      return Gestures.race(
        Gestures.pan({
          minDist: 3,
          onStart: () => {
            start.current = view.current
          },
          onChange: (e) => to(turn(start.current, e.translation.x, e.translation.y))
        }),
        Gestures.tap({ taps: 2, onEnd: (_, ok) => ok && to(START_VIEW) })
      )
    }, [turned])
  )
  const draw = (c: SkContext) => {
    const q = props.current
    const v = q.spin ? { yaw: q.spin.get(), pitch: view.current.pitch } : view.current
    paintSurface(c, q.model, v, q.selected, q.sel, q.w, q.h, q.pal, q.dark)
  }
  return (
    <div style={{ position: 'relative', width: p.w, height: p.h }} data-testid="vol-surface-3d">
      <UI.Canvas width={p.w} height={p.h} signals={signals} draw={draw} />
      <div ref={gestures} style={{ position: 'absolute', left: 0, top: 0, width: p.w, height: p.h }} />
    </div>
  )
}
