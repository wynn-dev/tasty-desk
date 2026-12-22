// Volatility surface aggregation: sampled option IVs → smile per expiry,
// a (call delta × expiry) grid, ATM term structure and skew metrics, with
// data-quality flags. Pure functions: the server feeds it DXLink Greeks, the
// tests feed it synthetic smiles.

import type { ExpirationKind, SurfaceExpiry, VolSurface } from '../types'
import { bsDelta, expectedMove, impliedVol, mid } from './math'

export const SURFACE_FLAG = { live: 0, interpolated: 1, extrapolated: 2, stale: 3, missing: 4 } as const

/** Grid columns: call-equivalent delta 0.95 (5Δ put) … 0.05 (5Δ call), strike ascending left to right. */
export const DEFAULT_GRID_DELTAS: readonly number[] = Array.from({ length: 19 }, (_, i) => Math.round((0.95 - i * 0.05) * 100) / 100)

export interface OptionSample {
  iv?: number
  delta?: number
  bid?: number
  ask?: number
  /** ms epoch of the last Greeks update */
  ts?: number
}

export interface SurfaceInputExpiry {
  date: string
  dte: number
  t: number
  kind: ExpirationKind
  settlement?: string
  root?: string
  metricsIv?: number
  spot?: number
  /** ascending */
  strikes: { strike: number; call?: OptionSample; put?: OptionSample }[]
}

export interface SurfaceBuildOptions {
  now?: number
  /** an IV older than this is flagged stale (default 120 s) */
  staleMs?: number
  gridDeltas?: readonly number[]
}

const validIv = (v: number | undefined): v is number => v !== undefined && Number.isFinite(v) && v > 0.005 && v < 10
const r4 = (v: number) => Math.round(v * 1e4) / 1e4
const r6 = (v: number) => Math.round(v * 1e6) / 1e6

/** Linear interpolation of y at x over ascending xs (flat outside); returns [y, extrapolated]. */
function interp(xs: number[], ys: number[], x: number): [number, boolean] {
  const n = xs.length
  if (x <= xs[0]) return [ys[0], x < xs[0]]
  if (x >= xs[n - 1]) return [ys[n - 1], x > xs[n - 1]]
  let lo = 0
  let hi = n - 1
  while (hi - lo > 1) {
    const m = (lo + hi) >> 1
    if (xs[m] <= x) lo = m
    else hi = m
  }
  const w = (x - xs[lo]) / (xs[hi] - xs[lo] || 1)
  return [ys[lo] + w * (ys[hi] - ys[lo]), false]
}

/** IV at a call-equivalent delta from a smile; undefined outside the sampled range unless `allowFlat`. */
export function ivAtDelta(e: Pick<SurfaceExpiry, 'deltas' | 'ivs'>, callDelta: number, allowFlat = false): number | undefined {
  // deltas fall as strikes rise: walk in ascending delta
  const xs: number[] = []
  const ys: number[] = []
  for (let i = e.deltas.length - 1; i >= 0; i--) {
    const d = e.deltas[i]
    const v = e.ivs[i]
    if (d === null || v === null || !Number.isFinite(d) || !Number.isFinite(v)) continue
    if (xs.length && d <= xs[xs.length - 1]) continue // keep it monotone
    xs.push(d)
    ys.push(v)
  }
  if (!xs.length) return undefined
  const [y, extra] = interp(xs, ys, callDelta)
  return extra && !allowFlat ? undefined : y
}

/**
 * A quote's bid and ask in volatility, around the feed's IV. The feed's IV
 * includes rates and dividends that we do not know, so the quote is not
 * inverted on its own (that would shift long-dated bids and asks off the
 * smile): only its distance from the midpoint is converted.
 */
export function quoteIvs(o: OptionSample | undefined, S: number | undefined, K: number, t: number, call: boolean): { bid?: number; ask?: number } {
  const m = mid(o?.bid, o?.ask)
  if (!o || !validIv(o.iv) || S === undefined || m === undefined) return {}
  const at = impliedVol(m, S, K, t, call)
  if (at === undefined) return {}
  const side = (px: number) => {
    const v = impliedVol(px, S, K, t, call)
    return v === undefined || !validIv(o.iv! + v - at) ? undefined : o.iv! + v - at
  }
  return { bid: side(o.bid!), ask: side(o.ask!) }
}

function buildExpiry(x: SurfaceInputExpiry, now: number, staleMs: number): SurfaceExpiry & { _dataAt: number } {
  const S = x.spot
  const n = x.strikes.length
  const strikes: number[] = new Array(n)
  const ivs: (number | null)[] = new Array(n)
  const deltas: (number | null)[] = new Array(n)
  const flags: number[] = new Array(n)
  const bidIvs: (number | null)[] = new Array(n).fill(null)
  const askIvs: (number | null)[] = new Array(n).fill(null)
  let dataAt = 0
  let atmIdx = -1
  if (S !== undefined) {
    let best = Infinity
    for (let i = 0; i < n; i++) {
      const d = Math.abs(x.strikes[i].strike - S)
      if (d < best) {
        best = d
        atmIdx = i
      }
    }
  }
  let live = 0
  let stale = 0
  let missing = 0
  for (let i = 0; i < n; i++) {
    const row = x.strikes[i]
    strikes[i] = row.strike
    const c = row.call
    const p = row.put
    const cOk = validIv(c?.iv)
    const pOk = validIv(p?.iv)
    // OTM side: puts below the spot, calls above; both averaged at the ATM strike
    let use: ('c' | 'p')[]
    if (i === atmIdx && cOk && pOk) use = ['c', 'p']
    else if (S !== undefined) use = row.strike < S ? (pOk ? ['p'] : cOk ? ['c'] : []) : cOk ? ['c'] : pOk ? ['p'] : []
    else use = cOk && (c?.delta ?? 1) <= 0.5 ? ['c'] : pOk ? ['p'] : cOk ? ['c'] : []
    if (!use.length) {
      ivs[i] = null
      deltas[i] = null
      flags[i] = SURFACE_FLAG.missing
      missing++
      continue
    }
    let ivSum = 0
    let dSum = 0
    let dN = 0
    let newest = 0
    for (const side of use) {
      const o = side === 'c' ? c! : p!
      ivSum += o.iv!
      newest = Math.max(newest, o.ts ?? 0)
      const cd = o.delta !== undefined && Number.isFinite(o.delta) ? (side === 'c' ? o.delta : o.delta + 1) : undefined
      if (cd !== undefined) {
        dSum += cd
        dN++
      }
    }
    const iv = ivSum / use.length
    ivs[i] = iv
    deltas[i] = dN ? dSum / dN : S !== undefined ? bsDelta(S, row.strike, x.t, iv, true) : null
    if (newest > dataAt) dataAt = newest
    if (newest && now - newest > staleMs) {
      flags[i] = SURFACE_FLAG.stale
      stale++
    } else {
      flags[i] = SURFACE_FLAG.live
      live++
      const q = use.map((side) => quoteIvs(side === 'c' ? c : p, S, row.strike, x.t, side === 'c'))
      const avg = (k: 'bid' | 'ask') => (q.every((v) => v[k] !== undefined) ? r4(q.reduce((a, v) => a + v[k]!, 0) / q.length) : null)
      bidIvs[i] = avg('bid')
      askIvs[i] = avg('ask')
    }
  }

  // Fill missing points: linear in strike between known points (flagged interpolated), flat at the wings (extrapolated).
  const kx: number[] = []
  const ky: number[] = []
  for (let i = 0; i < n; i++)
    if (ivs[i] !== null) {
      kx.push(strikes[i])
      ky.push(ivs[i]!)
    }
  if (kx.length) {
    for (let i = 0; i < n; i++) {
      if (ivs[i] !== null) continue
      const [v, extra] = interp(kx, ky, strikes[i])
      ivs[i] = v
      flags[i] = extra ? SURFACE_FLAG.extrapolated : SURFACE_FLAG.interpolated
      deltas[i] = S !== undefined ? bsDelta(S, strikes[i], x.t, v, true) : null
    }
  }

  const out: SurfaceExpiry & { _dataAt: number } = {
    date: x.date,
    dte: x.dte,
    t: r6(x.t),
    kind: x.kind,
    settlement: x.settlement,
    root: x.root,
    spot: S,
    strikes,
    ivs: ivs.map((v) => (v === null ? null : r4(v))),
    deltas: deltas.map((v) => (v === null ? null : r4(v))),
    flags,
    bidIvs,
    askIvs,
    metricsIv: x.metricsIv,
    quality: { points: n, live, stale, missing },
    _dataAt: dataAt
  }
  if (S !== undefined && kx.length) {
    out.atmIv = r4(interp(kx, ky, S)[0])
    out.expectedMove = expectedMove(S, out.atmIv, x.t)
  }
  // ATM straddle: nearest strike with both sides quoted
  if (S !== undefined) {
    let best = Infinity
    for (const row of x.strikes) {
      const cm = mid(row.call?.bid, row.call?.ask)
      const pm = mid(row.put?.bid, row.put?.ask)
      if (cm === undefined || pm === undefined) continue
      const d = Math.abs(row.strike - S)
      if (d < best) {
        best = d
        out.straddle = cm + pm
      }
    }
  }
  const atm = out.atmIv
  const c25 = ivAtDelta(out, 0.25)
  const p25 = ivAtDelta(out, 0.75)
  const c10 = ivAtDelta(out, 0.1)
  const p10 = ivAtDelta(out, 0.9)
  if (c25 !== undefined && p25 !== undefined) {
    out.rr25 = r4(c25 - p25)
    if (atm !== undefined) {
      out.bf25 = r4((c25 + p25) / 2 - atm)
      out.pcSkew = r4((p25 - c25) / atm)
    }
  }
  if (c10 !== undefined && p10 !== undefined) {
    out.rr10 = r4(c10 - p10)
    if (atm !== undefined) out.bf10 = r4((c10 + p10) / 2 - atm)
  }
  for (const k of Object.keys(out) as (keyof typeof out)[]) if (out[k] === undefined) delete out[k]
  return out
}

/** The surface without the sampler's bookkeeping (`seq`, `state`, `subscribed`). */
export type SurfaceCore = Omit<VolSurface, 'seq' | 'state' | 'subscribed' | 'symbol' | 'error' | 'metrics'>

export function buildSurface(expiries: SurfaceInputExpiry[], o: SurfaceBuildOptions = {}): SurfaceCore {
  const now = o.now ?? Date.now()
  const staleMs = o.staleMs ?? 120_000
  const gridDeltas = [...(o.gridDeltas ?? DEFAULT_GRID_DELTAS)]
  const sorted = [...expiries].sort((a, b) => a.t - b.t)
  const built = sorted.map((x) => buildExpiry(x, now, staleMs))
  let dataAt = 0
  for (const b of built) dataAt = Math.max(dataAt, b._dataAt)

  // Grid rows: IV by call delta, flags from the nearest smile points.
  const grid: number[][] = []
  const gridFlags: number[][] = []
  const rowOk: boolean[] = []
  for (const e of built) {
    const row: number[] = []
    const fl: number[] = []
    const has = e.ivs.some((v) => v !== null) && e.deltas.some((v) => v !== null)
    rowOk.push(has)
    for (const d of gridDeltas) {
      if (!has) {
        row.push(NaN)
        fl.push(SURFACE_FLAG.missing)
        continue
      }
      const inside = ivAtDelta(e, d)
      const v = inside ?? ivAtDelta(e, d, true)!
      row.push(r4(v))
      fl.push(inside === undefined ? SURFACE_FLAG.extrapolated : cellFlag(e, d))
    }
    grid.push(row)
    gridFlags.push(fl)
  }
  // Expiries without data: interpolate total variance (σ²t) in time between neighbours.
  for (let r = 0; r < built.length; r++) {
    if (rowOk[r]) continue
    let a = r - 1
    while (a >= 0 && !rowOk[a]) a--
    let b = r + 1
    while (b < built.length && !rowOk[b]) b++
    const t = built[r].t
    for (let c = 0; c < gridDeltas.length; c++) {
      let v: number
      if (a >= 0 && b < built.length) {
        const wa = grid[a][c] ** 2 * built[a].t
        const wb = grid[b][c] ** 2 * built[b].t
        const w = wa + ((t - built[a].t) / (built[b].t - built[a].t || 1)) * (wb - wa)
        v = Math.sqrt(Math.max(0, w) / t)
      } else if (a >= 0) v = grid[a][c]
      else if (b < built.length) v = grid[b][c]
      else v = NaN
      grid[r][c] = Number.isFinite(v) ? r4(v) : NaN
    }
  }

  const spot = built.find((e) => e.spot !== undefined)?.spot
  const expiries2: SurfaceExpiry[] = built.map(({ _dataAt: _, ...e }) => e)
  return { asOf: now, dataAt: dataAt || undefined, spot, gridDeltas, grid, gridFlags, expiries: expiries2 }
}

/** Flag for a grid cell: the worst flag of the two smile points around it. */
function cellFlag(e: SurfaceExpiry, callDelta: number): number {
  let lo = -1
  let hi = -1
  for (let i = 0; i < e.deltas.length; i++) {
    const d = e.deltas[i]
    if (d === null) continue
    if (d >= callDelta) lo = i
    else if (hi < 0) hi = i
  }
  const f = (i: number) => (i < 0 ? SURFACE_FLAG.live : e.flags[i])
  const worst = Math.max(f(lo), f(hi))
  return worst === SURFACE_FLAG.missing ? SURFACE_FLAG.interpolated : worst
}

/** Label for a call-equivalent delta: 0.75 → "25Δp", 0.5 → "ATM", 0.1 → "10Δc". */
export function deltaLabel(callDelta: number): string {
  const d = Math.round(callDelta * 100)
  if (d === 50) return 'ATM'
  return d > 50 ? `${100 - d}Δp` : `${d}Δc`
}
