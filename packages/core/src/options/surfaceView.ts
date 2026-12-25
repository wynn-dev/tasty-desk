// View model of a volatility surface, shared by every client that draws one:
// what was quoted and what was not, axis and colour mapping, sampling a smile
// at a strike or a delta, and the mesh of the 3D sheet. Pure functions.
//
// One rule runs through it: a quoted point is an option whose IV the feed sent.
// Anything between quotes is interpolated and says so, and nothing is ever
// extended past the last quoted strike or the last expiration.

import type { ExpirationKind, SurfaceExpiry, VolSurface } from '../types'
import { normCdf, normInv } from './math'
import { settlementTime } from './expirations'
import { deltaLabel, SURFACE_FLAG } from './surface'
import { fitSvi, type SviFit } from './svi'

const YEAR_DAYS = 365

export interface SlicePoint {
  strike: number
  /** ln(K / spot) */
  k: number
  /** call-equivalent delta (put delta + 1) */
  delta?: number
  iv: number
  /** SURFACE_FLAG: live, interpolated or stale (extrapolated and missing points are dropped) */
  flag: number
  bid?: number
  ask?: number
}

/** One expiration, ready to draw. */
export interface Slice {
  /** `date|root`, stable across updates (the option chain uses the same key) */
  key: string
  date: string
  dte: number
  /** calendar days to settlement, fractional */
  days: number
  t: number
  kind: ExpirationKind
  settlement?: string
  root?: string
  spot?: number
  /** ascending strikes, only within the quoted range */
  pts: SlicePoint[]
  /** strikes in the plan that have no quoted IV */
  missing: number
  /** `empty`: nothing quoted for this expiration */
  state: 'live' | 'stale' | 'empty'
  atmIv?: number
  metricsIv?: number
  expectedMove?: number
}

export const isQuoted = (flag: number) => flag === SURFACE_FLAG.live || flag === SURFACE_FLAG.stale

export function toSlice(e: SurfaceExpiry, fallbackSpot?: number): Slice {
  const spot = e.spot ?? fallbackSpot
  const pts: SlicePoint[] = []
  let quoted = 0
  let stale = 0
  if (spot !== undefined && spot > 0)
    for (let i = 0; i < e.strikes.length; i++) {
      const iv = e.ivs[i]
      const flag = e.flags[i]
      if (iv === null || iv === undefined || !(iv > 0) || flag === SURFACE_FLAG.extrapolated || flag === SURFACE_FLAG.missing) continue
      const p: SlicePoint = { strike: e.strikes[i], k: Math.log(e.strikes[i] / spot), iv, flag }
      const d = e.deltas[i]
      if (d !== null && d !== undefined && Number.isFinite(d)) p.delta = d
      const b = e.bidIvs?.[i]
      const a = e.askIvs?.[i]
      if (b !== null && b !== undefined) p.bid = b
      if (a !== null && a !== undefined) p.ask = a
      if (isQuoted(flag)) quoted++
      if (flag === SURFACE_FLAG.stale) stale++
      pts.push(p)
    }
  return {
    key: `${e.date}|${e.root ?? ''}`,
    date: e.date,
    dte: e.dte,
    days: e.t * YEAR_DAYS,
    t: e.t,
    kind: e.kind,
    settlement: e.settlement,
    root: e.root,
    spot,
    pts: quoted ? pts : [],
    missing: e.strikes.length - quoted,
    state: !quoted ? 'empty' : stale === quoted ? 'stale' : 'live',
    atmIv: quoted ? e.atmIv : undefined,
    metricsIv: e.metricsIv,
    expectedMove: quoted ? e.expectedMove : undefined
  }
}

/** Slices of a surface. When the surface itself is stale (the feed or the server is gone), no quote in it is live any more. */
export function toSlices(s: Pick<VolSurface, 'expiries' | 'spot'> & { state?: VolSurface['state'] }): Slice[] {
  const flags = (f: number[]) => (s.state === 'stale' ? f.map((v) => (v === SURFACE_FLAG.live ? SURFACE_FLAG.stale : v)) : f)
  return s.expiries.map((e) => toSlice({ ...e, flags: flags(e.flags) }, s.spot))
}

// ---------------------------------------------------------------- axes

export type SurfaceAxis = 'strike' | 'moneyness' | 'delta'

/** Value on the horizontal axis: the strike, its distance from spot (0.05 = 5% above), or the call-equivalent delta. */
export function axisValue(axis: SurfaceAxis, p: { strike: number; delta?: number }, spot: number | undefined): number | undefined {
  if (axis === 'strike') return p.strike
  if (axis === 'moneyness') return spot ? p.strike / spot - 1 : undefined
  return p.delta
}

const zOf = (callDelta: number) => normInv(Math.min(0.999, Math.max(0.001, callDelta)))

/**
 * Position of a value along the axis, growing from puts to calls. Strikes and
 * moneyness are linear; delta is spaced by standard deviations (−N⁻¹), so the
 * wings get their room instead of piling up at 0 and 1.
 */
export const axisPos = (axis: SurfaceAxis, value: number) => (axis === 'delta' ? -zOf(value) : value)

/** Position of a point, undefined when the axis needs something it lacks (a delta, a spot). */
export function pointPos(axis: SurfaceAxis, p: { strike: number; delta?: number }, spot: number | undefined): number | undefined {
  const v = axisValue(axis, p, spot)
  return v === undefined ? undefined : axisPos(axis, v)
}

/** Axis positions covered by the quotes. */
export function axisDomain(axis: SurfaceAxis, slices: readonly Slice[]): [number, number] {
  let lo = Infinity
  let hi = -Infinity
  for (const s of slices)
    for (const p of s.pts) {
      const v = pointPos(axis, p, s.spot)
      if (v === undefined) continue
      if (v < lo) lo = v
      if (v > hi) hi = v
    }
  if (hi > lo) return [lo, hi]
  if (hi === lo) return [lo - 0.01 * Math.max(1, Math.abs(lo)), hi + 0.01 * Math.max(1, Math.abs(hi))]
  return axis === 'strike' ? [0, 1] : [-1, 1]
}

export interface AxisTick {
  pos: number
  label: string
}

const DELTA_TICKS = [0.99, 0.95, 0.9, 0.75, 0.5, 0.25, 0.1, 0.05, 0.01]

/** Round-valued ticks inside a domain of positions. */
export function axisTicks(axis: SurfaceAxis, [lo, hi]: readonly [number, number], count = 6): AxisTick[] {
  if (axis === 'delta') return DELTA_TICKS.map((d) => ({ pos: axisPos(axis, d), label: deltaLabel(d) })).filter((t) => t.pos >= lo && t.pos <= hi)
  const { ticks, step } = niceScale(lo, hi, count)
  const dec = decimalsOf(axis === 'strike' ? step : step * 100)
  return ticks
    .filter((v) => v >= lo - 1e-9 && v <= hi + 1e-9)
    .map((v) => ({ pos: v, label: axis === 'strike' ? v.toFixed(dec) : v === 0 ? 'Spot' : `${v > 0 ? '+' : '\u2212'}${Math.abs(v * 100).toFixed(dec)}%` }))
}

/** Decimals a round step needs (0.25 → 2, 5 → 0). */
export function decimalsOf(step: number): number {
  for (let d = 0; d < 6; d++) if (Math.abs(step * 10 ** d - Math.round(step * 10 ** d)) < 1e-6) return d
  return 6
}

/** Position 0..1 of a value in a domain (either direction). */
export const unit = (v: number, [a, b]: readonly [number, number]) => (v - a) / (b - a)

/**
 * Position of a time to expiry on the expiration axis: log(1 + days / 7). Days
 * to a week stay near linear, so dailies are readable next to LEAPS, and 0
 * days maps to 0.
 */
export const timePos = (days: number) => Math.log1p(Math.max(0, days) / 7)
export const timeAtPos = (pos: number) => 7 * Math.expm1(pos)

/** Expiration-axis domain with the first and last expiration at the ends. */
export function timeDomain(slices: readonly { days: number }[]): [number, number] {
  if (!slices.length) return [0, 1]
  const a = timePos(slices[0].days)
  const b = timePos(slices[slices.length - 1].days)
  return b > a ? [a, b] : [a - 0.5, a + 0.5]
}

export interface Scale {
  lo: number
  hi: number
  step: number
  ticks: number[]
}

/** Round-numbered scale covering lo..hi with about `count` steps. */
export function niceScale(lo: number, hi: number, count = 5): Scale {
  if (!(hi > lo)) {
    const pad = Math.abs(lo) * 0.05 || 0.01
    lo -= pad
    hi += pad
  }
  const raw = (hi - lo) / Math.max(1, count)
  const mag = 10 ** Math.floor(Math.log10(raw))
  const f = raw / mag
  const step = (f < 1.5 ? 1 : f < 2.25 ? 2 : f < 3.5 ? 2.5 : f < 7.5 ? 5 : 10) * mag
  const a = Math.floor(lo / step + 1e-9)
  const b = Math.ceil(hi / step - 1e-9)
  const ticks: number[] = []
  for (let i = a; i <= b; i++) ticks.push(Number((i * step).toPrecision(12)))
  return { lo: ticks[0], hi: ticks[ticks.length - 1], step, ticks }
}

/**
 * The IV scale (height and colour) for new data: the previous one while it
 * still covers the data and is not much too wide, so a live surface does not
 * change colours on every update.
 */
export function stableScale(prev: Scale | undefined, lo: number, hi: number, count = 5): Scale {
  if (prev && lo >= prev.lo && hi <= prev.hi && hi - lo > 0.6 * (prev.hi - prev.lo) - prev.step) return prev
  return niceScale(lo, hi, count)
}

/** Lowest and highest quoted IV; undefined when nothing is quoted. */
export function ivRange(slices: readonly Slice[]): [number, number] | undefined {
  let lo = Infinity
  let hi = -Infinity
  for (const s of slices)
    for (const p of s.pts) {
      if (p.iv < lo) lo = p.iv
      if (p.iv > hi) hi = p.iv
    }
  return hi >= lo ? [lo, hi] : undefined
}

// ---------------------------------------------------------------- colour

/**
 * IV ramp for dark surfaces: one neutral hue, from graphite just above the
 * panel to bone. Lightness rises evenly, so equal IV steps look equal.
 * Amber is left out on purpose: it marks the selection and nothing else.
 */
export const IV_RAMP: readonly (readonly [number, number, number])[] = [
  [45, 44, 43],
  [79, 77, 74],
  [117, 114, 109],
  [157, 153, 146],
  [199, 194, 185],
  [242, 238, 229]
]

/** Colour (0..255 RGB) at u in 0..1 of a ramp; clamps outside, NaN gives the low end. */
export function ivColor(u: number, ramp = IV_RAMP): [number, number, number] {
  const x = Math.min(1, Math.max(0, u || 0)) * (ramp.length - 1)
  const i = Math.min(ramp.length - 2, Math.floor(x))
  const f = x - i
  const a = ramp[i]
  const b = ramp[i + 1]
  return [0, 1, 2].map((c) => Math.round(a[c] + f * (b[c] - a[c]))) as [number, number, number]
}

/** WCAG relative luminance of an RGB colour. */
export function luminance([r, g, b]: readonly [number, number, number]): number {
  const f = (v: number) => {
    const s = v / 255
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b)
}

// ---------------------------------------------------------------- sampling

const worst = (a: number, b: number) => Math.max(a, b)

export interface SmileSample {
  strike: number
  iv: number
  delta?: number
  /** worst flag of the points it came from */
  flag: number
  /** the strike itself was quoted; otherwise the value is interpolated */
  quoted: boolean
}

/** The smile at a strike, linear between neighbouring points; undefined outside the quoted range. */
export function ivAtStrike(s: Slice, strike: number): SmileSample | undefined {
  const p = s.pts
  if (!p.length || strike < p[0].strike || strike > p[p.length - 1].strike) return undefined
  let hi = 0
  while (p[hi].strike < strike) hi++
  const b = p[hi]
  if (b.strike === strike) return { strike, iv: b.iv, delta: b.delta, flag: b.flag, quoted: isQuoted(b.flag) }
  const a = p[hi - 1]
  const w = (strike - a.strike) / (b.strike - a.strike)
  return {
    strike,
    iv: a.iv + w * (b.iv - a.iv),
    delta: a.delta !== undefined && b.delta !== undefined ? normCdf(zOf(a.delta) + w * (zOf(b.delta) - zOf(a.delta))) : undefined,
    flag: worst(a.flag, b.flag),
    quoted: false
  }
}

/** Nearest point with a quoted IV. */
export function nearestQuoted(s: Slice, strike: number): SlicePoint | undefined {
  let best: SlicePoint | undefined
  for (const p of s.pts) if (isQuoted(p.flag) && (!best || Math.abs(p.strike - strike) < Math.abs(best.strike - strike))) best = p
  return best
}

interface ZPoint {
  z: number
  strike: number
  iv: number
  flag: number
}

/** z = N⁻¹(call delta), falling as strikes rise. Points that break the order (noisy Greeks) are skipped. */
function zPoints(s: Slice): ZPoint[] {
  const out: ZPoint[] = []
  for (const p of s.pts) {
    if (p.delta === undefined) continue
    const z = zOf(p.delta)
    if (out.length && z >= out[out.length - 1].z) continue
    out.push({ z, strike: p.strike, iv: p.iv, flag: p.flag })
  }
  return out
}

function atZ(p: ZPoint[], z: number): ZPoint {
  const n = p.length
  if (z >= p[0].z) return p[0]
  if (z <= p[n - 1].z) return p[n - 1]
  let i = 1
  while (p[i].z > z) i++
  const a = p[i - 1]
  const b = p[i]
  const w = (z - a.z) / (b.z - a.z)
  return { z, strike: a.strike + w * (b.strike - a.strike), iv: a.iv + w * (b.iv - a.iv), flag: worst(a.flag, b.flag) }
}

/** The smile at a call-equivalent delta (0.75 = 25Δ put); undefined outside the quoted range. */
export function ivAtCallDelta(s: Slice, callDelta: number): { strike: number; iv: number; flag: number } | undefined {
  const p = zPoints(s)
  const z = normInv(callDelta)
  if (!p.length || z > p[0].z + 1e-9 || z < p[p.length - 1].z - 1e-9) return undefined
  const r = atZ(p, z)
  return { strike: r.strike, iv: r.iv, flag: r.flag }
}

// ---------------------------------------------------------------- slices of the other axis

/**
 * Days until an earnings report moves the price: the open for a report before
 * it, the close otherwise (also when the time is not known). An expiration
 * further out than this carries the event.
 */
export function earningsDays(date: string, timeOfDay: string | undefined, now: number): number {
  return (settlementTime(date, /^b/i.test(timeOfDay ?? '') ? 'AM' : 'PM') - now) / 86_400_000
}

export interface TermPoint {
  key: string
  days: number
  /** undefined: not quoted, draw a gap */
  iv?: number
  flag: number
  /** forward volatility from the previous quoted expiration to this one */
  forward?: number
}

/** ATM volatility per expiration, with the forward volatility between neighbours. */
export function termStructure(slices: readonly Slice[]): TermPoint[] {
  let prev: { iv: number; t: number } | undefined
  return slices.map((s) => {
    if (s.atmIv === undefined || s.spot === undefined) return { key: s.key, days: s.days, flag: SURFACE_FLAG.missing }
    const at = ivAtStrike(s, s.spot)
    const out: TermPoint = { key: s.key, days: s.days, iv: s.atmIv, flag: at?.flag ?? SURFACE_FLAG.extrapolated }
    if (prev && s.t > prev.t) {
      const v = (s.atmIv ** 2 * s.t - prev.iv ** 2 * prev.t) / (s.t - prev.t)
      if (v > 0) out.forward = Math.sqrt(v)
    }
    prev = { iv: s.atmIv, t: s.t }
    return out
  })
}

export interface SkewPoint {
  key: string
  days: number
  put?: number
  call?: number
  atm?: number
  /** IV(25Δ put) − IV(25Δ call): positive when puts are richer */
  skew?: number
  /** (put + call) / 2 − ATM */
  fly?: number
  flag: number
}

/** 25Δ put, call, skew and butterfly per expiration. Nothing is given for an expiration not quoted out to 25Δ. */
export function skewByExpiry(slices: readonly Slice[], delta = 0.25): SkewPoint[] {
  return slices.map((s) => {
    const p = ivAtCallDelta(s, 1 - delta)
    const c = ivAtCallDelta(s, delta)
    const out: SkewPoint = { key: s.key, days: s.days, put: p?.iv, call: c?.iv, atm: s.atmIv, flag: p && c ? worst(p.flag, c.flag) : SURFACE_FLAG.missing }
    if (p && c) {
      out.skew = p.iv - c.iv
      if (s.atmIv !== undefined) out.fly = (p.iv + c.iv) / 2 - s.atmIv
    }
    return out
  })
}

/** SVI through the live quotes of a smile (the last ones, once all are stale), weighted towards tight markets. */
export function fitSlice(s: Slice): SviFit | undefined {
  const pts = s.pts.filter((p) => (s.state === 'stale' ? isQuoted(p.flag) : p.flag === SURFACE_FLAG.live))
  return fitSvi(
    pts.map((p) => ({ k: p.k, iv: p.iv, w: p.bid !== undefined && p.ask !== undefined ? 1 / Math.max(0.001, p.ask - p.bid) : 20 })),
    s.t
  )
}

// ---------------------------------------------------------------- selection

export interface SurfaceSelection {
  /** Slice key; unset: the expiration nearest 30 days */
  expiry?: string
  /** unset: at the money */
  strike?: number
}

/** The slice and quoted point a selection stands for in this data (nearest match when it is gone). */
export function resolveSelection(slices: readonly Slice[], sel: SurfaceSelection): { slice: Slice; point?: SlicePoint } | undefined {
  if (!slices.length) return undefined
  let slice = slices.find((s) => s.key === sel.expiry)
  if (!slice) {
    // the nearest one to a selection that is gone, unless it has expired
    const want = sel.expiry && sel.expiry.slice(0, 10) >= slices[0].date ? (settlementTime(sel.expiry.slice(0, 10)) - settlementTime(slices[0].date)) / 86_400_000 + slices[0].days : 30
    const pool = slices.some((s) => s.state !== 'empty') ? slices.filter((s) => s.state !== 'empty') : slices
    slice = pool.reduce((a, b) => (Math.abs(b.days - want) < Math.abs(a.days - want) ? b : a))
  }
  const k = sel.strike ?? slice.spot
  return { slice, point: k === undefined ? undefined : nearestQuoted(slice, k) }
}

// ---------------------------------------------------------------- 3D sheet

/** Sheet quality: quoted on both sides, interpolated over a hole in the quotes, stale. */
export const CELL = { quoted: 0, hole: 1, stale: 2, none: 3 } as const

export interface SheetNode {
  strike: number
  /** strike / spot − 1 */
  money: number
  delta: number
  /** position on the expiration axis (`timePos`) */
  pos: number
  iv: number
}

export interface Sheet {
  /** nodes[row][column]; rows run through the quoted expirations and `sub` steps between them */
  nodes: SheetNode[][]
  /** CELL per [row strip][column strip], one fewer than nodes each way */
  cells: number[][]
}

/**
 * The sheet between the quoted smiles. Columns are lines of constant delta, so
 * a smile meets the same part of the next one; between expirations total
 * variance is linear in time at constant delta. Each row ends at its own first
 * and last quoted strike (columns past it collapse onto it). Where only one of
 * two neighbours is quoted there is nothing to interpolate: those cells are
 * `none` and must not be drawn. An expiration without quotes is
 * bridged and the bridge is marked as a hole.
 */
export function buildSheet(slices: readonly Slice[], columns = 44, sub = 5): Sheet {
  const rows: { s: Slice; i: number; z: ZPoint[] }[] = []
  slices.forEach((s, i) => {
    const z = zPoints(s)
    if (z.length >= 2 && s.spot) rows.push({ s, i, z })
  })
  if (rows.length < 2) return { nodes: [], cells: [] }
  const zHi = Math.max(...rows.map((r) => r.z[0].z))
  const zLo = Math.min(...rows.map((r) => r.z[r.z.length - 1].z))
  const zc = Array.from({ length: columns + 1 }, (_, j) => zHi + (j / columns) * (zLo - zHi))
  const sampled = rows.map((r) => zc.map((z) => atZ(r.z, z)))
  const cellOf = (...f: number[]) => {
    const w = Math.max(...f)
    return w === SURFACE_FLAG.live ? CELL.quoted : w === SURFACE_FLAG.stale ? CELL.stale : CELL.hole
  }
  const node = (z: number, k: number, spot: number, iv: number, days: number): SheetNode => ({
    strike: spot * Math.exp(k),
    money: Math.exp(k) - 1,
    delta: normCdf(z),
    pos: timePos(days),
    iv
  })
  const nodes: SheetNode[][] = []
  const cells: number[][] = []
  for (let r = 0; r < rows.length; r++) {
    const a = rows[r]
    const pa = sampled[r]
    nodes.push(pa.map((p) => node(p.z, Math.log(p.strike / a.s.spot!), a.s.spot!, p.iv, a.s.days)))
    const b = rows[r + 1]
    if (!b) break
    const pb = sampled[r + 1]
    const hole = b.i - a.i > 1
    const strip = pa.slice(1).map((_, j) => {
      if (pa[j].strike === pa[j + 1].strike || pb[j].strike === pb[j + 1].strike) return CELL.none
      return hole ? CELL.hole : cellOf(pa[j].flag, pa[j + 1].flag, pb[j].flag, pb[j + 1].flag)
    })
    const xa = timePos(a.s.days)
    const xb = timePos(b.s.days)
    for (let q = 1; q <= sub; q++) {
      cells.push(strip)
      if (q === sub) break
      const days = timeAtPos(xa + (q / sub) * (xb - xa))
      const t = days / YEAR_DAYS
      const w = (t - a.s.t) / (b.s.t - a.s.t)
      const spot = a.s.spot! + w * (b.s.spot! - a.s.spot!)
      nodes.push(
        pa.map((p, j) => {
          const o = pb[j]
          const iv = Math.sqrt((p.iv ** 2 * a.s.t + w * (o.iv ** 2 * b.s.t - p.iv ** 2 * a.s.t)) / t)
          // strikes spread with √t at constant delta
          const f = q / sub
          const na = Math.log(p.strike / a.s.spot!) / Math.sqrt(a.s.t)
          const nb = Math.log(o.strike / b.s.spot!) / Math.sqrt(b.s.t)
          return node(p.z + f * (o.z - p.z), (na + f * (nb - na)) * Math.sqrt(t), spot, iv, days)
        })
      )
    }
  }
  return { nodes, cells }
}
