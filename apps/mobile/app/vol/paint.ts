// The flat volatility charts, painted with Skia. One rule for colour: greys
// for the data, amber for the selected expiration and strike, nothing else.
// Every line is named where it is drawn, so no key is needed.
import {
  axisTicks,
  decimalsOf,
  earningsDays,
  fitSlice,
  ivColor,
  luminance,
  SURFACE_FLAG,
  skewByExpiry,
  stableScale,
  sviVol,
  termStructure,
  timeDomain,
  timePos,
  type Scale,
  type Slice,
  type SlicePoint,
  type SviFit
} from '@tasty-desk/core/options'
import { distance, placeName, type Box, type Line } from '../../lib/lineNames'
import { heatDeltas, namedRows } from '../../lib/vol'
import type { SkContext } from '../grid/CanvasGrid'
import { box, dash, dashed, dot, label, line, polyline, ring, textWidth, type Points } from '../grid/ink'
import type { GridPalette } from '../grid/textCache'
import { px } from '../../lib/format'

export interface Plot {
  x0: number
  x1: number
  y0: number
  y1: number
}

export const plotOf = (w: number, h: number): Plot => ({ x0: 16, x1: w - 48, y0: 20, y1: h - 26 })

const rgb = ([r, g, b]: readonly number[]) => `rgb(${r},${g},${b})`
/** The IV ramp; on a light screen it runs the other way, so high IV stands out on both. */
export const rampColor = (u: number, dark: boolean) => ivColor(dark ? u : 1 - u)
export const rampCss = (u: number, dark: boolean) => rgb(rampColor(u, dark))
export const inkOn = (u: number, dark: boolean) => (luminance(rampColor(u, dark)) > 0.28 ? '#111111' : '#e6e6e6')

/** 17.5%, 20%: as many decimals as the step needs, so no tick is rounded onto another. */
export const pctLabel = (v: number, step: number) => `${(v * 100).toFixed(decimalsOf(step * 100))}%`

function frame(c: SkContext, w: number, h: number, pal: GridPalette) {
  box(c, 0, 0, w, h, pal.panel)
}

/** On whole points, where a hairline is sharp. */
const tickY = (y: number) => Math.round(y) + 0.5

function yAxis(c: SkContext, p: Plot, s: Scale, pal: GridPalette, text: (v: number) => string): (v: number) => number {
  const Y = (v: number) => p.y1 - ((v - s.lo) / (s.hi - s.lo)) * (p.y1 - p.y0)
  for (const t of s.ticks) {
    const y = tickY(Y(t))
    line(c, p.x0, y, p.x1, y, pal.line)
    label(c, text(t), p.x1 + 6, y, pal.muted, 11)
  }
  return Y
}

/** Where the names stand now, by what they name: a live update moves none that is still clear of the lines. */
export type NamePlaces = Map<string, Box>

/** The height of a name's letters. */
const NAME = 11

const upright = (x: number, y0: number, y1: number): Line => [[x, y0], [x, y1]]
/** A line with the ring of what is picked on it: names keep off both. */
const beside = (x: number, y0: number, y1: number): Line[] => [upright(x - 5, y0, y1), upright(x + 5, y0, y1)]

/** Writes the names of lines, each beside its own and clear of every other. */
function namer(c: SkContext, p: Plot, s: Scale, Y: (v: number) => number, places: NamePlaces) {
  const names: Box[] = []
  const rules: Line[] = s.ticks.map((t) => [[p.x0, tickY(Y(t))], [p.x1, tickY(Y(t))]])
  const within = { x: 2, y: 2, w: p.x1 - 2, h: p.y1 - 4 }
  return {
    rules,
    names,
    name(text: string, own: Line, lines: readonly Line[], col: string, from: 'left' | 'right', under = false) {
      const at = placeName(own, Math.ceil(textWidth(text, NAME)), NAME, { within, lines, rules, names }, from, under, places.get(text))
      if (!at) return void places.delete(text)
      places.set(text, at)
      names.push(at)
      label(c, text, at.x, at.y + at.h / 2, col, NAME)
    }
  }
}

const TIME_TICKS: [number, string][] = [
  [1, '1d'],
  [7, '7d'],
  [14, '14d'],
  [30, '30d'],
  [60, '60d'],
  [90, '90d'],
  [180, '6m'],
  [365, '1y'],
  [730, '2y'],
  [1095, '3y']
]

function timeAxis(c: SkContext, p: Plot, slices: readonly { days: number }[], pal: GridPalette): (days: number) => number {
  const [a, b] = timeDomain(slices)
  const pad = 10
  const X = (d: number) => p.x0 + pad + ((timePos(d) - a) / (b - a)) * (p.x1 - p.x0 - pad * 2)
  let last = -Infinity
  for (const [d, t] of TIME_TICKS) {
    const x = X(d)
    if (x < p.x0 || x > p.x1 || x - last < 34) continue
    last = x
    label(c, t, x, p.y1 + 14, pal.muted, 11, 'center')
  }
  return X
}

// ------------------------------------------------------------------ smile

export interface SmileModel {
  slice: Slice
  fit?: SviFit
  lo: number
  hi: number
  scale: Scale
  /** neighbouring expirations, for context */
  others: Slice[]
  /** their dates */
  names: string[]
}

export function smileModel(slices: readonly Slice[], slice: Slice, date: (s: Slice) => string, prev?: Scale): SmileModel | undefined {
  const pts = slice.pts
  if (pts.length < 2) return undefined
  const lo = pts[0].strike
  const hi = pts[pts.length - 1].strike
  let a = Infinity
  let b = -Infinity
  for (const p of pts) {
    a = Math.min(a, p.iv, p.bid !== undefined ? Math.max(p.bid, p.iv * 0.85) : p.iv)
    b = Math.max(b, p.iv, p.ask !== undefined ? Math.min(p.ask, p.iv * 1.15) : p.iv)
  }
  const i = slices.indexOf(slice)
  const others = [slices[i - 1], slices[i + 1]].filter((s): s is Slice => !!s && s.pts.length > 1)
  return { slice, fit: fitSlice(slice), lo, hi, scale: stableScale(prev, a, b, 4), others, names: others.map(date) }
}

export const smileX = (m: SmileModel, p: Plot) => (k: number) => p.x0 + 8 + ((k - m.lo) / (m.hi - m.lo)) * (p.x1 - p.x0 - 16)
export const smileStrikeAt = (m: SmileModel, p: Plot, x: number) => m.lo + ((x - p.x0 - 8) / (p.x1 - p.x0 - 16)) * (m.hi - m.lo)

export function paintSmile(c: SkContext, m: SmileModel, sel: SlicePoint | undefined, w: number, h: number, pal: GridPalette, places: NamePlaces) {
  frame(c, w, h, pal)
  const p = plotOf(w, h)
  const X = smileX(m, p)
  const s = m.slice
  const clampX = (x: number) => Math.min(p.x1, Math.max(p.x0, x))
  // the 1σ range by this expiration
  const range = s.spot && s.expectedMove ? [clampX(X(s.spot - s.expectedMove)), clampX(X(s.spot + s.expectedMove))] : undefined
  if (range) box(c, range[0], p.y0, range[1] - range[0], p.y1 - p.y0, pal.itm)
  const Y = yAxis(c, p, m.scale, pal, (v) => pctLabel(v, m.scale.step))
  const inside = (v: number) => Math.min(p.y1, Math.max(p.y0, Y(v)))
  for (const t of axisTicks('strike', [m.lo, m.hi], Math.max(3, Math.floor((p.x1 - p.x0) / 62)))) {
    // the price stands among the strikes, and none is written into it
    if (s.spot && Math.abs(X(t.pos) - X(s.spot)) < 42) continue
    label(c, t.label, X(t.pos), p.y1 + 14, pal.muted, 11, 'center')
  }
  if (s.spot) {
    dash(c, X(s.spot), p.y0, p.y1 - p.y0, true, pal.stale, 3, 3)
    label(c, px(s.spot), X(s.spot), p.y1 + 14, pal.accent, 11, 'center', 700)
  }
  // neighbours: curves only, cut to the plot
  const others = m.others.map((o): Points => o.pts.map((q) => (q.strike < m.lo || q.strike > m.hi || q.iv < m.scale.lo || q.iv > m.scale.hi ? null : [X(q.strike), Y(q.iv)])))
  for (const pts of others) polyline(c, pts, pal.stale, 1, 0.7)
  // bid to ask in volatility
  for (const q of s.pts) {
    if (q.bid === undefined || q.ask === undefined) continue
    const x = X(q.strike)
    line(c, x, inside(q.bid), x, inside(q.ask), pal.accent, 3, 0.28)
  }
  const curve: [number, number][] = []
  if (m.fit) {
    const n = 64
    for (let i = 0; i <= n; i++) {
      const k = m.lo + (i / n) * (m.hi - m.lo)
      curve.push([X(k), inside(sviVol(m.fit, Math.log(k / s.spot!)))])
    }
  } else for (const q of s.pts) curve.push([X(q.strike), Y(q.iv)])
  polyline(c, curve, pal.accent, 1.75)
  if (sel) line(c, X(sel.strike), 0, X(sel.strike), Y(sel.iv), pal.accent, 1, 0.55)
  for (const q of s.pts) {
    if (q.flag === SURFACE_FLAG.live) dot(c, X(q.strike), Y(q.iv), 2, pal.accent)
    else if (q.flag === SURFACE_FLAG.stale) ring(c, X(q.strike), Y(q.iv), 2, pal.stale, 1)
  }
  if (sel) {
    dot(c, X(sel.strike), Y(sel.iv), 5, pal.panel)
    ring(c, X(sel.strike), Y(sel.iv), 5, pal.accent, 2)
  }
  const { name, rules, names } = namer(c, p, m.scale, Y, places)
  if (s.spot) rules.push(upright(X(s.spot), p.y0, p.y1))
  if (sel) rules.push(...beside(X(sel.strike), 0, Y(sel.iv) + 6))
  for (const q of s.pts) if (q.bid !== undefined && q.ask !== undefined) rules.push(upright(X(q.strike), inside(q.bid), inside(q.ask)))
  // the range's own name is in one of its corners
  if (range) {
    const tw = Math.ceil(textWidth('1σ', NAME))
    const corners = [p.y1 - 16, p.y0 + 4].flatMap((y) => [range[0] + 5, range[1] - 5 - tw].map((x) => ({ x, y, w: tw, h: NAME })))
    const at = corners.find((b) => [curve, ...others, ...rules].every((l) => distance(l, b) >= 2))
    if (at) {
      names.push(at)
      label(c, '1σ', at.x, at.y + NAME / 2, pal.muted, NAME)
    }
  }
  // the nearer one is named at its left end, the later one at its right
  others.forEach((own, i) => name(m.names[i], own, [curve, ...others.filter((o) => o !== own)], pal.muted, m.others[i].days < s.days ? 'left' : 'right'))
}

// ------------------------------------------------------------------ term structure and skew

export interface TimeModel {
  days: { key: string; days: number }[]
  scale: Scale
  lines: { name: string; width: number; tone: 'text' | 'muted'; dashed?: boolean; dots?: boolean; values: (number | undefined)[]; flags?: number[] }[]
  /** zero line, for signed values */
  zero?: boolean
  /** flat reference */
  level?: { value: number; label: string }
  event?: { days: number; label: string }
}

const range = (v: (number | undefined)[]) => {
  const f = v.filter((x): x is number => x !== undefined && Number.isFinite(x))
  return f.length ? ([Math.min(...f), Math.max(...f)] as const) : undefined
}

export function termModel(slices: readonly Slice[], o: { hv30?: number; earnings?: { date?: string; timeOfDay?: string }; now: number }, prev?: Scale): TimeModel | undefined {
  const t = termStructure(slices)
  const iv = t.map((x) => x.iv)
  const forward = t.map((x) => x.forward)
  const r = range([...iv, ...forward, o.hv30])
  if (!r || !range(iv)) return undefined
  const days = o.earnings?.date ? earningsDays(o.earnings.date, o.earnings.timeOfDay, o.now) : -1
  return {
    days: t,
    scale: stableScale(prev, r[0], r[1], 4),
    lines: [
      { name: 'Forward', width: 1.25, tone: 'muted', dashed: true, values: forward },
      { name: 'At the money', width: 2, tone: 'text', dots: true, values: iv, flags: t.map((x) => x.flag) }
    ],
    level: o.hv30 !== undefined ? { value: o.hv30, label: 'HV 30' } : undefined,
    event: days >= 0 && days <= t[t.length - 1].days ? { days, label: 'Earnings' } : undefined
  }
}

export function skewModel(slices: readonly Slice[], prev?: Scale): TimeModel | undefined {
  const t = skewByExpiry(slices)
  const skew = t.map((x) => x.skew)
  const fly = t.map((x) => x.fly)
  if (!range(skew)) return undefined
  const [a, b] = range([...skew, ...fly, 0])!
  return {
    days: t,
    scale: stableScale(prev, a, b, 4),
    zero: true,
    lines: [
      { name: 'Butterfly', width: 1.25, tone: 'muted', dashed: true, values: fly },
      { name: 'Skew', width: 2, tone: 'text', dots: true, values: skew, flags: t.map((x) => x.flag) }
    ]
  }
}

export function timeX(m: TimeModel, p: Plot): (days: number) => number {
  const [a, b] = timeDomain(m.days)
  return (d) => p.x0 + 10 + ((timePos(d) - a) / (b - a)) * (p.x1 - p.x0 - 20)
}

export function paintTime(c: SkContext, m: TimeModel, selected: string, w: number, h: number, pal: GridPalette, places: NamePlaces) {
  frame(c, w, h, pal)
  const p = plotOf(w, h)
  const Y = yAxis(c, p, m.scale, pal, (v) => (m.zero ? `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v * 100).toFixed(decimalsOf(m.scale.step * 100))}` : pctLabel(v, m.scale.step)))
  const X = timeAxis(c, p, m.days, pal)
  if (m.zero) line(c, p.x0, Y(0), p.x1, Y(0), pal.stale, 1)
  if (m.event) dash(c, X(m.event.days), p.y0, p.y1 - p.y0, true, pal.muted, 3, 3)
  if (m.level) dash(c, p.x0, Y(m.level.value), p.x1 - p.x0, false, pal.muted, 2, 3)
  const at = m.days.findIndex((d) => d.key === selected)
  if (at >= 0) line(c, X(m.days[at].days), 0, X(m.days[at].days), p.y1, pal.accent, 1, 0.55)
  const lines = m.lines.map((l): Points => m.days.map((d, i) => (l.values[i] === undefined ? null : [X(d.days), Y(l.values[i]!)])))
  m.lines.forEach((l, n) => {
    const pts = lines[n]
    polyline(c, l.dashed ? dashed(pts) : pts, l.tone === 'text' ? pal.text : pal.muted, l.width)
    if (l.dots)
      pts.forEach((q, i) => {
        if (!q) return
        if (l.flags && l.flags[i] !== SURFACE_FLAG.live) {
          dot(c, q[0], q[1], 3, pal.panel)
          ring(c, q[0], q[1], 3, pal.stale, 1.25)
        } else dot(c, q[0], q[1], 3, pal.text)
      })
  })
  const { name, rules } = namer(c, p, m.scale, Y, places)
  const level: Line | undefined = m.level && [[p.x0, Y(m.level.value)], [p.x1, Y(m.level.value)]]
  const event = m.event && upright(X(m.event.days), p.y0, p.y1)
  if (m.zero) rules.push([[p.x0, Y(0)], [p.x1, Y(0)]])
  if (at >= 0) rules.push(...beside(X(m.days[at].days), 0, p.y1))
  if (m.event && event) name(m.event.label, event, lines, pal.muted, 'left')
  // each line's name at its end, the upper one over it and the lower one under
  const end = (n: number) => lines[n].findLast((q) => q)?.[1] ?? 0
  const flat = [level, event].filter((l) => l !== undefined)
  lines.forEach((own, n) => {
    const under = lines.some((o, k) => o !== own && (end(k) < end(n) || (end(k) === end(n) && k < n)))
    name(m.lines[n].name, own, [...lines.filter((o) => o !== own), ...flat], m.lines[n].tone === 'text' ? pal.text : pal.muted, 'right', under)
  })
  if (m.level && level) name(m.level.label, level, event ? [...lines, event] : lines, pal.muted, 'left')
  if (at >= 0)
    for (const l of m.lines) {
      const v = l.values[at]
      if (v === undefined || !l.dots) continue
      dot(c, X(m.days[at].days), Y(v), 5.5, pal.panel)
      ring(c, X(m.days[at].days), Y(v), 5, pal.accent, 2)
    }
}

// ------------------------------------------------------------------ heatmap

export interface HeatModel {
  rows: { key: string; label: string }[]
  cols: { delta: number; label: string }[]
  /** undefined: not quoted there */
  cells: ({ iv: number; stale: boolean } | undefined)[][]
  lo: number
  hi: number
}

const deltaHead = (d: number) => {
  const v = Math.round(d * 100)
  return v === 50 ? 'ATM' : v > 50 ? `${100 - v}P` : `${v}C`
}

export const HEAT = { left: 70, top: 24, pad: 12 }

export function heatModel(slices: readonly Slice[], at: (s: Slice, callDelta: number) => { iv: number; flag: number } | undefined, date: (s: Slice) => string, w: number): HeatModel | undefined {
  const deltas = heatDeltas(w)
  const cells = slices.map((s) =>
    deltas.map((d) => {
      const v = at(s, d)
      return v ? { iv: v.iv, stale: v.flag === SURFACE_FLAG.stale } : undefined
    })
  )
  const r = range(cells.flat().map((x) => x?.iv))
  if (!r) return undefined
  // a column nothing is quoted in only takes room
  const keep = deltas.map((_, i) => cells.some((row) => row[i]))
  return {
    rows: slices.map((s) => ({ key: s.key, label: date(s) })),
    cols: deltas.filter((_, i) => keep[i]).map((d) => ({ delta: d, label: deltaHead(d) })),
    cells: cells.map((row) => row.filter((_, i) => keep[i])),
    lo: r[0],
    hi: r[1]
  }
}

export function heatGeometry(m: HeatModel, w: number, h: number) {
  const cw = (w - HEAT.left - HEAT.pad) / m.cols.length
  const rh = Math.min(40, (h - HEAT.top - HEAT.pad) / m.rows.length)
  return {
    cw,
    rh,
    hit(x: number, y: number) {
      const r = Math.floor((y - HEAT.top) / rh)
      if (r < 0 || r >= m.rows.length) return null
      return { r, c: Math.min(m.cols.length - 1, Math.floor((x - HEAT.left) / cw)) }
    }
  }
}

export function paintHeat(c: SkContext, m: HeatModel, selected: string, selDelta: number | undefined, w: number, h: number, pal: GridPalette, dark: boolean) {
  frame(c, w, h, pal)
  const { cw, rh } = heatGeometry(m, w, h)
  m.cols.forEach((col, i) => label(c, col.label, HEAT.left + (i + 0.5) * cw, HEAT.top - 11, col.label === 'ATM' ? pal.text : pal.muted, 11, 'center', 600))
  const named = namedRows(m.rows.length, rh, m.rows.findIndex((x) => x.key === selected))
  m.rows.forEach((row, r) => {
    const y = HEAT.top + r * rh
    const on = row.key === selected
    if (named(r)) label(c, row.label, HEAT.left - 8, y + rh / 2, on ? pal.accent : pal.text, 11.5, 'right', on ? 700 : 500)
    m.cells[r].forEach((v, i) => {
      const x = HEAT.left + i * cw
      if (!v) return void line(c, x + cw / 2 - 3, y + rh / 2, x + cw / 2 + 3, y + rh / 2, pal.faint)
      const u = m.hi > m.lo ? (v.iv - m.lo) / (m.hi - m.lo) : 0.5
      box(c, x + 0.5, y + 0.5, cw - 1, rh - 1, rampCss(u, dark), v.stale ? 0.5 : 1)
      if (rh >= 13) label(c, (v.iv * 100).toFixed(1), x + cw / 2, y + rh / 2, inkOn(u, dark), cw < 30 ? 10 : 11.5, 'center', 600)
    })
  })
  const r = m.rows.findIndex((x) => x.key === selected)
  if (r < 0) return
  const y = HEAT.top + r * rh
  const edge = (x: number, wd: number) => {
    line(c, x, y, x + wd, y, pal.accent, 1.5)
    line(c, x, y + rh, x + wd, y + rh, pal.accent, 1.5)
    line(c, x, y, x, y + rh, pal.accent, 1.5)
    line(c, x + wd, y, x + wd, y + rh, pal.accent, 1.5)
  }
  edge(HEAT.left, cw * m.cols.length)
  if (selDelta === undefined) return
  let best = 0
  m.cols.forEach((col, i) => Math.abs(col.delta - selDelta) < Math.abs(m.cols[best].delta - selDelta) && (best = i))
  edge(HEAT.left + best * cw, cw)
}

