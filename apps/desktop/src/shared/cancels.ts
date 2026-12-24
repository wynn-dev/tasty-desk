import { endedOtherwise } from '@tasty-desk/core/cancels'
import type { OrderIntent } from './types'

export { acknowledgement, endedOtherwise, shownVersion } from '@tasty-desk/core/cancels'

/** What a cancel is aimed at: one order, or a whole complex order (bracket). */
export interface CancelTarget {
  accountNumber: string
  orderId?: string
  complexOrderId?: string
}

/** One target of a cancel: the server's review of it, then what became of it. `error`: there is no such review, or it was definitely not sent. */
export interface CancelItem {
  target: CancelTarget
  intent?: OrderIntent
  error?: string
}

/** The orders a reviewed cancel ends, in the server's words, one line each. */
export const cancelLines = (i: OrderIntent): string[] => i.summary.slice(i.targetComplexOrderId ? 0 : 1, -1)

/** One cancel in the words its confirmation had. */
export const cancelLabel = (r: CancelItem): string =>
  r.intent ? cancelLines(r.intent).join(', ') : r.target.orderId ? `Order #${r.target.orderId}` : `Bracket #${r.target.complexOrderId}`

/** What reviewed cancels end, per account: exactly the server's lists. For the dialog and for Touch ID. */
export function cancelGroups(intents: OrderIntent[]): { title: string; lines: string[] }[] {
  return [...new Set(intents.map((i) => i.accountNumber))].map((account) => {
    const mine = intents.filter((i) => i.accountNumber === account)
    const n = mine.reduce((sum, i) => sum + (i.broker?.orders.length ?? 0), 0)
    return { title: `${n} order${n === 1 ? '' : 's'} on ${account}`, lines: mine.flatMap(cancelLines) }
  })
}

/** "Refused: Too late": what happened, then why, and neither twice. */
export function outcomeWords(what: string, why?: string): string {
  const reason = why?.trim().replace(new RegExp(`^${what}: *`, 'i'), '').replace(/\.$/, '')
  return reason && reason.toLowerCase() !== what.toLowerCase() ? `${what}: ${reason}` : what
}

/** What an order action came to that did not happen, if it definitely did not (unknown and still-being-cancelled are not failures, nor is a cancel whose order ended). */
export function cancelFailure(i: OrderIntent): string | undefined {
  if (['accepted', 'pending', 'unknown', 'settled'].includes(i.outcome) || endedOtherwise(i)) return undefined
  if (i.outcome === 'expired') return i.stopped ? 'Not sent: Stopped' : 'Expired before it was sent'
  return outcomeWords(i.outcome === 'reviewed' ? 'Not sent' : i.outcome[0].toUpperCase() + i.outcome.slice(1), i.error || i.broker?.rejectReason)
}

/** A send of this computer that it still follows, or that was shown as unknown, turned out to have failed. */
export const sendFailure = (i: OrderIntent) => (!!i.followed || !!i.wasUnknown) && !!cancelFailure(i)

/** And nobody has dismissed that yet. */
export const unseenFailure = (i: OrderIntent) => sendFailure(i) && !i.acknowledgedAt

/** A cancel not known to be done yet: being sent, or requested and not confirmed. */
export const cancelWaiting = (i: OrderIntent) => i.outcome === 'pending' || (i.outcome === 'accepted' && (i.broker?.cancelResult ?? 'requested') === 'requested')

/** An action that never left the server: refused, expired or declined before it went out. */
export const neverSent = (i: OrderIntent) => ['refused', 'expired', 'denied'].includes(i.outcome)

/** A confirmed cancel that did not go out: its orders changed, or it was refused. */
export const notCancelled = (r: CancelItem) => !!r.intent && (!!r.error || neverSent(r.intent))

/**
 * A cancel this computer sent whose orders filled, partly filled or ended some
 * other way, and which the owner has not dismissed as shown now.
 */
export const unseenCancelResult = (i: OrderIntent) => i.operation === 'cancel' && endedOtherwise(i) && !!i.own && !i.acknowledgedAt

/**
 * The results to show, newest first. A cancel and a later one of the same
 * order(s) this computer sent report the same fill, so only the later one is
 * shown, unless it no longer listed every order of the earlier one; `covers` are all the cancels a notice stands for. A retry from
 * another device hides nothing here: it is not reported on this one.
 */
export function cancelResults(all: OrderIntent[]): { intent: OrderIntent; covers: OrderIntent[] }[] {
  const target = (i: OrderIntent) => JSON.stringify([i.env, i.accountNumber, i.targetOrderId, i.targetComplexOrderId])
  const mine = all.filter((i) => i.operation === 'cancel' && endedOtherwise(i) && i.own)
  const lists = (j: OrderIntent, i: OrderIntent) => (i.broker?.orders ?? []).every((o) => j.broker?.orders.some((x) => x.id === o.id))
  const retry = (i: OrderIntent) => mine.find((j) => j.createdAt > i.createdAt && target(j) === target(i) && lists(j, i))
  const unseen = all.filter(unseenCancelResult)
  const last = (i: OrderIntent): OrderIntent => {
    const next = retry(i)
    return next ? last(next) : i
  }
  return unseen
    .filter((i) => !retry(i))
    .sort((a, b) => b.createdAt - a.createdAt)
    .map((intent) => ({ intent, covers: unseen.filter((i) => last(i) === intent) }))
}
