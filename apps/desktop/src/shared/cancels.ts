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

/**
 * The results to show, newest first. A cancel and the other one this device
 * sent after it report the same fill, so only the later one is shown; `ids`
 * are all the cancels a notice stands for. A retry from another device hides
 * nothing here: it is not reported on this one.
 */
export function cancelResults(all: OrderIntent[], deviceId: string | undefined): { intent: OrderIntent; ids: string[] }[] {
  const retry = (i: OrderIntent) => all.find((j) => j.resendOf === i.id && endedOtherwise(j) && j.principal.kind === 'device' && j.principal.id === deviceId)
  const unseen = all.filter((i) => unseenCancelResult(i, deviceId))
  const last = (i: OrderIntent): OrderIntent => {
    const next = retry(i)
    return next ? last(next) : i
  }
  return unseen
    .filter((i) => !retry(i))
    .sort((a, b) => b.createdAt - a.createdAt)
    .map((intent) => ({ intent, ids: unseen.filter((i) => last(i) === intent).map((i) => i.id) }))
}
