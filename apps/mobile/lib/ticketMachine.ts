// The order ticket as an explicit state machine. Pure; unit tested.
//
//   editing ──review──▶ reviewing ──ok──▶ reviewed(frozen request) ──send──▶ sending ──▶ result
//      ▲                    │                   │                                         │
//      └──── any edit ──────┴───────────────────┘◀──────────── edit / new order ──────────┘
//
// - A review freezes the exact request (deep-copied and frozen). Send transmits
//   that frozen request, never the live draft.
// - Any edit returns to `editing` and drops the review.
// - `send` is accepted only from `reviewed` with a passing dry run, so a second
//   tap while sending is ignored (no double submit).
// - A review result that arrives after an edit (stale `seq`) is ignored.
import type { BracketRequest, DryRunResult, OrderRequest } from '@tasty-desk/core/types'

export type FrozenRequest =
  | { kind: 'order'; accountNumber?: string; order: Readonly<OrderRequest> }
  | { kind: 'bracket'; accountNumber?: string; bracket: Readonly<BracketRequest> }

export type Outcome = 'accepted' | 'rejected' | 'unknown'

export type Reviewed = { kind: 'reviewed'; seq: number; request: FrozenRequest; summary: string; review: DryRunResult }

export type Phase =
  | { kind: 'editing' }
  | { kind: 'reviewing'; seq: number }
  | Reviewed
  | { kind: 'sending'; request: FrozenRequest; summary: string; reviewed: Reviewed }
  | { kind: 'result'; outcome: Outcome; summary: string; message: string; orderId?: string }

export type TicketEvent =
  | { type: 'edit' }
  | { type: 'review'; seq: number }
  | { type: 'reviewed'; seq: number; request: FrozenRequest; summary: string; review: DryRunResult }
  | { type: 'reviewFailed'; seq: number; message: string }
  | { type: 'send' }
  /** nothing was sent (biometric prompt cancelled, not connected): back to the review */
  | { type: 'sendAborted' }
  | { type: 'sent'; outcome: Outcome; message: string; orderId?: string }

function deepFreeze<T>(v: T): T {
  if (v && typeof v === 'object' && !Object.isFrozen(v)) {
    Object.freeze(v)
    for (const k of Object.keys(v as object)) deepFreeze((v as Record<string, unknown>)[k])
  }
  return v
}

/** A private, frozen copy: later edits to the draft cannot reach it. */
export function freeze(r: FrozenRequest): FrozenRequest {
  return deepFreeze(JSON.parse(JSON.stringify(r)) as FrozenRequest)
}

export function canSend(p: Phase): boolean {
  return p.kind === 'reviewed' && p.review.ok
}

export function step(p: Phase, e: TicketEvent): Phase {
  switch (e.type) {
    case 'edit':
      // a send in flight cannot be recalled: keep showing it until it resolves
      return p.kind === 'sending' ? p : { kind: 'editing' }
    case 'review':
      return p.kind === 'sending' ? p : { kind: 'reviewing', seq: e.seq }
    case 'reviewed':
      if (p.kind !== 'reviewing' || p.seq !== e.seq) return p
      return { kind: 'reviewed', seq: e.seq, request: freeze(e.request), summary: e.summary, review: e.review }
    case 'reviewFailed':
      if (p.kind !== 'reviewing' || p.seq !== e.seq) return p
      return {
        kind: 'reviewed',
        seq: e.seq,
        request: { kind: 'order', order: { orderType: 'Limit', timeInForce: 'Day', legs: [] } },
        summary: '',
        review: { ok: false, errors: [{ code: 'review', message: e.message }], warnings: [] }
      }
    case 'send':
      if (p.kind !== 'reviewed' || !p.review.ok) return p
      return { kind: 'sending', request: p.request, summary: p.summary, reviewed: p }
    case 'sendAborted':
      return p.kind === 'sending' ? p.reviewed : p
    case 'sent':
      if (p.kind !== 'sending') return p
      return { kind: 'result', outcome: e.outcome, summary: p.summary, message: e.message, orderId: e.orderId }
  }
}
