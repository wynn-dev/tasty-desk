import { signedNet } from './pricing'
import type { LegKnown, OrderLeg, OrderRequest, PriceEffect } from './types'

export const TERMINAL_STATUSES: ReadonlySet<string> = new Set(['Filled', 'Cancelled', 'Expired', 'Rejected', 'Removed', 'Partially Removed'])
export const isTerminal = (s: string | undefined) => !!s && TERMINAL_STATUSES.has(s)

const WORKING = new Map([
  ['Received', 1],
  ['Routed', 2],
  ['In Flight', 3],
  ['Contingent', 3],
  ['Live', 4],
  ['Replace Requested', 5],
  ['Cancel Requested', 5]
])
export const workingRank = (s?: string) => WORKING.get(s ?? '') ?? 0

/** What there is to know of an order (`legs`) or of an intent's order row (`filledQuantity`). */
export interface OrderVersion {
  status?: string
  updatedAt?: number
  legs?: OrderLeg[]
  quantity?: number
  filledQuantity?: number
  /** its reports disagree: see Order */
  uncertain?: string
  /** tastytrade has no such order: see Order */
  notFound?: boolean
}

/** Quantities closer than this are equal (fractional shares). */
export const QTY_EPS = 1e-9
export const filledOf = (l: OrderLeg) => (l.fills ?? []).reduce((a, f) => a + f.quantity, 0)

/** Do two actions say the same? A plain futures Buy or Sell may come back with its open/close intent. */
export const sameAction = (a: string, b: string) => a === b || a.startsWith(`${b} to `) || b.startsWith(`${a} to `)
export const namedLeg = (l: OrderLeg): l is OrderRequest['legs'][number] => !!l.action && !!l.symbol && !!l.instrumentType
/** Do two names say the same leg? */
export const sameLeg = (a: Pick<OrderLeg, 'action' | 'symbol'>, b: Pick<OrderLeg, 'action' | 'symbol'>) => !!a.symbol && a.symbol === b.symbol && !!a.action && !!b.action && sameAction(a.action, b.action)

interface Legs {
  legs: OrderLeg[]
  missingLegs?: LegKnown[]
}

/** The legs an order is known to have and its report does not name. One listed with another type is there. */
export const leftOut = (o: Legs): LegKnown[] => (o.missingLegs ?? []).filter((k) => !o.legs.some((l) => sameLeg(l, k)))

/**
 * THE legs of an order, for everything that says what an order is, does or
 * filled at: those of its report, then those the report is known to leave out.
 * Of one that is left out, what filled is only what is on record, whatever
 * status the report has (`executedLeg`), and no fill price is known, nor its size when that was
 * never read (0), nor even its name when only the size of all legs is on record
 * (no symbol). A listed leg that nobody could name (`identified` in account.ts)
 * is one of those. An order with all its legs is returned as it is.
 *
 * What decides about a send has its own handling of `missingLegs`.
 */
export function wholeOrder<T extends Legs>(o: T): T {
  const more = leftOut(o)
  let unnamed = more.filter((k) => k.symbol).length
  const legs = o.legs.filter((l) => (l.action && l.symbol) || unnamed-- <= 0)
  return more.length ? { ...o, legs: [...legs, ...more.map(({ placed: _p, ...l }) => ({ ...l, quantity: l.symbol ? l.quantity : 0, leftOut: true as const }))] } : o
}

/** Is it known that nothing of an order filled? */
export const filledNothing = (o: OrderVersion & Legs) => executedOf(o) <= 0 && !leftOut(o).length && o.legs.every((l) => l.action && l.symbol)

/** The quantity of a leg known to have executed, from its fills, its remaining quantity or what an earlier version showed. Of one that nobody could name that is not known, whatever the report says. */
export function executedLeg(status: string | undefined, l: OrderLeg): number {
  if (!l.action || !l.symbol) return 0
  const known = Math.max(filledOf(l), l.filled ?? 0)
  // Only of a leg that the report names does its status say something.
  if (status === 'Filled' && !l.leftOut) return Math.max(l.quantity, known)
  // Zero can also mean the rest was cancelled or rejected. A positive remainder still proves a partial fill.
  const left = l.remainingQuantity
  if (left === undefined || (left === 0 && !workingRank(status))) return known
  return Math.max(known, l.quantity - left)
}

/** Do a leg's listed fills add up to what it executed? tastytrade's last report can list fewer than are on record. */
export const fillsCover = (status: string | undefined, l: OrderLeg) => filledOf(l) >= executedLeg(status, l) - QTY_EPS

/**
 * The price an order filled at, undefined when it is not known: never from a part of its legs (`wholeOrder`). One leg: the
 * average of its fills, which must cover all it executed. Several legs: the net
 * of one spread, as in the order's own limit price, and only when whole spreads
 * executed (every leg the same part of its quantity), in one unit (no stock with
 * options), on the side the order names. The clients show the number without
 * debit or credit, so a net on the other side, or of a market order, is not shown.
 */
export function fillPrice(order: Legs & { status?: string; priceEffect?: PriceEffect }): number | undefined {
  const o = wholeOrder(order)
  const averages = o.legs.map((l) => {
    const quantity = filledOf(l)
    if (!l.action || !l.symbol || quantity <= QTY_EPS || !fillsCover(o.status, l)) return undefined
    let total = 0
    for (const f of l.fills!) {
      if (f.price === undefined) return undefined
      total += f.price * f.quantity
    }
    return total / quantity
  })
  if (o.legs.length <= 1) return averages[0]
  const part = (l: OrderLeg) => filledOf(l) / l.quantity
  const whole = o.legs.every((l) => l.instrumentType === o.legs[0].instrumentType && Math.abs(part(l) - part(o.legs[0])) <= QTY_EPS)
  const net = whole && o.legs.every(namedLeg) ? signedNet(o.legs, averages) : undefined
  return net?.effect === o.priceEffect ? net?.magnitude : undefined
}

export function executedOf(v: OrderVersion): number {
  if (v.legs) return v.legs.reduce((a, l) => a + executedLeg(v.status, l), 0)
  return Math.max(v.filledQuantity ?? 0, v.status === 'Filled' ? (v.quantity ?? 0) : 0)
}

/**
 * THE status an order is shown with, everywhere: worked out on every read from
 * the status tastytrade reported and the most that was ever seen filled, never
 * saved. An order that filled completely is Filled, whatever was reported last,
 * unless its reports disagree.
 */
export function orderStatus(v: OrderVersion): string | undefined {
  const whole = v.legs
    ? v.legs.length > 0 && v.legs.every((l) => l.quantity > 0 && executedLeg(v.status, l) >= l.quantity - QTY_EPS)
    : !!v.quantity && executedOf(v) >= v.quantity - QTY_EPS
  return whole && !v.uncertain ? 'Filled' : v.status
}

/** Has an order ended? One that filled completely has, whatever status it was last reported with. */
export const isDone = (o: OrderVersion) => isTerminal(orderStatus(o))

/** A quantity with all the decimals an order can have (8), so that two are shown the same only when they are: "1", "1.0000004". */
export const quantityText = (x: number) => x.toFixed(8).replace(/\.?0+$/, '')

/**
 * How much an order is for in all, all legs together, when that is known. Of one
 * whose reports disagree, what the last one says of a leg is not: it may say 4 of
 * one for 10. Then only what is on record of it counts (`missingLegs`).
 */
export function sizeOf(order: OrderVersion & Partial<Legs>): number | undefined {
  if (!order.legs) return order.quantity
  const { legs, uncertain, missingLegs } = wholeOrder({ ...order, legs: order.legs })
  const known = (l: OrderLeg) => l.quantity > 0 && (!uncertain || !!missingLegs?.some((k) => k.symbol === l.symbol && k.quantity === l.quantity))
  return legs.every(known) ? legs.reduce((a, l) => a + l.quantity, 0) : undefined
}

/** "4 of 10 filled", or nothing when nothing did. */
export function filledText(v: OrderVersion & Partial<Legs>): string {
  const o = v.legs ? wholeOrder({ ...v, legs: v.legs }) : v
  const filled = executedOf(o)
  if (filled <= QTY_EPS) return ''
  const total = sizeOf(v)
  return `${quantityText(filled)}${total ? ` of ${quantityText(total)}` : ''} filled`
}

/**
 * THE test of whether an order proves anything: its reports disagree or its last one is incomplete (`uncertain`), or
 * tastytrade says it has no such order. Only one that is confirmed says something about another order or makes a result a success.
 */
export const isUnconfirmed = (v: OrderVersion) => !!(v.uncertain || v.notFound)
/** What to add to a status shown without `orderStatusText`. */
export const unconfirmedText = (v: OrderVersion) => (isUnconfirmed(v) ? ', unconfirmed' : '')

/** `orderStatus` in words: a finished order that filled in part says so ("Rejected, 1 of 2 filled"), and one whose reports disagree says that too ("Live, unconfirmed", "Cancelled, 4 of 10 filled, unconfirmed"). */
export function orderStatusText(v: OrderVersion & Partial<Legs>): string {
  const status = orderStatus(v) || 'Status unknown'
  return [status, status !== 'Filled' && isTerminal(status) && filledText(v)].filter(Boolean).join(', ') + unconfirmedText(v)
}
