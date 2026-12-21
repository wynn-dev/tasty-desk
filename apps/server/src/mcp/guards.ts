import { isBuy } from '@tasty-desk/core/orders'
import type { InstrumentType, OrderRequest } from '@tasty-desk/core/types'

// Safety guards for agent orders. Pure so they can be unit tested.

export interface LegPricing {
  multiplier: number
  bid?: number
  ask?: number
  last?: number
}

const pos = (x: number | undefined) => (x !== undefined && Number.isFinite(x) && x > 0 ? x : undefined)

function gcd(a: number, b: number): number {
  while (b) [a, b] = [b, a % b]
  return a
}

/**
 * Dollar value of an order: price × quantity × multiplier.
 * Multi-leg orders use the spread price per unit, the unit count (gcd of leg
 * quantities) and the largest leg multiplier. Market orders use the ask for
 * buys and the bid for sells. Returns an error if no price can be found.
 */
export function orderNotional(o: OrderRequest, legs: LegPricing[]): { notional: number } | { error: string } {
  if (!o.legs.length || legs.length !== o.legs.length) return { error: 'Order has no legs' }
  const qtys = o.legs.map((l) => Math.abs(l.quantity))
  if (qtys.some((q) => !(q > 0) || !Number.isFinite(q))) return { error: 'Leg quantities must be positive' }
  const units = qtys.every(Number.isInteger) ? qtys.reduce(gcd) : Math.min(...qtys)
  const multiplier = Math.max(...legs.map((l) => (Number.isFinite(l.multiplier) && l.multiplier > 0 ? l.multiplier : 1)))
  let price: number | undefined
  switch (o.orderType) {
    case 'Limit':
      price = o.price !== undefined && Number.isFinite(o.price) ? Math.abs(o.price) : undefined
      break
    case 'Stop Limit':
      price =
        o.price !== undefined && Number.isFinite(o.price)
          ? Math.max(Math.abs(o.price), pos(o.stopTrigger) ?? 0)
          : undefined
      break
    case 'Stop':
      price = pos(o.stopTrigger)
      break
    case 'Market': {
      if (o.legs.length !== 1) return { error: 'Market orders must be single-leg' }
      const q = legs[0]
      price = isBuy(o.legs[0].action) ? (pos(q.ask) ?? pos(q.last)) : (pos(q.bid) ?? pos(q.last))
      break
    }
  }
  if (price === undefined) return { error: 'Cannot determine a price for this order, so its value cannot be checked' }
  return { notional: price * units * multiplier }
}

export function checkNotional(notional: number, max: number): string | null {
  if (!(max >= 0)) return 'Max order value is not set'
  if (notional > max + 1e-9)
    return `Order value $${notional.toFixed(2)} is above the $${max.toFixed(2)} limit set for agents`
  return null
}

export function checkInstrumentTypes(o: OrderRequest, allowed: InstrumentType[]): string | null {
  const bad = [...new Set(o.legs.map((l) => l.instrumentType).filter((t) => !allowed.includes(t)))]
  if (!bad.length) return null
  return `Agents may not trade ${bad.join(', ')} (allowed: ${allowed.length ? allowed.join(', ') : 'none'})`
}

/** Rolling one-minute window. Every attempt counts, including refused ones. */
export class RateLimiter {
  private hits: number[] = []
  constructor(
    private max: () => number,
    private windowMs = 60_000
  ) {}

  take(now = Date.now()): boolean {
    const cutoff = now - this.windowMs
    while (this.hits.length && this.hits[0] <= cutoff) this.hits.shift()
    if (this.hits.length >= this.max()) return false
    this.hits.push(now)
    return true
  }
}
