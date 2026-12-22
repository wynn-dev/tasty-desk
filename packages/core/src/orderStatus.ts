import type { OrderLeg } from './types'

export const TERMINAL_STATUSES: ReadonlySet<string> = new Set(['Filled', 'Cancelled', 'Expired', 'Rejected', 'Removed', 'Partially Removed'])
export const isTerminal = (s: string | undefined) => !!s && TERMINAL_STATUSES.has(s)

/** What there is to know of an order (`legs`) or of an intent's order row (`filledQuantity`). */
export interface OrderVersion {
  status: string
  updatedAt?: number
  legs?: OrderLeg[]
  quantity?: number
  filledQuantity?: number
}

/** Quantities closer than this are equal (fractional shares). */
export const QTY_EPS = 1e-9
export const filledOf = (l: OrderLeg) => (l.fills ?? []).reduce((a, f) => a + f.quantity, 0)

/** The quantity of a leg known to have executed, from its fills, its remaining quantity or what an earlier version showed. */
export function executedLeg(status: string, l: OrderLeg): number {
  const known = Math.max(filledOf(l), l.filled ?? 0)
  if (status === 'Filled') return Math.max(l.quantity, known)
  // An order that ended with nothing remaining may have dropped the rest instead of filling it.
  const useRemaining = l.remainingQuantity !== undefined && (l.remainingQuantity > 0 || !isTerminal(status))
  return Math.max(known, useRemaining ? l.quantity - l.remainingQuantity! : 0)
}

/** Do a leg's listed fills add up to what it executed? tastytrade's last report can list fewer than are on record. */
export const fillsCover = (status: string, l: OrderLeg) => filledOf(l) >= executedLeg(status, l) - QTY_EPS

/** The average fill price of an order, or undefined when it is not known: nothing filled, or the listed fills do not cover all that did. */
export function fillPrice(o: { status: string; legs: OrderLeg[] }): number | undefined {
  let quantity = 0
  let notional = 0
  for (const l of o.legs) {
    if (!fillsCover(o.status, l)) return undefined
    quantity += filledOf(l)
    for (const f of l.fills ?? []) notional += f.price * f.quantity
  }
  return quantity > QTY_EPS ? notional / quantity : undefined
}

export function executedOf(v: OrderVersion): number {
  if (v.legs) return v.legs.reduce((a, l) => a + executedLeg(v.status, l), 0)
  return Math.max(v.filledQuantity ?? 0, v.status === 'Filled' ? (v.quantity ?? 0) : 0)
}

/**
 * THE status an order is shown with, everywhere: worked out on every read from
 * the status tastytrade reported and the most that was ever seen filled, never
 * saved. An order that filled completely is Filled, whatever was reported last.
 */
export function orderStatus(v: OrderVersion): string {
  const whole = v.legs
    ? v.legs.length > 0 && v.legs.every((l) => l.quantity > 0 && executedLeg(v.status, l) >= l.quantity - QTY_EPS)
    : !!v.quantity && executedOf(v) >= v.quantity - QTY_EPS
  return whole ? 'Filled' : v.status
}

/** `orderStatus` in words: a finished order that filled in part says so ("Rejected, 1 of 2 filled"). */
export function orderStatusText(v: OrderVersion): string {
  const status = orderStatus(v)
  const filled = executedOf(v)
  if (status === 'Filled' || !isTerminal(status) || filled <= QTY_EPS) return status
  const total = v.legs ? v.legs.reduce((a, l) => a + l.quantity, 0) : v.quantity
  const n = (x: number) => String(Number(x.toFixed(6)))
  return `${status}, ${n(filled)}${total ? ` of ${n(total)}` : ''} filled`
}
