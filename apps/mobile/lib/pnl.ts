// Position marks, P/L and greeks from live quotes. Pure apart from the quote read.
import type { Position, Quote } from '@tasty-desk/core/types'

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
  const m = mark(q)
  const k = p.quantity * (p.multiplier || 1)
  if (m === undefined) return { p }
  const openedToday = isToday(p.createdAt, now)
  const base = openedToday ? p.averageOpenPrice : p.closePrice || p.averageOpenPrice
  const option = p.instrumentType === 'Equity Option' || p.instrumentType === 'Future Option'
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
  open: number
  day: number
  delta: number
  theta: number
}

export function groupPositions(views: PositionView[]): Group[] {
  const by = new Map<string, Group>()
  for (const v of views) {
    const u = v.p.underlying || v.p.symbol
    let g = by.get(u)
    if (!g) by.set(u, (g = { underlying: u, rows: [], open: 0, day: 0, delta: 0, theta: 0 }))
    g.rows.push(v)
    g.open += v.open ?? 0
    g.day += v.day ?? 0
    g.delta += v.delta ?? 0
    g.theta += v.theta ?? 0
  }
  return [...by.values()].sort((a, b) => a.underlying.localeCompare(b.underlying))
}
