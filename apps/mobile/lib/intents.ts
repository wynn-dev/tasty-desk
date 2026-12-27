// What the server says about this account's order actions: every intent it
// reported (sent, unknown, settled) and its alarms. The server decides each
// outcome; nothing here guesses or resends.
import { acknowledgement, cancelledOrderText, cancelResultText, endedOtherwise, hasFill } from '@tasty-desk/core/cancels'
import { followed, unconfirmedReport, type Result, type Seen } from '@tasty-desk/core/changed'
import { filledText, isDone, isTerminal, isUnconfirmed, orderStatus, orderStatusText, unconfirmedText } from '@tasty-desk/core/orderStatus'
import { plainWords } from '@tasty-desk/core/orderWords'
import { replacements } from '@tasty-desk/core/replaced'
import { INTENT_OUTCOMES, type Order, type OrderIntent, type ServerAlarm } from '@tasty-desk/core/types'
import { isFollowed } from './brackets'
import { dropSent, heardEarlier, isSent, leaveSent, noteTold, sentEarlier, sentTo, type SentAction } from './sent'
import { asWorking } from './format'
import { createStore } from './store'

/** Newest first. */
export const intents = createStore<OrderIntent[]>([])
export const alarms = createStore<ServerAlarm[]>([])
/** Everything the server knows of the actions so far, of every device, has arrived on this connection. */
export const intentsListed = createStore(false)

const KEEP = 200
/** Whether a report says what became of its intent: with an outcome this app knows. Any other says nothing, and is asked for again (lib/conn.ts). */
export const saysOutcome = (i: OrderIntent) => INTENT_OUTCOMES.includes(i.outcome)
/** Intents known only from a report without a known outcome. The first one that says it counts as the first report. */
const unsaid = new Set<string>()
/** Why a send never went out that its server only has the review of: also once that was dismissed, and its review expires. */
const turnedAway = new Map<string, string>()
const unresolved = (i: OrderIntent) => i.outcome === 'unknown' || i.outcome === 'pending'
const neverSent = (i: OrderIntent) => ['reviewed', 'refused', 'expired', 'denied'].includes(i.outcome)
/** The answer is that it did not happen: nothing was sent, or tastytrade said no. */
export const failed = (i: OrderIntent) => i.outcome === 'rejected' || (neverSent(i) && i.outcome !== 'reviewed')

/**
 * A result its owner has to be told: a cancel that did not simply cancel (an
 * order filled or ended some other way, or tastytrade refused it), and whatever
 * became of anything else shown as unknown here. That it was sent too: the first
 * answer often comes a moment before the fill.
 */
const exceptional = (i: OrderIntent) =>
  (i.operation === 'cancel' && (endedOtherwise(i) || (i.outcome === 'rejected' && !i.broker?.cancelResult))) ||
  (!!i.wasUnknown && !unresolved(i) && i.outcome !== 'reviewed' && (i.operation !== 'cancel' || neverSent(i)))

/**
 * `reviewed` also comes back while a send is on its way or its answer was lost:
 * that never replaces the outcome shown here, only what this phone hid of it.
 * One this phone knows was turned away never went out, for that reason and not
 * because its review then expired.
 */
function stillReviewed(old: OrderIntent | undefined, i: OrderIntent): OrderIntent {
  if (i.outcome !== 'reviewed' && i.outcome !== 'expired') return i
  if (i.outcome === 'reviewed' && old && old.outcome !== 'reviewed') return { ...old, gone: undefined, acknowledgements: i.acknowledgements, updatedAt: i.updatedAt }
  const error = heardEarlier(i.id)?.notSent ?? turnedAway.get(i.id)
  if (error) {
    turnedAway.set(i.id, error)
    return { ...i, outcome: 'refused', error }
  }
  return i.outcome === 'reviewed' && sentEarlier(i.id) ? { ...i, outcome: 'unknown' } : i
}

/** Take in what the server reported. An older state never replaces a newer one, and one without a known outcome replaces none: alone, it is unknown. */
export function putIntents(...list: OrderIntent[]) {
  intents.set((prev) => {
    const by = new Map(prev.map((i) => [i.id, i]))
    for (const i of list) {
      const known = by.get(i.id)
      if (!saysOutcome(i)) {
        if (!known) {
          by.set(i.id, { ...i, outcome: 'unknown' })
          unsaid.add(i.id)
        }
        continue
      }
      const old = unsaid.delete(i.id) ? undefined : known
      const now = old && i.updatedAt < old.updatedAt ? old : stillReviewed(old, i)
      // that it went out was known before the app was closed: only what is new since is news
      const asKnown = now.outcome === 'accepted' && !!heardEarlier(i.id)?.settledAt
      const told = { ...now, wasUnknown: old?.wasUnknown || i.wasUnknown || (sentEarlier(i.id) && !asKnown) || (old?.outcome === 'unknown' && isSent(i.id)) || undefined }
      // a cancel that simply cancelled ends it: what the order does later is no news of this send
      by.set(i.id, waiting(told) || exceptional(told) ? told : { ...told, wasUnknown: undefined })
    }
    const all = [...by.values()].sort((a, b) => b.createdAt - a.createdAt)
    return all.filter((i, n) => n < KEEP || unresolved(i) || exceptional(i) || isFollowed(i.id))
  })
}

/** The send went out and its answer was lost: unknown until the server reports the intent, unless it has already. */
export function putLost(i: OrderIntent) {
  const known = intents.get().find((x) => x.id === i.id)
  if (known && known.outcome !== 'reviewed' && !unresolved(known)) return
  putIntents({ ...i, outcome: 'unknown', wasUnknown: true })
}

const UNKNOWN = 'Outcome unknown. The server is checking; it is never resent.'
/** Its server has no record of it, so nobody is checking and nothing is on its way any more. */
export const NO_RECORD = 'Outcome unknown. The server has no record of it: check your orders and positions.'
/** The same for one that was still waited for, marked so. */
export const goneFrom = (i: OrderIntent): OrderIntent | undefined => (unresolved(i) || i.outcome === 'reviewed' ? { ...i, outcome: 'unknown', wasUnknown: true, gone: true, cancelAgain: undefined } : undefined)

/**
 * Needs a notice: being sent, or unknown, or a result of this phone's own that
 * its owner has to be told, until this phone acknowledged it as it is known
 * now. Its own is also what it sent as the device it was before it was paired again.
 */
export function isOpen(i: OrderIntent, deviceId: string | undefined): boolean {
  if (i.outcome === 'pending') return true
  return (i.outcome === 'unknown' || (isMine(i, deviceId) && exceptional(i))) && !acknowledgement(i, deviceId)
}

const isMine = (i: OrderIntent, deviceId: string | undefined) => (i.principal.kind === 'device' && i.principal.id === deviceId) || isSent(i.id)

/** The sends of this server it has not told this phone about yet, and that no open screen follows. */
export const unanswered = (sends: SentAction[], known: OrderIntent[], serverId: string | undefined, env: string | undefined) =>
  sentTo(sends, serverId, env).filter((a) => !a.settledAt && sentEarlier(a.id) && !known.some((i) => i.id === a.id))

/** What is known of a send, as far as having seen it goes: another outcome is news again. */
export const stateOf = (i: OrderIntent) => (i.gone ? 'gone' : i.outcome === 'pending' ? 'pending' : unresolved(i) || i.outcome === 'reviewed' ? 'unknown' : [i.outcome, i.broker?.cancelResult].filter(Boolean).join(' '))

export interface Untold {
  sent: SentAction
  /** as this server has it; undefined: it has not said yet */
  intent?: OrderIntent
  /** to note once it was closed (`noteTold`) */
  state: string
}

/**
 * The sends of this server that no open screen follows, whose result is not known or was never seen. The same ones
 * Orders has a notice of, until what is known of them now was closed. `lost`: those the server has no record of.
 */
export const untold = (sends: SentAction[], known: OrderIntent[], lost: readonly string[], serverId: string | undefined, env: string | undefined, deviceId: string | undefined): Untold[] =>
  sentTo(sends, serverId, env).flatMap((a) => {
    const intent = known.find((i) => i.id === a.id)
    if (!sentEarlier(a.id) || (intent ? !isOpen(intent, deviceId) : a.settledAt)) return []
    const state = intent ? stateOf(intent) : a.notSent ? 'refused' : lost.includes(a.id) ? 'gone' : 'unknown'
    // not heard from the server since the restart, or it is still sending what was closed as unknown: that is no news
    const old = (!intent && a.told && state !== 'gone') || (a.told === 'unknown' && state === 'pending')
    return old || a.told === state ? [] : [{ sent: a, intent, state }]
  })

/** Its result can still change by itself: not known yet, or a cancel tastytrade has only been asked for. */
const waiting = (i: OrderIntent) => unresolved(i) || i.outcome === 'reviewed' || (i.operation === 'cancel' && i.outcome === 'accepted' && (i.broker?.cancelResult ?? 'requested') === 'requested')

const FORGET_MS = 30 * 24 * 3600_000

/**
 * What stays saved of a send `a`. `heard`: the intent as its server has it now,
 * or that the server does not know it.
 *
 * One that failed stays until its owner has seen that, on the screen it was
 * made on (`sendSeen`) or as the notice that tells it after a restart.
 * tastytrade can still reject an order after it was accepted, and report a fill
 * long after it said "cancelled". So one that went as asked stays too, without a
 * notice: an order or a change until that was seen, and any until its server no
 * longer knows it, or for 30 days. An unknown one never goes by itself.
 */
export function keptSend(a: SentAction, heard: OrderIntent | 'not found', deviceId: string | undefined, now = Date.now()): SentAction | undefined {
  if (heard === 'not found') return a.settledAt ? undefined : a
  const seen = !!acknowledgement(heard, deviceId)
  if (waiting(heard) || ((exceptional(heard) || failed(heard)) && !seen)) return a.settledAt ? { ...a, settledAt: undefined } : a
  if (neverSent(heard) || seen) return undefined
  if (!a.settledAt) return { ...a, settledAt: now }
  return now - a.settledAt > FORGET_MS ? undefined : a
}

/**
 * Its owner has seen the answer where the action was made. It stays saved only
 * for what can still change, or has a notice of its own to dismiss.
 * `notSent`: it is known here that it never went out, and its server only has the review.
 */
export function sendSeen(id: string, notSent: boolean) {
  const i = intents.get().find((x) => x.id === id)
  const over = i && (failed(i) || (i.outcome === 'accepted' && i.operation !== 'cancel')) && !exceptional(i)
  if (i && i.outcome !== 'reviewed' ? over : notSent) dropSent(id)
  // it keeps its notice in Orders, but a restart is no reason to say it on every screen again
  else if (i && !waiting(i)) noteTold(id, stateOf(i))
}

/** What stays saved, now that this server's intents are `known`. A cancel of this phone's own with a result nobody dismissed is saved again if it was not. */
export function keptSends(sends: SentAction[], known: OrderIntent[], serverId: string, deviceId: string | undefined): SentAction[] {
  const at = new Map(known.map((i) => [i.id, i]))
  const kept = sends.flatMap((a) => {
    const i = a.serverId === serverId ? at.get(a.id) : undefined
    return i ? (keptSend(a, i, deviceId) ?? []) : a
  })
  const missing = known.filter((i) => i.operation === 'cancel' && exceptional(i) && i.principal.id === deviceId && isOpen(i, deviceId) && !sends.some((a) => a.id === i.id))
  const next = [...kept, ...missing.map((i) => ({ id: i.id, serverId, env: i.env, deviceId: i.principal.id, sentAt: i.createdAt }))]
  return next.length === sends.length && next.every((a, n) => a === sends[n]) ? sends : next
}

/** Whether a bracket's cancel is about this order of it: the server lists the ones it is, and not what was done before it. */
function reached(i: OrderIntent, o: Order): boolean {
  const known = i.broker?.orders ?? []
  if (known.length) return known.some((x) => x.id === o.id)
  return !isDone(o)
}

/** Whether this cancel is about this order: its own, or its bracket's. */
const about = (i: OrderIntent, o: Order) =>
  i.operation === 'cancel' && i.accountNumber === o.accountNumber && (i.targetOrderId === o.id || (!!o.complexOrderId && i.targetComplexOrderId === o.complexOrderId && reached(i, o)))

/** The cancel an order shows: one whose outcome is not known, else the latest that went out. */
export function cancelOf(list: OrderIntent[], o: Order): OrderIntent | undefined {
  const sent = list.filter((i) => about(i, o) && (!neverSent(i) || i.wasUnknown))
  return sent.find(unresolved) ?? sent[0]
}

/** A price change closes the old order. Its history row follows the same chain as the ticket. */
export const replacementOf = (o: Order, seen: Seen) => orderStatus(o) === 'Cancelled' || replacements(seen).replacedBy(o) ? followed(o.accountNumber, o.id, seen) : undefined

/** The cancels of these orders, and those named by id, whose outcome is not known. */
export const unknownCancels = (list: OrderIntent[], orders: Order[], ids: (string | undefined)[]) =>
  list.filter((i) => i.outcome === 'unknown' && (ids.includes(i.id) || orders.some((o) => about(i, o))))

/**
 * What a sent action came to, in words, and whether it went as asked. (`reviewed`: sent, and the answer was lost.)
 * `seen`: what else is known here, to follow an order that was changed since.
 */
export function outcomeOf(i: OrderIntent, seen: Seen = { orders: [], intents: [] }): Result {
  const why = i.error ? `: ${plainWords(i.error)}` : ''
  const cancel = i.operation === 'cancel'
  const result = cancel ? i.broker?.cancelResult : undefined
  // whatever is not known of the cancel itself: what has filled is
  const fills = cancel ? (i.broker?.orders ?? []).filter(hasFill).map((o) => ` · ${asWorking(cancelledOrderText(o))}`).join('') : ''
  if (i.gone) return { text: `${NO_RECORD}${fills}`, tone: 'wait' }
  if (i.outcome === 'pending') return { text: 'Sending…', tone: 'wait' }
  if (i.outcome === 'unknown' || i.outcome === 'reviewed') return { text: `${UNKNOWN}${fills}`, tone: 'wait' }
  const doubted = cancel && i.broker?.orders.find(isUnconfirmed)
  if (result === 'cancelled') return doubted ? { text: `Cancel: ${asWorking(cancelResultText(i))}`, tone: 'wait' } : { text: 'Cancel: cancelled', tone: 'ok' }
  if (result && result !== 'requested') return { text: `Cancel: ${asWorking(cancelResultText(i))}`, tone: 'bad' }
  if (i.outcome === 'settled') return { text: `Cancel outcome unknown, but the order is done${fills}`, tone: 'bad' }
  if (i.outcome === 'accepted') {
    if (cancel) return { text: `Cancel requested${doubted ? unconfirmedText(doubted) : ''}${fills}`, tone: doubted ? 'wait' : 'ok' }
    const b = i.broker
    // its own report counts too, also when it is newer than the list's
    const changed = b?.orderId && followed(i.accountNumber, b.orderId, { ...seen, intents: [i, ...seen.intents] })
    if (changed) return changed
    const order = b?.orders.find((o) => o.id === b.orderId)
    const suffix = b?.orderId ? ` · order ${b.orderId}` : ''
    const status = order ? orderStatus(order) : b?.status
    const unconfirmed = order && isUnconfirmed(order)
    const warning = unconfirmedReport(i, seen.orders)
    if (warning) return { text: asWorking(warning) + suffix, tone: 'wait' }
    if (isTerminal(status)) return { text: `${order ? orderStatusText(order) : status}${suffix}`, tone: status !== 'Filled' ? 'bad' : unconfirmed ? 'wait' : 'ok' }
    const words = [(order && filledText(order)) || 'Sent', unconfirmed && 'unconfirmed'].filter(Boolean).join(', ')
    return { text: `${words}${suffix}`, tone: order?.filledQuantity || unconfirmed ? 'wait' : 'ok' }
  }
  if (i.outcome === 'rejected') return { text: `Rejected${why || (i.broker?.rejectReason ? `: ${plainWords(i.broker.rejectReason)}` : '')}${fills}`, tone: 'bad' }
  // shown as unknown until now: that it never left the server is the news
  const not = i.wasUnknown ? 'Never went out' : 'Not sent'
  if (i.outcome === 'expired') return { text: `${not}: the review expired`, tone: 'bad' }
  if (i.outcome === 'refused' || i.outcome === 'denied') return { text: `${not}${why}`, tone: 'bad' }
  // every known outcome has its words above, and "Not sent" is only for those that mean it
  i.outcome satisfies never
  return { text: `${UNKNOWN}${fills}`, tone: 'wait' }
}

/** Its server no longer has it, and its owner has seen that. */
export const forgetIntent = (id: string) => intents.set((l) => l.filter((i) => i.id !== id))

export function clearIntents() {
  leaveSent()
  unsaid.clear()
  turnedAway.clear()
  intents.set([])
  alarms.set([])
}
