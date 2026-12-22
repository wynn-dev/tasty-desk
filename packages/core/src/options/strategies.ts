// Multi-leg option strategies from a chain: legs only (no pricing policy, no
// orders). Clients price them from their quotes and stage them in a ticket.

import type { ChainExpiration, ChainStrike } from '../types'
import { mid } from './math'

export type StrategyKind = 'vertical' | 'straddle' | 'strangle' | 'ironCondor' | 'butterfly' | 'calendar' | 'diagonal'

export const STRATEGIES: { kind: StrategyKind; label: string; needsRight: boolean; needsFar: boolean }[] = [
  { kind: 'vertical', label: 'Vertical', needsRight: true, needsFar: false },
  { kind: 'straddle', label: 'Straddle', needsRight: false, needsFar: false },
  { kind: 'strangle', label: 'Strangle', needsRight: false, needsFar: false },
  { kind: 'ironCondor', label: 'Iron condor', needsRight: false, needsFar: false },
  { kind: 'butterfly', label: 'Butterfly', needsRight: true, needsFar: false },
  { kind: 'calendar', label: 'Calendar', needsRight: true, needsFar: true },
  { kind: 'diagonal', label: 'Diagonal', needsRight: true, needsFar: true }
]

export interface StrategySpec {
  kind: StrategyKind
  /**
   * buy = the long version: bull call / bear put vertical, long straddle,
   * strangle, butterfly, calendar and diagonal (long the far month), and a
   * long iron condor (debit). sell = the short version of each.
   */
  side: 'buy' | 'sell'
  right?: 'call' | 'put'
  /** anchor strike: the long strike of a vertical, the center of the others */
  strike: number
  /** distance in strike steps: vertical width, strangle / condor short-strike offset, butterfly wing */
  width: number
  /** iron condor wing width in steps (default = width) */
  wing?: number
  expiration: ChainExpiration
  /** calendar / diagonal: the later expiration */
  far?: ChainExpiration
  /** diagonal: far-leg offset in steps (calls: lower strike, puts: higher; default 1) */
  offset?: number
}

export interface StrategyLeg {
  expiration: string
  strike: number
  right: 'call' | 'put'
  symbol: string
  streamerSymbol: string
  side: 'buy' | 'sell'
  ratio: number
}

/** Index of the strike nearest `k`, moved by `steps` (clamped; −1 if the list is empty). */
export function strikeIndex(strikes: readonly ChainStrike[], k: number, steps = 0): number {
  if (!strikes.length) return -1
  let best = 0
  for (let i = 1; i < strikes.length; i++) if (Math.abs(strikes[i].strike - k) < Math.abs(strikes[best].strike - k)) best = i
  return Math.max(0, Math.min(strikes.length - 1, best + steps))
}

function leg(e: ChainExpiration, i: number, right: 'call' | 'put', side: 'buy' | 'sell', ratio = 1): StrategyLeg {
  const s = e.strikes[i]
  if (!s) throw new Error('Strike not in the chain')
  return {
    expiration: e.date,
    strike: s.strike,
    right,
    symbol: right === 'call' ? s.call : s.put,
    streamerSymbol: right === 'call' ? s.callStreamer : s.putStreamer,
    side,
    ratio
  }
}

const flip = (s: 'buy' | 'sell'): 'buy' | 'sell' => (s === 'buy' ? 'sell' : 'buy')

/** The legs of a strategy. Throws when the chain cannot express it (strikes collide at the edge). */
export function buildStrategy(spec: StrategySpec): StrategyLeg[] {
  const e = spec.expiration
  const w = Math.max(1, Math.round(spec.width))
  const L = spec.side
  const S = flip(L)
  const right = spec.right ?? 'call'
  const at = (steps: number, exp = e) => strikeIndex(exp.strikes, spec.strike, steps)
  const c = at(0)
  if (c < 0) throw new Error('This expiration has no strikes')
  let legs: StrategyLeg[]
  switch (spec.kind) {
    case 'vertical': {
      // buy: long the anchor, short `w` steps further OTM (bull call / bear put)
      const far = right === 'call' ? at(w) : at(-w)
      legs = [leg(e, c, right, L), leg(e, far, right, S)]
      break
    }
    case 'straddle':
      legs = [leg(e, c, 'call', L), leg(e, c, 'put', L)]
      break
    case 'strangle':
      legs = [leg(e, at(-w), 'put', L), leg(e, at(w), 'call', L)]
      break
    case 'ironCondor': {
      const wing = Math.max(1, Math.round(spec.wing ?? w))
      // sell = the usual credit condor: short the inner strikes, long the wings (buy: the reverse, a debit)
      legs = [leg(e, at(-w - wing), 'put', S), leg(e, at(-w), 'put', L), leg(e, at(w), 'call', L), leg(e, at(w + wing), 'call', S)]
      break
    }
    case 'butterfly':
      legs = [leg(e, at(-w), right, L), leg(e, c, right, S, 2), leg(e, at(w), right, L)]
      break
    case 'calendar':
    case 'diagonal': {
      const far = spec.far
      if (!far) throw new Error('Pick the later expiration')
      if (far.date <= e.date) throw new Error('The far expiration must be later')
      const off = spec.kind === 'diagonal' ? Math.max(1, Math.round(spec.offset ?? 1)) * (right === 'call' ? -1 : 1) : 0
      const fi = strikeIndex(far.strikes, spec.strike, off)
      legs = [leg(e, c, right, S), leg(far, fi, right, L)]
      break
    }
  }
  const keys = new Set(legs.map((l) => l.symbol))
  if (keys.size !== legs.length) throw new Error('Not enough strikes on this side of the chain for that width')
  return legs
}

/**
 * Net price per spread at the mids (positive = debit, negative = credit),
 * or undefined while a leg has no two-sided quote.
 */
export function strategyNet(legs: readonly StrategyLeg[], quote: (streamer: string) => { bid?: number; ask?: number } | undefined): number | undefined {
  let net = 0
  for (const l of legs) {
    const q = quote(l.streamerSymbol)
    const m = mid(q?.bid, q?.ask)
    if (m === undefined) return undefined
    net += (l.side === 'buy' ? 1 : -1) * l.ratio * m
  }
  return net
}

/** Natural price (buy at the ask, sell at the bid): what it costs to cross now. */
export function strategyNatural(legs: readonly StrategyLeg[], quote: (streamer: string) => { bid?: number; ask?: number } | undefined): number | undefined {
  let net = 0
  for (const l of legs) {
    const q = quote(l.streamerSymbol)
    const px = l.side === 'buy' ? q?.ask : q?.bid
    if (px === undefined || !Number.isFinite(px)) return undefined
    net += (l.side === 'buy' ? 1 : -1) * l.ratio * px
  }
  return net
}
