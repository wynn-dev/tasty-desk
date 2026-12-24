// What a cancel came to, by the same rules and in the same words in every app.
import { quantityText, unconfirmedText } from './orderStatus'
import type { CancelResult, OrderIntent } from './types'

/** The orders ended (or partly ended) some other way than "all cancelled unfilled". */
export function endedOtherwise(i: OrderIntent): boolean {
  const r = i.broker?.cancelResult
  return r !== undefined && r !== 'requested' && r !== 'cancelled'
}

/**
 * This device's acknowledgement, if it covers this intent as it is now: the
 * outcome it was shown, and nothing newer. "Unknown" seen is not "never sent"
 * seen. One without an outcome (an older app's) covers what its version does.
 */
export function acknowledgement(i: OrderIntent, deviceId: string | undefined) {
  const a = i.acknowledgements?.find((x) => x.by === deviceId)
  return a && (a.outcome ?? i.outcome) === i.outcome && (a.seen ?? a.at) >= shownVersion(i) ? a : undefined
}

/** The version an acknowledgement of this intent, as shown, covers. */
export const shownVersion = (i: OrderIntent): number => i.broker?.updatedAt ?? 0

/**
 * What a cancel achieved, in words (the cancel request and the order's fate
 * are separate). How an order ended is said by its own status, never by these.
 */
const CANCEL_RESULT_TEXT: Record<CancelResult, string> = {
  requested: 'cancel requested',
  cancelled: 'cancelled',
  filled: 'FILLED before the cancel took effect',
  partial: 'partly filled',
  mixed: 'the orders ended differently',
  other: 'ended without a confirmed cancel'
}

type BrokerOrder = NonNullable<OrderIntent['broker']>['orders'][number]

/** An order of a cancel as it is: "#1000 filled 5 of 10 (Cancelled)", or "#1001 Expired" when nothing filled. */
export function cancelledOrderText(o: BrokerOrder) {
  const status = `${o.status ?? 'status unknown'}${unconfirmedText(o)}`
  return `#${o.id} ${o.filledQuantity ? `filled ${quantityText(o.filledQuantity)}${o.quantity ? ` of ${quantityText(o.quantity)}` : ''} (${status})` : status}`
}
export const hasFill = (o: BrokerOrder) => !!o.filledQuantity || o.status === 'Filled'

/** What happened to the orders of a cancel: "partly filled, rest expired · #1000 filled 5 of 10 (Expired)". */
export function cancelResultText(i: OrderIntent): string {
  const orders = i.broker?.orders ?? []
  const result = i.broker?.cancelResult
  const check = result === 'mixed' && orders.some(hasFill) && 'check positions'
  const partly = result === 'partial' && orders.find(hasFill)
  const rest = partly ? `, rest ${partly.status?.toLowerCase() ?? 'unknown'}` : ''
  return [result && `${CANCEL_RESULT_TEXT[result] ?? result}${rest}`, ...orders.map(cancelledOrderText), check].filter(Boolean).join(' · ')
}
