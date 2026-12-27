// Cached figures stay visible until every mark in them is current.
import { closedToday, positionGreeks, positionPnl } from '@tasty-desk/core/pnl'
import { isOption, parseFutureContract } from '@tasty-desk/core/symbols'
import type { AccountSnapshot, Instrument, Position, Quote } from '@tasty-desk/core/types'

export interface PositionView {
  p: Position
  stale: boolean
  value?: number
  mark?: number
  open?: number
  day?: number
  delta?: number
  theta?: number
}

export function viewOf(p: Position, q: Quote | undefined, fresh: boolean): PositionView {
  const { mark, open, day, value } = positionPnl(p, q)
  return { p, mark, open, day, value, stale: !fresh || !!p.stale, ...positionGreeks(p, q) }
}

/** Count every priced position. An incomplete subtotal is stale, and no price at all is a dash. `closed`: the account's, for its whole day. */
export function totals(rows: PositionView[], closed?: AccountSnapshot['closedToday']) {
  const { gain, known } = closedToday(closed)
  let day = closed && !rows.length ? gain : gain || undefined
  let open: number | undefined
  let delta: number | undefined = 0
  let theta: number | undefined = 0
  let stale = !known
  for (const v of rows) {
    stale ||= v.stale || v.day === undefined || v.open === undefined
    if (v.day !== undefined) day = (day ?? 0) + v.day
    if (v.open !== undefined) open = (open ?? 0) + v.open
    delta = delta === undefined || v.delta === undefined ? undefined : delta + v.delta
    if (isOption(v.p.instrumentType)) theta = theta === undefined || v.theta === undefined ? undefined : theta + v.theta
  }
  return { day, open, delta, theta, stale }
}

export function groupPositions(views: PositionView[]) {
  const by = new Map<string, PositionView[]>()
  for (const v of views) {
    const u = v.p.underlying || v.p.symbol
    let rows = by.get(u)
    if (!rows) by.set(u, (rows = []))
    rows.push(v)
  }
  return [...by].map(([underlying, rows]) => ({ underlying, rows, ...totals(rows) })).sort((a, b) => a.underlying.localeCompare(b.underlying))
}

/** Months from now to a future's own: "/ESH7" names its year by the last digit, or two. */
function monthsAway(symbol: string, now: Date): number {
  const c = parseFutureContract(symbol)
  if (!c) return Infinity
  const span = 10 ** c.year.length
  // one still held a little after its month is the nearest, not ten years out
  const years = ((Number(c.year) - now.getFullYear()) % span + span + 1) % span - 1
  return years * 12 + 'FGHJKMNQUVXZ'.indexOf(c.month) - now.getMonth()
}

/**
 * What a group's heading opens: what is held of the underlying itself, the
 * nearest contract of a future. "/ES" is a product, with no quotes and no chart
 * of its own: with only options on it held, its heading opens nothing.
 */
export function headingOf(g: { underlying: string; rows: PositionView[] }, now = new Date()): Instrument | undefined {
  const own = g.rows
    .map((v) => v.p)
    .filter((p) => !isOption(p.instrumentType) && p.streamerSymbol)
    .sort((a, b) => (a.instrumentType === 'Future' ? monthsAway(a.symbol, now) - monthsAway(b.symbol, now) : 0))[0]
  if (own) return { symbol: own.symbol, instrumentType: own.instrumentType, streamerSymbol: own.streamerSymbol! }
  return g.underlying.startsWith('/') ? undefined : { symbol: g.underlying, instrumentType: 'Equity', streamerSymbol: g.underlying }
}
