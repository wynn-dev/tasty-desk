// One order action (the ticket, or a price change) as an explicit state
// machine. Pure; unit tested. The order itself lives on the server: a review
// stores it as an intent, and sending names that intent, never the draft.
//
//   editing ──review──▶ reviewing ──ok──▶ reviewed(intent) ──send──▶ sending ──▶ sent(intent)
//      ▲                    │ not ok          │    ▲                    │
//      │                    ▼                 │    └── nothing went out ┘
//      └──── any edit ── failed ◀── expired ──┘
//
// - Any edit returns to `editing` and drops the review.
// - A second tap while sending is ignored.
// - A review that arrives after an edit or a newer review (stale `seq`) is ignored.
// - A review is sent once. After that only the server says what happened:
//   `sent` follows the intent. While its outcome is still `reviewed` the answer
//   got lost and the outcome is unknown.
import { INTENT_OUTCOMES, type OrderIntent } from '@tasty-desk/core/types'

export type Phase =
  | { kind: 'editing' }
  | { kind: 'reviewing'; seq: number; note?: string }
  /** nothing to send: the checks or the dry run said no, or the review expired */
  | { kind: 'failed'; messages: string[]; intent?: OrderIntent }
  | Reviewed
  | { kind: 'sending'; intent: OrderIntent; label: string }
  | Sent

/** `note`, in any phase: why the last try to send did not go out. */
export type Reviewed = { kind: 'reviewed'; intent: OrderIntent; label: string; note?: string }
export type Sent = { kind: 'sent'; intent: OrderIntent; label: string; note?: string }

export type FlowEvent =
  | { type: 'edit' }
  | { type: 'review'; seq: number; note?: string }
  | { type: 'reviewed'; seq: number; intent: OrderIntent; label: string; note?: string }
  | { type: 'reviewFailed'; seq: number; messages: string[] }
  | { type: 'expired'; id: string }
  | { type: 'send' }
  /** nothing went out this time (prompt cancelled, not connected, refused before sending) */
  | { type: 'notSent'; note: string; expired?: boolean }
  /** the server answered the send */
  | { type: 'answered'; intent: OrderIntent }
  /** the send went out and its answer never came */
  | { type: 'lost'; note?: string }
  /** the server reported an intent (event, or fetched after a reconnect) */
  | { type: 'intent'; intent: OrderIntent }

/** Sent, but the server has not said what became of it. */
export const isLost = (p: Phase): p is Sent => p.kind === 'sent' && p.intent.outcome === 'reviewed'

export const canSend = (p: Phase): p is Reviewed => p.kind === 'reviewed'

const reasons = (i: OrderIntent): string[] => {
  const errs = i.dryRun?.errors.map((e) => e.message).filter(Boolean) ?? []
  return errs.length ? errs : [i.error ?? 'The review did not pass']
}

const expired = (note?: string): Phase => ({ kind: 'failed', messages: [...(note ? [note] : []), 'The review expired. Review again.'] })

export function step(p: Phase, e: FlowEvent): Phase {
  switch (e.type) {
    case 'edit':
      // a send in flight cannot be recalled: keep showing it until it resolves
      return p.kind === 'sending' || p.kind === 'editing' ? p : { kind: 'editing' }
    case 'review':
      return p.kind === 'sending' ? p : { kind: 'reviewing', seq: e.seq, ...(e.note ? { note: e.note } : {}) }
    case 'reviewed':
      if (p.kind !== 'reviewing' || p.seq !== e.seq) return p
      if (e.intent.outcome !== 'reviewed') return { kind: 'failed', messages: [...(e.note ? [e.note] : []), ...reasons(e.intent)], intent: e.intent }
      return { kind: 'reviewed', intent: e.intent, label: e.label, ...(e.note ? { note: e.note } : {}) }
    case 'reviewFailed':
      return p.kind === 'reviewing' && p.seq === e.seq ? { kind: 'failed', messages: e.messages } : p
    case 'expired':
      return p.kind === 'reviewed' && p.intent.id === e.id ? expired(p.note) : p
    case 'send':
      return canSend(p) ? { kind: 'sending', intent: p.intent, label: p.label } : p
    case 'notSent':
      if (p.kind !== 'sending') return p
      if (p.intent.outcome === 'expired') return expired()
      if (p.intent.outcome !== 'reviewed') return { kind: 'sent', intent: p.intent, label: p.label }
      if (e.expired) return expired()
      return { kind: 'reviewed', intent: p.intent, label: p.label, note: e.note }
    case 'answered':
      return p.kind === 'sending' && p.intent.id === e.intent.id ? { kind: 'sent', intent: newer(p.intent, e.intent), label: p.label } : p
    case 'lost':
      return p.kind === 'sending' ? { kind: 'sent', intent: p.intent, label: p.label, note: e.note } : p
    case 'intent': {
      if (!('intent' in p) || p.intent?.id !== e.intent.id || p.kind === 'failed') return p
      const intent = newer(p.intent, e.intent)
      if (intent === p.intent) return p
      if (p.kind === 'reviewed' && intent.outcome === 'expired') return expired(p.note)
      if (p.kind === 'reviewed' && intent.outcome !== 'reviewed') return { kind: 'sent', intent, label: p.label }
      return { ...p, intent, ...(p.kind === 'sent' && intent.outcome !== 'reviewed' ? { note: undefined } : {}) }
    }
  }
}

/** Events and answers can cross on the wire: never go back to an older state, nor to a report that does not say what happened. */
function newer(a: OrderIntent, b: OrderIntent): OrderIntent {
  return INTENT_OUTCOMES.includes(b.outcome) && b.updatedAt >= a.updatedAt ? b : a
}
