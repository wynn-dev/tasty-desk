// Position marks, P/L and greeks from live quotes.
import { isOption, parseFutureContract } from '@tasty-desk/core/symbols'
import type { Instrument, Position, Quote } from '@tasty-desk/core/types'

export function mark(q: Quote | undefined): number | undefined {
  if (!q) return undefined
  if (q.bid !== undefined && q.ask !== undefined && q.bid > 0 && q.ask > 0) return (q.bid + q.ask) / 2
  return q.last
}

const isToday = (iso: string | undefined, now: Date) => {
  if (!iso) return false
  const d = new Date(iso)
  return d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate()
}

export interface PositionView {
  p: Position
  mark?: number
  open?: number
  day?: number
  delta?: number
  theta?: number
}

export function viewOf(p: Position, q: Quote | undefined, now = new Date()): PositionView {
  // Like the volatility surface, stop showing a price after two minutes
  // without a market update, even if the server connection is still up.
  const m = q?.ts && now.getTime() - q.ts <= 120_000 ? mark(q) : undefined
  const k = p.quantity * (p.multiplier || 1)
  if (m === undefined) return { p }
  const openedToday = isToday(p.createdAt, now)
  const base = openedToday ? p.averageOpenPrice : p.closePrice || p.averageOpenPrice
  const option = isOption(p.instrumentType)
  return {
    p,
    mark: m,
    open: (m - p.averageOpenPrice) * k,
    day: (m - base) * k + (p.realizedDayGain || 0),
    delta: option ? (q?.delta !== undefined ? q.delta * k : undefined) : k,
    theta: option && q?.theta !== undefined ? q.theta * k : undefined
  }
}

export interface Group {
  underlying: string
  rows: PositionView[]
  open?: number
  day?: number
  delta?: number
  theta?: number
}

/** An absent contribution makes the entire total unknown, even when other rows have prices. */
function add(a: number | undefined, b: number | undefined) {
  return a === undefined || b === undefined ? undefined : a + b
}

export function dayTotal(views: PositionView[]) {
  return views.length ? views.reduce<number | undefined>((sum, v) => add(sum, v.day), 0) : undefined
}

export function groupPositions(views: PositionView[]): Group[] {
  const by = new Map<string, Group>()
  for (const v of views) {
    const u = v.p.underlying || v.p.symbol
    let g = by.get(u)
    if (!g) by.set(u, (g = { underlying: u, rows: [], open: 0, day: 0, delta: 0, theta: 0 }))
    g.rows.push(v)
    g.open = add(g.open, v.open)
    g.day = add(g.day, v.day)
    g.delta = add(g.delta, v.delta)
    if (isOption(v.p.instrumentType)) g.theta = add(g.theta, v.theta)
  }
  return [...by.values()].sort((a, b) => a.underlying.localeCompare(b.underlying))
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
export function headingOf(g: Pick<Group, 'underlying' | 'rows'>, now = new Date()): Instrument | undefined {
  const own = g.rows
    .map((v) => v.p)
    .filter((p) => !isOption(p.instrumentType) && p.streamerSymbol)
    .sort((a, b) => (a.instrumentType === 'Future' ? monthsAway(a.symbol, now) - monthsAway(b.symbol, now) : 0))[0]
  if (own) return { symbol: own.symbol, instrumentType: own.instrumentType, streamerSymbol: own.streamerSymbol! }
  return g.underlying.startsWith('/') ? undefined : { symbol: g.underlying, instrumentType: 'Equity', streamerSymbol: g.underlying }
}
