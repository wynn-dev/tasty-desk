// Number formatting for dense tables. Pure; shared by text rows and canvas grids.

import { decimalsIn } from '@tasty-desk/core/orders'

const finite = (v: number | undefined): v is number => v !== undefined && Number.isFinite(v)

/** Decimals a price needs: 2 normally, 4 under a dollar, at least the tick's. */
export function priceDecimals(v: number, tick?: number): number {
  const fromTick = tick ? Math.min(6, decimalsIn(tick)) : 0
  const base = Math.abs(v) < 1 && v !== 0 ? 4 : 2
  return Math.max(base, fromTick)
}

export function px(v: number | undefined, tick?: number): string {
  if (!finite(v)) return '—'
  return v.toFixed(priceDecimals(v, tick))
}

/** An order's price: every decimal it has, never rounded (/ZB trades in 0.03125). */
export function exactPx(v: number | undefined): string {
  if (!finite(v)) return '—'
  const n = Number(v.toFixed(8))
  return n.toFixed(Math.max(2, decimalsIn(n)))
}

export function fixed(v: number | undefined, d = 2): string {
  return finite(v) ? v.toFixed(d) : '—'
}

export function signed(v: number | undefined, d = 2): string {
  if (!finite(v)) return '—'
  const s = sign(v, d)
  return s === 0 ? (0).toFixed(d) : `${s > 0 ? '+' : ''}${v.toFixed(d)}`
}

export function pct(v: number | undefined, d = 2): string {
  return finite(v) ? `${signed(v, d)}%` : '—'
}

/** The sign of a value as it is shown with `d` decimals: what rounds to zero has none. */
const sign = (v: number, d: number) => Math.sign(Number(v.toFixed(d)))

/** The class of a gain or a loss. Pass the decimals it is shown with, so "$0" is neither. */
export const dir = (v: number | undefined, d = 8): '' | 'up' | 'down' => (!finite(v) || sign(v, d) === 0 ? '' : v > 0 ? 'up' : 'down')

/** $1,234.56 / -$1,234.56 */
export function money(v: number | undefined, d = 2): string {
  if (!finite(v)) return '—'
  return `${sign(v, d) < 0 ? '-' : ''}$${group(Math.abs(v).toFixed(d))}`
}

/** +$1,234 / -$56 (signed money for P/L) */
export function pnl(v: number | undefined, d = 2): string {
  if (!finite(v)) return '—'
  const s = sign(v, d)
  return `${s > 0 ? '+' : s < 0 ? '-' : ''}$${group(Math.abs(v).toFixed(d))}`
}

/** 12.3K, 4.56M, 1.2B */
export function compact(v: number | undefined): string {
  if (!finite(v)) return '—'
  const a = Math.abs(v)
  if (a >= 1e9) return `${(v / 1e9).toFixed(2)}B`
  if (a >= 1e6) return `${(v / 1e6).toFixed(2)}M`
  if (a >= 1e4) return `${(v / 1e3).toFixed(1)}K`
  return String(Math.round(v))
}

function group(s: string): string {
  const [i, f] = s.split('.')
  const g = i.replace(/\B(?=(\d{3})+(?!\d))/g, ',')
  return f === undefined ? g : `${g}.${f}`
}

/** Change vs previous close: prefer the stream's `change`, else last - prevClose. */
export function dayChange(q: { last?: number; prevClose?: number; change?: number } | undefined): number | undefined {
  if (!q) return undefined
  if (finite(q.last) && finite(q.prevClose) && q.prevClose > 0) return q.last - q.prevClose
  return finite(q.change) ? q.change : undefined
}

export function dayChangePct(q: { last?: number; prevClose?: number; change?: number } | undefined): number | undefined {
  const c = dayChange(q)
  if (c === undefined || !q?.prevClose) return undefined
  return (c / q.prevClose) * 100
}

/** 0.2345 -> "23.5%" (IV) */
export function ivPct(v: number | undefined): string {
  return finite(v) ? `${(v * 100).toFixed(1)}%` : '—'
}

export function ago(ms: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - ms) / 1000))
  if (s < 60) return `${s}s`
  if (s < 3600) return `${Math.round(s / 60)}m`
  if (s < 86400) return `${Math.round(s / 3600)}h`
  return `${Math.round(s / 86400)}d`
}

/** An order's state, or what a cancel says of one, as this app words it: "Live" beside the SIM tag would read as real money. Never for what is signed, which keeps the server's own words. */
export const asWorking = (state: string) => state.replace(/\bLive\b/g, 'Working')
