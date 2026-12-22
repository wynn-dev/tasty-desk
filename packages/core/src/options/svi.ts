// Smile fit: Gatheral's raw SVI in total variance,
//   w(k) = a + b·(ρ·(k − m) + √((k − m)² + σ²)),  k = ln(K/S), w = iv²·t.
//
// Quasi-explicit calibration (Zeliade): for a given (m, σ) the other three are
// a small linear least-squares problem, so the search is only two-dimensional.

export interface SviFit {
  a: number
  b: number
  rho: number
  m: number
  sigma: number
  /** years to expiry the fit was made at */
  t: number
  /** root-mean-square error in volatility (0.001 = 0.1 vol point) */
  rmse: number
  /** log-moneyness range of the points it was fitted to: never evaluate it beyond */
  kMin: number
  kMax: number
}

export interface SviPoint {
  /** ln(K/S) */
  k: number
  /** volatility, decimal */
  iv: number
  /** relative weight (default 1) */
  w?: number
}

/** Fewest points worth fitting (SVI has five parameters). */
export const SVI_MIN_POINTS = 5

export function sviVol(f: Pick<SviFit, 'a' | 'b' | 'rho' | 'm' | 'sigma' | 't'>, k: number): number {
  const x = k - f.m
  return Math.sqrt(Math.max(0, f.a + f.b * (f.rho * x + Math.sqrt(x * x + f.sigma * f.sigma))) / f.t)
}

/** Solve a symmetric 3×3 (or, with `two`, 2×2 on [0,2]) system; undefined when singular. */
function solve3(A: number[], r: number[]): [number, number, number] | undefined {
  const [a, b, c, d, e, f] = A // [[a,b,c],[b,d,e],[c,e,f]]
  const c0 = d * f - e * e
  const c1 = c * e - b * f
  const c2 = b * e - c * d
  const det = a * c0 + b * c1 + c * c2
  if (!(Math.abs(det) > 1e-18 * Math.max(1e-12, Math.abs(a * d * f)))) return undefined
  return [
    (c0 * r[0] + c1 * r[1] + c2 * r[2]) / det,
    (c1 * r[0] + (a * f - c * c) * r[1] + (b * c - a * e) * r[2]) / det,
    (c2 * r[0] + (b * c - a * e) * r[1] + (a * d - b * b) * r[2]) / det
  ]
}

/** Fit a smile; undefined with too few points or when nothing sensible fits. */
export function fitSvi(points: readonly SviPoint[], t: number): SviFit | undefined {
  const pts = points.filter((p) => Number.isFinite(p.k) && p.iv > 0 && (p.w ?? 1) > 0)
  if (pts.length < SVI_MIN_POINTS || !(t > 0)) return undefined
  const n = pts.length
  let kMin = Infinity
  let kMax = -Infinity
  // work in total variance scaled to ~1, weighted so the error is one of volatility
  let scale = 0
  for (const p of pts) {
    kMin = Math.min(kMin, p.k)
    kMax = Math.max(kMax, p.k)
    scale += (p.iv * p.iv * t) / n
  }
  const span = kMax - kMin
  if (!(span > 0)) return undefined
  const y = pts.map((p) => (p.iv * p.iv * t) / scale)
  const wt = pts.map((p) => (p.w ?? 1) / (p.iv * p.iv))

  // Best (a, d, c) for z = (k − m)/σ: w ≈ a + d·z + c·√(z² + 1), c ≥ 0, |d| ≤ c.
  const inner = (m: number, sigma: number) => {
    let s1 = 0, sz = 0, sq = 0, szz = 0, szq = 0, sqq = 0, r0 = 0, r1 = 0, r2 = 0
    for (let i = 0; i < n; i++) {
      const z = (pts[i].k - m) / sigma
      const q = Math.sqrt(z * z + 1)
      const w = wt[i]
      s1 += w
      sz += w * z
      sq += w * q
      szz += w * z * z
      szq += w * z * q
      sqq += w * q * q
      r0 += w * y[i]
      r1 += w * z * y[i]
      r2 += w * q * y[i]
    }
    let best: { a: number; d: number; c: number; err: number } | undefined
    const consider = (a: number, d: number, c: number) => {
      if (!(c >= 0) || Math.abs(d) > c * (1 + 1e-9) || !Number.isFinite(a)) return
      let err = 0
      for (let i = 0; i < n; i++) {
        const z = (pts[i].k - m) / sigma
        const v = a + d * z + c * Math.sqrt(z * z + 1)
        if (v <= 0) return
        err += wt[i] * (v - y[i]) ** 2
      }
      if (!best || err < best.err) best = { a, d, c, err }
    }
    const free = solve3([s1, sz, sq, szz, szq, sqq], [r0, r1, r2])
    if (free) consider(free[0], free[1], free[2])
    if (!best) {
      // on the boundary d = ±c: two unknowns, u = ±z + q
      for (const s of [-1, 1]) {
        const su = s * sz + sq
        const suu = szz + 2 * s * szq + sqq
        const ru = s * r1 + r2
        const det = s1 * suu - su * su
        if (Math.abs(det) < 1e-15) continue
        const c = (s1 * ru - su * r0) / det
        consider((r0 - su * c) / s1, s * c, c)
      }
      consider(r0 / s1, 0, 0)
    }
    return best
  }

  // Nelder-Mead over (m, ln σ), from a coarse grid. σ is kept above half the
  // strike spacing: a sharper kink than the quotes can show is noise.
  const sMin = Math.log(Math.max((0.5 * span) / (n - 1), span * 0.02))
  const sMax = Math.log(span * 4)
  const f = (p: [number, number]) => {
    const pen = Math.max(0, sMin - p[1], p[1] - sMax) + Math.max(0, kMin - span - p[0], p[0] - kMax - span) / span
    const e = inner(p[0], Math.exp(Math.min(sMax, Math.max(sMin, p[1]))))
    return e ? e.err * (1 + pen) + pen : 1e9
  }
  let start: [number, number] = [0, Math.log(span / 2)]
  let fs = Infinity
  for (const m of [kMin, kMin + span * 0.25, kMin + span * 0.5, kMin + span * 0.75, kMax])
    for (const s of [0.05, 0.15, 0.4, 1, 2.5]) {
      const p: [number, number] = [m, Math.min(sMax, Math.max(sMin, Math.log(span * s)))]
      const v = f(p)
      if (v < fs) {
        fs = v
        start = p
      }
    }
  const sx: { p: [number, number]; v: number }[] = [start, [start[0] + span * 0.1, start[1]] as [number, number], [start[0], start[1] + 0.3] as [number, number]].map((p) => ({ p, v: f(p) }))
  for (let it = 0; it < 120; it++) {
    sx.sort((a, b) => a.v - b.v)
    if (sx[2].v - sx[0].v < 1e-12 * (1 + sx[0].v)) break
    const cx = (sx[0].p[0] + sx[1].p[0]) / 2
    const cy = (sx[0].p[1] + sx[1].p[1]) / 2
    const at = (g: number): { p: [number, number]; v: number } => {
      const p: [number, number] = [cx + g * (sx[2].p[0] - cx), cy + g * (sx[2].p[1] - cy)]
      return { p, v: f(p) }
    }
    const refl = at(-1)
    if (refl.v < sx[0].v) {
      const exp = at(-2)
      sx[2] = exp.v < refl.v ? exp : refl
    } else if (refl.v < sx[1].v) sx[2] = refl
    else {
      const con = at(refl.v < sx[2].v ? -0.5 : 0.5)
      if (con.v < Math.min(refl.v, sx[2].v)) sx[2] = con
      else
        for (const i of [1, 2]) {
          const p: [number, number] = [(sx[0].p[0] + sx[i].p[0]) / 2, (sx[0].p[1] + sx[i].p[1]) / 2]
          sx[i] = { p, v: f(p) }
        }
    }
  }
  sx.sort((a, b) => a.v - b.v)
  const m = sx[0].p[0]
  const sigma = Math.exp(Math.min(sMax, Math.max(sMin, sx[0].p[1])))
  const e = inner(m, sigma)
  if (!e) return undefined
  const fit: SviFit = { a: e.a * scale, b: (e.c * scale) / sigma, rho: e.c > 0 ? e.d / e.c : 0, m, sigma, t, rmse: 0, kMin, kMax }
  let se = 0
  for (const p of pts) se += (sviVol(fit, p.k) - p.iv) ** 2
  fit.rmse = Math.sqrt(se / n)
  return Number.isFinite(fit.rmse) ? fit : undefined
}
