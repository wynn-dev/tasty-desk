// What stands beside the server's own list of what a cancel ends: the other
// thing that can be ended from here, and the positions it leaves without a stop.
import type { Order, OrderIntent, Position } from '@tasty-desk/core/types'
import type { CancelTarget } from './orders'
import { exitsOf } from './positionTrack'

/**
 * Of an order in a bracket more of which works: only it, or all of the bracket.
 * `from`: the order the sheet was opened from, once it lists its bracket.
 * Nothing to choose for another cancel after one with an unknown outcome: the
 * server says what that can be for.
 */
export function cancelChoice(target: CancelTarget, from: string | undefined, working: readonly Order[]): { order: CancelTarget; bracket: CancelTarget; from: string } | undefined {
  const { accountNumber, after } = target
  const orderId = target.orderId ?? from
  const group = working.find((o) => o.accountNumber === accountNumber && o.id === orderId)?.complexOrderId
  if (after || !orderId || !group || (target.complexOrderId && target.complexOrderId !== group)) return undefined
  if (!working.some((o) => o.accountNumber === accountNumber && o.complexOrderId === group && o.id !== orderId)) return undefined
  return { order: { accountNumber, orderId }, bracket: { accountNumber, complexOrderId: group }, from: orderId }
}

/** The positions whose last working stop is on the server's list. */
export function stopsLost(i: OrderIntent, positions: readonly Position[], working: readonly Order[], uncertain: (o: Order) => boolean = () => false): Position[] {
  const ends = new Set([i.targetOrderId, ...(i.broker?.orders ?? []).filter((o) => o.role === 'target').map((o) => o.id)])
  return positions.filter((p) => {
    if (p.accountNumber !== i.accountNumber || !p.quantity) return false
    const stops = exitsOf(p, working, [], uncertain).exits.filter((e) => e.kind === 'Stop')
    return stops.some((e) => ends.has(e.order.id)) && !stops.some((e) => !ends.has(e.order.id) && e.state === 'Working')
  })
}
