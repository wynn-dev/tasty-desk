import type { OrderIntent } from './types'

/** Statuses where an order is still working at the exchange (or about to be). */
export const WORKING = new Set(['Received', 'Routed', 'In Flight', 'Live', 'Cancel Requested', 'Replace Requested', 'Contingent'])

/** What a cancel is aimed at: one order, or a whole complex order (bracket). */
export interface CancelTarget {
  accountNumber: string
  orderId?: string
  complexOrderId?: string
}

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

/** Why an order action did not happen, if it definitely did not (unknown and still-being-cancelled are not failures, nor is a cancel whose order ended). */
export function cancelFailure(i: OrderIntent): string | undefined {
  if (['accepted', 'pending', 'unknown', 'settled'].includes(i.outcome) || endedOtherwise(i)) return undefined
  return `${i.outcome}${i.error ? `: ${i.error}` : i.broker?.rejectReason ? `: ${i.broker.rejectReason}` : ''}`
}

/** This device's action was shown as unknown and then turned out to have failed, and nobody has dismissed that yet. */
export const unseenFailure = (i: OrderIntent) => !!i.wasUnknown && !i.acknowledgedAt && !!cancelFailure(i)

/** A cancel not known to be done yet: being sent, or requested and not confirmed. */
export const cancelWaiting = (i: OrderIntent) => i.outcome === 'pending' || (i.outcome === 'accepted' && (i.broker?.cancelResult ?? 'requested') === 'requested')

/** The intent an id stands for: the server's record once it has replaced this app's stand-in. */
export function followed(intents: ReadonlyMap<string, OrderIntent>, id: string): OrderIntent | undefined {
  const i = intents.get(id)
  return (i?.replacedBy && intents.get(i.replacedBy)) || i
}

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
