// THE rule for an order that was changed: once tastytrade took on the order in
// its place it works no longer, whatever its own last report says. That it was
// cancelled can be reported long after the new order was, even after that one
// ended. One place for every list, ticket and check in every app.
import { QTY_EPS, executedOf, filledText, isDone, isTerminal, isUnconfirmed, wholeOrder, workingRank, type OrderVersion } from './orderStatus'
import type { Order, OrderIntent } from './types'

/** What an app knows to follow an order with: every account's orders, and every order action. */
export interface Seen {
  orders: readonly Order[]
  intents: readonly OrderIntent[]
}

type OrderId = Pick<Order, 'accountNumber' | 'id'>

export interface Successor {
  id: string
  /** tastytrade took it on. Else it is unknown whether it ever worked, so the order before it may still work. */
  accepted: boolean
}

/** The later of two versions: an order that ended stays ended, and what filled stays filled. */
export const later = (a: OrderVersion | undefined, b: OrderVersion | undefined) => {
  if (!a || !b) return a ?? b
  const [x, y] = [isDone(a), isDone(b)]
  return x !== y ? (x ? a : b) : executedOf(b) > executedOf(a) ? b : a
}

const keyOf = (accountNumber: string, id: string) => `${accountNumber}:${id}`

/**
 * What took the place of each order. Only a report of the new order counts, not
 * the change that was sent for it, and not one that was rejected. That
 * tastytrade accepted a change from here says that the new order was taken on
 * only once that order has a status we know and its reports are not in doubt.
 * What executed of it proves that also while they are, but not once tastytrade
 * says that it has no such order.
 */
export function replacements({ orders, intents }: Seen) {
  const states = new Map<string, OrderVersion>()
  const takenOn = new Set<string>()
  const accepted = new Set<string>()
  const after = new Map<string, Set<string>>()
  const see = (key: string, v: OrderVersion) => states.set(key, later(states.get(key), v)!)
  const link = (accountNumber: string, from: string, to: string) => {
    const key = keyOf(accountNumber, from)
    after.set(key, (after.get(key) ?? new Set()).add(to))
  }
  for (const o of orders) {
    const key = keyOf(o.accountNumber, o.id)
    see(key, wholeOrder(o))
    if (o.takenOn) takenOn.add(key)
    if (o.replacesOrderId) link(o.accountNumber, o.replacesOrderId, o.id)
  }
  for (const i of intents) {
    for (const o of i.broker?.orders ?? []) see(keyOf(i.accountNumber, o.id), o)
    const from = i.targetOrderId ?? i.broker?.originalOrderId
    const to = i.broker?.orderId
    if (i.operation !== 'replace' || i.outcome !== 'accepted' || !from || !to) continue
    link(i.accountNumber, from, to)
    accepted.add(keyOf(i.accountNumber, to))
  }

  /** Was this order taken on? Undefined when that is unknown. */
  const wasTakenOn = (accountNumber: string, id: string, path: readonly string[] = []): boolean | undefined => {
    const key = keyOf(accountNumber, id)
    // only an order that worked could be changed
    if (!path.includes(id) && [...(after.get(key) ?? [])].some((x) => wasTakenOn(accountNumber, x, [...path, id]))) return true
    const v = states.get(key)
    if (!v) return false
    // Tastytrade doesn't have it, whatever it filled before: the order it was to replace is what the list says.
    if (v.notFound) return false
    const confirmed = !isUnconfirmed(v)
    if ((confirmed && (workingRank(v.status) || v.status === 'Filled')) || executedOf(v) > QTY_EPS) return true
    if (confirmed && v.status === 'Rejected') return false
    return takenOn.has(key) || (accepted.has(key) && confirmed && isTerminal(v.status)) || undefined
  }

  const successor = ({ accountNumber, id }: OrderId): Successor | undefined => {
    const next = [...(after.get(keyOf(accountNumber, id)) ?? [])].map((x) => ({ id: x, accepted: wasTakenOn(accountNumber, x, [id]) }))
    const known = next.filter((x) => x.accepted).pop() ?? next.filter((x) => x.accepted === undefined).pop()
    return known && { id: known.id, accepted: !!known.accepted }
  }
  /** The order that took the place of one whose own end is not reported yet. */
  const replacedBy = (o: Order): string | undefined => {
    const next = isDone(o) ? undefined : successor(o)
    return next?.accepted ? next.id : undefined
  }
  /** The order that may have taken the place of this one, but nobody saw it work. */
  const maybeReplacedBy = (o: Order): string | undefined => {
    const next = isDone(o) ? undefined : successor(o)
    return next && !next.accepted ? next.id : undefined
  }
  const maybeReplacedText = (o: Order): string | undefined => {
    const by = maybeReplacedBy(o)
    if (!by) return undefined
    const v = states.get(keyOf(o.accountNumber, by))!
    const text = isDone(v) && !isUnconfirmed(v) ? unsureText(by) : `${UNSURE} · change #${by} unconfirmed`
    return isUnconfirmed(o) ? `Order unconfirmed · ${text}` : text
  }
  /** Neither ended nor replaced, as far as is known (`maybeReplacedBy`). */
  const works = (o: Order) => !isDone(o) && !replacedBy(o)
  return { successor, replacedBy, maybeReplacedBy, maybeReplacedText, works }
}

/** The orders that work: neither ended nor replaced. */
export function workingOrders(seen: Seen): Order[] {
  return seen.orders.filter(replacements(seen).works)
}

/** "Replaced by #1000003, 4 of 10 filled · its end and any last fills not reported yet": it may have filled more than is known. */
export function replacedText(order: Order, by: string): string {
  const filled = filledText(order)
  return `${isUnconfirmed(order) ? 'Order unconfirmed · ' : ''}Replaced by #${by}${filled && `, ${filled}`} · its end and any last fills not reported yet`
}

export const UNSURE = 'Not known whether it still works'
/** What a list says of an order that may have been replaced (`maybeReplacedBy`), and not that it is live. */
export const unsureText = (by: string) => `${UNSURE}: it was changed to #${by}, which ended`

/**
 * Orders as they arrive, with what only an earlier report showed: that one which
 * ended had been taken on. Every app keeps its orders through this, with one `seen`
 * for as long as it knows them.
 */
export function keepTakenOn(seen: Set<string>, orders: Order[]): Order[] {
  return orders.map((o) => {
    if (!o.replacesOrderId) return o
    const key = keyOf(o.accountNumber, o.id)
    if (o.takenOn || workingRank(o.status)) seen.add(key)
    return isDone(o) && seen.has(key) ? { ...o, takenOn: true } : o
  })
}
