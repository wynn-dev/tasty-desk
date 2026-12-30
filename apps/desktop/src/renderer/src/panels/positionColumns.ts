import type { Position, Quote } from '@shared/types'
import { dayChange, daysToExpiry, positionGreeks, positionPnl } from '@tasty-desk/core/pnl'
import { isOption } from '@tasty-desk/core/symbols'
import { fmtPct, fmtPrice, fmtQty, fmtSigned, priceDecimals } from '../format'

export type PositionColumnId = 'qty' | 'dte' | 'avg' | 'mark' | 'chg' | 'value' | 'day' | 'open' | 'openPct' | 'delta' | 'gamma' | 'theta' | 'vega' | 'iv'

/** All a row's cells are made of, for one quote. */
export function positionFigures(p: Position, q: Quote | undefined, today: string) {
  return { p, q, today, decimals: priceDecimals(p.averageOpenPrice), ...positionPnl(p, q), ...positionGreeks(p, q) }
}
export type PositionFigures = ReturnType<typeof positionFigures>

export interface PositionColumn {
  id: PositionColumnId
  head: string
  /** what the picker calls it */
  name: string
  /** said on its heading, where the heading alone can be misread */
  title?: string
  group: 'position' | 'price' | 'profit' | 'greeks'
  text: (f: PositionFigures) => string
  /** what it sorts by */
  value: (f: PositionFigures) => number | undefined
  /** its values add up to a total of the underlying, written like this */
  total?: (sum: number | undefined) => string
  /** a position that has none to add: its total is whole without it */
  without?: (p: Position) => boolean
  /** green above 0, red below */
  sign?: (f: PositionFigures) => number | undefined
  /** no quote changes it */
  still?: boolean
  muted?: boolean
}

/** Two decimals, and never "-0.00". */
const two = (v: number | undefined) => fmtPrice(v !== undefined && Math.abs(v) < 0.005 ? 0 : v)

/** Never "-0". */
const whole = (v: number | undefined) => (v === undefined ? '—' : v.toFixed(0).replace(/^-0$/, '0'))
const noOption = (p: Position) => !!p.instrumentType && !isOption(p.instrumentType)
const iv = (f: PositionFigures) => (isOption(f.p.instrumentType) && f.q?.iv !== undefined && Number.isFinite(f.q.iv) ? f.q.iv : undefined)

/**
 * Every column that can be chosen, as they stand between the symbol and Close, which always stay.
 * What a position made comes before its prices: in a narrow panel the first ones are all there is to see.
 */
export const POSITION_COLUMNS: readonly PositionColumn[] = [
  { id: 'qty', head: 'Qty', name: 'Quantity', group: 'position', still: true, text: (f) => fmtQty(f.p.quantity), value: (f) => f.p.quantity, sign: (f) => f.p.quantity },
  {
    id: 'dte',
    head: 'DTE',
    name: 'Days to expiration',
    title: 'Calendar days until the option expires',
    group: 'position',
    still: true,
    text: (f) => String(daysToExpiry(f.p, f.today) ?? '—'),
    value: (f) => daysToExpiry(f.p, f.today)
  },
  {
    id: 'value',
    head: 'Value',
    name: 'Market value',
    title: 'Mark × quantity × multiplier: negative for a short, none for a future',
    group: 'position',
    text: (f) => two(f.value),
    value: (f) => f.value,
    total: two,
    without: (p) => p.instrumentType === 'Future'
  },
  { id: 'open', head: 'Open P/L', name: 'Open P/L', group: 'profit', text: (f) => fmtSigned(f.open), value: (f) => f.open, total: fmtSigned, sign: (f) => f.open },
  { id: 'openPct', head: 'Open %', name: 'Open P/L %', title: 'Open P/L as a share of what the position was opened for', group: 'profit', text: (f) => fmtPct(f.openPct), value: (f) => f.openPct, sign: (f) => f.openPct },
  { id: 'day', head: 'Day P/L', name: 'Day P/L', group: 'profit', text: (f) => fmtSigned(f.day), value: (f) => f.day, total: fmtSigned, sign: (f) => f.day },
  { id: 'avg', head: 'Avg', name: 'Average price', group: 'price', still: true, text: (f) => fmtPrice(f.p.averageOpenPrice, f.decimals), value: (f) => f.p.averageOpenPrice },
  { id: 'mark', head: 'Mark', name: 'Mark', group: 'price', text: (f) => fmtPrice(f.mark, f.decimals), value: (f) => f.mark },
  {
    id: 'chg',
    head: 'Chg %',
    name: 'Day change %',
    title: "How far the price moved since yesterday's close, not what the position made",
    group: 'price',
    text: (f) => fmtPct(dayChange(f.p, f.q)),
    value: (f) => dayChange(f.p, f.q),
    sign: (f) => dayChange(f.p, f.q)
  },
  { id: 'delta', head: 'Δ', name: 'Delta', title: 'Share-equivalent delta', group: 'greeks', muted: true, text: (f) => whole(f.delta), value: (f) => f.delta, total: whole },
  { id: 'gamma', head: 'Gamma', name: 'Gamma', title: 'How much the delta changes for each point the underlying moves', group: 'greeks', muted: true, text: (f) => two(f.gamma), value: (f) => f.gamma, total: two, without: noOption },
  { id: 'theta', head: 'Theta', name: 'Theta', title: 'Dollars the position makes or loses with each day that passes', group: 'greeks', muted: true, text: (f) => two(f.theta), value: (f) => f.theta, total: two, without: noOption },
  { id: 'vega', head: 'Vega', name: 'Vega', title: 'Dollars for each point of implied volatility', group: 'greeks', muted: true, text: (f) => two(f.vega), value: (f) => f.vega, total: two, without: noOption },
  {
    id: 'iv',
    head: 'IV',
    name: 'Implied volatility',
    title: 'Implied volatility of the option',
    group: 'greeks',
    muted: true,
    text: (f) => {
      const v = iv(f)
      return v === undefined ? '—' : `${(v * 100).toFixed(1)}%`
    },
    value: iv
  }
]

const GROUPS: { id: PositionColumn['group']; label: string }[] = [
  { id: 'position', label: 'Position' },
  { id: 'price', label: 'Price' },
  { id: 'profit', label: 'Profit and loss' },
  { id: 'greeks', label: 'Greeks and volatility' }
]
/** As the picker lists them. */
export const POSITION_GROUPS = GROUPS.map((g) => ({ label: g.label, columns: POSITION_COLUMNS.filter((c) => c.group === g.id) }))

const DEFAULTS: readonly PositionColumnId[] = ['qty', 'value', 'open', 'day', 'avg', 'mark', 'delta']

/** A stored choice in display order. Unknown ids are dropped; anything that is not a list is the default. */
export function normalizePositionColumns(saved: unknown): PositionColumnId[] {
  const want = new Set<unknown>(Array.isArray(saved) ? saved : DEFAULTS)
  return POSITION_COLUMNS.filter((c) => want.has(c.id)).map((c) => c.id)
}
