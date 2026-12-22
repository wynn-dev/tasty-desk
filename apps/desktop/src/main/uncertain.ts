import { ERR, RpcError } from '@tasty-desk/protocol'
import { acknowledgement, unseenFailure, type CancelTarget } from '@shared/cancels'
import type { Env, OrderIntent } from '@shared/types'

// Order actions whose answer was lost (finding 13). The outcome is unknown
// until the server shows it: never "not sent", and never offered again.

/** Answers that prove the server did not send this action. Anything else may have gone out. */
const REFUSALS = new Set<string>([ERR.forbidden, ERR.readOnly, ERR.rateLimited, ERR.notConnected, ERR.badRequest, ERR.notFound, ERR.unknownMethod])

/** A definite refusal before anything was sent (also: this app's own lock and Touch ID checks). */
export const notSent = (e: unknown) => !(e instanceof RpcError) || REFUSALS.has(e.code)

/** A send as it went out: kept on disk until its result is known and seen, so a restart does not lose it. */
export interface SentAction {
  id: string
  sentAt: number
  /** the request id it was sent with, unless `id` is already the server's */
  clientRequestId?: string
  accountNumber: string
  operation: OrderIntent['operation']
  env: Env
  deviceId: string
  summary: string[]
  target?: CancelTarget
}

/** The stand-in for a send this app has no answer to: unknown until the server shows what happened. */
export function standIn(a: SentAction, error = 'The app closed before the server answered, so the outcome is unknown. It is never sent again by itself.'): OrderIntent {
  return {
    id: a.id,
    accountNumber: a.accountNumber,
    env: a.env,
    operation: a.operation,
    principal: { kind: 'device', id: a.deviceId },
    clientRequestId: a.clientRequestId,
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
export function afterLostAnswer(known: OrderIntent | undefined, action: SentAction, error: string): OrderIntent {
  if (known && known.outcome !== 'reviewed' && known.outcome !== 'pending') return known
  return { ...(known ?? standIn(action)), dispatch: 'unknown', outcome: 'unknown', error }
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
 */
export function shownIntent(prev: OrderIntent | undefined, raw: OrderIntent, me: string | undefined, now = Date.now()): OrderIntent {
  const i = withLostAnswer(prev, raw, now)
  const ack = acknowledgement(i, me)
  const mine = !!me && raw.principal.kind === 'device' && raw.principal.id === me
  return { ...i, acknowledgedAt: ack?.at, acknowledgedBy: ack?.by, wasUnknown: (mine && (prev?.wasUnknown || prev?.outcome === 'unknown')) || undefined }
}

const LOCAL = 'local-'
/** The id of the stand-in for a send whose answer, and so the server's intent id, was lost: made from the one id both sides know. */
export const localId = (clientRequestId: string) => `${LOCAL}${clientRequestId}`
export const isLocal = (id: string) => id.startsWith(LOCAL)

/**
 * What to show when the server answers that it has no intent with an id it
 * gave out itself. Only the simulator forgets them, when it is restarted:
 * nothing is left to wait for. On a real account this proves nothing.
 */
export function forgotten(i: OrderIntent, serverEnv: string | undefined, e: unknown): Partial<OrderIntent> | undefined {
  if (!(e instanceof RpcError) || e.code !== ERR.notFound || i.env !== 'mock' || serverEnv !== 'mock') return undefined
  return { gone: true, outcome: 'unknown', error: 'The simulator was restarted; this order no longer exists.', cancelAgain: undefined, acknowledgedAt: undefined }
}

/** The result of a send is known, and if it failed after it was shown as unknown, the owner has seen that. */
export const resultSeen = (i: OrderIntent) => !['reviewed', 'pending', 'unknown'].includes(i.outcome) && !unseenFailure(i)

/** The stored sends that can be read; anything else is left out. */
export const readSent = (raw: unknown): SentAction[] =>
  (Array.isArray(raw) ? raw : []).filter(
    (a) => a && [a.id, a.accountNumber, a.operation, a.env, a.deviceId].every((x) => typeof x === 'string') && Number.isFinite(a.sentAt) && Array.isArray(a.summary) && typeof a.summary[0] === 'string' && (!isLocal(a.id) || a.id === localId(a.clientRequestId))
  )
