// What the picked legs make and lose. The risk graph, the ground beside the
// strikes and the bar all go by the same figures, so they never disagree.
import { impliedForward, nearestStrikeIndex, probAbove, strikesAround, yearsToExpiry } from '@tasty-desk/core/options'
import type { ChainExpiration, ChainStrike, OptionChain, Quote } from '@tasty-desk/core/types'
import { getQuote } from './quotes'
import { breakevensOf, pnlAt, riskLegsOf, type RiskInput, type RiskMarket } from './options'
import { netPrices } from './pricing'
import type { TicketDraft, TicketLeg } from './ticket'

/** The order as the risk functions take it; null until its price is known. */
export function riskInputOf(draft: TicketDraft, spot: number | undefined, market: RiskMarket): RiskInput | null {
  if (!draft.legs.length || spot === undefined) return null
  const n = netPrices(draft)
  const unit = draft.limit ?? n?.mid.price
  if (unit === undefined) return null
  const effect = draft.legs.length > 1 ? (draft.priceEffect ?? n?.mid.effect ?? 'Debit') : draft.legs[0].side === 'buy' ? 'Debit' : 'Credit'
  const legs = riskLegsOf(draft.legs, (s) => getQuote(s)?.iv)
  return { legs, quantity: draft.quantity, multiplier: market.multiplier, rate: market.rate, american: market.american, netPrice: effect === 'Debit' ? unit : -unit, spot }
}

export interface Zone {
  from: number
  /** none: from there on up */
  to?: number
  gain: boolean
}

/** The prices the legs gain at and those they lose at, at the first expiration, from the lowest up. */
export function zonesOf(input: RiskInput, breakevens = breakevensOf(input)): Zone[] {
  const cuts = [0, ...breakevens.filter((b) => b > 0)]
  const far = 2 * Math.max(input.spot, ...cuts, ...input.legs.map((l) => l.option?.strike ?? 0))
  return cuts.map((from, i) => ({ from, to: cuts[i + 1], gain: pnlAt(input, (from + (cuts[i + 1] ?? far)) / 2, 'expiry') > 0 }))
}

/** The expiration all the legs are of, in the loaded chains; none where they are of several. */
export function expirationOf(legs: readonly TicketLeg[], chains: Iterable<OptionChain>): ChainExpiration | undefined {
  const all = [...chains].flatMap((c) => c.expirations)
  return all.find((e) => legs.length > 0 && legs.every((l) => e.strikes.some((s) => s.call === l.instrument.symbol || s.put === l.instrument.symbol)))
}

/** The strikes whose volatilities the chance goes by: at the money, and around each price it turns at. */
export function chanceStrikes(exp: ChainExpiration, spot: number, breakevens: readonly number[]): ChainStrike[] {
  const near = exp.strikes[nearestStrikeIndex(exp.strikes, spot)]
  return [...new Set([...(near ? [near] : []), ...breakevens.flatMap((b) => strikesAround(exp.strikes, b) ?? [])])]
}

/** How likely the legs, all of one expiration, gain at its end: from the live quotes there, else not known. */
export function chanceOf(zones: readonly Zone[], exp: ChainExpiration, spot: number, quote: (streamer: string) => Quote | undefined, now = Date.now()): number | undefined {
  const atm = exp.strikes[nearestStrikeIndex(exp.strikes, spot)]
  if (!atm) return undefined
  const outlook = {
    strikes: exp.strikes,
    forward: impliedForward(atm.strike, quote(atm.callStreamer), quote(atm.putStreamer), spot),
    t: yearsToExpiry(exp.date, exp.settlement, now),
    now,
    iv: (s: ChainStrike) => ({ call: quote(s.callStreamer)?.iv, put: quote(s.putStreamer)?.iv, at: now })
  }
  let p = 0
  for (const z of zones) {
    if (!z.gain) continue
    const [over, past] = [probAbove(outlook, z.from), probAbove(outlook, z.to ?? Infinity)]
    if (over === undefined || past === undefined) return undefined
    p += Math.max(0, over - past)
  }
  return Math.min(1, p)
}

/** What a day costs or brings the whole order, in money. */
export function thetaOf(draft: TicketDraft, multiplier: number, quote: (streamer: string) => Quote | undefined): number | undefined {
  let sum = 0
  for (const l of draft.legs) {
    const theta = quote(l.instrument.streamerSymbol)?.theta
    if (theta === undefined) return undefined
    sum += (l.side === 'buy' ? 1 : -1) * l.ratio * theta
  }
  return sum * draft.quantity * multiplier
}
