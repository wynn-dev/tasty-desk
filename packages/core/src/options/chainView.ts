// What an option chain shows, worked out apart from how it is drawn: the
// columns and which of them fit, the expiration strip, the at-the-money and
// expected-move levels, and the owner's marks on strikes. Pure (no DOM, no
// Electron), shared by the desktop and iPhone chains.

import { isDone, isUnconfirmed, orderStatusText, wholeOrder } from '../orderStatus'
import { leftOf } from '../orderWords'
import type { ChainExpiration, ExpirationKind, MarketMetrics, OptionChain, Order, Position } from '../types'
import { daysBetween, easternDateOf, eventBeforeExpiry, expirationKind, metricsIvFor, nearestStrikeIndex, yearsToExpiry } from './expirations'
import { expectedMove } from './math'

// ---- columns ----------------------------------------------------------------

export type ChainColumnId = 'oi' | 'volume' | 'rho' | 'vega' | 'theta' | 'gamma' | 'itm' | 'extrinsic' | 'iv' | 'delta' | 'spread' | 'mid' | 'bid' | 'ask'

export interface ChainColumn {
  id: ChainColumnId
  /** header over the column */
  label: string
  /** full name in the column picker */
  name: string
  /** least width (px at 12 px type) that never clips a value */
  width: number
  /** higher ranks stay longest when the panel gets narrow */
  rank: number
  group: 'market' | 'greeks' | 'activity'
}

/** Every column, outermost first: calls read left to right, puts mirror them around the strike. */
export const CHAIN_COLUMNS: readonly ChainColumn[] = [
  { id: 'oi', label: 'OI', name: 'Open interest', width: 52, rank: 8, group: 'activity' },
  { id: 'volume', label: 'VOL', name: 'Volume', width: 52, rank: 7, group: 'activity' },
  { id: 'rho', label: 'RHO', name: 'Rho', width: 46, rank: 1, group: 'greeks' },
  { id: 'vega', label: 'VEGA', name: 'Vega', width: 46, rank: 2, group: 'greeks' },
  { id: 'theta', label: 'THETA', name: 'Theta', width: 50, rank: 5, group: 'greeks' },
  { id: 'gamma', label: 'GAMMA', name: 'Gamma', width: 54, rank: 4, group: 'greeks' },
  { id: 'itm', label: 'ITM%', name: 'Probability in the money', width: 46, rank: 6, group: 'market' },
  { id: 'extrinsic', label: 'EXT', name: 'Extrinsic value', width: 50, rank: 3, group: 'market' },
  { id: 'iv', label: 'IV%', name: 'Implied volatility', width: 46, rank: 9, group: 'market' },
  { id: 'delta', label: 'DELTA', name: 'Delta', width: 46, rank: 10, group: 'greeks' },
  { id: 'spread', label: 'SPRD', name: 'Bid/ask spread', width: 46, rank: 3.5, group: 'market' },
  { id: 'mid', label: 'MID', name: 'Mid price', width: 52, rank: 2.5, group: 'market' },
  { id: 'bid', label: 'BID', name: 'Bid', width: 52, rank: Infinity, group: 'market' },
  { id: 'ask', label: 'ASK', name: 'Ask', width: 52, rank: Infinity, group: 'market' }
]

export const DEFAULT_CHAIN_COLUMNS: readonly ChainColumnId[] = ['oi', 'volume', 'theta', 'itm', 'iv', 'delta', 'bid', 'ask']

/** Bid and ask are how a chain is traded: they are never hidden. */
export const isFixedColumn = (id: ChainColumnId) => id === 'bid' || id === 'ask'

/** A stored choice in display order. Unknown ids are dropped; anything that is not a list is the default. */
export function normalizeChainColumns(v: unknown): ChainColumnId[] {
  const want = new Set<unknown>(Array.isArray(v) ? v : DEFAULT_CHAIN_COLUMNS)
  return CHAIN_COLUMNS.filter((c) => isFixedColumn(c.id) || want.has(c.id)).map((c) => c.id)
}

/** The chosen columns that fit in one side of the chain; the lowest ranks go first. `priceWidth` widens the price columns, `widths` any column by its id. */
export function visibleChainColumns(chosen: readonly ChainColumnId[], sideWidth: number, priceWidth = 0, widths?: ReadonlyMap<string, number>): ChainColumn[] {
  const cols = CHAIN_COLUMNS.filter((c) => isFixedColumn(c.id) || chosen.includes(c.id)).map((c) => ({
    ...c,
    width: Math.max(c.width, c.id === 'bid' || c.id === 'ask' || c.id === 'mid' ? priceWidth : 0, widths?.get(c.id) ?? 0)
  }))
  let total = cols.reduce((s, c) => s + c.width, 0)
  while (total > sideWidth) {
    let low = 0
    for (let i = 1; i < cols.length; i++) if (cols[i].rank < cols[low].rank) low = i
    if (cols[low].rank === Infinity) break
    total -= cols[low].width
    cols.splice(low, 1)
  }
  return cols
}

// ---- expirations ------------------------------------------------------------

/** An expiration's identity within its chain (SPX and SPXW can share a date). */
export const expirationKey = (e: Pick<ChainExpiration, 'date' | 'root'>) => `${e.date}|${e.root ?? ''}`

export interface ExpirationView {
  key: string
  date: string
  /** calendar days left, in US Eastern dates */
  dte: number
  kind: ExpirationKind
  settlement?: 'AM' | 'PM'
  /** option root, only when it tells expirations apart (SPXW beside SPX) */
  root?: string
  /** years to settlement */
  t: number
  iv?: number
  /** 1σ move to this expiration, in points and as a fraction of spot */
  move?: number
  movePct?: number
  /** set on the first expiration that spans the event */
  earnings?: { date: string; timeOfDay?: string; estimated?: boolean }
  dividend?: { date: string }
}

export interface ExpirationInputs {
  /** newer than `chain.metrics` when given */
  metrics?: MarketMetrics
  /** underlying price for an expiration (each futures expiration has its own future) */
  spot?: (e: ChainExpiration) => number | undefined
  /** IV for expirations the metrics do not cover (futures: from the at-the-money options) */
  iv?: (e: ChainExpiration) => number | undefined
  now?: number
}

/** Reported after the close: options expiring that day no longer trade on it. */
const afterClose = (timeOfDay: string | undefined) => /^(amc|after)/i.test(timeOfDay ?? '')

/** What the expiration strip shows, with days, IV, moves and events as of `now`. */
export function expirationViews(chain: OptionChain, o: ExpirationInputs = {}): ExpirationView[] {
  const now = o.now ?? Date.now()
  const today = easternDateOf(now)
  const m = o.metrics ?? chain.metrics
  const roots = new Set(chain.expirations.map((e) => e.root).filter(Boolean))
  const report = m?.earnings?.date?.slice(0, 10)
  const exDate = m?.dividendExDate?.slice(0, 10)
  let earningsOn: string | undefined
  let dividendOn: string | undefined
  return [...chain.expirations]
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
    .map((e) => {
      const t = yearsToExpiry(e.date, e.settlement, now)
      const iv = metricsIvFor(m, e.date, e.settlement) ?? o.iv?.(e) ?? e.iv
      const spot = o.spot?.(e) ?? e.spot
      const move = iv !== undefined && spot !== undefined && spot > 0 ? expectedMove(spot, iv, t) : undefined
      const v: ExpirationView = { key: expirationKey(e), date: e.date, dte: daysBetween(today, e.date), kind: e.kind ?? expirationKind(e.type), t }
      const s = e.settlement?.toUpperCase()
      if (s === 'AM' || s === 'PM') v.settlement = s
      if (e.root && (roots.size > 1 || e.root !== chain.underlying)) v.root = e.root
      if (iv !== undefined) v.iv = iv
      if (move !== undefined) {
        v.move = move
        v.movePct = move / spot!
      }
      const spansReport = eventBeforeExpiry(report, e.date, today) && !(e.date === report && afterClose(m?.earnings?.timeOfDay))
      if (spansReport && (earningsOn ??= e.date) === e.date) v.earnings = { ...m!.earnings, date: report! }
      if (eventBeforeExpiry(exDate, e.date, today) && (dividendOn ??= e.date) === e.date) v.dividend = { date: exDate! }
      return v
    })
}

// ---- levels on the strikes ---------------------------------------------------

export interface ChainLevels {
  /** nearest strike to spot */
  atm: number
  /** first strike at or above spot: the at-the-money line runs above this row */
  spot: number
  /** expected-move lines run above row `at`; only those inside the strike list */
  sigmas: { sigma: -2 | -1 | 1 | 2; price: number; at: number }[]
}

const firstAtOrAbove = (strikes: readonly { strike: number }[], price: number) => {
  let lo = 0
  let hi = strikes.length
  while (lo < hi) {
    const m = (lo + hi) >> 1
    if (strikes[m].strike < price) lo = m + 1
    else hi = m
  }
  return lo
}

/** Where spot and the ±1σ / ±2σ moves fall between ascending strikes. */
export function chainLevels(strikes: readonly { strike: number }[], spot: number | undefined, move?: number): ChainLevels | undefined {
  if (!strikes.length || spot === undefined || !(spot > 0)) return undefined
  const sigmas: ChainLevels['sigmas'] = []
  if (move !== undefined && move > 0)
    for (const sigma of [-2, -1, 1, 2] as const) {
      const price = spot + sigma * move
      const at = firstAtOrAbove(strikes, price)
      if (at > 0 && at < strikes.length) sigmas.push({ sigma, price, at })
    }
  return { atm: nearestStrikeIndex(strikes, spot), spot: firstAtOrAbove(strikes, spot), sigmas }
}

/**
 * What to write on each expected-move line. Moves often fall between the same
 * two strikes (an expiring chain, wide strikes): each is still named, `±1σ` for
 * both sides of a move, and 2σ as `other` beside 1σ. `price` only for a single one.
 */
export function sigmaLabels(sigmas: ChainLevels['sigmas']): { at: number; name: string; other?: string; price?: number }[] {
  return [...new Set(sigmas.map((s) => s.at))].map((at) => {
    const here = sigmas.filter((s) => s.at === at)
    const [name, other] = [1, 2].flatMap((size) => {
      const same = here.filter((s) => Math.abs(s.sigma) === size)
      return same.length ? [`${same.length > 1 ? '±' : same[0].sigma > 0 ? '+' : '−'}${size}σ`] : []
    })
    return { at, name, other, price: here.length === 1 ? here[0].price : undefined }
  })
}

// ---- positions, orders and strategy legs on strikes ----------------------------

export interface ChainOrderMark {
  id: string
  side: 'buy' | 'sell'
  quantity: number
  price?: number
  effect?: string
  type: string
  tif: string
  status: string
  unconfirmed: boolean
  /** legs in the whole order (more than 1: a spread, so `price` is for all of it) */
  legs: number
}

export interface ChainMark {
  /** signed contracts held */
  quantity: number
  averageOpenPrice?: number
  /** not current: an order filled in it, and it is being read again */
  stale?: boolean
  orders: ChainOrderMark[]
}

/** The owner's positions and working orders by option symbol. */
export function chainMarks(positions: readonly Position[], orders: readonly Order[]): Map<string, ChainMark> {
  const out = new Map<string, ChainMark>()
  const at = (symbol: string) => {
    let m = out.get(symbol)
    if (!m) out.set(symbol, (m = { quantity: 0, orders: [] }))
    return m
  }
  const isOption = (t: string) => t === 'Equity Option' || t === 'Future Option'
  for (const p of positions) {
    if (!p.quantity || !isOption(p.instrumentType)) continue
    const m = at(p.symbol)
    const q = m.quantity + p.quantity
    // The same contract held twice (two lots): average what is on the same side.
    if (!m.quantity) m.averageOpenPrice = p.averageOpenPrice
    else if (m.quantity * p.quantity > 0) {
      m.averageOpenPrice = m.averageOpenPrice === undefined || p.averageOpenPrice === undefined
        ? undefined
        : (m.averageOpenPrice * m.quantity + p.averageOpenPrice * p.quantity) / q
    }
    m.quantity = q
    m.stale ||= p.stale
  }
  for (const o of orders) {
    if (isDone(o)) continue
    const { legs } = wholeOrder(o)
    for (const l of legs) {
      const quantity = leftOf(o, l)
      if (!l.symbol || !l.action || !isOption(l.instrumentType) || !(quantity > 0)) continue
      at(l.symbol).orders.push({
        id: o.id,
        side: l.action.startsWith('Buy') ? 'buy' : 'sell',
        quantity,
        price: o.price,
        effect: o.priceEffect,
        type: o.orderType ?? 'Type unknown',
        tif: o.timeInForce ?? 'TIF unknown',
        status: orderStatusText(o),
        unconfirmed: isUnconfirmed(o),
        legs: legs.length
      })
    }
  }
  return out
}

/** A leg being built (strategy builder), shown on its strike. */
export interface LegMark {
  /** `expirationKey` of the leg's expiration */
  expKey: string
  strike: number
  right: 'call' | 'put'
  side: 'buy' | 'sell'
  ratio: number
}

/** Signed ratios on one expiration, keyed `C185` / `P180`; legs that cancel out are dropped. */
export function legMarksOn(legs: readonly LegMark[], expKey: string | undefined): Map<string, number> {
  const out = new Map<string, number>()
  for (const l of legs) {
    if (l.expKey !== expKey || !(l.ratio > 0)) continue
    const k = (l.right === 'call' ? 'C' : 'P') + l.strike
    const n = (out.get(k) ?? 0) + (l.side === 'buy' ? l.ratio : -l.ratio)
    if (n) out.set(k, n)
    else out.delete(k)
  }
  return out
}
