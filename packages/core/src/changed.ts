// What an order has become. tastytrade changes an order by ending it and
// putting another in its place, under a new number, so an order that was
// changed reads "Cancelled" while it still works. Here the whole chain of
// changes is followed, through what the account lists and what the server says
// of each change. One place for every app; pure, unit tested.
import { filledText, isDone, isTerminal, isUnconfirmed, orderStatus, orderStatusText, wholeOrder, type OrderVersion } from './orderStatus'
import { orderRole } from './orders'
import { changedTerms, partsOf, pricesOf, priceWords, type Changed, type Terms } from './orderWords'
import { later, replacements, UNSURE, type Seen } from './replaced'
import type { Order, OrderIntent } from './types'

export type { Seen } from './replaced'

export interface Result {
  text: string
  tone: 'ok' | 'wait' | 'bad'
}

const fillWords = (v: OrderVersion | undefined) => (v ? filledText(v) : '')
/**
 * "1000002", or "1000002 (1 of 3 filled)": each order says its own fills, which are never added up.
 * One that was replaced and whose own end is not reported yet says so: it may have filled more.
 */
const named = (id: string, v: OrderVersion | undefined, was = false) => {
  const words = [fillWords(v), v && isUnconfirmed(v) && 'unconfirmed', was && v && !isDone(v) ? 'end not reported yet' : ''].filter(Boolean).join(', ')
  return words ? `${id} (${words})` : id
}

/** An order's state in words. Only one tastytrade calls live is "Working". */
function stateWords(v: OrderVersion): string {
  if (isDone(v)) return orderStatusText(v)
  const text = orderStatusText(v)
  const words = text === 'Live' ? 'Working' : text === 'Replace Requested' ? 'Change requested' : text
  return fillWords(v) ? `${words}, ${fillWords(v)}` : words
}

/** The same of one that may have been replaced: what filled is known, whether it still works is not. */
const unsureWords = (v: OrderVersion | undefined) => [UNSURE, fillWords(v), v && isUnconfirmed(v) && 'unconfirmed'].filter(Boolean).join(', ')

const refused = (i: OrderIntent) => ['reviewed', 'refused', 'expired', 'denied', 'rejected'].includes(i.outcome)

/** Every order that took the place of `id`, or of one that did, and which of them stands now. */
function chainOf(accountNumber: string, id: string, seen: Seen) {
  const orders = seen.orders.filter((o) => o.accountNumber === accountNumber).map(wholeOrder)
  const mine = seen.intents.filter((i) => i.accountNumber === accountNumber)
  const changes = mine.filter((i) => i.operation === 'replace' && !refused(i))
  const targetOf = (i: OrderIntent) => i.targetOrderId ?? i.broker?.originalOrderId

  const stateOf = (x: string): OrderVersion | undefined =>
    mine
      .flatMap((i) => i.broker?.orders ?? [])
      .filter((o) => o.id === x)
      .reduce<OrderVersion | undefined>(later, orders.find((o) => o.id === x))

  // every order that took the place of this one, or of one that did
  const before = new Map<string, string | undefined>([[id, undefined]])
  for (const x of before.keys()) {
    const next = [
      ...orders.filter((o) => o.replacesOrderId === x).map((o) => o.id),
      ...changes.filter((i) => targetOf(i) === x).flatMap((i) => i.broker?.orderId ?? [])
    ].sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))
    for (const y of next) if (!before.has(y)) before.set(y, x)
  }
  const all = [...before.keys()]
  const works = (x: string) => {
    const v = stateOf(x)
    return !!v && !isDone(v)
  }
  const { successor } = replacements({ orders, intents: mine })
  const replaced = (x: string) => !!successor({ accountNumber, id: x })?.accepted
  const unconfirmed = (x: string) => works(x) && successor({ accountNumber, id: x })?.accepted === false
  // A replacement that tastytrade doesn't have never took its place, unless it was itself replaced.
  // Keep it in the history below, but leave the original's terms in force.
  const candidates = all.filter((x) => {
    const prior = before.get(x)
    return !prior || !stateOf(x)?.notFound || successor({ accountNumber, id: prior })?.id === x
  })
  const newest = candidates[candidates.length - 1]
  const last = (is: (status?: string) => boolean) =>
    candidates.filter((x) => {
      const v = stateOf(x)
      return !!v && is(orderStatus(v)) && (isDone(v) || !replaced(x))
    }).pop()
  // A change can end while the order it was for works on, or after that order
  // filled; one that was rejected never took its place, and one that tastytrade
  // took on did, whatever is still said of the order before it.
  const prior = before.get(newest)
  const shown = works(newest) || !stateOf(newest)
    ? (prior && unconfirmed(prior) ? prior : newest)
    : (last((s) => !isTerminal(s)) ?? last((s) => s === 'Filled') ?? last((s) => s !== 'Rejected') ?? newest)
  const unsure = unconfirmed(shown)

  return { orders, changes, targetOf, stateOf, before, all, shown, unsure }
}

/** The terms of the order that stands now where `id` was changed: from its own record, or from the change while that is still on its way. */
function termsNow(accountNumber: string, id: string, seen: Seen): Terms | undefined {
  const { orders, changes, shown } = chainOf(accountNumber, id, seen)
  const own = orders.find((o) => o.id === shown)
  if (shown === id && !own?.replacesOrderId) return undefined
  const change = changes.find((x) => x.broker?.orderId === shown)
  return change ? changedTerms(change, own) : own
}

/** The exits of a bracket the account lists, each once: what took the place of another is that same exit. */
function exitsOf(accountNumber: string, group: string, seen: Seen): Order[] {
  const listed = seen.orders
    .filter((o) => o.accountNumber === accountNumber && o.complexOrderId === group && !['entry', 'part'].includes(orderRole(o)))
    .sort((a, b) => a.id.localeCompare(b.id, 'en', { numeric: true }))
  const known = new Set<string>()
  return listed.filter((o) => {
    if (known.has(o.id)) return false
    for (const x of chainOf(accountNumber, o.id, seen).all) known.add(x)
    return true
  })
}

/** Every exit a bracket was sent with, and the first order of it the account lists. */
function sentExits(i: OrderIntent, seen: Seen) {
  const group = i.operation === 'bracket' && i.request ? i.broker?.complexOrderId : undefined
  if (!group) return []
  const listed = exitsOf(i.accountNumber, group, seen)
  const sent = (partsOf(i).exits ?? []).map((x) => {
    const isLimit = x.orderType === 'Limit'
    return { x, name: isLimit ? ('takeProfit' as const) : ('stopLoss' as const), first: listed.find((o) => orderRole(o) === (isLimit ? 'take profit' : 'stop loss')) }
  })
  // an exit whose first order is not listed any more can be of the other type by now
  const rest = listed.filter((o) => !sent.some((s) => s.first === o))
  return sent.map((s) => ({ ...s, first: s.first ?? rest.shift() }))
}

/**
 * What a sent order was changed to, by whoever changed it, from the records
 * Orders shows too; for a bracket its exits as well. Undefined while all of it
 * stands as it was sent.
 */
export function orderNow(i: OrderIntent, seen: Seen): Changed | undefined {
  const id = i.outcome === 'accepted' && i.operation !== 'cancel' ? i.broker?.orderId : undefined
  if (!id) return undefined
  const all = { ...seen, intents: [i, ...seen.intents] }
  const now: Changed = { order: termsNow(i.accountNumber, id, all) }
  let changed = !!now.order
  for (const { x, name, first } of sentExits(i, all)) {
    const terms = first && termsNow(i.accountNumber, first.id, all)
    changed ||= !!terms
    now[name] = terms ?? x
  }
  return changed ? now : undefined
}

/**
 * Where order `id` stands: the order in its place now, those it came from,
 * newest first, a change of it that has no order yet, and the changes of it
 * that ended instead. Only a change that took its place replaced it: after a
 * rejected one it can be changed again.
 */
function standing(accountNumber: string, id: string, seen: Seen) {
  const chain = chainOf(accountNumber, id, seen)
  const { orders, changes, targetOf, stateOf, before, all, shown } = chain
  const path: string[] = []
  for (let x = before.get(shown); x !== undefined; x = before.get(x)) path.push(x)
  const v = stateOf(shown)
  const listed = (i: OrderIntent) => !!i.broker?.orderId || (!!i.externalIdentifier && orders.some((o) => o.externalIdentifier === i.externalIdentifier))
  // an order that filled did, whatever was asked of it
  const change = v && orderStatus(v) === 'Filled' && !isUnconfirmed(v) ? undefined : changes.find((i) => targetOf(i) === shown && !listed(i))
  const ended = all.filter((x) => before.get(x) === shown).map((x) => ({ id: x, v: stateOf(x) }))
  const waiting = change || !v || chain.unsure || ended.some((x) => x.v && isUnconfirmed(x.v))
  const tone: Result['tone'] = waiting ? 'wait' : isDone(v) && orderStatus(v) !== 'Filled' ? 'bad' : isUnconfirmed(v) ? 'wait' : 'ok'
  return { ...chain, path, v, change, ended, tone }
}

/** A report without a status can put the order in doubt before its receipt changes. */
export function unconfirmedReport(i: OrderIntent, orders: readonly Order[]): string | undefined {
  const id = i.broker?.orderId
  if (!id || i.operation === 'cancel' || i.outcome !== 'accepted') return undefined
  if (i.broker?.orders?.some((o) => o.id === id && isUnconfirmed(o))) return undefined // already qualified on the receipt
  const listed = orders.find((o) => o.accountNumber === i.accountNumber && o.id === id)
  if (listed && isUnconfirmed(listed)) return orderStatusText(listed)
}

/**
 * The same of an accepted order in one line for its ticket: "Changed to 277.10
 * · Live · order #1000005, was #1000002", with its type where that is not the
 * one it was sent with: "Changed to STP 270.00". Also flags an unchanged order when the
 * account report is in doubt and the receipt still looks confirmed.
 */
export function changedLine(i: OrderIntent, seen: Seen): Result | undefined {
  const id = i.outcome === 'accepted' && i.operation !== 'cancel' ? i.broker?.orderId : undefined
  if (!id) return undefined
  const changed = lineOf(i.accountNumber, id, { ...seen, intents: [i, ...seen.intents] }, i.request && partsOf(i).order)
  if (changed) return changed
  const warning = unconfirmedReport(i, seen.orders)
  if (warning) return { text: `Sent #${id} · ${warning}`, tone: 'wait' }
}

/** The same of each exit of a bracket that was changed, whether or not its entry was: "Take profit: Changed to 905.00 · Live · order #1000003, was #1000001". */
export function changedExits(i: OrderIntent, seen: Seen): Result[] {
  if (i.outcome !== 'accepted') return []
  const all = { ...seen, intents: [i, ...seen.intents] }
  const exits = sentExits(i, all)
  // one exit that fills ends the other: that one did not fail
  const oneFilled = exits.some(({ first }) => {
    const v = first && standing(i.accountNumber, first.id, all).v
    return !!v && orderStatus(v) === 'Filled' && !isUnconfirmed(v)
  })
  return exits.flatMap(({ x, name, first }) => {
    // the order it replaced can be gone from the list by now
    const line = first && lineOf(i.accountNumber, first.replacesOrderId ?? first.id, all, x)
    if (!line) return []
    return { text: `${name === 'takeProfit' ? 'Take profit' : 'Stop loss'}: ${line.text}`, tone: line.tone === 'bad' && oneFilled ? 'ok' : line.tone }
  })
}

/** One order's line; `was` is what it was sent with. */
function lineOf(accountNumber: string, id: string, all: Seen, was: Terms | undefined): Result | undefined {
  const { path, v, change, shown, unsure, stateOf, ended, tone } = standing(accountNumber, id, all)
  if (!path.length && !change && !ended.length) return undefined
  const stateText = (x: OrderVersion | undefined) => (!x ? 'not known yet' : isDone(x) || !fillWords(x) ? orderStatusText(x) : `${orderStatusText(x)}, ${fillWords(x)}`)
  const others = ended.map((x) => ` · change #${x.id} ${x.v?.notFound ? 'unconfirmed' : stateText(x.v)}`).join('')
  const order = `order #${shown}${path.length ? `, was ${path.map((x) => `#${named(x, stateOf(x), true)}`).join(', ')}` : ''}${others}`
  if (change) return { text: `${change.outcome === 'accepted' || change.outcome === 'settled' ? 'Changed, the new order is not known yet' : 'Change sent, result not known yet'} · ${order}`, tone }
  const state = unsure ? unsureWords(v) : stateText(v)
  if (!path.length) return { text: `Sent #${shown} · ${state}${others}`, tone }
  const terms = termsNow(accountNumber, id, all)
  const words = terms && (terms.orderType === was?.orderType ? pricesOf : priceWords)(terms, (was?.legs.length ?? 0) > 1)
  return { text: `Changed${words ? ` to ${words}` : ''} · ${state} · ${order}`, tone }
}

/**
 * What became of order `id`, once it was changed or a change of it is under
 * way: "Working · order 1000005 · changed from 1000002". Undefined when no
 * change is known: the order then speaks for itself.
 */
export function followed(accountNumber: string, id: string, seen: Seen): Result | undefined {
  const { path, v, change, stateOf, all, shown, unsure, ended, tone: stands } = standing(accountNumber, id, seen)
  // The phone also calls out a partial fill of an order still working.
  const tone = v && !isDone(v) && fillWords(v) ? 'wait' : stands
  const from = path.length ? ` · changed from ${path.map((x) => named(x, stateOf(x), true)).join(', ')}` : ''
  // "change 1000005 Rejected"
  const others = ended.map((x) => ` · change ${x.id} ${x.v?.notFound ? 'unconfirmed' : x.v ? stateWords(x.v) : 'not known yet'}`).join('')
  if (change) {
    const order = `order ${named(shown, v)}${from}`
    if (change.outcome === 'accepted' || change.outcome === 'settled') return { text: `Changed · ${order} · the new order is not known yet${others}`, tone }
    return { text: `Change sent, result not known yet · ${order}${others}`, tone }
  }
  if (all.length === 1) return undefined
  if (!v) return { text: `${path.length ? 'Changed' : 'Status unknown'} · order ${shown}${from}${others}`, tone }
  const state = unsure ? unsureWords(v) : stateWords(v)
  return { text: `${state} · order ${shown}${from}${others}`, tone }
}
