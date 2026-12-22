import { gcd } from '@tasty-desk/core/pricing'
import type { Instrument, StagedOrder } from '@shared/types'

export interface StagedLeg {
  instrument: Instrument
  side: 'buy' | 'sell'
  ratio: number
}

/**
 * A staged order as the ticket holds it: a quantity of spread units, and each
 * leg's ratio within one unit. Staged legs carry their full quantities, so
 * 10 / 20 / 10 is ten 1:2:1 butterflies. A single leg is all quantity (shares
 * and crypto can be fractional).
 */
export function ticketLegs(legs: StagedOrder['legs']): { qty: number; legs: StagedLeg[] } {
  const plain = (l: StagedLeg, ratio: number): StagedLeg => ({ instrument: l.instrument, side: l.side, ratio })
  if (!legs.length) return { qty: 1, legs: [] }
  if (legs.length === 1) return { qty: legs[0].ratio, legs: [plain(legs[0], 1)] }
  // Anything but whole quantities is left as it came: the ticket refuses it in review.
  if (!legs.every((l) => Number.isInteger(l.ratio) && l.ratio > 0)) return { qty: 1, legs: legs.map((l) => plain(l, l.ratio)) }
  const qty = legs.map((l) => l.ratio).reduce(gcd)
  return { qty, legs: legs.map((l) => plain(l, l.ratio / qty)) }
}
