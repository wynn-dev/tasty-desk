// What the phone's option chain shows and where it opens. Pure; unit tested.
// The columns, expirations and levels themselves come from the shared chain
// model in core, so the desktop and the phone agree.
import {
  chainLevels,
  expirationKey,
  extrinsic,
  metricsIvFor,
  mid,
  nearestStrikeIndex,
  probItm,
  visibleChainColumns,
  type ChainColumnId
} from '@tasty-desk/core/options'
import { gridZoom } from './gridFit'
import { barText } from './textScale'
import type { ChainStrike, MarketMetrics, OptionChain, Quote, TickSize } from '@tasty-desk/core/types'

// ------------------------------------------------------------------ rows

/** Rows each side of the money at most, however wide the expected move is. */
export const MAX_EACH_SIDE = 60

/** Strikes `n` each side of the money, and out to the 2σ lines when they are further. */
export function chainWindow(strikes: ChainStrike[], spot: number | undefined, move: number | undefined, n: number): ChainStrike[] {
  if (!strikes.length) return []
  const i = spot === undefined ? strikes.length >> 1 : nearestStrikeIndex(strikes, spot)
  let lo = i - n
  let hi = i + n
  for (const s of chainLevels(strikes, spot, move)?.sigmas ?? []) {
    // one more row past the line, so it never sits on the edge
    lo = Math.min(lo, s.at - 2)
    hi = Math.max(hi, s.at + 1)
  }
  lo = Math.max(0, lo, i - Math.max(n, MAX_EACH_SIDE))
  hi = Math.min(strikes.length - 1, hi, i + Math.max(n, MAX_EACH_SIDE))
  return strikes.slice(lo, hi + 1)
}

/** The rows no longer centre on the price: more than half of the rows on one side are used up. */
export function windowIsOff(rows: readonly ChainStrike[], spot: number | undefined): boolean {
  if (spot === undefined || rows.length < 8) return false
  const at = nearestStrikeIndex(rows, spot)
  return at < rows.length / 4 || at > (rows.length * 3) / 4
}

/** Scroll offset that puts the line above `row` in the middle, kept inside the content. */
export function centredOffset(row: number, rowHeight: number, viewport: number, rows: number): number {
  return Math.max(0, Math.min(row * rowHeight - viewport / 2, rows * rowHeight - viewport))
}

export interface OpenState {
  key: string | undefined
  viewport: number
  /** which rows are shown */
  ids: string
  /** the price the opening row came from is live, not yesterday's from the cache */
  live: boolean
  dragged: boolean
}

/** Go (back) to the opening row? A ticking price alone never does; nor does anything but a new key once a finger moved the table. */
export function opensAgain(was: OpenState, now: Omit<OpenState, 'dragged'>): boolean {
  if (was.key !== now.key) return true
  if (was.dragged) return false
  return was.viewport !== now.viewport || was.ids !== now.ids || (now.live && !was.live)
}

/** Row whose middle is nearest to the middle of the view. */
export function rowAtCentre(offset: number, rowHeight: number, viewport: number, rows: number): number {
  return Math.max(0, Math.min(rows - 1, Math.floor((offset + viewport / 2) / rowHeight)))
}

/** Half the height of the tags on the lines, both together: closer than this they cover each other. */
const TAG_ROOM = 15

/** Does a line's tag need another place than the strike column, where the price's own tag is? */
export const tagsMeet = (lineY: number, priceY: number): boolean => Math.abs(lineY - priceY) < TAG_ROOM

// ------------------------------------------------------------------ columns

export interface SideColumn {
  id: ChainColumnId
  label: string
  width: number
}

export interface ChainColumnsFit {
  /** how much larger than these widths the chain is on screen */
  zoom: number
  /** call side, outermost first; puts mirror it */
  side: SideColumn[]
  strikeWidth: number
}

/** Core widths are for 12 px type with desktop padding; the phone's cells are tighter. */
const TIGHT = 0.88
/** Four figures and up need wider price cells. */
const priceWidth = (maxPrice: number) => {
  const digits = Math.floor(Math.max(1, maxPrice)).toString().length
  return digits > 3 ? 40 + digits * 6 : 0
}

/** Height of a strike at the standard text size. */
export const CHAIN_ROW = 36
/** what stands over the strikes at 100%: the volatility stats, the expirations, the tools and the column names */
const CHAIN_HEAD = 192

/** The stats over the chain go first in a low panel: they stay where at least four strikes do. */
export const chainStatsFit = (height: number, text: number): boolean => height - CHAIN_HEAD * barText(text) >= 4 * CHAIN_ROW * text

/** The chosen columns that fit a chain `points` wide at this text size, stretched to fill it. */
export function fitColumns(chosen: readonly ChainColumnId[], points: number, maxPrice = 0, text = 1): ChainColumnsFit {
  // bid and ask always show, so they bound how far the chain can grow
  const least = visibleChainColumns([], 0, priceWidth(maxPrice)).reduce((s, c) => s + c.width, 0) * TIGHT
  const zoom = gridZoom(text, points, 58 + 2 * least, CHAIN_ROW)
  const width = points / zoom
  const strikeWidth = width >= 600 ? 76 : width >= 440 ? 64 : 58
  const room = Math.max(0, (width - strikeWidth) / 2)
  const cols = visibleChainColumns(chosen, room / TIGHT, priceWidth(maxPrice))
  const total = cols.reduce((s, c) => s + c.width, 0)
  const k = total ? room / total : 1
  return { zoom, strikeWidth, side: cols.map((c) => ({ id: c.id, label: c.label, width: c.width * k })) }
}

// ------------------------------------------------------------------ cell text

/** Option prices to the tick: two decimals, more only when the tick needs them (futures options). */
export function optionPx(v: number | undefined, ticks?: readonly TickSize[]): string {
  if (v === undefined || !Number.isFinite(v)) return '—'
  let d = 2
  for (const t of ticks ?? []) d = Math.max(d, (String(t.value).split('.')[1] ?? '').length)
  return v.toFixed(Math.min(4, d))
}

const small = (v: number | undefined, d: number) => (v === undefined || !Number.isFinite(v) ? '—' : v.toFixed(d).replace(/^-/, '−'))

/** 950, 12.3K, 4.6M: never wider than five characters. */
export function count(v: number | undefined): string {
  if (v === undefined || !Number.isFinite(v)) return '—'
  if (v >= 1e6) return `${(v / 1e6).toFixed(1)}M`
  if (v >= 1e5) return `${Math.round(v / 1e3)}K`
  if (v >= 1e4) return `${(v / 1e3).toFixed(1)}K`
  return String(Math.round(v))
}

export interface CellContext {
  strike: number
  call: boolean
  spot?: number
  /** years to settlement */
  t?: number
  ticks?: readonly TickSize[]
}

export function cellText(id: ChainColumnId, q: Quote | undefined, c: CellContext): string {
  switch (id) {
    case 'bid':
      return optionPx(q?.bid, c.ticks)
    case 'ask':
      return optionPx(q?.ask, c.ticks)
    case 'mid':
      return optionPx(mid(q?.bid, q?.ask), c.ticks)
    case 'spread':
      return q?.bid !== undefined && q.ask !== undefined ? optionPx(q.ask - q.bid, c.ticks) : '—'
    case 'extrinsic':
      return optionPx(extrinsic(mid(q?.bid, q?.ask), c.strike, c.spot, c.call), c.ticks)
    case 'iv':
      return q?.iv === undefined ? '—' : small(q.iv * 100, 1)
    case 'itm': {
      const p = probItm(q?.delta, q?.iv, c.t, c.call)
      return p === undefined ? '—' : small(p * 100, 0)
    }
    case 'delta':
      return small(q?.delta, 2)
    case 'gamma':
      return small(q?.gamma, 3)
    case 'theta':
      return small(q?.theta, 2)
    case 'vega':
      return small(q?.vega, 2)
    case 'rho':
      return small(q?.rho, 2)
    case 'volume':
      return count(q?.volume)
    case 'oi':
      return count(q?.openInterest)
  }
}

// ------------------------------------------------------------------ header

export interface HeaderStat {
  id: string
  label: string
  value: string
  /** second, quieter part of the value */
  note?: string
  /** drawn quiet: nothing to act on (past, missing, none) */
  dim?: boolean
}

const pct0 = (v: number | undefined) => (v === undefined ? 'n/a' : `${(v * 100).toFixed(0)}%`)

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
/** 2027-01-28 -> Jan 28 */
export function dayMonth(date: string): string {
  const [, m, d] = date.slice(0, 10).split('-').map(Number)
  return `${MONTHS[m - 1] ?? ''} ${d}`
}

const reportTime = (t: string | undefined) => (/^(amc|after)/i.test(t ?? '') ? 'after close' : /^(bmo|before)/i.test(t ?? '') ? 'before open' : undefined)

/** The header's figures in the desktop's order. `today` is the US Eastern date. */
export function headerStats(m: MarketMetrics | undefined, today: string): HeaderStat[] {
  if (!m) return HEADER_LABELS.map(([id, label]) => ({ id, label, value: '…', dim: true }))
  const has = (id: string, label: string, value: string, note?: string): HeaderStat => ({ id, label, value, note, dim: value === 'n/a' || value === 'None' })
  const e = m.earnings?.date?.slice(0, 10)
  const x = m.dividendExDate?.slice(0, 10)
  const diff = m.ivHv30Diff ?? (m.iv30 !== undefined && m.hv30 !== undefined ? m.iv30 - m.hv30 : undefined)
  const past = x !== undefined && x < today
  return [
    has('ivr', 'IV rank', pct0(m.ivRank)),
    has('ivp', 'IV pctl', pct0(m.ivPercentile)),
    has('hv30', 'HV 30', m.hv30 === undefined ? 'n/a' : `${(m.hv30 * 100).toFixed(1)}%`),
    has('ivhv', 'IV − HV', diff === undefined ? 'n/a' : `${diff > 0 ? '+' : diff < 0 ? '−' : ''}${Math.abs(diff * 100).toFixed(1)}`),
    has('earn', 'Earnings', e && e >= today ? dayMonth(e) : 'None', e && e >= today ? (m.earnings?.estimated ? 'est.' : reportTime(m.earnings?.timeOfDay)) : undefined),
    { ...has('exdiv', 'Ex-div', x ? dayMonth(x) : 'None', past ? 'last' : undefined), ...(past ? { dim: true } : null) },
    has('liq', 'Liquidity', m.liquidityRating === undefined ? 'n/a' : `${m.liquidityRating} / 5`)
  ]
}

const HEADER_LABELS: [string, string][] = [
  ['ivr', 'IV rank'],
  ['ivp', 'IV pctl'],
  ['hv30', 'HV 30'],
  ['ivhv', 'IV − HV'],
  ['earn', 'Earnings'],
  ['exdiv', 'Ex-div'],
  ['liq', 'Liquidity']
]

/** Volume and open interest of puts and calls, summed over an expiration. */
export interface Activity {
  putVolume: number
  callVolume: number
  putOi: number
  callOi: number
  /** strikes that reported either */
  counted: number
}

export function sumActivity(strikes: readonly ChainStrike[], quote: (streamer: string) => Quote | undefined): Activity {
  const a: Activity = { putVolume: 0, callVolume: 0, putOi: 0, callOi: 0, counted: 0 }
  for (const s of strikes) {
    const c = quote(s.callStreamer)
    const p = quote(s.putStreamer)
    if (c?.volume === undefined && c?.openInterest === undefined && p?.volume === undefined && p?.openInterest === undefined) continue
    a.counted++
    a.callVolume += c?.volume ?? 0
    a.callOi += c?.openInterest ?? 0
    a.putVolume += p?.volume ?? 0
    a.putOi += p?.openInterest ?? 0
  }
  return a
}

// ------------------------------------------------------------------ expirations

export interface StripSamples {
  /** price of each expiration's own underlying, by `expirationKey` */
  spots: Record<string, number>
  /** at-the-money IV of the expirations the metrics do not cover (futures), by `expirationKey` */
  ivs: Record<string, number>
  /** streamer symbols all of this is read from */
  symbols: string[]
}

/** What the strip needs from quotes. Like the desktop, a missing IV is read off the at-the-money call. */
export function sampleStrip(
  chain: OptionChain,
  metrics: MarketMetrics | undefined,
  spotOf: (e: OptionChain['expirations'][number]) => number | undefined,
  quote: (streamer: string) => Quote | undefined
): StripSamples {
  const out: StripSamples = { spots: {}, ivs: {}, symbols: [] }
  const symbols = new Set<string>()
  for (const e of chain.expirations) {
    if (e.underlyingStreamer) symbols.add(e.underlyingStreamer)
    const key = expirationKey(e)
    const spot = spotOf(e) ?? e.spot
    if (spot === undefined) continue
    out.spots[key] = spot
    if (!e.strikes.length || (metricsIvFor(metrics ?? chain.metrics, e.date, e.settlement) ?? e.iv) !== undefined) continue
    const call = e.strikes[nearestStrikeIndex(e.strikes, spot)].callStreamer
    symbols.add(call)
    const iv = quote(call)?.iv
    if (iv !== undefined && iv > 0) out.ivs[key] = iv
  }
  out.symbols = [...symbols].sort()
  return out
}

/** ±5.21, ±31.4, ±212: an expected move in points, three figures or so. */
export function moveText(v: number): string {
  return `±${v.toFixed(v >= 100 ? 0 : v >= 20 ? 1 : v >= 0.1 ? 2 : 4)}`
}

/** 2026-12-24 -> 12/24; with the year when it is not this one (01/15 '27). */
export function expiryDate(date: string, today: string): string {
  const d = `${date.slice(5, 7)}/${date.slice(8, 10)}`
  return date.slice(0, 4) === today.slice(0, 4) ? d : `${d} \u2019${date.slice(2, 4)}`
}
