import type { LegAction, PriceEffect, Quote } from './types'

// One signed spread-pricing model, shared by the ticket, the agent guards and
// the simulator so they can never disagree about units.
//
// - A multi-leg order is priced per *unit*: the gcd of the leg quantities.
//   Leg ratios are the integer quantities divided by that gcd. 2×4 is a 1:2
//   ratio spread traded 2 times.
// - The signed net per unit is Σ ±price × ratio, positive = debit (you pay).
//   tastytrade takes the magnitude as `price` plus a `price-effect`.
// - A single leg is the degenerate case: ratio 1, units = quantity (which may
//   be fractional for shares and crypto).
// - Mixed units (different multipliers across legs, e.g. stock + option) and
//   unknown multipliers are refused rather than guessed.

export interface PricingLeg {
  action: LegAction
  quantity: number
}

export const isBuyAction = (a: LegAction) => a.startsWith('Buy')

export function gcd(a: number, b: number): number {
  a = Math.abs(a)
  b = Math.abs(b)
  while (b) [a, b] = [b, a % b]
  return a
}

export interface SpreadUnits {
  /** number of spread units (gcd of quantities; the quantity for one leg) */
  units: number
  /** per-leg ratio, integers for multi-leg orders */
  ratios: number[]
}

export function spreadUnits(legs: { quantity: number }[]): SpreadUnits | { error: string } {
  if (!legs.length) return { error: 'Order has no legs' }
  const qtys = legs.map((l) => l.quantity)
  if (qtys.some((q) => !(Number.isFinite(q) && q > 0))) return { error: 'Leg quantities must be positive' }
  if (legs.length === 1) return { units: qtys[0], ratios: [1] }
  if (!qtys.every(Number.isInteger)) return { error: 'Multi-leg quantities must be whole numbers' }
  const g = qtys.reduce(gcd)
  return { units: g, ratios: qtys.map((q) => q / g) }
}

export interface SignedPrice {
  /** signed net per unit: positive = debit */
  net: number
  /** |net|, what goes in the order's `price` */
  magnitude: number
  effect: PriceEffect
}

export function toSigned(net: number): SignedPrice {
  const n = Math.abs(net) < 1e-12 ? 0 : net
  return { net: n, magnitude: Math.abs(n), effect: n < 0 ? 'Credit' : 'Debit' }
}

/** Signed net per unit from one price per leg (all must be finite). */
export function signedNet(legs: PricingLeg[], prices: (number | undefined)[]): SignedPrice | undefined {
  const u = spreadUnits(legs)
  if ('error' in u) return undefined
  let net = 0
  for (let i = 0; i < legs.length; i++) {
    const p = prices[i]
    if (p === undefined || !Number.isFinite(p)) return undefined
    net += (isBuyAction(legs[i].action) ? 1 : -1) * p * u.ratios[i]
  }
  return toSigned(net)
}

const pos = (x: number | undefined) => (x !== undefined && Number.isFinite(x) && x > 0 ? x : undefined)

/** Mid of a two-sided quote. No last-trade fallback: a one-sided book has no mid. */
export function strictMid(q: Quote | undefined): number | undefined {
  const b = pos(q?.bid)
  const a = pos(q?.ask)
  return b !== undefined && a !== undefined ? (a + b) / 2 : undefined
}

/** Signed net per unit at the mid of every leg. */
export function midNet(legs: PricingLeg[], quotes: (Quote | undefined)[]): SignedPrice | undefined {
  return signedNet(legs, quotes.map(strictMid))
}

/**
 * Signed net per unit to cross the market ("natural"): buy legs at the ask,
 * sell legs at the bid. `far` is the other side (buy at bid, sell at ask).
 */
export function naturalNet(legs: PricingLeg[], quotes: (Quote | undefined)[], side: 'natural' | 'far' = 'natural'): SignedPrice | undefined {
  return signedNet(
    legs,
    legs.map((l, i) => {
      const buy = isBuyAction(l.action)
      const q = quotes[i]
      return pos(side === 'natural' ? (buy ? q?.ask : q?.bid) : buy ? q?.bid : q?.ask)
    })
  )
}

/** One dollar multiplier for the whole order, or why there is none. */
export function commonMultiplier(multipliers: (number | undefined)[]): { multiplier: number } | { error: string } {
  if (!multipliers.length) return { error: 'Order has no legs' }
  const ms = multipliers.map((m) => (m !== undefined && Number.isFinite(m) && m > 0 ? m : undefined))
  if (ms.some((m) => m === undefined)) return { error: 'A leg has no known contract multiplier' }
  const first = ms[0]!
  if (ms.some((m) => Math.abs(m! - first) > 1e-9)) return { error: 'Legs have different multipliers (mixed units); the order value cannot be computed' }
  return { multiplier: first }
}

/** Dollars for a per-unit price: |price| × units × multiplier. */
export function premiumDollars(pricePerUnit: number, units: number, multiplier: number): number {
  return Math.abs(pricePerUnit) * units * multiplier
}
