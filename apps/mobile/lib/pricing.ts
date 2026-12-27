// Prices for the staged order from live quotes: net bid/mid/ask of the legs.
import type { PriceEffect } from '@tasty-desk/core/types'
import { getQuote, isFresh } from './quotes'
import { naturalEffect, typePrice, type TicketDraft } from './ticket'
import { stepPrice } from './ticks'

/** A net price per unit: how much, and whether it is paid or received. */
export interface NetPrice {
  price: number
  effect: PriceEffect
}

export interface NetPrices extends Record<'bid' | 'mid' | 'ask', NetPrice> {
  /** the mid is on the instrument's tick; when that is unknown it only informs, and is no order's price */
  onTick: boolean
}

/**
 * Natural (worst), mid and best net prices of the staged legs, per unit. Each
 * carries its own debit or credit: near zero a spread can be sold for a credit
 * at one end and cost a debit at the other. Live quotes only: a cached bid or
 * ask must never become an order's price.
 */
export function netPrices(d: TicketDraft): NetPrices | null {
  if (!d.legs.length) return null
  let lo = 0
  let hi = 0
  for (const l of d.legs) {
    const q = isFresh(l.instrument.streamerSymbol) ? getQuote(l.instrument.streamerSymbol) : undefined
    if (!q || q.bid === undefined || q.ask === undefined) return null
    const s = l.side === 'buy' ? 1 : -1
    // buying pays the ask at worst, the bid at best; selling the reverse
    lo += s * l.ratio * (s > 0 ? q.bid : q.ask)
    hi += s * l.ratio * (s > 0 ? q.ask : q.bid)
  }
  const mid = (lo + hi) / 2
  const valid = (v: number) => stepPrice(d.legs[0].instrument, Math.abs(v), 0)
  // quoted prices are on the tick already: without one they stay as quoted (less the noise of adding them up)
  const net = (v: number): NetPrice => ({ price: valid(v) ?? Number(Math.abs(v).toFixed(8)), effect: v >= 0 ? 'Debit' : 'Credit' })
  const onTick = valid(mid) !== undefined
  // "bid" is the price you'd pay least / receive most
  return mid >= 0 ? { bid: net(lo), mid: net(mid), ask: net(hi), onTick } : { bid: net(hi), mid: net(mid), ask: net(lo), onTick }
}

/** Whether a spread's net price is paid or received: as chosen, else by the market, else by its first leg. */
export const effectOf = (d: TicketDraft): PriceEffect => d.priceEffect ?? netPrices(d)?.mid.effect ?? naturalEffect(d.legs)

/**
 * Write the shown effect into the draft, so what is reviewed is what the
 * DEBIT / CREDIT control showed, whatever the market does next.
 */
export function pinEffect(d: TicketDraft): TicketDraft {
  return d.legs.length > 1 && d.priceEffect === undefined ? { ...d, priceEffect: effectOf(d) } : d
}

/** Take a net price as the limit: its amount, and for a spread whether it is paid or received. */
export const atPrice = (d: TicketDraft, n: NetPrice): TicketDraft => ({ ...typePrice(d, 'limit', '', n.price), priceEffect: d.legs.length > 1 ? n.effect : undefined })

/**
 * The limit at mid, where the ticket has none or only offers one. What it offers
 * goes along with the market, and goes away when that is worth nothing. Without
 * a live quote, or while the price step is not known, it stays as it is.
 */
export function withMid(d: TicketDraft): TicketDraft {
  if ((d.limit !== undefined && !d.offered) || d.orderType === 'Market' || d.orderType === 'Stop') return d
  const n = netPrices(d)
  if (!n?.onTick) return d
  if (!n.mid.price) return d.limit === undefined ? d : { ...d, limit: undefined }
  const next = atPrice(d, n.mid)
  return next.limit === d.limit && next.priceEffect === d.priceEffect ? d : { ...next, offered: d.offered }
}
