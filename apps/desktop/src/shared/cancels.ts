import type { OrderIntent } from './types'

/** The orders ended (or partly ended) some other way than "all cancelled unfilled". */
export function endedOtherwise(i: OrderIntent): boolean {
  const r = i.broker?.cancelResult
  return r !== undefined && r !== 'requested' && r !== 'cancelled'
}

/**
 * A cancel this device sent whose orders filled, partly filled or ended some
 * other way, and which the owner has not dismissed since that became known.
 */
export function unseenCancelResult(i: OrderIntent, deviceId: string | undefined): boolean {
  if (i.operation !== 'cancel' || !endedOtherwise(i)) return false
  if (i.principal.kind !== 'device' || i.principal.id !== deviceId) return false
  return i.acknowledgedAt === undefined || (i.broker?.updatedAt ?? 0) > i.acknowledgedAt
}
