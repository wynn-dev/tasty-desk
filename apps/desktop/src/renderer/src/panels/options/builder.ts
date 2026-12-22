import { buildStrategy, daysBetween, expirationKey, strikeIndex, yearsToExpiry, type StrategyKind, type StrategyLeg, type StrategySpec } from '@shared/options'
import type { ChainExpiration } from '@shared/types'

// The builder's choices → strikes → legs, without React or quotes, so every
// path from "30 delta" to a leg is testable.

export type PlaceBy = 'delta' | 'strike'

export interface BuilderChoice {
  kind: StrategyKind
  side: 'buy' | 'sell'
  right: 'call' | 'put'
  by: PlaceBy
  /** |delta| to place at, 1..99 */
  delta: number
  /** anchor when placed by strike; undefined = at the money */
  strike?: number
  width: number
  wing: number
  /** later expiration of a calendar */
  farKey?: string
}

/** The strikes a choice resolved to. Kept until the choice changes, so legs never move under the cursor. */
export interface Placement {
  strike: number
  body?: { put: number; call: number }
}

/** How a kind is placed: `pair` = a put and a call leg each at the delta. */
export const PAIR: ReadonlySet<StrategyKind> = new Set(['strangle', 'ironCondor'])
export const NEEDS_RIGHT: ReadonlySet<StrategyKind> = new Set(['single', 'vertical', 'butterfly', 'calendar', 'diagonal'])

/** The side a kind is usually opened on: premium is sold, except where buying is what the name means. */
export const usualSide = (kind: StrategyKind): 'buy' | 'sell' => (kind === 'single' || kind === 'butterfly' || kind === 'calendar' || kind === 'diagonal' ? 'buy' : 'sell')

/** Where traders usually start: short premium around one σ, spreads and centers at the money. */
export function usualDelta(kind: StrategyKind, side: 'buy' | 'sell'): number {
  if (PAIR.has(kind)) return 16
  if ((kind === 'vertical' || kind === 'single') && side === 'sell') return 30
  return 50
}

export type DeltaOf = (strike: number, right: 'call' | 'put') => number | undefined

/** Listed strike whose |delta| is nearest the target; undefined while no delta is known. */
export function strikeByDelta(exp: ChainExpiration, right: 'call' | 'put', target: number, deltaOf: DeltaOf): number | undefined {
  let best: number | undefined
  let diff = Infinity
  for (const s of exp.strikes) {
    const d = deltaOf(s.strike, right)
    if (d === undefined || !Number.isFinite(d)) continue
    const x = Math.abs(Math.abs(d) - target)
    if (x < diff) {
      diff = x
      best = s.strike
    }
  }
  return best
}

/** Resolve a choice to strikes; undefined while the deltas or the spot it needs are not in yet. */
export function place(c: BuilderChoice, exp: ChainExpiration, spot: number | undefined, deltaOf: DeltaOf): Placement | undefined {
  if (!exp.strikes.length) return undefined
  const nearest = (k: number) => exp.strikes[strikeIndex(exp.strikes, k)].strike
  if (c.by === 'strike') {
    const k = c.strike ?? spot
    return k === undefined ? undefined : { strike: nearest(k) }
  }
  const target = c.delta / 100
  if (PAIR.has(c.kind)) {
    const put = strikeByDelta(exp, 'put', target, deltaOf)
    const call = strikeByDelta(exp, 'call', target, deltaOf)
    if (put === undefined || call === undefined) return undefined
    return { strike: nearest((put + call) / 2), body: { put, call } }
  }
  const k = strikeByDelta(exp, c.kind === 'straddle' ? 'call' : c.right, target, deltaOf)
  return k === undefined ? undefined : { strike: k }
}

/** Later expirations a calendar can use: the same underlying (each futures option month has its own). */
export function farExpirations(exps: readonly ChainExpiration[], near: ChainExpiration): ChainExpiration[] {
  return exps.filter((e) => e.date > near.date && e.underlying === near.underlying)
}

/** The usual calendar: about a month behind the near leg, on the same root, where the strike is listed. */
export function defaultFar(exps: readonly ChainExpiration[], near: ChainExpiration, strike: number | undefined): ChainExpiration | undefined {
  const list = farExpirations(exps, near)
  const score = (e: ChainExpiration) =>
    Math.abs(daysBetween(near.date, e.date) - 30) + (e.root === near.root ? 0 : 1000) + (strike === undefined || e.strikes.some((s) => s.strike === strike) ? 0 : 10_000)
  let best: ChainExpiration | undefined
  for (const e of list) if (!best || score(e) < score(best)) best = e
  return best
}

export function specOf(c: BuilderChoice, p: Placement, exp: ChainExpiration, far: ChainExpiration | undefined): StrategySpec {
  return { kind: c.kind, side: c.side, right: c.right, strike: p.strike, width: c.width, wing: c.wing, body: p.body, expiration: exp, far }
}

export function legsOf(c: BuilderChoice, p: Placement, exp: ChainExpiration, far: ChainExpiration | undefined): { legs: StrategyLeg[] } | { error: string } {
  try {
    return { legs: buildStrategy(specOf(c, p, exp, far)) }
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) }
  }
}

/** Points between the strikes a width or wing stepper controls. */
export function widthPoints(kind: StrategyKind, legs: readonly StrategyLeg[]): { width?: number; wing?: number } {
  if (!legs.length) return {}
  const k = legs.map((l) => l.strike)
  switch (kind) {
    case 'vertical':
      return { width: Math.abs(k[1] - k[0]) }
    case 'strangle':
      return { width: (k[1] - k[0]) / 2 }
    case 'ironCondor':
      return { width: (k[2] - k[1]) / 2, wing: k[1] - k[0] }
    case 'butterfly':
      return { width: k[1] - k[0] }
    default:
      return {}
  }
}

/** A whole number as typed, or undefined when it is not one from `min` to `max`. */
export function whole(text: string, min: number, max: number): number | undefined {
  const v = /^\s*\d+\s*$/.test(text) ? Number(text) : NaN
  return v >= min && v <= max ? v : undefined
}

export const legKey = (l: Pick<StrategyLeg, 'expiration' | 'root'>) => expirationKey({ date: l.expiration, root: l.root })
export const liveT = (e: ChainExpiration) => yearsToExpiry(e.date, e.settlement)
