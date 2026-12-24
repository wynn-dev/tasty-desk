// Option math for the chain and the risk graph: Black-Scholes, strategy
// builders and P/L curves at expiry and today. Pure; unit tested.
import { settlementTime, strategyRisk, wings, type Bound, type PayoffLeg } from '@tasty-desk/core/options'
import { instrumentTypeOfSymbol, isOption, nameOf, parseOcc, underlyingSymbol } from '@tasty-desk/core/symbols'
import type { ChainExpiration, ChainStrike, Instrument, OptionChain } from '@tasty-desk/core/types'
import type { TicketLeg } from './ticket'

// ------------------------------------------------------------------ Black-Scholes

/** Standard normal CDF (Abramowitz-Stegun 7.1.26 via erf; |error| < 1.5e-7). */
export function normCdf(x: number): number {
  const t = 1 / (1 + 0.3275911 * (Math.abs(x) / Math.SQRT2))
  const y = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-(x * x) / 2)
  return x >= 0 ? (1 + y) / 2 : (1 - y) / 2
}

const normPdf = (x: number) => Math.exp(-(x * x) / 2) / Math.sqrt(2 * Math.PI)

export interface Greeks {
  price: number
  delta: number
  gamma: number
  theta: number // per calendar day
  vega: number // per 1 vol point
}

/** European option value. t in years, sigma annualized (0.25 = 25%), r continuous. */
export function blackScholes(type: 'C' | 'P', s: number, k: number, t: number, sigma: number, r = 0.04): Greeks {
  if (!(k > 0)) return { price: 0, delta: 0, gamma: 0, theta: 0, vega: 0 }
  // worthless stock: a put is sure of its strike, whenever it is paid
  if (!(s > 0)) return { price: type === 'P' ? k * Math.exp(-r * Math.max(0, t)) : 0, delta: type === 'P' ? -1 : 0, gamma: 0, theta: 0, vega: 0 }
  if (t <= 0 || !(sigma > 0)) {
    const intrinsic = type === 'C' ? Math.max(0, s - k) : Math.max(0, k - s)
    const delta = type === 'C' ? (s > k ? 1 : 0) : s < k ? -1 : 0
    return { price: intrinsic, delta, gamma: 0, theta: 0, vega: 0 }
  }
  const sq = sigma * Math.sqrt(t)
  const d1 = (Math.log(s / k) + (r + (sigma * sigma) / 2) * t) / sq
  const d2 = d1 - sq
  const disc = Math.exp(-r * t)
  const pdf = normPdf(d1)
  const gamma = pdf / (s * sq)
  const vega = (s * pdf * Math.sqrt(t)) / 100
  if (type === 'C') {
    const price = s * normCdf(d1) - k * disc * normCdf(d2)
    const theta = (-(s * pdf * sigma) / (2 * Math.sqrt(t)) - r * k * disc * normCdf(d2)) / 365
    return { price, delta: normCdf(d1), gamma, theta, vega }
  }
  const price = k * disc * normCdf(-d2) - s * normCdf(-d1)
  const theta = (-(s * pdf * sigma) / (2 * Math.sqrt(t)) + r * k * disc * normCdf(-d2)) / 365
  return { price, delta: normCdf(d1) - 1, gamma, theta, vega }
}

/** Years until the close in New York on an expiration date (yyyy-mm-dd). */
export function yearsToExpiry(date: string, now = Date.now()): number {
  return Math.max(0, (settlementTime(date) - now) / (365 * 86400_000))
}

// ------------------------------------------------------------------ chain helpers

/** Index of the strike closest to `spot`. */
export function atmIndex(strikes: ChainStrike[], spot: number | undefined): number {
  if (!strikes.length || spot === undefined || !Number.isFinite(spot)) return Math.floor(strikes.length / 2)
  let best = 0
  for (let i = 1; i < strikes.length; i++) if (Math.abs(strikes[i].strike - spot) < Math.abs(strikes[best].strike - spot)) best = i
  return best
}

/** Strikes within `n` of the money on each side. */
export function strikesAround(strikes: ChainStrike[], spot: number | undefined, n: number): ChainStrike[] {
  const i = atmIndex(strikes, spot)
  return strikes.slice(Math.max(0, i - n), i + n + 1)
}

export function optionInstrument(chain: OptionChain, exp: ChainExpiration, s: ChainStrike, type: 'C' | 'P'): Instrument {
  // a futures contract's point value is never assumed
  const multiplier = exp.multiplier ?? (chain.instrumentType === 'Future Option' ? undefined : chain.sharesPerContract)
  return {
    symbol: type === 'C' ? s.call : s.put,
    streamerSymbol: type === 'C' ? s.callStreamer : s.putStreamer,
    instrumentType: chain.instrumentType,
    underlying: chain.underlying,
    multiplier,
    tickSizes: exp.tickSizes ?? chain.tickSizes
  }
}

export type StrategyKind =
  | 'long-call'
  | 'long-put'
  | 'call-vertical'
  | 'put-vertical'
  | 'call-credit'
  | 'put-credit'
  | 'straddle'
  | 'strangle'
  | 'iron-condor'

export const STRATEGIES: { id: StrategyKind; label: string }[] = [
  { id: 'long-call', label: 'Call' },
  { id: 'long-put', label: 'Put' },
  { id: 'call-vertical', label: 'Call debit' },
  { id: 'put-vertical', label: 'Put debit' },
  { id: 'put-credit', label: 'Put credit' },
  { id: 'call-credit', label: 'Call credit' },
  { id: 'straddle', label: 'Straddle' },
  { id: 'strangle', label: 'Strangle' },
  { id: 'iron-condor', label: 'Iron condor' }
]

/**
 * Legs for a strategy around the money. `width` is in strikes (1 = adjacent).
 * Verticals and condors place their short strikes one `width` out of the money,
 * and both wings of a condor are equally wide in points, as the Mac builds it.
 * No legs when the list has no strikes for it: another strike is another trade.
 */
export function buildStrategy(kind: StrategyKind, chain: OptionChain, exp: ChainExpiration, spot: number | undefined, width = 1): TicketLeg[] {
  const ks = exp.strikes
  if (!ks.length) return []
  const a = atmIndex(ks, spot)
  const w = Math.max(1, Math.round(width))
  const legs = strategyStrikes(kind, exp, a, w)
  if (legs.some(([i]) => !ks[i])) return []
  return legs.map(([i, type, side]) => ({ instrument: optionInstrument(chain, exp, ks[i], type), side, ratio: 1 }))
}

type StrikeLeg = [index: number, type: 'C' | 'P', side: 'buy' | 'sell']

/** By their place in the list, which may be beyond its ends. */
function strategyStrikes(kind: StrategyKind, exp: ChainExpiration, a: number, w: number): StrikeLeg[] {
  const leg = (...l: StrikeLeg) => l
  switch (kind) {
    case 'long-call':
      return [leg(a, 'C', 'buy')]
    case 'long-put':
      return [leg(a, 'P', 'buy')]
    case 'call-vertical':
      return [leg(a, 'C', 'buy'), leg(a + w, 'C', 'sell')]
    case 'put-vertical':
      return [leg(a, 'P', 'buy'), leg(a - w, 'P', 'sell')]
    case 'put-credit':
      return [leg(a - w, 'P', 'sell'), leg(a - 2 * w, 'P', 'buy')]
    case 'call-credit':
      return [leg(a + w, 'C', 'sell'), leg(a + 2 * w, 'C', 'buy')]
    case 'straddle':
      return [leg(a, 'C', 'buy'), leg(a, 'P', 'buy')]
    case 'strangle':
      return [leg(a + w, 'C', 'buy'), leg(a - w, 'P', 'buy')]
    case 'iron-condor':
      try {
        const [p, c] = wings(exp, a, a, w)
        const [lo, hi] = wings(exp, p, c, w)
        return [leg(p, 'P', 'sell'), leg(lo, 'P', 'buy'), leg(c, 'C', 'sell'), leg(hi, 'C', 'buy')]
      } catch {
        return [] // no such strikes
      }
  }
}

// ------------------------------------------------------------------ risk graph

/** where a leg has no implied volatility yet */
const DEFAULT_IV = 0.3

export interface RiskLeg {
  side: 'buy' | 'sell'
  /** contracts (or shares) per unit */
  ratio: number
  /** option: strike/type/expiry; stock or future: undefined */
  option?: { type: 'C' | 'P'; strike: number; expiration: string }
  /** option series: SPX and SPXW can expire on one date at different times */
  root?: string
  /** implied vol for "today" (annualized); falls back to DEFAULT_IV */
  iv?: number
}

export interface RiskInput {
  legs: RiskLeg[]
  quantity: number
  /** $ per point per contract (100 for equity options, 1 per share) */
  multiplier: number
  /** net price per unit; positive = paid (debit), negative = received (credit) */
  netPrice: number
  spot: number
  now?: number
  rate?: number
  /** the options are known to be exercisable at any time (`OptionChain.american`) */
  american?: boolean
}

export interface RiskCurve {
  xs: number[]
  expiry: number[]
  today: number[]
  breakevens: number[]
  /** null = unlimited; undefined = not known: it depends on what a later leg is still worth */
  maxProfit?: number | null
  maxLoss?: number | null
}

/** What an option pays by. Undefined for anything else, and for an option whose symbol does not say. */
export function optionTerms(symbol: string): RiskLeg['option'] {
  const p = parseOcc(symbol)
  if (p) return { type: p.type, strike: p.strike, expiration: p.expiration }
  // ./ESH7 ESW 270108P6325
  const [, yy, mm, dd, type, strike] = /^\.\/.*\s(\d\d)(\d\d)(\d\d)([CP])(\d+(?:\.\d+)?)$/.exec(symbol) ?? []
  return strike ? { type: type as 'C' | 'P', strike: Number(strike), expiration: `20${yy}-${mm}-${dd}` } : undefined
}

/** An option's shared name, "SPXW 01/15/27 6025C" or "ESH7 01/08/27 6325P (ESW)", word by word, for a place that sets the words apart. Undefined for every other symbol. */
export function contractWords(symbol: string): { root: string; date: string; strike: string; series?: string } | undefined {
  if (!optionTerms(symbol)) return undefined
  const [root, date, strike, series] = nameOf(symbol, instrumentTypeOfSymbol(symbol)).split(' ')
  return { root, date, strike, series }
}

export interface RiskMarket {
  /** the underlying's streamer symbol */
  streamer: string
  multiplier: number
  /** a future is worth its forward price already */
  rate?: number
  american?: boolean
}

/**
 * What the staged legs are priced against: their own underlying and contract
 * size, not those of the chain on the screen. A reason when one graph cannot
 * show them. `chains`: those loaded, which know the future an option is on.
 */
export function riskMarketOf(legs: TicketLeg[], chains: Iterable<OptionChain>): RiskMarket | string {
  const all = [...chains]
  const markets = legs.map((l): RiskMarket | string => {
    const { symbol, instrumentType, multiplier } = l.instrument
    if (!isOption(instrumentType) || !optionTerms(symbol)) return 'The risk graph shows options only.'
    if (!multiplier) return 'The contract size of these legs is not known.'
    const underlying = underlyingSymbol(symbol)
    if (instrumentType === 'Equity Option') return { streamer: underlying, multiplier, american: all.find((c) => c.underlying === underlying)?.american }
    const streamer = all.flatMap((c) => c.expirations).find((e) => e.strikes.some((s) => s.call === symbol || s.put === symbol))?.underlyingStreamer
    return streamer ? { streamer, multiplier, rate: 0 } : `Open the ${underlying} chain to see the risk of these legs.`
  })
  const [first] = markets
  if (first === undefined) return 'Stage legs from the chain to see the risk graph.'
  const why = markets.find((m) => typeof m === 'string')
  if (why !== undefined) return why
  const same = (m: RiskMarket | string) => typeof m !== 'string' && typeof first !== 'string' && m.streamer === first.streamer && m.multiplier === first.multiplier
  return markets.every(same) ? first : 'These legs are on different underlyings. The risk graph shows one at a time.'
}

export function riskLegsOf(legs: TicketLeg[], iv: (streamer: string) => number | undefined): RiskLeg[] {
  return legs.map((l) => {
    const words = contractWords(l.instrument.symbol)
    return {
      side: l.side,
      ratio: l.ratio,
      root: words?.series ?? words?.root,
      option: optionTerms(l.instrument.symbol),
      iv: iv(l.instrument.streamerSymbol)
    }
  })
}

function legValue(l: RiskLeg, s: number, now: number | 'expiry', r: number): number {
  if (!l.option) return s
  if (now === 'expiry') return l.option.type === 'C' ? Math.max(0, s - l.option.strike) : Math.max(0, l.option.strike - s)
  return blackScholes(l.option.type, s, l.option.strike, yearsToExpiry(l.option.expiration, now), l.iv && l.iv > 0 ? l.iv : DEFAULT_IV, r).price
}

/** P/L of the position at underlying price `s`, at the nearest expiry or today. */
export function pnlAt(input: RiskInput, s: number, when: 'expiry' | 'today'): number {
  const r = input.rate ?? 0.04
  const now = input.now ?? Date.now()
  // "At expiry" means at the first expiration; later legs keep their time value.
  const first = input.legs.reduce<string | undefined>((m, l) => (l.option && (!m || l.option.expiration < m) ? l.option.expiration : m), undefined)
  const atFirst = first ? settlementTime(first) : now
  let value = 0
  for (const l of input.legs) {
    const sign = l.side === 'buy' ? 1 : -1
    const v =
      when === 'today'
        ? legValue(l, s, now, r)
        : l.option && l.option.expiration !== first
          ? legValue(l, s, atFirst, r)
          : legValue(l, s, 'expiry', r)
    value += sign * l.ratio * v
  }
  return (value - input.netPrice) * input.quantity * input.multiplier
}

const evenly = (lo: number, hi: number, n: number) => Array.from({ length: n }, (_, i) => lo + ((hi - lo) * i) / (n - 1))
const strikesOf = (input: RiskInput) => input.legs.flatMap((l) => (l.option ? [l.option.strike] : []))

/** Prices at which the trade neither makes nor loses at the first expiration, wherever they are. */
export function breakevensOf(input: RiskInput): number[] {
  const strikes = strikesOf(input)
  // between strikes the line is straight; a leg that lives on bends it, so look in between too
  const xs = [...evenly(0, 3 * Math.max(input.spot, ...strikes), 361), ...strikes].sort((a, b) => a - b)
  const out: number[] = []
  let a = pnlAt(input, xs[0], 'expiry')
  for (let i = 1; i < xs.length; i++) {
    const b = pnlAt(input, xs[i], 'expiry')
    if ((a < 0 && b >= 0) || (a >= 0 && b < 0)) out.push(xs[i - 1] + ((xs[i] - xs[i - 1]) * -a) / (b - a || 1))
    a = b
  }
  return out
}

/**
 * The prices a risk graph spans: the strikes, the break-evens and how far the
 * price is expected to move by the first expiration, with room at both ends.
 * A week's condor and a year's call each fill the plot.
 */
export function riskRange(input: RiskInput, breakevens = breakevensOf(input)): [lo: number, hi: number] {
  const { spot } = input
  const options = input.legs.filter((l) => l.option)
  const ivs = options.map((l) => (l.iv && l.iv > 0 ? l.iv : DEFAULT_IV))
  const iv = ivs.length ? ivs.reduce((a, b) => a + b, 0) / ivs.length : DEFAULT_IV
  const first = options.map((l) => l.option!.expiration).sort()[0]
  // the last hours of an option still get the move of a day
  const t = Math.max(1 / 365, first ? yearsToExpiry(first, input.now) : 0)
  const move = spot * iv * Math.sqrt(t)
  const at = [...strikesOf(input), ...breakevens, spot - move, spot + move]
  const lo = Math.min(...at)
  const hi = Math.max(...at)
  const pad = (hi - lo) * 0.12
  return [Math.max(0, lo - pad), hi + pad]
}

/** The most the trade can make and lose, as the Mac works them out. */
function limitsOf(input: RiskInput): Pick<RiskCurve, 'maxProfit' | 'maxLoss'> {
  const options = input.legs.flatMap((l) => (l.option ? [{ ...l, option: l.option }] : []))
  const legs = options.map(({ side, ratio, root, option: o }): PayoffLeg => ({ side, ratio, root, strike: o.strike, right: o.type === 'C' ? 'call' : 'put', expiration: o.expiration }))
  // shares or a future with them pay like a call struck at zero
  for (const l of input.legs) if (!l.option) legs.push({ ...legs[0], side: l.side, ratio: l.ratio, strike: 0, right: 'call' })
  const risk = strategyRisk(legs, input.netPrice, input.american)
  const dollars = (b: Bound) => (b.kind === 'amount' ? b.points * input.quantity * input.multiplier : b.kind === 'none' ? 0 : b.kind === 'unlimited' ? null : undefined)
  const loss = dollars(risk.maxLoss)
  return { maxProfit: dollars(risk.maxProfit), maxLoss: loss && -loss }
}

/** Sample both curves over the prices that matter for these legs. */
export function riskCurve(input: RiskInput, samples = 121): RiskCurve {
  const breakevens = breakevensOf(input)
  const [lo, hi] = riskRange(input, breakevens)
  // a strike between two samples would cut the corner of the line
  const xs = [...new Set([...evenly(lo, hi, samples), ...strikesOf(input)])].sort((a, b) => a - b)
  const expiry = xs.map((s) => pnlAt(input, s, 'expiry'))
  const today = xs.map((s) => pnlAt(input, s, 'today'))
  return { xs, expiry, today, breakevens, ...limitsOf(input) }
}
