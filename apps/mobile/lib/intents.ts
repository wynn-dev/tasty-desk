// What the server says about this account's order actions: every intent it
// reported (sent, unknown, settled) and its alarms. The server decides each
// outcome; nothing here guesses or resends.
import { acknowledgement, cancelledOrderText, cancelResultText, endedOtherwise, hasFill } from '@tasty-desk/core/cancels'
import { isDone, isTerminal, orderStatus, orderStatusText } from '@tasty-desk/core/orderStatus'
import type { Order, OrderIntent, ServerAlarm } from '@tasty-desk/core/types'
import { createStore } from './store'

/** Newest first. */
export const intents = createStore<OrderIntent[]>([])
export const alarms = createStore<ServerAlarm[]>([])

const KEEP = 200
const unresolved = (i: OrderIntent) => i.outcome === 'unknown' || i.outcome === 'pending'
const neverSent = (i: OrderIntent) => ['reviewed', 'refused', 'expired', 'denied'].includes(i.outcome)

/**
 * A cancel that did not simply cancel: an order filled or ended some other way,
 * tastytrade refused it, or it was shown as unknown here and then never went out.
 */
const exceptional = (i: OrderIntent) =>
  i.operation === 'cancel' && (endedOtherwise(i) || (i.outcome === 'rejected' && !i.broker?.cancelResult) || (!!i.wasUnknown && neverSent(i)))

/**
 * `reviewed` also comes back while a send is on its way or its answer was lost:
 * that never replaces the outcome shown here, only what this phone hid of it.
 */
const stillReviewed = (old: OrderIntent, i: OrderIntent): OrderIntent =>
  i.outcome === 'reviewed' && old.outcome !== 'reviewed' ? { ...old, acknowledgements: i.acknowledgements, updatedAt: i.updatedAt } : i

/** Take in what the server reported. An older state never replaces a newer one. */
export function putIntents(...list: OrderIntent[]) {
  intents.set((prev) => {
    const by = new Map(prev.map((i) => [i.id, i]))
    for (const i of list) {
      const old = by.get(i.id)
      const now = !old ? i : i.updatedAt < old.updatedAt ? old : stillReviewed(old, i)
      by.set(i.id, old?.wasUnknown || i.wasUnknown ? { ...now, wasUnknown: true } : now)
    }
    const all = [...by.values()].sort((a, b) => b.createdAt - a.createdAt)
    return all.filter((i, n) => n < KEEP || unresolved(i) || exceptional(i))
  })
}

/** The send went out and its answer was lost: unknown until the server reports the intent. */
export function putLost(i: OrderIntent) {
  putIntents({ ...i, outcome: 'unknown', wasUnknown: true })
}

/**
 * Needs a notice: being sent, or unknown, or this phone's own cancel that did
 * not simply cancel, until this phone acknowledged it as it is known now.
 */
export function isOpen(i: OrderIntent, deviceId: string | undefined): boolean {
  if (i.outcome === 'pending') return true
  const mine = i.principal.kind === 'device' && i.principal.id === deviceId
  return (i.outcome === 'unknown' || (mine && exceptional(i))) && !acknowledgement(i, deviceId)
}

/** Whether a bracket's cancel is about this order of it: the server lists the ones it is, and not what was done before it. */
function reached(i: OrderIntent, o: Order): boolean {
  const known = i.broker?.orders ?? []
  if (known.length) return known.some((x) => x.id === o.id)
  return !isDone(o)
}

/** Whether this cancel is about this order: its own, or its bracket's. */
const about = (i: OrderIntent, o: Order) =>
  i.operation === 'cancel' && i.accountNumber === o.accountNumber && (i.targetOrderId === o.id || (!!o.complexOrderId && i.targetComplexOrderId === o.complexOrderId && reached(i, o)))

/** The cancel an order shows: one whose outcome is not known, else the latest that went out. */
export function cancelOf(list: OrderIntent[], o: Order): OrderIntent | undefined {
  const sent = list.filter((i) => about(i, o) && (!neverSent(i) || i.wasUnknown))
  return sent.find(unresolved) ?? sent[0]
}

/** The cancels of these orders, and those named by id, whose outcome is not known. */
export const unknownCancels = (list: OrderIntent[], orders: Order[], ids: (string | undefined)[]) =>
  list.filter((i) => i.outcome === 'unknown' && (ids.includes(i.id) || orders.some((o) => about(i, o))))

/** What a sent action came to, in words, and whether it went as asked. (`reviewed`: sent, and the answer was lost.) */
export function outcomeOf(i: OrderIntent): { text: string; tone: 'ok' | 'wait' | 'bad' } {
  const why = i.error ? `: ${i.error}` : ''
  const cancel = i.operation === 'cancel'
  const result = cancel ? i.broker?.cancelResult : undefined
  // whatever is not known of the cancel itself: what has filled is
  const fills = cancel ? (i.broker?.orders ?? []).filter(hasFill).map((o) => ` · ${cancelledOrderText(o)}`).join('') : ''
  if (i.outcome === 'pending') return { text: 'Sending…', tone: 'wait' }
  if (i.outcome === 'unknown' || i.outcome === 'reviewed') return { text: `Outcome unknown. The server is checking; it is never resent.${fills}`, tone: 'wait' }
  if (result === 'cancelled') return { text: 'Cancel: cancelled', tone: 'ok' }
  if (result && result !== 'requested') return { text: `Cancel: ${cancelResultText(i)}`, tone: 'bad' }
  if (i.outcome === 'settled') return { text: `Cancel outcome unknown, but the order is done${fills}`, tone: 'bad' }
  if (i.outcome === 'accepted') {
    if (cancel) return { text: `Cancel requested${fills}`, tone: 'ok' }
    const b = i.broker
    const order = b?.orders.find((o) => o.id === b.orderId)
    const suffix = b?.orderId ? ` · order ${b.orderId}` : ''
    const status = order ? orderStatus(order) : b?.status
    if (isTerminal(status)) return { text: `${order ? orderStatusText(order) : status}${suffix}`, tone: status === 'Filled' ? 'ok' : 'bad' }
    if (order?.filledQuantity) return { text: `${order.filledQuantity}${order.quantity ? ` of ${order.quantity}` : ''} filled${suffix}`, tone: 'wait' }
    return { text: `Sent${suffix}`, tone: 'ok' }
  }
  if (i.outcome === 'rejected') return { text: `Rejected${why || (i.broker?.rejectReason ? `: ${i.broker.rejectReason}` : '')}${fills}`, tone: 'bad' }
  if (i.outcome === 'expired') return { text: 'Not sent: the review expired', tone: 'bad' }
  return { text: `Not sent${why}`, tone: 'bad' }
}

export function clearIntents() {
  intents.set([])
  alarms.set([])
}
