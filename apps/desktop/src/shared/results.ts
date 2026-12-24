import type { LostExit } from '@tasty-desk/core/brackets'
import { cancelResultText } from '@tasty-desk/core/cancels'
import { unconfirmedReport } from '@tasty-desk/core/changed'
import { isUnconfirmed, orderStatusText, unconfirmedText } from '@tasty-desk/core/orderStatus'
import { describeIntent, plainWords } from '@tasty-desk/core/orderWords'
import { cancelFailure, cancelResults, cancelWaiting, endedOtherwise, outcomeWords, sendFailure } from './cancels'
import type { Order, OrderIntent } from './types'

/** One send, change or cancel this app was asked for, and what came of it. Main keeps them: no window, panel or account switch loses one. */
export interface OrderResult {
  /** the server it was asked of: shown only while paired with that one. Absent while an old pairing has not told its id. */
  serverId?: string
  /** the intent's id, or the id a quick send asked with when it did not even get one */
  id: string
  at: number
  /** Received behind the lock. The first unlocked window to show it starts the fade for all windows. */
  unseen?: boolean
  /** A success interrupted by the lock or received during it gets its full time from unlock. Keep `at` for ordering. */
  unlockedAt?: number
  accountNumber: string
  /** its latest state is in the app's intents; this one is what was answered */
  intent?: OrderIntent
  /** without an intent: what was asked, in the words on the button */
  said?: string
  /** why nothing was sent */
  error?: string
}

/** Fades, or stays until dismissed: something is not known or filled, or it did not happen. */
export type Verdict = {
  kind: 'ok' | 'warn' | 'bad'
  text: string
  /** where there is one line only: what happened, which is always whole there */
  brief?: string
  /** and the rest of it, which gives way */
  why?: string
}
/** `text` as what happened, up to the first `sep`, and the rest. */
const parts = (text: string, sep: string) => {
  const at = text.indexOf(sep)
  return at < 0 ? { text } : { text, brief: text.slice(0, at), why: text.slice(at) }
}

/** What was confirmed, in the server's words. Its account is always said beside it. */
export function askedWords(i: OrderIntent): string {
  if (i.request && (i.operation === 'place' || i.operation === 'bracket')) return describeIntent(i)
  const lines = i.summary.slice(0, i.summary.length > 1 ? -1 : undefined)
  if (i.operation !== 'cancel') return plainWords(`${lines[0]} ${lines.slice(1).join(' · ')}`.trim())
  // another cancel after an unknown one says so first
  const [headline, ...orders] = lines.slice(Math.max(0, lines.findIndex((l) => l.startsWith('Cancel '))))
  return plainWords(i.targetOrderId && orders.length ? `Cancel ${orders.join(', ')}` : [headline, ...orders].join(', '))
}

const LEG = /^(.+ [\d.]+ .+) \((Equity|Equity Option|Future|Future Option|Cryptocurrency)\)$/
/** The same for a notice about that order alone, without its account: "Buy to Open 1 MSFT, limit 1.01". A bracket says so, with its exits. */
export function noticeWords(i: OrderIntent): string {
  if (i.operation === 'cancel') return askedWords(i)
  const lines = i.summary.slice(0, i.summary.length > 1 ? -1 : undefined)
  const exits = i.operation === 'bracket' && /\nExits (.+?) →/.exec(lines.join('\n'))
  const [change, order] = i.operation === 'replace' ? [`${lines[0]} `, lines.slice(1)] : [i.operation === 'bracket' ? 'Bracket: ' : '', lines]
  const at = order.findIndex((l) => !LEG.test(l))
  const legs = order.slice(0, at < 0 ? undefined : at).map((l) => plainWords(l.replace(LEG, '$1')))
  if (at < 0 || !legs.length) return plainWords(change + order.join(', '))
  const bare = (text: string) => text.replace(/\$(?=\d)/g, '')
  const terms = bare(order[at]).replace(/, Day$/, '')
  // paid or received is said of a spread; one leg says it by itself
  return `${change}${legs.join(' / ')}, ${terms[0].toLowerCase()}${(legs.length > 1 ? terms : terms.replace(/ (debit|credit)\b/, '')).slice(1)}${exits ? `, exits ${bare(exits[1])}` : ''}`
}

export function verdict(i: OrderIntent): Verdict {
  if (endedOtherwise(i)) return { kind: 'warn', ...parts(`${cancelResultText(i)}${i.error ? ` · ${i.error}` : ''}`, ' · ') }
  if (i.outcome === 'unknown') return i.gone ? { kind: 'warn', text: i.error!, brief: 'No longer exists' } : { kind: 'warn', text: 'Outcome unknown, it will not be sent again. See Orders', brief: 'Outcome unknown' }
  const failure = cancelFailure(i)
  if (failure) return { kind: 'bad', ...parts(failure, ': ') }
  if (i.outcome === 'pending') return { kind: 'ok', text: 'Sending…' }
  if (i.operation === 'cancel') {
    const doubted = i.broker?.orders?.find(isUnconfirmed)
    return { kind: doubted ? 'warn' : 'ok', ...parts(cancelWaiting(i) ? 'Cancel requested, not confirmed yet' : `Cancelled${doubted ? unconfirmedText(doubted) : ''}`, ',') }
  }
  const text = i.operation === 'replace' ? 'Change sent' : `Sent${i.broker?.orderId ? ` #${i.broker.orderId}` : ''}`
  const own = i.broker?.orders?.find((o) => o.id === i.broker!.orderId)
  if (!own || !isUnconfirmed(own)) return { kind: 'ok', text }
  // Keep the warning in the part of the status bar that cannot be cut short.
  const warning = `${text} · ${orderStatusText(own)}`
  return { kind: 'warn', ...(own.notFound ? { text: warning } : parts(warning, ' · ')) }
}

/** What came of `r` as its intent is by now. The server's word on it beats why this app thought it was not sent. */
export function resultVerdict(r: OrderResult, i = r.intent): Verdict {
  return r.error && (!i || i.outcome === 'reviewed' || i.outcome === 'expired') ? { kind: 'bad', ...parts(outcomeWords('Not sent', r.error), ': ') } : i ? verdict(i) : { kind: 'bad', text: 'Not sent' }
}

/** Only successes fade. A later check of the same outcome changes neither time. */
export const resultFadeAt = (r: OrderResult, v = resultVerdict(r)) => v.kind === 'ok' && !r.unseen ? Math.max(r.at, r.unlockedAt ?? 0) + 4000 : undefined

/** The stored results that can be read; anything else is left out. */
export const readResults = (raw: unknown): OrderResult[] =>
  (Array.isArray(raw) ? raw : []).filter(
    (r) => r && typeof r.id === 'string' && typeof r.accountNumber === 'string' && Number.isFinite(r.at) && (r.intent === undefined || (typeof r.intent?.outcome === 'string' && Array.isArray(r.intent.summary) && typeof r.intent.summary[0] === 'string'))
  )

export interface ResultLine extends Verdict {
  /** the ids it goes by: its intent's, and the one it was asked with */
  ids: string[]
  at: number
  fadeAt?: number
  accountNumber: string
  asked: string
  /** dismissing it tells the server these were seen; without any it is only this app's */
  seen?: OrderIntent[]
}

/** A lost exit is a result of its own: no ticket or New order that has its bracket's result hides or ends it. With another order that ended it is a new one. */
export const lostId = (intentId: string, x: LostExit) => [intentId, x.exit, ...x.ended].join('/')

const idsOf = (r: { id: string; intent?: OrderIntent }, i = r.intent) => [r.id, i?.clientRequestId].filter((x): x is string => !!x)

/**
 * Every result there is to show, newest first. Unknown outcomes, fills,
 * lost exits and failures of what was sent come from the intents, so they also survive
 * a restart; everything else from what main was asked for.
 */
export function orderResults(results: OrderResult[], intents: ReadonlyMap<string, OrderIntent>, orders: readonly Order[] = []): ResultLine[] {
  const all = [...intents.values()]
  // Checking an unknown one again is not news of it: it keeps its place.
  const at = (i: OrderIntent) => (i.outcome === 'unknown' ? i.createdAt : Math.max(i.createdAt, i.updatedAt))
  const line = (i: OrderIntent, seen: OrderIntent[]): ResultLine => ({ ids: idsOf(i, i), at: at(i), accountNumber: i.accountNumber, asked: askedWords(i), seen, ...verdict(i) })
  const lines = [
    ...cancelResults(all).map(({ intent, covers }) => line(intent, covers)),
    ...all.filter((i) => i.own && !i.acknowledgedAt && (i.outcome === 'unknown' || sendFailure(i))).map((i) => line(i, [i])),
    ...all.flatMap((i) => (i.lostExits ?? []).map((x): ResultLine => ({ ids: [lostId(i.id, x)], at: x.at, accountNumber: i.accountNumber, asked: askedWords(i), kind: 'bad', text: x.text, brief: x.brief })))
  ]
  for (const r of results) {
    const i = r.intent && (intents.get(r.intent.id) ?? r.intent)
    // listed above, or dismissed
    if (i && (endedOtherwise(i) || i.outcome === 'unknown' || sendFailure(i))) continue
    let v = resultVerdict(r, i)
    const warning = v.kind === 'ok' && i && unconfirmedReport(i, orders)
    if (warning) v = { kind: 'warn', text: `${v.text} · ${warning}` }
    // The order may have filled or ended while its confirmation was hidden.
    const status = i?.broker?.status
    if (v.kind === 'ok' && (r.unseen || r.unlockedAt) && i?.outcome === 'accepted' && i.operation !== 'cancel' && status && status !== 'Live') v.text += ` · ${status}`
    lines.push({ ids: idsOf(r, i), at: r.at, fadeAt: resultFadeAt(r, v), accountNumber: r.accountNumber, asked: i ? askedWords(i) : (r.said ?? 'Order'), ...v })
  }
  return lines.sort((a, b) => b.at - a.at)
}
