import { ERR, RpcError } from '@tasty-desk/protocol'
import { acknowledgement, cancelWaiting, neverSent, unseenCancelResult, unseenFailure, type CancelTarget } from '@shared/cancels'
import type { Env, OrderIntent } from '@shared/types'

// Order actions whose answer was lost (finding 13). The outcome is unknown
// until the server shows it: never "not sent", and never offered again.

/** Answers that prove the server did not send this action. Anything else may have gone out. */
const REFUSALS = new Set<string>([ERR.forbidden, ERR.readOnly, ERR.rateLimited, ERR.notConnected, ERR.badRequest, ERR.notFound, ERR.unknownMethod])

/** A definite refusal before anything was sent (also: this app's own lock and Touch ID checks). */
export const notSent = (e: unknown) => !(e instanceof RpcError) || REFUSALS.has(e.code)

/**
 * A send as it went out: kept on disk until its result is known and seen. It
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
  /** when nothing was left to wait for or to see; see `keptSend` */
  settledAt?: number
}

/** A one-call cancel of an older version, whose answer was lost: that knew only its own request id, not the server's id. */
const OLD_CANCEL = 'local-'
/** The request id it was sent with, if it is one of those. */
export const oldRequest = (id: string) => (id.startsWith(OLD_CANCEL) ? id.slice(OLD_CANCEL.length) : undefined)

/** The sends that went out to this server. One with no server named belongs to whichever is paired. */
export const sentTo = (sent: SentAction[], serverId: string | undefined) => sent.filter((a) => !a.serverId || !serverId || a.serverId === serverId)

/** The stand-in for a send this app has no answer to: unknown until the server shows what happened. */
export function standIn(a: SentAction, error = 'Its outcome is not known until the server says what became of it. It is never sent again by itself.'): OrderIntent {
  return {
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
    outcome: 'unknown',
    error,
    // the oldest possible version: whatever the server says later replaces it
    updatedAt: 0
  }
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
 * `sent`: this computer sent it, maybe as the device it was before it was paired again.
 */
export function shownIntent(prev: OrderIntent | undefined, raw: OrderIntent, me: string | undefined, sent: boolean, now = Date.now()): OrderIntent {
  const i = withLostAnswer(prev, raw, now)
  const ack = acknowledgement(i, me)
  const own = sent || !!prev?.own || (!!me && raw.principal.kind === 'device' && raw.principal.id === me)
  return { ...i, acknowledgedAt: ack?.at, acknowledgedBy: ack?.by, own: own || undefined, wasUnknown: (own && (prev?.wasUnknown || prev?.outcome === 'unknown')) || undefined }
}

/**
 * What to show when the server answers that it has no intent with an id it
 * gave out itself (never so for an older version's cancel). The simulator
 * forgets them when it is restarted: nothing is left to wait for. On a real account this proves nothing about the order, and
 * an outcome already known stands.
 */
export function noRecord(i: OrderIntent, serverEnv: string | undefined): Partial<OrderIntent> {
  if (i.env === 'mock' && serverEnv === 'mock' && !oldRequest(i.id))
    return { gone: true, outcome: 'unknown', error: 'The simulator was restarted; this order no longer exists.', cancelAgain: undefined, acknowledgedAt: undefined }
  if (!['unknown', 'pending'].includes(i.outcome) && !(i.operation === 'cancel' && cancelWaiting(i))) return {}
  const what = i.operation === 'cancel' ? 'cancel' : i.operation === 'replace' ? 'change' : 'order'
  return { outcome: 'unknown', error: `What became of this ${what} can't be checked from this pairing. Look at the order's own status in Orders.`, cancelAgain: undefined, lastCheckAt: Date.now(), lastCheckComplete: false }
}

/** What became of a send is known, and the owner has seen what needs to be: a failure after it was unknown, or a cancel whose order filled or ended otherwise. */
export const resultSeen = (i: OrderIntent) => !['reviewed', 'pending', 'unknown'].includes(i.outcome) && !(i.operation === 'cancel' && cancelWaiting(i)) && !unseenFailure(i) && !unseenCancelResult(i)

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
 * it said so. So a cancel whose fill nobody dismissed is always stored, and
 * one that ended without a fill goes only when it is dismissed, when the server
 * it went to no longer knows it, or when it still says so after 30 days.
 */
export function keptSend(a: SentAction | undefined, heard: OrderIntent | 'not found', serverId?: string, now = Date.now()): SentAction | undefined {
  if (heard === 'not found') return a?.settledAt && a.serverId ? undefined : a
  if (unseenCancelResult(heard)) a ??= sentAction(heard, serverId, heard.principal.id, heard.createdAt)
  if (!resultSeen(heard)) return a?.settledAt ? { ...a, settledAt: undefined } : a
  if (heard.operation !== 'cancel' || neverSent(heard) || heard.acknowledgedAt) return undefined
  if (a && !a.settledAt) return { ...a, settledAt: now }
  return a?.settledAt && now - a.settledAt > FORGET_MS ? undefined : a
}

/** The stored sends that can be read; anything else is left out. */
export const readSent = (raw: unknown): SentAction[] =>
  (Array.isArray(raw) ? raw : []).filter(
    (a) => a && [a.id, a.accountNumber, a.operation, a.env, a.deviceId].every((x) => typeof x === 'string') && Number.isFinite(a.sentAt) && Array.isArray(a.summary) && typeof a.summary[0] === 'string'
  )
