import { sameNotice, wasSeen, withSeen, type BracketExits, type BracketFacts, type ExitName, type LostExit } from '@tasty-desk/core/brackets'
import { ERR, RpcError, workingOrder } from '@tasty-desk/protocol'
import { acknowledgement, cancelWaiting, neverSent, unseenCancelResult, unseenFailure, type CancelTarget } from '@shared/cancels'
import { lostId, type OrderResult } from '@shared/results'
import type { CancelResult, Env, OrderIntent } from '@shared/types'

// Order actions whose answer was lost (finding 13). The outcome is unknown
// until the server shows it: never "not sent", and never offered again.

/** Answers that prove the server did not send this action. Anything else may have gone out. */
const REFUSALS = new Set<string>([ERR.forbidden, ERR.readOnly, ERR.rateLimited, ERR.notConnected, ERR.badRequest, ERR.notFound, ERR.unknownMethod])

/** A definite refusal before anything was sent (also: this app's own lock and Touch ID checks). */
export const notSent = (e: unknown) => !(e instanceof RpcError) || REFUSALS.has(e.code)

/**
 * A send as it went out: kept on disk until its order has ended and a failure is seen. It
 * belongs to the server and the device it was sent as, so a restart, pairing
 * again and a time with another server do not lose it.
 */
export interface SentAction {
  /** the server's id of the reviewed intent */
  id: string
  sentAt: number
  /** absent in what an older version stored before the server had told its id */
  serverId?: string
  accountNumber: string
  operation: OrderIntent['operation']
  env: Env
  deviceId: string
  summary: string[]
  target?: CancelTarget
  /** when nothing was left to wait for or to see, though the order may still work, or a cancel turn out to have filled; see `keptSend` */
  settledAt?: number
  /** how it failed, not dismissed yet */
  failed?: { outcome: OrderIntent['outcome']; error?: string }
  /** the result the owner last dismissed: only something newer is shown again, whichever device this computer is by then */
  dismissed?: { at: number; outcome: OrderIntent['outcome']; result?: CancelResult; filled: number }
  /** a bracket: since when its entry is known to have ended without a fill, and nothing works any more */
  endedAt?: number
  /** a bracket: what is known of its orders beside its own record */
  exits?: BracketFacts
  /** the exits it lost, not dismissed yet */
  lost?: LostExit[]
  /** and those whose loss was dismissed, with the orders that had ended by then: another one is news */
  lostSeen?: Partial<Record<ExitName, string[]>>
}

const filledOf = (i: OrderIntent) => (i.broker?.orders ?? []).reduce((sum, o) => sum + (o.filledQuantity ?? 0), 0)

/** What dismissing `i` as it is shown dismisses. */
const dismissal = (i: OrderIntent, at: number): SentAction['dismissed'] => ({ at, outcome: i.outcome, result: i.broker?.cancelResult, filled: filledOf(i) })

/** Is this what was dismissed: the same outcome, and no more filled? The one rule for what a dismissal hides. */
const covers = (d: SentAction['dismissed'], i: OrderIntent) => !!d && d.outcome === i.outcome && (i.outcome === 'unknown' || d.result === i.broker?.cancelResult) && filledOf(i) <= d.filled

/** A one-call cancel of an older version, whose answer was lost: that knew only its own request id, not the server's id. */
const OLD_CANCEL = 'local-'
/** The request id it was sent with, if it is one of those. */
export const oldRequest = (id: string) => (id.startsWith(OLD_CANCEL) ? id.slice(OLD_CANCEL.length) : undefined)

/** The sends (or results) of this server. One with no server named belongs to whichever is paired. */
export const sentTo = <A extends SentAction | OrderResult>(sent: A[], serverId: string | undefined) => sent.filter((a) => !a.serverId || !serverId || a.serverId === serverId)

const shownLost = (a: SentAction | undefined) => (a?.lost?.length ? a.lost : undefined)

/** The stand-in for a send until the server shows what happened: how it failed if that is known, else unknown. */
export function standIn(a: SentAction, error = 'Its outcome is not known until the server says what became of it. It is never sent again by itself.'): OrderIntent {
  const i: OrderIntent = {
    id: a.id,
    accountNumber: a.accountNumber,
    env: a.env,
    operation: a.operation,
    principal: { kind: 'device', id: a.deviceId },
    createdAt: a.sentAt,
    expiresAt: a.sentAt,
    targetOrderId: a.target?.orderId,
    targetComplexOrderId: a.target?.complexOrderId,
    summary: a.summary,
    warnings: [],
    review: 'reviewed',
    // a bracket that lost an exit was accepted
    outcome: a.failed?.outcome ?? (a.lost?.length ? 'accepted' : 'unknown'),
    error: a.failed ? a.failed.error : a.lost?.length ? undefined : error,
    lostExits: shownLost(a),
    own: true,
    followed: true,
    // the oldest possible version: whatever the server says later replaces it
    updatedAt: 0
  }
  return { ...i, acknowledgedAt: covers(a.dismissed, i) ? a.dismissed!.at : undefined }
}

/**
 * The state to show after `error`: what the server already reported if that
 * settles it, else unknown. It keeps the version (`updatedAt`) it was made
 * from, so the server's next word on this intent replaces it.
 */
export function afterLostAnswer(known: OrderIntent, error: string): OrderIntent {
  if (known.outcome !== 'reviewed' && known.outcome !== 'pending') return known
  return { ...known, dispatch: 'unknown', outcome: 'unknown', error }
}

/**
 * The server still shows a review whose send this app got no answer to: that
 * is not proof it was not sent, until the review has expired (the server
 * refuses to send it from then on).
 */
export function withLostAnswer(prev: OrderIntent | undefined, next: OrderIntent, now = Date.now()): OrderIntent {
  if ((prev?.outcome !== 'unknown' && !prev?.wasUnknown) || next.outcome !== 'reviewed') return next
  if (now > next.expiresAt) return { ...next, outcome: 'expired', error: 'The server never sent it.' }
  return { ...next, dispatch: 'unknown', outcome: 'unknown', error: prev.error }
}

/**
 * What the server just reported, as this app shows it after `prev`. This
 * device's acknowledgement (`me`) is of what it was shown, so it is held
 * against that: hiding "unknown" hides neither a refusal nor an expiry after it.
 * `sent`: this computer sent it, maybe as the device it was before it was paired again;
 * what was dismissed then stays dismissed, unless the server still counts the order as a close:
 * then only the server knows whether this device has yet to dismiss it.
 */
export function shownIntent(prev: OrderIntent | undefined, raw: OrderIntent, me: string | undefined, sent: SentAction | undefined, now = Date.now()): OrderIntent {
  const i = withLostAnswer(prev, raw, now)
  const ack = acknowledgement(i, me)
  const own = !!sent || !!prev?.own || (!!me && raw.principal.kind === 'device' && raw.principal.id === me)
  const dismissed = i.stillCounts ? undefined : [sent?.dismissed, prev?.acknowledgedAt ? dismissal(prev, prev.acknowledgedAt) : undefined].find((d) => covers(d, i))
  return { ...i, acknowledgedAt: ack?.at ?? dismissed?.at, acknowledgedBy: ack?.by, own: own || undefined, followed: !!sent || undefined, lostExits: shownLost(sent), wasUnknown: (own && (prev?.wasUnknown || prev?.outcome === 'unknown')) || undefined }
}

/**
 * What to show when the server answers that it has no intent with an id it
 * gave out itself (never so for an older version's cancel). An outcome already
 * known stands. The simulator forgets them when it is restarted: nothing is
 * left to wait for. On a real account this proves nothing about the order.
 */
export function noRecord(i: OrderIntent, serverEnv: string | undefined): Partial<OrderIntent> {
  if (!['unknown', 'pending'].includes(i.outcome) && !(i.operation === 'cancel' && cancelWaiting(i))) return {}
  if (i.env === 'mock' && serverEnv === 'mock' && !oldRequest(i.id))
    return { gone: true, outcome: 'unknown', error: 'The simulator was restarted; this order no longer exists.', cancelAgain: undefined, acknowledgedAt: undefined }
  const what = i.operation === 'cancel' ? 'cancel' : i.operation === 'replace' ? 'change' : 'order'
  return { outcome: 'unknown', error: `What became of this ${what} can't be checked from this pairing. Look at the order's own status in Orders.`, cancelAgain: undefined, lastCheckAt: Date.now(), lastCheckComplete: false }
}

/** What became of a send is known, and the owner has seen what needs to be: a failure, or a cancel whose order filled or ended otherwise. */
export const resultSeen = (i: OrderIntent) => !['reviewed', 'pending', 'unknown'].includes(i.outcome) && !(i.operation === 'cancel' && cancelWaiting(i)) && !unseenFailure(i) && !unseenCancelResult(i)

/**
 * The stored bracket `a`, by what is known of its exits now: `x` (undefined: nothing is
 * stored of it any more). While more is about to be heard of them nothing new is said.
 * What was said stays, whatever came since, until it is dismissed, an order of that exit
 * works again or an exit filled in full.
 * It is kept while an exit can still be lost, or was and nobody dismissed it. When it ended
 * without a fill nothing is lost, but a fill can be heard of late, so it is then kept for as
 * long as a cancel is. `sure`: all there is to know was read; without that none is forgotten.
 */
export function followed(a: SentAction, x: BracketExits, sure: boolean, now = Date.now()): SentAction | undefined {
  const said = (l: LostExit) => !!a.lost?.some((y) => sameNotice(y, l))
  const lost = [...x.lost.filter((l) => said(l) || (!x.wait && !wasSeen(a.lostSeen, l))), ...x.excused.filter(said)]
  const over = x.over && !x.wait && !lost.length && !a.failed
  const endedAt = over && !x.filled ? (a.endedAt ?? now) : undefined
  if (over && sure && (x.filled || now - endedAt! > FORGET_MS)) return undefined
  return JSON.stringify([x.facts, lost, endedAt]) === JSON.stringify([a.exits, a.lost, a.endedAt]) ? a : { ...a, exits: x.facts, lost, endedAt }
}

/** These losses were seen, as they were said then. */
export const seenLost = (a: SentAction, ids: string[]): SentAction => {
  const seen = (a.lost ?? []).filter((x) => ids.includes(lostId(a.id, x)))
  return seen.length ? { ...a, lost: a.lost!.filter((x) => !seen.includes(x)), lostSeen: seen.reduce(withSeen, a.lostSeen ?? {}) } : a
}

/** What is stored of a send of the reviewed intent `i`, sent as `deviceId`. */
export const sentAction = (i: OrderIntent, serverId: string | undefined, deviceId: string, sentAt: number): SentAction => ({
  id: i.id,
  sentAt,
  serverId,
  deviceId,
  accountNumber: i.accountNumber,
  operation: i.operation,
  env: i.env,
  summary: i.summary,
  target: { accountNumber: i.accountNumber, orderId: i.targetOrderId, complexOrderId: i.targetComplexOrderId }
})

const FORGET_MS = 30 * 24 * 3600_000

/**
 * The one rule for what stays stored of this computer's send `a` (undefined:
 * nothing is). `heard`: the intent as its server now has it, or that the
 * server does not know it. Without an answer nothing changes.
 *
 * The server can learn of a fill long after it said "cancelled", however often
 * it said so, or more of it after it was dismissed. So a cancel that filled is
 * always stored, with what was dismissed of it, and one that ended without a
 * fill until it still says so after 30 days; either goes once it settled and
 * the server it went to no longer knows it.
 *
 * An accepted order or change can still be rejected, so it is stored until the
 * order has ended, and a failure until it is dismissed. When a bracket is no
 * longer needed is for `followed` to say.
 */
export function keptSend(a: SentAction | undefined, heard: OrderIntent | 'not found', serverId?: string, now = Date.now()): SentAction | undefined {
  if (heard === 'not found') return a?.settledAt && a.serverId && !a.lost?.length ? undefined : a
  if (unseenCancelResult(heard)) a ??= sentAction(heard, serverId, heard.principal.id, heard.createdAt)
  if (a && heard.acknowledgedAt && !covers(a.dismissed, heard)) a = { ...a, dismissed: dismissal(heard, now) }
  const failed = unseenFailure(heard) ? { outcome: heard.outcome, error: heard.error ?? heard.broker?.rejectReason } : undefined
  if (a && (a.failed?.outcome !== failed?.outcome || a.failed?.error !== failed?.error)) a = { ...a, failed }
  if (!resultSeen(heard)) return a?.settledAt ? { ...a, settledAt: undefined } : a
  if (heard.operation === 'cancel' || heard.operation === 'bracket' ? neverSent(heard) : !workingOrder(heard)) return undefined
  if (a && !a.settledAt) return { ...a, settledAt: now }
  return heard.operation === 'cancel' && a?.settledAt && !a.dismissed?.filled && now - a.settledAt > FORGET_MS ? undefined : a
}

/** The stored sends that can be read; anything else is left out. */
export const readSent = (raw: unknown): SentAction[] =>
  (Array.isArray(raw) ? raw : []).filter(
    (a) => a && [a.id, a.accountNumber, a.operation, a.env, a.deviceId].every((x) => typeof x === 'string') && Number.isFinite(a.sentAt) && Array.isArray(a.summary) && typeof a.summary[0] === 'string'
  )
