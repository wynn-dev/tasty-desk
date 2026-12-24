// Expiration classification, time to settlement and chain enrichment.
//
// Day count: calendar time / 365 days, measured to the settlement moment on
// the expiration date: 09:30 America/New_York for AM-settled options (the
// opening print), the close for PM-settled ones (16:00, or 13:00 on an
// early-close day). Using calendar rather than trading days matches how
// tastytrade and most desks quote expected moves; weekends therefore carry (calendar) variance, which slightly overstates
// moves over a weekend and is the convention traders expect.

import type { ChainExpiration, ExpirationKind, MarketMetrics, OptionChain } from '../types'
import { expectedMove } from './math'

const DAY_MS = 86_400_000
const YEAR_MS = 365 * DAY_MS
/** smallest time we use (15 minutes), so a 0DTE never divides by zero */
export const MIN_T = (15 * 60_000) / YEAR_MS

/** tastytrade `expiration-type` → W / M / Q / EOM. Dailies are tastytrade "Weekly". */
export function expirationKind(type: string | undefined): ExpirationKind {
  const t = (type ?? '').toLowerCase().replace(/[\s_-]/g, '')
  if (t === 'weekly' || t === 'daily' || t === 'week') return 'W'
  if (t === 'regular' || t === 'monthly' || t === 'standard') return 'M'
  if (t === 'quarterly' || t === 'quarter') return 'Q'
  if (t === 'endofmonth' || t === 'eom') return 'EOM'
  return '?'
}

/** n-th weekday (0 = Sunday) of a month, UTC date parts. */
function nthWeekday(y: number, m: number, weekday: number, n: number): number {
  const first = new Date(Date.UTC(y, m, 1)).getUTCDay()
  return 1 + ((weekday - first + 7) % 7) + (n - 1) * 7
}

/** Minutes to add to UTC for US Eastern time at `utcMs` (−240 in daylight time, −300 otherwise). */
export function easternOffsetMinutes(utcMs: number): number {
  const d = new Date(utcMs)
  const y = d.getUTCFullYear()
  // DST: second Sunday of March 02:00 EST (07:00 UTC) → first Sunday of November 02:00 EDT (06:00 UTC)
  const start = Date.UTC(y, 2, nthWeekday(y, 2, 0, 2), 7)
  const end = Date.UTC(y, 10, nthWeekday(y, 10, 0, 1), 6)
  return utcMs >= start && utcMs < end ? -240 : -300
}

/** yyyy-mm-dd in US Eastern time. */
export function easternDateOf(utcMs: number): string {
  return new Date(utcMs + easternOffsetMinutes(utcMs) * 60_000).toISOString().slice(0, 10)
}

/** The exchanges close at 13:00 ET: July 3 and December 24 from Monday to Thursday (on a Friday the holiday is observed), and the day after Thanksgiving. */
function closesEarly(y: number, m: number, d: number): boolean {
  if (m === 11) return d === nthWeekday(y, 10, 4, 4) + 1
  const weekday = new Date(Date.UTC(y, m - 1, d)).getUTCDay()
  return ((m === 7 && d === 3) || (m === 12 && d === 24)) && weekday >= 1 && weekday <= 4
}

/** ms epoch of settlement on `date`: 09:30 ET (AM) or the close (PM, the default), 16:00 ET or 13:00 on an early-close day. */
export function settlementTime(date: string, settlement?: string): number {
  const [y, m, d] = date.split('-').map(Number)
  const am = (settlement ?? '').toUpperCase() === 'AM'
  const hh = am ? 9 : closesEarly(y, m, d) ? 13 : 16
  const mm = am ? 30 : 0
  // Local ET wall time → UTC: try the offset at noon UTC that day (DST never switches at these times).
  const noon = Date.UTC(y, m - 1, d, 12)
  return Date.UTC(y, m - 1, d, hh, mm) - easternOffsetMinutes(noon) * 60_000
}

/** Years to settlement, calendar days / 365, at least MIN_T. */
export function yearsToExpiry(date: string, settlement?: string, now = Date.now()): number {
  return Math.max(MIN_T, (settlementTime(date, settlement) - now) / YEAR_MS)
}

/** Calendar days from `today` (yyyy-mm-dd) to `date`. */
export function daysBetween(today: string, date: string): number {
  return Math.round((Date.parse(date + 'T00:00:00Z') - Date.parse(today + 'T00:00:00Z')) / DAY_MS)
}

/** An event date (earnings, ex-dividend) that is today or later and on/before the expiration. */
export function eventBeforeExpiry(eventDate: string | undefined, expDate: string, today: string): boolean {
  if (!eventDate) return false
  const e = eventDate.slice(0, 10)
  return e >= today && e <= expDate
}

/** tastytrade's per-expiration IV for an expiration (same date; prefer same settlement and the standard chain). */
export function metricsIvFor(m: MarketMetrics | undefined, date: string, settlement?: string): number | undefined {
  if (!m) return undefined
  let best: { iv: number; score: number } | undefined
  for (const e of m.expirationIvs) {
    if (e.date !== date || !(e.iv > 0)) continue
    const score = (settlement && e.settlement === settlement ? 2 : 0) + ((e.chainType ?? 'Standard') === 'Standard' ? 1 : 0)
    if (!best || score > best.score) best = { iv: e.iv, score }
  }
  return best?.iv
}

export interface EnrichOptions {
  metrics?: MarketMetrics
  /** underlying price for an expiration (futures: its own future), when known */
  spot?: (e: ChainExpiration) => number | undefined
  /** ATM straddle mid for an expiration, when live quotes are known */
  straddle?: (e: ChainExpiration) => number | undefined
  now?: number
}

/**
 * Adds kind, t, IV, expected moves and event markers to every expiration
 * (in place; returns the chain). Every added field is optional on the wire.
 */
export function enrichChain(chain: OptionChain, o: EnrichOptions = {}): OptionChain {
  const now = o.now ?? Date.now()
  const today = easternDateOf(now)
  const m = o.metrics
  const roots = new Set<string>()
  for (const e of chain.expirations) {
    if (e.root) roots.add(e.root)
    e.kind = expirationKind(e.type)
    e.t = yearsToExpiry(e.date, e.settlement, now)
    const iv = metricsIvFor(m, e.date, e.settlement)
    if (iv !== undefined) e.iv = iv
    const spot = o.spot?.(e)
    if (spot !== undefined && spot > 0) {
      e.spot = spot
      if (e.iv !== undefined) e.expectedMove = expectedMove(spot, e.iv, e.t)
    }
    const st = o.straddle?.(e)
    if (st !== undefined && st > 0) e.straddleMove = st * 0.85
    if (m) {
      e.earnings = eventBeforeExpiry(m.earnings?.date, e.date, today)
      e.exDividend = eventBeforeExpiry(m.dividendExDate, e.date, today)
    }
  }
  if (roots.size) chain.roots = [...roots]
  if (m) chain.metrics = m
  return chain
}

/** Nearest strike index to a price in an ascending strike list (−1 when empty). */
export function nearestStrikeIndex(strikes: readonly { strike: number }[], price: number): number {
  let lo = 0
  let hi = strikes.length - 1
  if (hi < 0) return -1
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (strikes[mid].strike < price) lo = mid + 1
    else hi = mid
  }
  if (lo > 0 && Math.abs(strikes[lo - 1].strike - price) <= Math.abs(strikes[lo].strike - price)) return lo - 1
  return lo
}
