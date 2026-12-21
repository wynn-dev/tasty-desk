// Every order RPC the app makes goes through this module: review (dry run),
// send, cancel, change price, and agent approvals. It drives the ticket state
// machine (lib/ticketMachine.ts) and is the one place to adapt when the order
// protocol changes (explicit accountNumber per call, server-stored reviewed
// intents: `review` would keep the returned intent id in the frozen request and
// `send` would reference it; accepted / rejected / unknown / pending map onto
// `Outcome`).
import type { Order, SubmitResult } from '@tasty-desk/core/types'
import { ERR, RpcError } from '@tasty-desk/protocol'
import { call, confirmed, conn } from './conn'
import { account, positionQty } from './data'
import { ConfirmCancelled } from './device'
import { ticket } from './state'
import { createStore } from './store'
import { buildBracket, buildOrder, describeOrder, emptyDraft, validateDraft, type TicketDraft } from './ticket'
import { canSend, step, type FrozenRequest, type Outcome, type Phase, type TicketEvent } from './ticketMachine'

export const ticketPhase = createStore<Phase>({ kind: 'editing' })
const dispatch = (e: TicketEvent) => ticketPhase.set((p) => step(p, e))

/** Change the staged order. Any change drops the review. */
export function editTicket(fn: (d: TicketDraft) => TicketDraft) {
  const before = ticket.get()
  ticket.set(fn)
  if (ticket.get() !== before) dispatch({ type: 'edit' })
}

/** Start a new order (after a result, or to clear the ticket). */
export function newTicket(draft: TicketDraft = emptyDraft()) {
  ticket.set(draft)
  dispatch({ type: 'edit' })
}

function frozenFor(d: TicketDraft): FrozenRequest {
  const accountNumber = account.get()?.selected
  const bracket = buildBracket(d, positionQty)
  return bracket ? { kind: 'bracket', accountNumber, bracket } : { kind: 'order', accountNumber, order: buildOrder(d, positionQty) }
}

let seq = 0

/** Dry-run the current draft and freeze exactly what was reviewed. */
export async function review(): Promise<void> {
  const d = ticket.get()
  const n = ++seq
  dispatch({ type: 'review', seq: n })
  const errs = validateDraft(d, positionQty)
  if (errs.length) return dispatch({ type: 'reviewed', seq: n, request: frozenFor(d), summary: '', review: { ok: false, errors: errs.map((message) => ({ code: 'client', message })), warnings: [] } })
  const request = frozenFor(d)
  const summary = describeOrder(d, conn.get().status?.env, positionQty)
  try {
    const r = request.kind === 'bracket' ? await call('orders.dryRunBracket', { bracket: request.bracket }) : await call('orders.dryRun', { order: request.order })
    dispatch({ type: 'reviewed', seq: n, request, summary, review: r })
  } catch (e) {
    dispatch({ type: 'reviewFailed', seq: n, message: (e as Error).message })
  }
}

let inFlight = false

/**
 * Send the reviewed (frozen) request, confirmed with Face ID / Touch ID.
 * Ignored unless the ticket is `reviewed` with a passing review, and while a
 * send is in flight. Never retried: an unknown outcome says to check Orders.
 */
export async function send(): Promise<void> {
  const p = ticketPhase.get()
  if (inFlight || !canSend(p) || p.kind !== 'reviewed') return
  inFlight = true
  dispatch({ type: 'send' })
  try {
    const r: SubmitResult =
      p.request.kind === 'bracket'
        ? await confirmed('orders.submitBracket', { bracket: p.request.bracket as never }, p.summary)
        : await confirmed('orders.submit', { order: p.request.order as never }, p.summary)
    dispatch({
      type: 'sent',
      outcome: r.ok ? 'accepted' : 'rejected',
      message: r.ok ? `Sent${r.orderId ? ` · order ${r.orderId}` : ''}${r.verified ? ' (confirmed by lookup)' : ''}` : (r.error ?? 'Rejected'),
      orderId: r.orderId
    })
  } catch (e) {
    const { outcome, message, aborted } = classify(e)
    if (aborted) dispatch({ type: 'sendAborted' })
    else dispatch({ type: 'sent', outcome, message })
  } finally {
    inFlight = false
  }
}

/** Map a failed order call to what the user must know. */
export function classify(e: unknown): { outcome: Outcome; message: string; aborted: boolean } {
  if (e instanceof ConfirmCancelled) return { outcome: 'rejected', message: e.message, aborted: true }
  if (e instanceof RpcError) {
    if (e.code === ERR.connectionLost || e.code === ERR.timeout) return { outcome: 'unknown', message: e.message, aborted: false }
    if (e.code === ERR.notConnected) return { outcome: 'rejected', message: 'Not connected. Nothing was sent.', aborted: true }
    return { outcome: 'rejected', message: e.message, aborted: false }
  }
  // the confirmer failed before anything was sent (no key, prompt unavailable)
  return { outcome: 'rejected', message: (e as Error)?.message ?? String(e), aborted: false }
}

// ------------------------------------------------------------------ working orders

const legsText = (o: Order) => o.legs.map((l) => `${l.action.toUpperCase()} ${l.remainingQuantity ?? l.quantity} ${l.symbol.trim()}`).join(' / ')

const busy = new Set<string>()

async function once<T>(key: string, fn: () => Promise<T>): Promise<T> {
  if (busy.has(key)) throw new Error('Already in progress')
  busy.add(key)
  try {
    return await fn()
  } finally {
    busy.delete(key)
  }
}

export function cancelOrder(o: Order): Promise<{ ok: boolean; error?: string }> {
  const what = `CANCEL ${legsText(o)}${o.price !== undefined ? ` @ ${o.price}` : ''}`
  return once(`cancel:${o.id}`, () =>
    o.complexOrderId
      ? confirmed('orders.cancelComplex', { complexOrderId: o.complexOrderId }, what)
      : confirmed('orders.cancel', { orderId: o.id }, what)
  )
}

/** Change a working order's price (same legs, type and time in force). */
export function replacePrice(o: Order, price: number): Promise<SubmitResult> {
  const stopOnly = o.orderType === 'Stop'
  const order = {
    orderType: o.orderType as 'Limit',
    timeInForce: o.timeInForce as 'Day',
    gtcDate: o.gtcDate,
    price: stopOnly ? undefined : price,
    priceEffect: stopOnly ? undefined : o.priceEffect,
    stopTrigger: stopOnly ? price : o.stopTrigger,
    legs: o.legs.map((l) => ({ instrumentType: l.instrumentType, symbol: l.symbol, quantity: l.remainingQuantity ?? l.quantity, action: l.action }))
  }
  const what = `CHANGE ${legsText(o)} · ${o.price ?? o.stopTrigger} → ${price}`
  return once(`replace:${o.id}`, () => confirmed('orders.replace', { orderId: o.id, order }, what))
}

/** Answer an agent approval. Approving is confirmed with the trade key; rejecting is not. */
export function answerApproval(id: string, approved: boolean, title: string): Promise<null> {
  return once(`approval:${id}`, () =>
    approved ? confirmed('approvals.respond', { id, approved: true }, `APPROVE ${title}`) : call('approvals.respond', { id, approved: false })
  )
}

export const WORKING: readonly string[] = ['Received', 'Routed', 'In Flight', 'Live', 'Cancel Requested', 'Replace Requested', 'Contingent']
export const isWorking = (o: Order) => WORKING.includes(o.status)
