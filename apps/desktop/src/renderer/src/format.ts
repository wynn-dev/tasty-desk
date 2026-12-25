import { filledNothing, fillPrice } from '@tasty-desk/core/orderStatus'
import { decimalsIn } from '@tasty-desk/core/orders'
import { leftOf } from '@tasty-desk/core/orderWords'
import type { Order, OrderLeg } from '@shared/types'

function fmtFixed(v: number, decimals: number): string {
  const s = v.toFixed(decimals)
  const neg = s.charCodeAt(0) === 45 ? 1 : 0
  const dot = decimals > 0 ? s.length - decimals - 1 : s.length
  if (dot - neg <= 3) return s
  let out = s.slice(0, neg)
  const first = (dot - neg) % 3 || 3
  out += s.slice(neg, neg + first)
  for (let i = neg + first; i < dot; i += 3) out += ',' + s.slice(i, i + 3)
  return decimals > 0 ? out + s.slice(dot) : out
}

export function decimalsFor(tick?: number, price?: number): number {
  if (tick && tick > 0) return Math.max(decimalsIn(tick), 2)
  if (price !== undefined && Math.abs(price) > 0 && Math.abs(price) < 1) return 4
  return 2
}

export function fmtPrice(v: number | undefined, decimals = 2): string {
  if (v === undefined || !Number.isFinite(v)) return '—'
  return fmtFixed(v, decimals)
}

/**
 * A price exactly as it will be sent: 2 to 8 decimals, never rounded, no
 * grouping. For everything a trader authorizes (H14).
 */
export function fmtExact(v: number | undefined): string {
  if (v === undefined || !Number.isFinite(v)) return '—'
  return v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 8, useGrouping: false })
}

/**
 * An order's fill price: empty while nothing filled, a dash when its listed fills do not cover all that did or a leg is missing from its report.
 * A price every fill had is shown exactly; an average of several is rounded to 4 decimals.
 */
export function fmtFill(o: Order): string {
  if (filledNothing(o)) return ''
  const p = fillPrice(o)
  const averaged = o.legs.some((l) => l.fills?.some((f) => f.price !== l.fills![0].price))
  return p === undefined ? '—' : fmtExact(Number(p.toFixed(averaged ? 4 : 8)))
}

/** A leg's size: "10", and "4 of 10" while the order works with some of it filled. */
export function fmtLeft(o: Order, l: OrderLeg): string {
  if (!l.quantity) return '?'
  const left = leftOf(o, l)
  return left === l.quantity ? fmtQty(left) : `${fmtQty(left)} of ${fmtQty(l.quantity)}`
}

/** Decimals to show `v` with: at least 2, and at most `max` when it has more (sub-cent prices, 1/32 ticks, averages). */
export function priceDecimals(v: number | undefined, max = 4): number {
  if (v === undefined) return 2
  return Math.max(2, decimalsIn(Number(v.toFixed(max))))
}

export function fmtSigned(v: number | undefined, decimals = 2): string {
  if (v === undefined || !Number.isFinite(v)) return '—'
  return (v > 0 ? '+' : '') + fmtFixed(v, decimals)
}

export function fmtPct(v: number | undefined): string {
  if (v === undefined || !Number.isFinite(v)) return '—'
  return (v > 0 ? '+' : '') + fmtFixed(v * 100, 2) + '%'
}

export function fmtMoney(v: number | undefined): string {
  if (v === undefined || !Number.isFinite(v)) return '—'
  return (v < 0 ? '-$' : '$') + fmtFixed(Math.abs(v), 2)
}

export function fmtInt(v: number | undefined): string {
  if (v === undefined || !Number.isFinite(v)) return '—'
  const a = Math.abs(v)
  if (a >= 1e9) return fmtFixed(v / 1e9, 2) + 'B'
  if (a >= 1e6) return fmtFixed(v / 1e6, 2) + 'M'
  if (a >= 1e4) return fmtFixed(v / 1e3, 1) + 'K'
  return fmtFixed(v, 0)
}

/** A quantity with all the decimals an order can have (8): a small one never reads as 0. */
export function fmtQty(v: number): string {
  if (Number.isInteger(v)) return String(v)
  return fmtFixed(v, 8).replace(/\.?0+$/, '')
}

export const signClass = (v: number | undefined) => (v === undefined || !Number.isFinite(v) || v === 0 ? '' : v > 0 ? 'up' : 'down')

const etTime = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })
/** The one clock of the trading panels: market time, whatever the computer is set to. */
export const fmtTimeET = (ms: number) => etTime.format(ms)
const ET_TIME = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
const ET_DAY = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric' })

/** "14:32 ET", or "Dec 19 14:32 ET" when not today (same zone as the clock). */
export const fmtAsOf = (t: number) => {
  const day = ET_DAY.format(t)
  return `${day === ET_DAY.format(Date.now()) ? '' : `${day} `}${ET_TIME.format(t)} ET`
}
const localTime = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })
export const fmtTime = (ms: number) => localTime.format(ms)
