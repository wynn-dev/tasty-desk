// What the phone's option chain shows and where it opens. Pure; unit tested.
// The columns, expirations and levels themselves come from the shared chain
// model in core, so the desktop and the phone agree.
import {
  CHAIN_COLUMNS,
  chainLevels,
  expirationKey,
  extrinsic,
  isFixedColumn,
  metricsIvFor,
  mid,
  nearestStrikeIndex,
  normalizeChainColumns,
  probItm,
  visibleChainColumns,
  type ChainColumnId,
  type ExpirationView
} from '@tasty-desk/core/options'
import { decimalsIn } from '@tasty-desk/core/orders'
import { gridZoom } from './gridFit'
import { barText } from './textScale'
import type { ChainStrike, MarketMetrics, OptionChain, Quote, TickSize } from '@tasty-desk/core/types'

// ------------------------------------------------------------------ rows

/** Rows each side of the money at most, however wide the expected move is. */
export const MAX_EACH_SIDE = 60

/** Strikes `n` each side of the money, out to the 2σ lines when they are further, and to the strike asked for (`open`) wherever it is. */
export function chainWindow(strikes: ChainStrike[], spot: number | undefined, move: number | undefined, n: number, open?: number): ChainStrike[] {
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
  const at = open === undefined ? -1 : strikes.findIndex((s) => s.strike === open)
  if (at >= 0) {
    // with rows past it, so it can stand in the middle
    lo = Math.min(lo, Math.max(0, at - n))
    hi = Math.max(hi, Math.min(strikes.length - 1, at + n))
  }
  return strikes.slice(lo, hi + 1)
}

/** Where a chain has this contract. */
export function contractIn(chain: OptionChain, symbol: string): { expiry: string; strike: number } | undefined {
  for (const e of chain.expirations) for (const s of e.strikes) if (s.call === symbol || s.put === symbol) return { expiry: expirationKey(e), strike: s.strike }
  return undefined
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
  /** what the table shows: a symbol's expiration */
  key: string | undefined
  /** the price the opening row came from is live, not yesterday's from the cache */
  live: boolean
  /** a finger has scrolled the table, or tapped a row of it */
  touched: boolean
}

/**
 * Go (back) to the opening row? Only for a new opening: another symbol or
 * expiration, or the first live price while nothing has been touched yet. A
 * ticking price, other rows or a bar appearing under the table never do it.
 */
export function opensAgain(was: OpenState, now: Omit<OpenState, 'touched'>): boolean {
  if (was.key !== now.key) return true
  return !was.touched && now.live && !was.live
}

/** What the chain is open at. Each tap on a position counts up `n`, so a second tap on the same one opens it there again. */
export const openingOf = (expiration: string, open: { n: number } | undefined, priced: boolean): string => `${expiration}|${open?.n ?? ''}|${priced ? 'at' : 'wait'}`

/** The room a table has, and the height of its rows, in points. */
export interface Space {
  width: number
  height: number
  rowHeight: number
}

/** A table that turned, folded or got larger text: what was in the middle still is. */
export function sameMiddle(offset: number, was: Space, now: Space, rows: number): number {
  const middle = Math.min(rows, (offset + was.height / 2) / was.rowHeight)
  return Math.max(0, Math.min(middle * now.rowHeight - now.height / 2, rows * now.rowHeight - now.height))
}

/** Where a table stands in another room. One that only got lower or higher (the staged order's bar came or went) moves no row. */
export const resized = (offset: number, was: Space, now: Space, rows: number): number => (was.width !== now.width || was.rowHeight !== now.rowHeight ? sameMiddle(offset, was, now, rows) : offset)

/** The least move that shows the whole row at `keep` (its top edge); none when it is in view, or without one. */
export function keptOffset(offset: number, rowHeight: number, viewport: number, keep?: number): number {
  return keep === undefined ? offset : Math.min(keep, Math.max(offset, keep + rowHeight - viewport))
}

/** Row whose middle is nearest to the middle of the view. */
export function rowAtCentre(offset: number, rowHeight: number, viewport: number, rows: number): number {
  return Math.max(0, Math.min(rows - 1, Math.floor((offset + viewport / 2) / rowHeight)))
}

/** A position's mark in a strike's row: how far its top is over the row's lower edge, and its height. */
export const MARK = { up: 14, height: 12 }

/** Would a tag centred on `y` of the view cover the mark of a row? `marked`: does this row have one? */
export function coversMark(y: number, rowHeight: number, top: number, marked: (row: number) => boolean): boolean {
  const at = y + top
  const half = TAG_ROOM / 2
  for (let r = Math.floor((at - half) / rowHeight); r * rowHeight < at + half; r++) {
    const mark = (r + 1) * rowHeight - MARK.up
    if (mark < at + half && mark + MARK.height > at - half && marked(r)) return true
  }
  return false
}

/** Half the height of the tags on the lines, both together: closer than this they cover each other. */
const TAG_ROOM = 15

/** Which way the price is once its tag no longer stands whole in a view this high: the strikes' heading says it then. */
export const priceAway = (y: number, height: number): 'above' | 'below' | null => (y < TAG_ROOM / 2 ? 'above' : y > height - TAG_ROOM / 2 ? 'below' : null)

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
/** Four figures and up need wider price cells, and so do more than four decimals. */
const priceWidth = (maxPrice: number, decimals: number) => {
  const digits = Math.floor(Math.max(1, maxPrice)).toString().length
  return Math.max(digits > 3 ? 40 + digits * 6 : 0, decimals > 4 ? (decimals + 2) * 7 : 0)
}

/** Height of a strike at the standard text size. */
export const CHAIN_ROW = 36

/** What stands around the strikes, or a volatility view, in points at 100%. */
export const HEAD = { stats: 37, strip: 61, tools: 39, names: 25, readout: 30, key: 24, staged: 46, stagedLow: 36 }
/** the least a volatility view is drawn in: twelve dates under each other, or a smile with its axes */
const VOL_LEAST = 138

export interface ChainHead {
  /** the volatility stats have a line of their own */
  stats: boolean
  /** the expirations have a strip of their own; without it one button in the tools stands for them */
  strip: boolean
  /** height of the staged order's bar: room is kept for it, so its coming changes nothing over the strikes */
  staged: number
}

/**
 * What shows over the strikes in a panel this high. The parts of the header
 * give way, first the stats, then the strip of expirations, never the data:
 * four strikes under the stats, three under the strip, whatever is staged. The
 * strikes and the volatility views go by one rule, so changing between them
 * moves no button.
 */
export function chainHead(height: number, text: number): ChainHead {
  const k = barText(text)
  const { stats, strip, tools, names, readout, key, staged, stagedLow } = HEAD
  const holds = (above: number, strikes: number) => height >= k * (above + tools + names + staged) + strikes * CHAIN_ROW * text && height >= k * (above + tools + readout + key + staged + VOL_LEAST)
  const low = !holds(strip, 3)
  return { stats: holds(stats + strip, 4), strip: !low, staged: Math.round((low ? stagedLow : staged) * k) }
}

/** least room for the figures of a volatility view in the tools, at the standard text size */
const FACTS_W = 170
/** with less than this not even a cell's delta and IV fit */
const FACTS_LEAST = 110

/**
 * What the tools of a low panel hold beside the expiration's button, in `room`
 * points: every view's name and the figures of the selected point; else one
 * button for the views (`oneView`) and the figures; else the button alone, with
 * the figures in a line of their own (`line`), as a high panel has them.
 */
export function volTools(room: number, viewsW: number, oneViewW: number, bar: number): { oneView: boolean; line: boolean } {
  const oneView = room - viewsW < FACTS_W * bar
  return { oneView, line: oneView && room - oneViewW - 20 < FACTS_LEAST * bar }
}

/** The largest text at which two strikes, one each side of the money, show in a panel with everything folded; never under the bars' own. */
export function chainText(height: number, text: number): number {
  const k = barText(text)
  if (chainHead(height, text).strip) return text
  return Math.max(k, Math.min(text, (height - k * (HEAD.tools + HEAD.names + HEAD.stagedLow)) / (2 * CHAIN_ROW)))
}

/**
 * The chosen columns, the one chosen last at the end: in a narrow chain it is
 * the first to show. A list with bid and ask in it is the default, or saved by
 * a build that kept no order: those go by the desktop's ranks.
 */
export function chosenColumns(saved: unknown): ChainColumnId[] {
  const known = CHAIN_COLUMNS.filter((c) => !isFixedColumn(c.id))
  const ids = Array.isArray(saved) ? (saved as unknown[]) : []
  if (!Array.isArray(saved) || ids.some((id) => id === 'bid' || id === 'ask')) {
    const on = normalizeChainColumns(saved)
    return known.filter((c) => on.includes(c.id)).sort((a, b) => a.rank - b.rank).map((c) => c.id)
  }
  return [...new Set(ids)].filter((id): id is ChainColumnId => known.some((c) => c.id === id))
}

/** A tap in the picker: off, or on as the one chosen last. */
export const toggleColumn = (chosen: readonly ChainColumnId[], id: ChainColumnId): ChainColumnId[] => (chosen.includes(id) ? chosen.filter((x) => x !== id) : [...chosen, id])

/** The chosen columns that fit a chain `points` wide at this text size, those chosen last first, stretched to fill it. */
export function fitColumns(chosen: readonly ChainColumnId[], points: number, maxPrice = 0, text = 1, markWidth = 0, decimals = 2): ChainColumnsFit {
  // bid and ask always show, so they bound how far the chain can grow
  const least = visibleChainColumns([], 0, priceWidth(maxPrice, decimals)).reduce((s, c) => s + c.width, 0) * TIGHT
  const zoom = gridZoom(text, points, Math.max(58, markWidth) + 2 * least, CHAIN_ROW)
  const width = points / zoom
  const strikeWidth = Math.max(markWidth, width >= 600 ? 76 : width >= 440 ? 64 : 58)
  const room = Math.max(0, (width - strikeWidth) / 2)
  const every = (ids: readonly ChainColumnId[]) => visibleChainColumns(ids, Infinity, priceWidth(maxPrice, decimals))
  let cols = every([])
  for (let n = 1; n <= chosen.length; n++) {
    const more = every(chosen.slice(-n))
    if (more.reduce((s, c) => s + c.width, 0) * TIGHT > room) break
    cols = more
  }
  const total = cols.reduce((s, c) => s + c.width, 0)
  const k = total ? room / total : 1
  return { zoom, strikeWidth, side: cols.map((c) => ({ id: c.id, label: c.label, width: c.width * k })) }
}

// ------------------------------------------------------------------ cell text

/** Decimals of the option prices: two, up to four when the tick needs them (futures options), and all of a tick too small for four (/6J). */
export const optionDecimals = (ticks: readonly TickSize[] = []): number => Math.max(2, ...ticks.map((t) => (t.value < 0.0001 ? decimalsIn(t.value) : Math.min(4, decimalsIn(t.value)))))

export function optionPx(v: number | undefined, ticks?: readonly TickSize[]): string {
  return v === undefined || !Number.isFinite(v) ? '—' : v.toFixed(optionDecimals(ticks))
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

/** Under an expiration's date: its days, IV and root, and the expected move. `slim`: the days and the root, on the date's own line. */
export function expirationLines(v: ExpirationView, slim = false): [line: string, move: string] {
  const iv = v.iv !== undefined && !slim ? `${(v.iv * 100).toFixed(1)}%` : undefined
  return [[`${v.dte}d`, iv, v.root].filter(Boolean).join(' · '), v.move !== undefined && v.movePct !== undefined ? `${moveText(v.move)} · ${(v.movePct * 100).toFixed(1)}%` : ' ']
}
