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
import { ems, gridZoom } from './gridFit'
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

/** Half the height of the tags on the lines, both together: closer than this they cover each other. */
const TAG_ROOM = 15

/** Which way the price is once its tag no longer stands whole in a view this high: the strikes' heading says it then. */
export const priceAway = (y: number, height: number): 'above' | 'below' | null => (y < TAG_ROOM / 2 ? 'above' : y > height - TAG_ROOM / 2 ? 'below' : null)

// ------------------------------------------------------------------ columns

export interface SideColumn {
  id: ChainColumnId
  label: string
  width: number
}

export interface ChainColumnsFit {
  /** how much larger than these widths the chain is on screen */
  zoom: number
  /** call side, outermost first */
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
export const CHAIN_ROW = 37

/** The largest text at which two strikes, one each side of the money, show in rows this high all together; never under the standard size. */
export const chainText = (height: number, text: number): number => Math.max(1, Math.min(text, height / (2 * CHAIN_ROW)))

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

/** Over a column of figures. Bid and ask are named by their side: "Calls", "Puts". */
export const COLUMN_HEADS: Record<Exclude<ChainColumnId, 'bid' | 'ask'>, string> = {
  oi: 'Interest',
  volume: 'Volume',
  rho: 'Rho',
  vega: 'Vega',
  theta: 'Theta',
  gamma: 'Gamma',
  itm: 'ITM',
  extrinsic: 'Extrinsic',
  iv: 'IV',
  delta: 'Delta',
  spread: 'Spread',
  mid: 'Mid'
}

/** Points of a heading's type, and the room after it, at the standard size. */
export const HEAD = { size: 12, pad: 6 }
/** No column is narrower than what stands over it. */
const HEAD_WIDTHS: ReadonlyMap<string, number> = new Map(Object.entries(COLUMN_HEADS).map(([id, head]) => [id, (ems(head) * HEAD.size + HEAD.pad) / TIGHT]))

/** The chosen columns that fit a chain `points` wide at this text size, those chosen last first, stretched to fill it. */
export function fitColumns(chosen: readonly ChainColumnId[], points: number, maxPrice = 0, text = 1, markWidth = 0, decimals = 2): ChainColumnsFit {
  // bid and ask always show, so they bound how far the chain can grow
  const least = visibleChainColumns([], 0, priceWidth(maxPrice, decimals)).reduce((s, c) => s + c.width, 0) * TIGHT
  const zoom = gridZoom(text, points, Math.max(58, markWidth) + 2 * least, CHAIN_ROW)
  const width = points / zoom
  const strikeWidth = Math.max(markWidth, width >= 600 ? 76 : width >= 440 ? 64 : 58)
  const room = Math.max(0, (width - strikeWidth) / 2)
  const every = (ids: readonly ChainColumnId[]) => visibleChainColumns(ids, Infinity, priceWidth(maxPrice, decimals), HEAD_WIDTHS)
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

/** The put side: bid and ask as on the call side, next to the strikes, and the rest outwards in the calls' order. */
export const putSide = (side: readonly SideColumn[]): SideColumn[] => [...side.filter((c) => isFixedColumn(c.id)), ...side.filter((c) => !isFixedColumn(c.id)).reverse()]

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

/** The same in three figures, where there is little room: ±7.0, ±14.0, ±212. */
const moveShort = (v: number) => (v >= 1 && v < 100 ? `±${v.toFixed(1)}` : moveText(v))

/** Under an expiration's date: its days, and the expected move by then. */
export const expirationLine = (v: ExpirationView): string => [`${v.dte}d`, v.move !== undefined && moveShort(v.move)].filter(Boolean).join(' ')

/** What tells an expiration from another one of the same day: its root (SPX, SPXW), or else morning or afternoon. */
export function twinName(v: ExpirationView, all: readonly ExpirationView[]): string | undefined {
  const twins = all.filter((x) => x.date === v.date)
  if (twins.length < 2) return undefined
  const differ = (k: 'root' | 'settlement') => new Set(twins.map((x) => x[k])).size === twins.length
  return differ('root') ? v.root : differ('settlement') ? v.settlement : [v.root, v.settlement].filter(Boolean).join(' ')
}

/**
 * What stands in the strip for an expiration: the date, and under it the days and
 * the move. So far out that the date needs its year, the year stands for the
 * days, and with three figures of days the move has no decimals: one wide date
 * would take the room of another from every row.
 */
export function chipWords(v: ExpirationView, date: string): [date: string, line: string] {
  const [day, year] = date.split(', ')
  const move = v.move === undefined ? undefined : v.dte >= 100 && v.move >= 10 ? `±${v.move.toFixed(0)}` : moveShort(v.move)
  return [day!, [year ?? `${v.dte}d`, move].filter(Boolean).join(' ')]
}

/** Points of a date's own padding, both sides, and the least at each end of the strip, where a sign says there are more. */
const DATE = { pad: 6, end: 16 }

/**
 * The strip of dates `width` points wide: as many as stand in it whole, all as
 * wide, so that wherever it comes to rest none is cut. `ends` is what is left
 * at each end.
 */
export function stripFit(views: readonly ExpirationView[], width: number, text: number, words: (date: string) => string): { count: number; cell: number; ends: number } {
  const need = views.reduce((most, v) => {
    const twin = twinName(v, views)
    const marks = [v.earnings, v.dividend].filter(Boolean).length
    const [day, under] = chipWords(v, words(v.date))
    const date = ems(day) * 15 + (twin ? 4 + ems(twin) * 11 : 0) + marks * 18
    // room for a move that is not known yet, or gets a figure longer: no price moves the dates
    const line = Math.max(ems(under), ems(chipWords({ ...v, move: v.dte < 100 ? 88.8 : 888 }, words(v.date))[1])) * 12
    return Math.max(most, date, line)
  }, 0)
  const room = Math.max(0, width - 2 * DATE.end)
  const count = Math.max(1, Math.min(views.length, Math.floor(room / (need * text + DATE.pad))))
  // a few that all fit are no further apart than they would be in a full strip
  const cell = Math.floor(room / Math.max(count, Math.floor(room / (need * text + DATE.pad))))
  return { count, cell, ends: count < views.length ? (width - count * cell) / 2 : DATE.end }
}

/** The first date in view once `at` is: where it is if that shows it, else with `at` in the middle. */
export function stripFirst(at: number, first: number | undefined, count: number, length: number): number {
  const last = Math.max(0, length - count)
  if (first !== undefined && at >= first && at < first + count) return Math.min(first, last)
  return Math.max(0, Math.min(last, at - Math.floor((count - 1) / 2)))
}
