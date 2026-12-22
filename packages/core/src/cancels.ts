// What a cancel came to, by the same rules and in the same words in every app.
import type { CancelResult, OrderIntent } from './types'

/** The orders ended (or partly ended) some other way than "all cancelled unfilled". */
export function endedOtherwise(i: OrderIntent): boolean {
  const r = i.broker?.cancelResult
  return r !== undefined && r !== 'requested' && r !== 'cancelled'
}

/** This device's acknowledgement, if it covers what is known now: anything newer than the version it was shown is unseen again. */
export function acknowledgement(i: OrderIntent, deviceId: string | undefined) {
  const a = i.acknowledgements?.find((x) => x.by === deviceId)
  return a && (a.seen ?? a.at) >= shownVersion(i) ? a : undefined
}

/** What an acknowledgement of this intent, as shown, covers. */
export const shownVersion = (i: OrderIntent): number => i.broker?.updatedAt ?? 0

/** What a cancel achieved, in words (the cancel request and the order's fate are separate). */
const CANCEL_RESULT_TEXT: Record<CancelResult, string> = {
  requested: 'cancel requested',
  cancelled: 'cancelled',
  filled: 'FILLED before the cancel took effect',
  partial: 'partly filled, rest cancelled',
  mixed: 'the orders ended differently',
  other: 'ended without a confirmed cancel (expired, rejected or removed)'
}

type BrokerOrder = NonNullable<OrderIntent['broker']>['orders'][number]

/** An order of a cancel as it is: "#1000 filled 5 of 10 (Cancelled)", or "#1001 Expired" when nothing filled. */
export const cancelledOrderText = (o: BrokerOrder) => `#${o.id} ${o.filledQuantity ? `filled ${o.filledQuantity}${o.quantity ? ` of ${o.quantity}` : ''} (${o.status})` : o.status}`
export const hasFill = (o: BrokerOrder) => !!o.filledQuantity || o.status === 'Filled'

/** What happened to the orders of a cancel: "partly filled, rest cancelled · #1000 filled 5 of 10 (Cancelled)". */
export function cancelResultText(i: OrderIntent): string {
  const orders = i.broker?.orders ?? []
  const result = i.broker?.cancelResult
  const check = result === 'mixed' && orders.some(hasFill) && 'check positions'
  return [result && (CANCEL_RESULT_TEXT[result] ?? result), ...orders.map(cancelledOrderText), check].filter(Boolean).join(' · ')
}
