// What a strategy can make, lose, and where it breaks even, at expiration.
//
// Every figure is in points per spread unit (multiply by the contract
// multiplier and the number of units for dollars), before fees. `net` is the
// signed price paid per unit: positive = debit, negative = credit.
//
// When all legs expire together the profit is a piecewise-linear function of
// the underlying with corners at the strikes, so its extremes and zeros are
// exact. When they do not (calendars, diagonals) the later leg still has time
// value at the first expiration, which depends on a future volatility nobody
// knows: those figures come back as `undefined` with the reason, never as an
// estimate.

import { bsD1, mid, normCdf } from './math'
import type { StrategyLeg } from './strategies'

export type PayoffLeg = Pick<StrategyLeg, 'strike' | 'right' | 'side' | 'ratio' | 'expiration' | 'root'>

export type Bound =
  /** a positive number of points */
  | { kind: 'amount'; points: number; why?: string }
  | { kind: 'unlimited'; why?: string }
  /** there is none at this price (e.g. a spread bought for more than its width cannot profit) */
  | { kind: 'none' }
  | { kind: 'undefined'; why: string }

export interface StrategyRisk {
  maxProfit: Bound
  maxLoss: Bound
  /** ascending; undefined when not defined (legs expire on different dates) */
  breakevens?: number[]
  /** why `breakevens` (and the probability of profit) are not defined */
  why?: string
}

const EPS = 1e-9
const signOf = (l: PayoffLeg) => (l.side === 'buy' ? 1 : -1) * l.ratio

/** All legs settle at the same moment (same date and root). */
export function sameExpiration(legs: readonly PayoffLeg[]): boolean {
  return legs.every((l) => l.expiration === legs[0].expiration && l.root === legs[0].root)
}

/** Profit per unit at expiration with the underlying at `s`. Only for legs that expire together. */
export function payoffAt(legs: readonly PayoffLeg[], net: number, s: number): number {
  let v = -net
  for (const l of legs) v += signOf(l) * Math.max(0, l.right === 'call' ? s - l.strike : l.strike - s)
  return v
}

/** Points gained per point of underlying above the highest strike. */
const upsideSlope = (legs: readonly PayoffLeg[]) => legs.reduce((n, l) => n + (l.right === 'call' ? signOf(l) : 0), 0)

const corners = (legs: readonly PayoffLeg[]) => [...new Set([0, ...legs.map((l) => l.strike)])].sort((a, b) => a - b)

/** Underlying prices where the profit crosses, or starts to leave, zero. */
export function breakevens(legs: readonly PayoffLeg[], net: number): number[] {
  const xs = corners(legs)
  const ys = xs.map((x) => payoffAt(legs, net, x))
  const slope = upsideSlope(legs)
  const out: number[] = []
  for (let i = 0; i < xs.length; i++) {
    const zero = Math.abs(ys[i]) < EPS
    if (zero) {
      // A corner exactly at zero counts unless the profit is flat zero on both sides of it.
      const before = i > 0 ? Math.abs(ys[i - 1]) < EPS : true
      const after = i < xs.length - 1 ? Math.abs(ys[i + 1]) < EPS : slope === 0
      if (!(before && after)) out.push(xs[i])
    } else if (i < xs.length - 1 && Math.abs(ys[i + 1]) >= EPS && ys[i] > 0 !== ys[i + 1] > 0) {
      out.push(xs[i] + ((xs[i + 1] - xs[i]) * ys[i]) / (ys[i] - ys[i + 1]))
    }
  }
  const last = xs.length - 1
  if (slope !== 0 && Math.abs(ys[last]) >= EPS && ys[last] > 0 !== slope > 0) out.push(xs[last] - ys[last] / slope)
  return out
}

/** `american`: the options are known to be exercisable at any time (`OptionChain.american`); only a calendar's limits depend on it. */
export function strategyRisk(legs: readonly PayoffLeg[], net: number, american = false): StrategyRisk {
  if (!sameExpiration(legs)) return mixedRisk(legs, net, american)
  const ys = corners(legs).map((x) => payoffAt(legs, net, x))
  const slope = upsideSlope(legs)
  const best = Math.max(...ys)
  const worst = Math.min(...ys)
  const atZero = 'With the underlying at zero'
  const amount = (points: number, edge: boolean): Bound => (points > EPS ? { kind: 'amount', points, ...(edge ? { why: atZero } : {}) } : { kind: 'none' })
  // Only-at-zero extremes (a long or short put) are finite, but worth saying where they are.
  const onlyAtZero = (v: number) => ys.length > 1 && Math.abs(ys[0] - v) < EPS && ys.slice(1).every((y) => Math.abs(y - v) >= EPS)
  return {
    maxProfit: slope > 0 ? { kind: 'unlimited' } : amount(best, onlyAtZero(best)),
    maxLoss: slope < 0 ? { kind: 'unlimited' } : amount(-worst, onlyAtZero(worst)),
    breakevens: breakevens(legs, net)
  }
}

function mixedRisk(legs: readonly PayoffLeg[], net: number, american: boolean): StrategyRisk {
  const why = 'Depends on what the later option is still worth when the first one expires, so on its volatility then'
  const undef: Bound = { kind: 'undefined', why }
  const out: StrategyRisk = { maxProfit: undef, maxLoss: undef, why }
  const [a, b] = [...legs].sort((x, y) => (x.expiration < y.expiration ? -1 : 1))
  const calendar = legs.length === 2 && a.right === b.right && a.strike === b.strike && a.ratio === b.ratio && a.side !== b.side
  if (!calendar) return out
  // An American option is always worth at least its exercise value, so at the
  // first expiration the spread itself is never below zero: the buyer risks the
  // debit and the seller can keep the credit, no more. A European one can trade
  // below it (a deep put by the interest on its strike), so neither is a limit.
  const early: Bound = { kind: 'undefined', why: 'Not limited to the price paid or received: unless it can be exercised early, the later option can be worth less than its exercise value when the first one expires' }
  if (b.side === 'buy') {
    if (!american) out.maxLoss = early
    else if (net > EPS) out.maxLoss = { kind: 'amount', points: net, why: 'The debit paid, if both legs are closed at the first expiration' }
  } else {
    if (!american) out.maxProfit = early
    else if (net < -EPS) out.maxProfit = { kind: 'amount', points: -net, why: 'The credit received, if both legs are closed at the first expiration' }
    out.maxLoss =
      b.right === 'call'
        ? { kind: 'unlimited', why: 'The short later call is uncovered once the first one expires' }
        : { kind: 'undefined', why: 'The short later put is uncovered once the first one expires: the loss then runs until the underlying is at zero' }
  }
  return out
}

/** Implied volatilities of one strike and when they were read (ms epoch). */
export interface StrikeIv {
  call?: number
  put?: number
  at: number
}

/** Everything the chance of finishing above a price depends on, read at one moment. */
export interface Outlook<S extends { strike: number } = { strike: number }> {
  /** every listed strike of the expiration, ascending */
  strikes: readonly S[]
  /** the newest volatilities known for a listed strike */
  iv: (s: S) => StrikeIv | undefined
  /** where the underlying is priced for the expiration now (`impliedForward`) */
  forward: number | undefined
  /** years left now */
  t: number
  /** ms epoch */
  now: number
}

/** A volatility read longer ago than this is not used: the scan of a whole expiration repeats every minute. */
export const MAX_IV_AGE_MS = 90_000

type Market = { bid?: number; ask?: number } | undefined

/**
 * The forward that the call and the put at the strike nearest the money trade
 * at (put-call parity), so interest and dividends are in it. It is the spot
 * itself unless their markets rule that out. Undefined without two two-sided
 * markets.
 */
export function impliedForward(strike: number, call: Market, put: Market, spot?: number): number | undefined {
  if (mid(call?.bid, call?.ask) === undefined || mid(put?.bid, put?.ask) === undefined) return undefined
  const lo = strike + call!.bid! - put!.ask!
  const hi = strike + call!.ask! - put!.bid!
  return spot === undefined ? (lo + hi) / 2 : Math.min(hi, Math.max(lo, spot))
}

/** The two listed strikes either side of `x` (the outermost two beyond the list). Undefined with fewer than two. */
export function strikesAround<S extends { strike: number }>(strikes: readonly S[], x: number): [S, S] | undefined {
  if (strikes.length < 2) return undefined
  const i = strikes.findIndex((s) => s.strike >= x)
  const hi = i < 0 ? strikes.length - 1 : Math.max(1, i)
  return [strikes[hi - 1], strikes[hi]]
}

/**
 * Probability (risk-neutral) of finishing above `x`: N(d2) at the strikes
 * around it, from their volatility, the forward and the time left now. Its
 * normal score is close to linear in ln(strike), so it is interpolated there.
 * Undefined when either strike has no recent volatility: never a guess from
 * strikes further away, or from old deltas.
 */
export function probAbove<S extends { strike: number }>(o: Outlook<S>, x: number): number | undefined {
  if (x <= 0) return 1
  if (x === Infinity) return 0
  const f = o.forward
  const around = strikesAround(o.strikes, x)
  if (!around || f === undefined || !(f > 0)) return undefined
  const score = (s: S): number | undefined => {
    const v = o.iv(s)
    if (!v || o.now - v.at > MAX_IV_AGE_MS) return undefined
    // the out-of-the-money side has the tighter market
    const iv = s.strike < f ? (v.put ?? v.call) : (v.call ?? v.put)
    return iv !== undefined && iv > 0 && s.strike > 0 ? bsD1(f, s.strike, o.t, iv) - iv * Math.sqrt(o.t) : undefined
  }
  const [a, b] = around
  const za = score(a)
  const zb = score(b)
  if (za === undefined || zb === undefined) return undefined
  return normCdf(za + ((zb - za) * Math.log(x / a.strike)) / Math.log(b.strike / a.strike))
}

/**
 * Probability that the strategy shows any profit at expiration (risk-neutral,
 * before fees). `above(x)` is the probability of finishing above x. Undefined
 * for legs that expire on different dates.
 */
export function probabilityOfProfit(legs: readonly PayoffLeg[], net: number, above: (x: number) => number | undefined): number | undefined {
  if (!legs.length || !sameExpiration(legs)) return undefined
  const cuts = [0, ...breakevens(legs, net).filter((x) => x > 0), Infinity]
  const top = Math.max(...legs.map((l) => l.strike), ...cuts.filter(Number.isFinite))
  let p = 0
  for (let i = 0; i < cuts.length - 1; i++) {
    const probe = cuts[i + 1] === Infinity ? top * 2 + 1 : (cuts[i] + cuts[i + 1]) / 2
    if (payoffAt(legs, net, probe) <= EPS) continue
    const lo = above(cuts[i])
    const hi = above(cuts[i + 1])
    if (lo === undefined || hi === undefined) return undefined
    p += Math.max(0, lo - hi)
  }
  return Math.min(1, p)
}

/** Corner points of the profit line between two underlying prices, for drawing it. */
export function payoffLine(legs: readonly PayoffLeg[], net: number, lo: number, hi: number): { s: number; pnl: number }[] {
  const xs = [lo, ...corners(legs), ...breakevens(legs, net), hi].filter((x) => x >= lo && x <= hi)
  return [...new Set(xs)].sort((a, b) => a - b).map((s) => ({ s, pnl: payoffAt(legs, net, s) }))
}

/** Put/call ratio of two totals; undefined when no calls are counted. */
export function putCallRatio(puts: number, calls: number): number | undefined {
  return calls > 0 && puts >= 0 ? puts / calls : undefined
}
