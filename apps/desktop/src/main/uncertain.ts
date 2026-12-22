import { ERR, RpcError } from '@tasty-desk/protocol'
import type { CancelTarget } from '@shared/cancels'
import type { Env, OrderIntent } from '@shared/types'

// Order actions whose answer was lost (finding 13). The outcome is unknown
// until the server shows it: never "not sent", and never offered again.

/** Answers that prove the server did not send this action. Anything else may have gone out. */
const REFUSALS = new Set<string>([ERR.forbidden, ERR.readOnly, ERR.rateLimited, ERR.notConnected, ERR.badRequest, ERR.notFound, ERR.unknownMethod])

/** A definite refusal before anything was sent (also: this app's own lock and Touch ID checks). */
export const notSent = (e: unknown) => !(e instanceof RpcError) || REFUSALS.has(e.code)

export interface LostAction {
  id: string
  /** the request id it was sent with, unless `id` is already the server's */
  clientRequestId?: string
  accountNumber: string
  operation: OrderIntent['operation']
  env: Env
  deviceId: string
  summary: string[]
  target?: CancelTarget
}

/** An intent this app has no record of, for an action whose answer was lost. */
function blank(a: LostAction): OrderIntent {
  const now = Date.now()
  return {
    id: a.id,
    accountNumber: a.accountNumber,
    env: a.env,
    operation: a.operation,
    principal: { kind: 'device', id: a.deviceId },
    clientRequestId: a.clientRequestId,
    createdAt: now,
    expiresAt: now,
    targetOrderId: a.target?.orderId,
    targetComplexOrderId: a.target?.complexOrderId,
    summary: a.summary,
    warnings: [],
    review: 'reviewed',
    outcome: 'unknown',
    // the oldest possible version: whatever the server says later replaces it
    updatedAt: 0
  }
}

/**
 * The state to show after `error`: what the server already reported if that
 * settles it, else unknown. It keeps the version (`updatedAt`) it was made
 * from, so the server's next word on this intent replaces it.
 */
export function afterLostAnswer(known: OrderIntent | undefined, action: LostAction, error: string): OrderIntent {
  if (known && known.outcome !== 'reviewed' && known.outcome !== 'pending') return known
  return { ...(known ?? blank(action)), dispatch: 'unknown', outcome: 'unknown', error }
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

const LOCAL = 'local-'
/** The id of the stand-in for a send whose answer, and so the server's intent id, was lost: made from the one id both sides know. */
export const localId = (clientRequestId: string) => `${LOCAL}${clientRequestId}`
export const isLocal = (id: string) => id.startsWith(LOCAL)
