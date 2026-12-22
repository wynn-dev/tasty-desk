// Option math shared by the server, the simulator and every client.
// Black-Scholes on the spot with no carry unless given: good enough for
// expected moves, strike-for-delta and probability estimates, which is all
// we use it for (tastytrade's Greeks come from DXLink).

const SQRT2 = Math.SQRT2
const INV_SQRT_2PI = 1 / Math.sqrt(2 * Math.PI)

/** erf, Abramowitz & Stegun 7.1.26 (|error| < 1.5e-7). */
export function erf(x: number): number {
  const s = x < 0 ? -1 : 1
  const a = Math.abs(x)
  const t = 1 / (1 + 0.3275911 * a)
  const y = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-a * a)
  return s * y
}

export const normCdf = (x: number) => 0.5 * (1 + erf(x / SQRT2))
export const normPdf = (x: number) => Math.exp(-0.5 * x * x) * INV_SQRT_2PI

/** Inverse standard normal CDF (Acklam; relative error < 1.2e-9 after one Newton step). */
export function normInv(p: number): number {
  if (!(p > 0 && p < 1)) return p <= 0 ? -Infinity : Infinity
  const a = [-39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269, -30.66479806614716, 2.506628277459239]
  const b = [-54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972, -13.28068155288572]
  const c = [-0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783]
  const d = [0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416]
  const lo = 0.02425
  let x: number
  if (p < lo) {
    const q = Math.sqrt(-2 * Math.log(p))
    x = (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1)
  } else if (p > 1 - lo) {
    const q = Math.sqrt(-2 * Math.log(1 - p))
    x = -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1)
  } else {
    const q = p - 0.5
    const r = q * q
    x = ((((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q) / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1)
  }
  // one Newton refinement
  const e = normCdf(x) - p
  return x - e / Math.max(1e-300, normPdf(x))
}

export function bsD1(S: number, K: number, t: number, iv: number, r = 0, q = 0): number {
  const st = iv * Math.sqrt(Math.max(t, 1e-9))
  return (Math.log(S / K) + (r - q + 0.5 * iv * iv) * t) / st
}

export function bsPrice(S: number, K: number, t: number, iv: number, call: boolean, r = 0, q = 0): number {
  if (t <= 0 || iv <= 0) return Math.max(0, call ? S - K : K - S)
  const d1 = bsD1(S, K, t, iv, r, q)
  const d2 = d1 - iv * Math.sqrt(t)
  const dq = Math.exp(-q * t)
  const dr = Math.exp(-r * t)
  return call ? S * dq * normCdf(d1) - K * dr * normCdf(d2) : K * dr * normCdf(-d2) - S * dq * normCdf(-d1)
}

/** Delta of a call (0..1) or put (−1..0). */
export function bsDelta(S: number, K: number, t: number, iv: number, call: boolean, r = 0, q = 0): number {
  const n = normCdf(bsD1(S, K, t, iv, r, q)) * Math.exp(-q * t)
  return call ? n : n - Math.exp(-q * t)
}

/** Strike whose call delta is `callDelta` (0..1) for a given IV. A 25Δ put is callDelta 0.75. */
export function strikeForDelta(S: number, t: number, iv: number, callDelta: number, r = 0): number {
  const d1 = normInv(Math.min(0.999999, Math.max(0.000001, callDelta)))
  const st = iv * Math.sqrt(Math.max(t, 1e-9))
  return S * Math.exp(-d1 * st + (r + 0.5 * iv * iv) * t)
}

/**
 * Probability the option finishes in the money (risk-neutral N(d2)), from its
 * delta and IV: d1 = N⁻¹(call delta), d2 = d1 − σ√t. Without an IV it falls
 * back to |delta|, the usual trader's approximation.
 */
export function probItm(delta: number | undefined, iv: number | undefined, t: number | undefined, call: boolean): number | undefined {
  if (delta === undefined || !Number.isFinite(delta)) return undefined
  const cd = call ? delta : delta + 1
  if (!(cd > 0 && cd < 1)) return cd >= 1 ? (call ? 1 : 0) : call ? 0 : 1
  if (iv === undefined || !(iv > 0) || t === undefined || !(t > 0)) return call ? cd : 1 - cd
  const d2 = normInv(cd) - iv * Math.sqrt(t)
  const pCall = normCdf(d2)
  return call ? pCall : 1 - pCall
}

/** 1σ expected move in points: S·σ·√t (t in years). */
export function expectedMove(spot: number, iv: number, t: number): number {
  return spot * iv * Math.sqrt(Math.max(0, t))
}

/** Straddle-implied move: about 0.85 × the ATM straddle (≈ √(2/π) × the 1σ move). */
export const STRADDLE_FACTOR = 0.85
export function straddleMove(callMid: number, putMid: number, factor = STRADDLE_FACTOR): number {
  return (callMid + putMid) * factor
}

/** Time value: mark minus intrinsic value (never negative). */
export function extrinsic(mark: number | undefined, strike: number, spot: number | undefined, call: boolean): number | undefined {
  if (mark === undefined || !Number.isFinite(mark)) return undefined
  if (spot === undefined || !Number.isFinite(spot)) return undefined
  const intrinsic = Math.max(0, call ? spot - strike : strike - spot)
  return Math.max(0, mark - intrinsic)
}

/** Midpoint when both sides are present and sane. */
export function mid(bid: number | undefined, ask: number | undefined): number | undefined {
  if (bid === undefined || ask === undefined || !Number.isFinite(bid) || !Number.isFinite(ask) || ask < bid || ask <= 0) return undefined
  return (bid + ask) / 2
}

/** Black-Scholes vega per 1.00 of volatility (per vol point: divide by 100). */
export function bsVega(S: number, K: number, t: number, iv: number, r = 0, q = 0): number {
  if (t <= 0 || iv <= 0) return 0
  return S * Math.exp(-q * t) * normPdf(bsD1(S, K, t, iv, r, q)) * Math.sqrt(t)
}

/** Volatility that prices an option at `price` (bisection-guarded Newton); undefined at or below intrinsic value. */
export function impliedVol(price: number, S: number, K: number, t: number, call: boolean): number | undefined {
  if (!(price > 0) || !(S > 0) || !(K > 0) || !(t > 0)) return undefined
  let lo = 1e-4
  let hi = 10
  if (price <= bsPrice(S, K, t, lo, call) || price >= bsPrice(S, K, t, hi, call)) return undefined
  let v = Math.min(2, Math.max(0.05, (price / S) * Math.sqrt((2 * Math.PI) / t)))
  for (let i = 0; i < 60; i++) {
    const diff = bsPrice(S, K, t, v, call) - price
    if (diff > 0) hi = v
    else lo = v
    const vega = bsVega(S, K, t, v)
    const next = vega > 1e-10 ? v - diff / vega : NaN
    const step = next > lo && next < hi ? next : (lo + hi) / 2
    if (Math.abs(step - v) < 1e-7) return step
    v = step
  }
  return v
}
