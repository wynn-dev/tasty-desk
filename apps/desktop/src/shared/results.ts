import { cancelResultText } from '@tasty-desk/core/cancels'
import { describeIntent } from '@tasty-desk/core/orderWords'
import { cancelFailure, cancelResults, cancelWaiting, endedOtherwise } from './cancels'
import type { OrderIntent } from './types'

/** One send, change or cancel this app was asked for, and what came of it. Main keeps them: no window, panel or account switch loses one. */
export interface OrderResult {
  /** the server it was asked of: shown only while paired with that one. Absent while an old pairing has not told its id. */
  serverId?: string
  /** the intent's id, or the id a quick send asked with when it did not even get one */
  id: string
  at: number
  accountNumber: string
  /** its latest state is in the app's intents; this one is what was answered */
  intent?: OrderIntent
  /** without an intent: what was asked, in the words on the button */
  said?: string
  /** why nothing was sent */
  error?: string
}

/** Fades, or stays until dismissed: something is not known or filled, or it did not happen. */
export type Verdict = { kind: 'ok' | 'warn' | 'bad'; text: string }

/** What was confirmed, in the server's words. Its account is always said beside it. */
export function askedWords(i: OrderIntent): string {
  if (i.request && (i.operation === 'place' || i.operation === 'bracket')) return describeIntent(i)
  const lines = i.summary.slice(0, i.summary.length > 1 ? -1 : undefined)
  if (i.operation !== 'cancel') return `${lines[0]} ${lines.slice(1).join(' · ')}`.trim()
  // another cancel after an unknown one says so first
  const [headline, ...orders] = lines.slice(Math.max(0, lines.findIndex((l) => l.startsWith('Cancel '))))
  return i.targetOrderId && orders.length ? `Cancel ${orders.join(', ')}` : [headline, ...orders].join(', ')
}

export function verdict(i: OrderIntent): Verdict {
  if (endedOtherwise(i)) return { kind: 'warn', text: `${cancelResultText(i)}${i.error ? ` · ${i.error}` : ''}` }
  if (i.outcome === 'unknown') return { kind: 'warn', text: i.gone ? i.error! : 'Outcome unknown, never sent again by itself. See Orders' }
  const failure = cancelFailure(i)
  if (failure) return { kind: 'bad', text: `Did not go through: ${failure}` }
  if (i.outcome === 'pending') return { kind: 'ok', text: 'Sending…' }
  if (i.operation === 'cancel') return { kind: 'ok', text: cancelWaiting(i) ? 'Cancel requested, not confirmed yet' : 'Cancelled' }
  return { kind: 'ok', text: i.operation === 'replace' ? 'Change sent' : `Sent${i.broker?.orderId ? ` #${i.broker.orderId}` : ''}` }
}

/** What came of `r` as its intent is by now. The server's word on it beats why this app thought it was not sent. */
export function resultVerdict(r: OrderResult, i = r.intent): Verdict {
  return r.error && (!i || i.outcome === 'reviewed' || i.outcome === 'expired') ? { kind: 'bad', text: `Not sent: ${r.error}` } : i ? verdict(i) : { kind: 'bad', text: 'Not sent' }
}

/** The stored results that can be read; anything else is left out. */
export const readResults = (raw: unknown): OrderResult[] =>
  (Array.isArray(raw) ? raw : []).filter(
    (r) => r && typeof r.id === 'string' && typeof r.accountNumber === 'string' && Number.isFinite(r.at) && (r.intent === undefined || (typeof r.intent?.outcome === 'string' && Array.isArray(r.intent.summary) && typeof r.intent.summary[0] === 'string'))
  )

export interface ResultLine extends Verdict {
  /** the ids it goes by: its intent's, and the one it was asked with */
  ids: string[]
  at: number
  accountNumber: string
  asked: string
  /** dismissing it tells the server these were seen; without any it is only this app's */
  seen?: OrderIntent[]
}

const idsOf = (r: { id: string; intent?: OrderIntent }, i = r.intent) => [r.id, i?.clientRequestId].filter((x): x is string => !!x)

/**
 * Every result there is to show, newest first. Unknown outcomes, fills, and
 * failures that were unknown first come from the intents, so they also survive
 * a restart; everything else from what main was asked for.
 */
export function orderResults(results: OrderResult[], intents: ReadonlyMap<string, OrderIntent>): ResultLine[] {
  const all = [...intents.values()]
  const line = (i: OrderIntent, seen: OrderIntent[]): ResultLine => ({ ids: idsOf(i, i), at: i.createdAt, accountNumber: i.accountNumber, asked: askedWords(i), seen, ...verdict(i) })
  const lateFailure = (i: OrderIntent) => !!i.wasUnknown && !!cancelFailure(i)
  const lines = [
    ...cancelResults(all).map(({ intent, covers }) => line(intent, covers)),
    ...all.filter((i) => i.own && !i.acknowledgedAt && (i.outcome === 'unknown' || lateFailure(i))).map((i) => line(i, [i]))
  ]
  for (const r of results) {
    const i = r.intent && (intents.get(r.intent.id) ?? r.intent)
    // listed above, or dismissed
    if (i && (endedOtherwise(i) || i.outcome === 'unknown' || lateFailure(i))) continue
    lines.push({ ids: idsOf(r, i), at: r.at, accountNumber: r.accountNumber, asked: i ? askedWords(i) : (r.said ?? 'Order'), ...resultVerdict(r, i) })
  }
  return lines.sort((a, b) => b.at - a.at)
}
