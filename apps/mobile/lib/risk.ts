// What the picked legs make and lose. The risk graph, the ground beside the
// strikes and the bar all go by the same figures, so they never disagree.
import { getQuote } from './quotes'
import { breakevensOf, pnlAt, riskLegsOf, type RiskInput, type RiskMarket } from './options'
import { netPrices } from './pricing'
import type { TicketDraft } from './ticket'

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
