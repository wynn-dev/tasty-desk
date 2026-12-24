// What a position is worth and has made, by one rule in every app: the same
// account shows the same totals on each. Pure, unit tested.
import { quoteMid } from './orders'
import type { Position, Quote } from './types'

const eastern = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' })

/** Opened on the trading day of `now`, which is New York's date wherever the app runs. */
function openedToday(p: Position, now: number): boolean {
  const at = Date.parse(p.createdAt ?? '')
  return !Number.isNaN(at) && eastern.format(at) === eastern.format(now)
}

/**
 * The mark is the middle of the quote, else its last trade or only side, else
 * the previous close. With none of them the position has no value to count.
 */
export function positionPnl(p: Position, q: Quote | undefined, now = Date.now()) {
  const mark = quoteMid(q) ?? (p.closePrice || undefined)
  if (mark === undefined) return { mark, open: undefined, day: undefined, value: undefined }
  const k = p.quantity * (p.multiplier || 1)
  const from = openedToday(p, now) || !p.closePrice ? p.averageOpenPrice : p.closePrice
  return {
    mark,
    open: p.averageOpenPrice === undefined ? undefined : (mark - p.averageOpenPrice) * k,
    day: from === undefined ? undefined : (mark - from) * k + (p.realizedDayGain || 0),
    value: mark * k
  }
}

/** Only a known entry price can put a position line on either app's chart. */
export function positionLines(positions: Position[], symbol: string | undefined, streamer?: string) {
  if (!symbol && !streamer) return []
  return positions.flatMap((p) => {
    if (p.averageOpenPrice === undefined || !(p.symbol === symbol || (streamer && p.streamerSymbol === streamer))) return []
    return [{ id: p.key, price: p.averageOpenPrice, quantity: p.quantity, multiplier: p.multiplier || 1 }]
  })
}
