// Multi-leg option strategies from a chain: legs only (no pricing policy, no
// orders). Clients price them from their quotes and stage them in a ticket.

import type { ChainExpiration, ChainStrike } from '../types'
import { mid } from './math'

export type StrategyKind = 'single' | 'vertical' | 'straddle' | 'strangle' | 'ironCondor' | 'butterfly' | 'calendar' | 'diagonal'

export const STRATEGIES: { kind: StrategyKind; label: string; needsRight: boolean; needsFar: boolean }[] = [
  { kind: 'single', label: 'Single', needsRight: true, needsFar: false },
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
  /** anchor strike: the one strike of a single leg, the near leg of a vertical, the center of the others */
  strike: number
  /**
   * Distance in listed strikes: vertical width, strangle / condor offset from
   * the center, butterfly wing. Butterfly and condor wings only count
   * distances listed on both sides, so they are always equally wide in points.
   */
  width: number
  /** iron condor wing width, counted the same way (default = width) */
  wing?: number
  /** strangle / iron condor: the inner put and call strikes, when picked by delta (instead of strike ± width) */
  body?: { put: number; call: number }
  expiration: ChainExpiration
  /** calendar / diagonal: the later expiration */
  far?: ChainExpiration
  /** diagonal: far-leg offset in steps (calls: lower strike, puts: higher; default 1) */
  offset?: number
}

export interface StrategyLeg {
  expiration: string
  /** option root of the expiration (SPX and SPXW can share a date) */
  root?: string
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
    ...(e.root ? { root: e.root } : {}),
    strike: s.strike,
    right,
    symbol: right === 'call' ? s.call : s.put,
    streamerSymbol: right === 'call' ? s.callStreamer : s.putStreamer,
    side,
    ratio
  }
}

const flip = (s: 'buy' | 'sell'): 'buy' | 'sell' => (s === 'buy' ? 'sell' : 'buy')

const NO_ROOM = 'Not enough strikes on this side of the chain for that width'

/** The strike `steps` listings away from index `i`. Never clamps: a narrower spread than asked would be a different trade. */
function step(e: ChainExpiration, i: number, steps: number): number {
  const j = i + steps
  if (j < 0 || j >= e.strikes.length) throw new Error(NO_ROOM)
  return j
}

/**
 * The n-th pair of strikes equally far (in points) below `lo` and above `hi`.
 * Strike spacing changes along a chain (1-wide near the money, 5-wide further
 * out); counting listings on each side would silently build uneven wings.
 */
export function wings(e: ChainExpiration, lo: number, hi: number, n: number): [number, number] {
  const near = (a: number, b: number) => Math.abs(a - b) < 1e-6
  let i = lo - 1
  let j = hi + 1
  while (i >= 0 && j < e.strikes.length) {
    const down = e.strikes[lo].strike - e.strikes[i].strike
    const up = e.strikes[j].strike - e.strikes[hi].strike
    if (near(down, up)) {
      if (--n === 0) return [i, j]
      i--
      j++
    } else if (down < up) i--
    else j++
  }
  throw new Error(NO_ROOM)
}

/** Index of exactly `k`, or an error naming the expiration that does not list it. */
function exact(e: ChainExpiration, k: number): number {
  const i = strikeIndex(e.strikes, k)
  if (i < 0 || Math.abs(e.strikes[i].strike - k) > 1e-6) throw new Error(`${e.date} does not list the ${k} strike`)
  return i
}

/** The legs of a strategy. Throws when the chain cannot express it. */
export function buildStrategy(spec: StrategySpec): StrategyLeg[] {
  const e = spec.expiration
  const w = Math.max(1, Math.round(spec.width))
  const L = spec.side
  const S = flip(L)
  const right = spec.right ?? 'call'
  const c = strikeIndex(e.strikes, spec.strike)
  if (c < 0) throw new Error('This expiration has no strikes')
  const inner = (): [number, number] => {
    if (!spec.body) return wings(e, c, c, w)
    const p = exact(e, spec.body.put)
    const k = exact(e, spec.body.call)
    if (p >= k) throw new Error('The put strike must be below the call strike')
    return [p, k]
  }
  switch (spec.kind) {
    case 'single':
      return [leg(e, c, right, L)]
    case 'vertical':
      // buy: long the anchor, short `w` listings further OTM (bull call / bear put)
      return [leg(e, c, right, L), leg(e, step(e, c, right === 'call' ? w : -w), right, S)]
    case 'straddle':
      return [leg(e, c, 'call', L), leg(e, c, 'put', L)]
    case 'strangle': {
      const [p, k] = inner()
      return [leg(e, p, 'put', L), leg(e, k, 'call', L)]
    }
    case 'ironCondor': {
      // sell = the usual credit condor: short the inner strikes, long the wings (buy: the reverse, a debit)
      const [p, k] = inner()
      const [lo, hi] = wings(e, p, k, Math.max(1, Math.round(spec.wing ?? w)))
      return [leg(e, lo, 'put', S), leg(e, p, 'put', L), leg(e, k, 'call', L), leg(e, hi, 'call', S)]
    }
    case 'butterfly': {
      const [lo, hi] = wings(e, c, c, w)
      return [leg(e, lo, right, L), leg(e, c, right, S, 2), leg(e, hi, right, L)]
    }
    case 'calendar':
    case 'diagonal': {
      const far = spec.far
      if (!far) throw new Error('Pick the later expiration')
      if (far.date <= e.date) throw new Error('The far expiration must be later')
      // Futures options: each expiration is on its own future; two futures are two markets.
      if (far.underlying !== e.underlying) throw new Error(`${far.date} is on ${far.underlying}, not ${e.underlying}: not the same underlying`)
      // A calendar is one strike in two months: the nearest far strike would make it a diagonal.
      const same = spec.kind === 'calendar'
      const off = same ? 0 : Math.max(1, Math.round(spec.offset ?? 1)) * (right === 'call' ? -1 : 1)
      const fi = same ? exact(far, e.strikes[c].strike) : step(far, strikeIndex(far.strikes, spec.strike), off)
      return [leg(e, c, right, S), leg(far, fi, right, L)]
    }
  }
}

/** What a trader calls it: "Bull put spread", "Short iron condor", "Long call calendar". */
export function strategyName(kind: StrategyKind, side: 'buy' | 'sell', right: 'call' | 'put' = 'call'): string {
  const ls = side === 'buy' ? 'Long' : 'Short'
  switch (kind) {
    case 'single':
      return `${ls} ${right}`
    case 'vertical':
      return `${(right === 'call') === (side === 'buy') ? 'Bull' : 'Bear'} ${right} spread`
    case 'straddle':
    case 'strangle':
      return `${ls} ${kind}`
    case 'ironCondor':
      return `${ls} iron condor`
    default:
      return `${ls} ${right} ${kind}`
  }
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
