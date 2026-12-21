// Prices for the staged order from live quotes: net bid/mid/ask of the legs.
import { roundToTick, tickFor } from '@tasty-desk/core/orders'
import type { PriceEffect } from '@tasty-desk/core/types'
import { getQuote } from './quotes'
import type { TicketDraft } from './ticket'

export interface NetPrices {
  /** per unit, positive = debit */
  bid?: number
  mid?: number
  ask?: number
  effect: PriceEffect
}

/** Natural (worst), mid and best net prices of the staged legs, per unit. */
export function netPrices(d: TicketDraft): NetPrices | null {
  if (!d.legs.length) return null
  let lo = 0
  let hi = 0
  for (const l of d.legs) {
    const q = getQuote(l.instrument.streamerSymbol)
    if (!q || q.bid === undefined || q.ask === undefined) return null
    const s = l.side === 'buy' ? 1 : -1
    // buying pays the ask at worst, the bid at best; selling the reverse
    lo += s * l.ratio * (s > 0 ? q.bid : q.ask)
    hi += s * l.ratio * (s > 0 ? q.ask : q.bid)
  }
  const mid = (lo + hi) / 2
  const effect: PriceEffect = mid >= 0 ? 'Debit' : 'Credit'
  const tick = tickFor(d.legs[0].instrument, Math.abs(mid))
  const r = (v: number) => roundToTick(Math.abs(v), tick)
  // "bid" is the price you'd pay least / receive most
  return effect === 'Debit' ? { bid: r(lo), mid: r(mid), ask: r(hi), effect } : { bid: r(hi), mid: r(mid), ask: r(lo), effect }
}

/** Fill in a limit price at mid when the ticket has none. */
export function withMid(d: TicketDraft): TicketDraft {
  if (d.limit !== undefined || d.orderType === 'Market' || d.orderType === 'Stop') return d
  const n = netPrices(d)
  if (!n?.mid) return d
  return { ...d, limit: n.mid, priceEffect: d.legs.length > 1 ? n.effect : undefined }
}
