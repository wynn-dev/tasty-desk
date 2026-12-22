import type { InstrumentType } from '@tasty-desk/core/types'
import type { IntentRow } from '../orders/intents'

// Safety guards for agent orders. Pure so they can be unit tested. The
// premium itself is computed by the order engine with the shared pricing
// model (packages/core/src/pricing.ts) and a fresh executable quote.

/**
 * The agent "max order value" is a NET PREMIUM CAP: |net price per unit| ×
 * spread units × multiplier, market orders valued at a fresh ask/bid. It is
 * not a risk limit and does not bound the risk of short options, or what a
 * stop or market order fills at.
 */
export function checkPremium(premium: number, max: number): string | null {
  if (!(max >= 0)) return 'The agent net premium cap is not set'
  if (!Number.isFinite(premium)) return 'The order premium cannot be computed'
  if (premium > max + 1e-9) return `Net premium $${premium.toFixed(2)} is above the $${max.toFixed(2)} cap set for agents`
  return null
}

export function checkInstrumentTypes(types: InstrumentType[], allowed: InstrumentType[]): string | null {
  const bad = [...new Set(types.filter((t) => !allowed.includes(t)))]
  if (!bad.length) return null
  return `Agents may not trade ${bad.join(', ')} (allowed: ${allowed.length ? allowed.join(', ') : 'none'})`
}

/**
 * The instrument types an intent touches: its own legs, or for a cancel every
 * leg of every order it would cancel. A type that is not known is refused.
 */
export function checkIntentInstruments(row: IntentRow, allowed: InstrumentType[]): string | null {
  const types: (string | undefined)[] = (row.operation === 'cancel' ? row.context.targetTypes : row.context.legs?.map((l) => l.instrumentType)) ?? []
  if (!types.length || types.some((t) => !t || t === 'unknown')) return 'This order has an unknown instrument type, so agents may not act on it'
  return checkInstrumentTypes(types as InstrumentType[], allowed)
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
