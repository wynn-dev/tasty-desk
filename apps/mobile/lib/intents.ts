// What the server says about this account's order actions: every intent it
// reported (sent, unknown, settled) and its alarms. The server decides each
// outcome; nothing here guesses or resends.
import { isTerminal, orderStatus, orderStatusText } from '@tasty-desk/core/orderStatus'
import type { CancelResult, Order, OrderIntent, ServerAlarm } from '@tasty-desk/core/types'
import { createStore } from './store'

/** Newest first. */
export const intents = createStore<OrderIntent[]>([])
export const alarms = createStore<ServerAlarm[]>([])

const KEEP = 200
const unresolved = (i: OrderIntent) => i.outcome === 'unknown' || i.outcome === 'pending'

/** Take in what the server reported. An older state never replaces a newer one. */
export function putIntents(...list: OrderIntent[]) {
  intents.set((prev) => {
    const by = new Map(prev.map((i) => [i.id, i]))
    for (const i of list) {
      const old = by.get(i.id)
      // `reviewed` also comes back while a send is still on its way: it never replaces what came after
      if (old && (i.updatedAt < old.updatedAt || (i.outcome === 'reviewed' && old.outcome !== 'reviewed'))) continue
      by.set(i.id, i)
    }
    const all = [...by.values()].sort((a, b) => b.createdAt - a.createdAt)
    return all.filter((i, n) => n < KEEP || unresolved(i))
  })
}

/** The send went out and its answer was lost: unknown until the server reports the intent. */
export function putLost(i: OrderIntent) {
  putIntents({ ...i, outcome: 'unknown' })
}

/** Being sent, or outcome unknown and not acknowledged on this phone. */
export const isOpen = (i: OrderIntent, deviceId: string | undefined) =>
  i.outcome === 'pending' || (i.outcome === 'unknown' && !i.acknowledgements?.some((a) => a.by === deviceId))

/** Whether a bracket's cancel is about this order of it: the server lists the ones it is, and not what was done before it. */
function reached(i: OrderIntent, o: Order): boolean {
  const known = i.broker?.orders ?? []
  if (known.length) return known.some((x) => x.id === o.id)
  return !isTerminal(o.status)
}

/** The latest cancel that acted on this order: its own, or its bracket's. */
export function cancelOf(list: OrderIntent[], o: Order): OrderIntent | undefined {
  return list.find(
    (i) =>
      i.operation === 'cancel' &&
      i.accountNumber === o.accountNumber &&
      (i.targetOrderId === o.id || (!!o.complexOrderId && i.targetComplexOrderId === o.complexOrderId && reached(i, o))) &&
      i.outcome !== 'reviewed'
  )
}

const CANCEL_RESULT: Record<CancelResult, string> = {
  requested: 'cancel requested',
  cancelled: 'cancelled',
  filled: 'FILLED before the cancel took effect',
  partial: 'partly filled, rest cancelled',
  mixed: 'bracket ended mixed (some filled, some cancelled): check positions',
  other: 'ended without a confirmed cancel (expired, rejected or removed)'
}

/** What a sent action came to, in words, and whether it went as asked. (`reviewed`: sent, and the answer was lost.) */
export function outcomeOf(i: OrderIntent): { text: string; tone: 'ok' | 'wait' | 'bad' } {
  const why = i.error ? `: ${i.error}` : ''
  const result = i.operation === 'cancel' ? i.broker?.cancelResult : undefined
  if (i.outcome === 'pending') return { text: 'Sending…', tone: 'wait' }
  if (i.outcome === 'unknown' || i.outcome === 'reviewed') return { text: 'Outcome unknown. The server is checking; it is never resent.', tone: 'wait' }
  if (result && result !== 'requested') return { text: `Cancel: ${CANCEL_RESULT[result]}${filled(i)}`, tone: result === 'cancelled' ? 'ok' : 'bad' }
  if (i.outcome === 'settled') return { text: 'Cancel outcome unknown, but the order is done', tone: 'bad' }
  if (i.outcome === 'accepted') {
    if (i.operation === 'cancel') return { text: 'Cancel requested', tone: 'ok' }
    const b = i.broker
    const order = b?.orders.find((o) => o.id === b.orderId)
    const suffix = b?.orderId ? ` · order ${b.orderId}` : ''
    const status = order ? orderStatus(order) : b?.status
    if (isTerminal(status)) return { text: `${order ? orderStatusText(order) : status}${suffix}`, tone: status === 'Filled' ? 'ok' : 'bad' }
    if (order?.filledQuantity) return { text: `${order.filledQuantity}${order.quantity ? ` of ${order.quantity}` : ''} filled${suffix}`, tone: 'wait' }
    return { text: `Sent${suffix}`, tone: 'ok' }
  }
  if (i.outcome === 'rejected') return { text: `Rejected${why || (i.broker?.rejectReason ? `: ${i.broker.rejectReason}` : '')}`, tone: 'bad' }
  if (i.outcome === 'expired') return { text: 'Not sent: the review expired', tone: 'bad' }
  return { text: `Not sent${why}`, tone: 'bad' }
}

function filled(i: OrderIntent): string {
  const some = (i.broker?.orders ?? []).filter((o) => o.filledQuantity)
  return some.length ? ` (${some.map((o) => `#${o.id} filled ${o.filledQuantity}${o.quantity ? ` of ${o.quantity}` : ''}`).join(', ')})` : ''
}

export function clearIntents() {
  intents.set([])
  alarms.set([])
}
