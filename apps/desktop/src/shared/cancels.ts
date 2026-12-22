import type { OrderIntent } from './types'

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

/**
 * A cancel this device sent whose orders filled, partly filled or ended some
 * other way, and which the owner has not dismissed as shown now.
 */
export function unseenCancelResult(i: OrderIntent, deviceId: string | undefined): boolean {
  if (i.operation !== 'cancel' || !endedOtherwise(i)) return false
  if (i.principal.kind !== 'device' || i.principal.id !== deviceId) return false
  return !acknowledgement(i, deviceId)
}

/**
 * The results to show, newest first. A cancel and a later one of the same
 * order(s) this device sent report the same fill, so only the later one is
 * shown, unless it no longer listed every order of the earlier one; `covers` are all the cancels a notice stands for. A retry from
 * another device hides nothing here: it is not reported on this one.
 */
export function cancelResults(all: OrderIntent[], deviceId: string | undefined): { intent: OrderIntent; covers: OrderIntent[] }[] {
  const target = (i: OrderIntent) => JSON.stringify([i.env, i.accountNumber, i.targetOrderId, i.targetComplexOrderId])
  const mine = all.filter((i) => i.operation === 'cancel' && endedOtherwise(i) && i.principal.kind === 'device' && i.principal.id === deviceId)
  const lists = (j: OrderIntent, i: OrderIntent) => (i.broker?.orders ?? []).every((o) => j.broker?.orders.some((x) => x.id === o.id))
  const retry = (i: OrderIntent) => mine.find((j) => j.createdAt > i.createdAt && target(j) === target(i) && lists(j, i))
  const unseen = all.filter((i) => unseenCancelResult(i, deviceId))
  const last = (i: OrderIntent): OrderIntent => {
    const next = retry(i)
    return next ? last(next) : i
  }
  return unseen
    .filter((i) => !retry(i))
    .sort((a, b) => b.createdAt - a.createdAt)
    .map((intent) => ({ intent, covers: unseen.filter((i) => last(i) === intent) }))
}
