// What a position is worth and has made, by one rule in every app: the same
// account shows the same totals on each. Pure, unit tested.
import { isOption, optionExpiration } from './symbols'
import { daysBetween } from './options/expirations'
import { quoteMid } from './orders'
import type { AccountSnapshot, Position, Quote } from './types'

const eastern = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' })

/** New York's date, YYYY-MM-DD in every runtime. */
export function newYorkDate(at: number): string {
  const part = Object.fromEntries(eastern.formatToParts(at).map((p) => [p.type, p.value]))
  return `${part.year}-${part.month}-${part.day}`
}

/** What a position realized today: tastytrade says to ignore a gain dated another day. undefined: not known. */
export function realizedToday(p: Pick<Position, 'realizedDayGain' | 'realizedDayGainDate'>, now = Date.now()): number | undefined {
  if (!p.realizedDayGainDate || p.realizedDayGain === 0) return p.realizedDayGain
  const date = /^\d{4}-\d{2}-\d{2}/.exec(p.realizedDayGainDate)?.[0]
  if (!date) return undefined
  return date === newYorkDate(now) ? p.realizedDayGain : 0
}

/** What the positions closed today add to the account's day: all that is known of it, and whether that is all. */
export function closedToday(closed: AccountSnapshot['closedToday'], now = Date.now()): { gain?: number; known: boolean } {
  let known = closed?.complete ?? true
  let gain: number | undefined
  for (const c of closed?.gains ?? []) {
    const realized = realizedToday(c, now)
    if (realized === undefined) known = false
    else if (realized) gain = (gain ?? 0) + realized
  }
  return { gain: gain ?? (known ? 0 : undefined), known }
}

/** Opened on the trading day of `now`, which is New York's date wherever the app runs. */
function openedToday(p: Position, now: number): boolean | undefined {
  const at = Date.parse(p.createdAt ?? '')
  return Number.isNaN(at) ? undefined : eastern.format(at) === eastern.format(now)
}

/**
 * The mark is the middle of the quote, else its last trade or only side, else
 * the previous close. With none of them the position has no value to count, nor
 * has one whose contract is not looked up yet: its price can't be asked for.
 */
export function positionPnl(p: Position, q: Quote | undefined, now = Date.now()) {
  const close = p.closePrice || undefined
  const mark = quoteMid(q) ?? (p.streamerSymbol ? close : undefined)
  if (mark === undefined || p.multiplier === undefined) return { mark, open: undefined, openPct: undefined, day: undefined, value: undefined }
  const k = p.quantity * p.multiplier
  const today = openedToday(p, now)
  const from = p.dayOpenPrice || (today === undefined ? undefined : today ? p.averageOpenPrice : close)
  const realized = realizedToday(p, now)
  const open = p.averageOpenPrice === undefined ? undefined : (mark - p.averageOpenPrice) * k
  return {
    mark,
    open,
    /** of what it was opened for, long or short: 0.5 is a gain of half of that */
    openPct: open === undefined || !p.averageOpenPrice || !k ? undefined : open / Math.abs(p.averageOpenPrice * k),
    day: from === undefined || realized === undefined ? undefined : (mark - from) * k + realized,
    /** What closing it at the mark brings in; negative when it costs, as for a short. A future brings in only its gain: it has no value. */
    value: !p.instrumentType || p.instrumentType === 'Future' ? undefined : mark * k
  }
}

/** How far the price is from the market's previous close, as in the watchlist, else from the position's: 0.01 is up 1%, also for a short. Without a price of its own that is not known. */
export function dayChange(p: Position, q: Quote | undefined): number | undefined {
  const now = quoteMid(q)
  const close = q?.prevClose || p.closePrice
  return now === undefined || !close ? undefined : (now - close) / Math.abs(close)
}

/** Calendar days from `today` (New York's) to the expiration of an option. */
export function daysToExpiry(p: Position, today: string): number | undefined {
  const date = p.instrumentType && isOption(p.instrumentType) ? optionExpiration(p.symbol) : undefined
  return date === undefined ? undefined : daysBetween(today, date)
}

/** Only a known entry price can put a position line on either app's chart. */
export function positionLines(positions: Position[], symbol: string | undefined, streamer?: string) {
  if (!symbol && !streamer) return []
  return positions.flatMap((p) => {
    if (p.averageOpenPrice === undefined || !(p.symbol === symbol || (streamer && p.streamerSymbol === streamer))) return []
    return [{ id: p.key, price: p.averageOpenPrice, quantity: p.quantity, multiplier: p.multiplier, stale: p.stale }]
  })
}

/**
 * The Greeks of the whole position, a short's with the sign turned. Delta and gamma are in shares (units of the
 * underlying for a future's option), theta in dollars a day, vega in dollars a point of volatility. A stock and a future have only delta.
 */
export function positionGreeks(p: Position, q: Quote | undefined) {
  if (p.multiplier === undefined || !p.instrumentType) return { delta: undefined, gamma: undefined, theta: undefined, vega: undefined }
  const k = p.quantity * p.multiplier
  const option = isOption(p.instrumentType)
  const times = (v: number | undefined) => (option && v !== undefined ? v * k : undefined)
  return { delta: option ? times(q?.delta) : k, gamma: times(q?.gamma), theta: times(q?.theta), vega: times(q?.vega) }
}
