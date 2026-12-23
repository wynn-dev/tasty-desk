// What an order has become. tastytrade changes an order by ending it and
// putting another in its place, under a new number, so an order that was
// changed reads "Cancelled" while it still works. Here the whole chain of
// changes is followed, through what the account lists and what the server says
// of each change. Pure; unit tested.
import { executedOf, isDone, isTerminal, orderStatus, orderStatusText, type OrderVersion } from '@tasty-desk/core/orderStatus'
import { orderRole } from '@tasty-desk/core/orders'
import { changedTerms, type Changed, type Terms } from '@tasty-desk/core/orderWords'
import type { Order, OrderIntent } from '@tasty-desk/core/types'

/** What this phone knows to follow an order with: every account's orders, and every order action. */
export interface Seen {
  orders: readonly Order[]
  intents: readonly OrderIntent[]
}

export interface Result {
  text: string
  tone: 'ok' | 'wait' | 'bad'
}

const quantity = (v: OrderVersion) => (v.legs ? v.legs.reduce((a, l) => a + l.quantity, 0) : v.quantity)
const n = (x: number) => String(Number(x.toFixed(6)))
/** "1 of 3 filled", or nothing when nothing did. */
const fillWords = (v: OrderVersion | undefined) => (v && executedOf(v) > 0 ? `${n(executedOf(v))}${quantity(v) ? ` of ${n(quantity(v)!)}` : ''} filled` : '')
/** "1000002", or "1000002 (1 of 3 filled)": each order says its own fills, which are never added up. */
const named = (id: string, v: OrderVersion | undefined) => (fillWords(v) ? `${id} (${fillWords(v)})` : id)

/** An order's state in words. Only one tastytrade calls live is "Working". */
function stateWords(v: OrderVersion): string {
  if (isDone(v)) return orderStatusText(v)
  const text = orderStatusText(v)
  const words = text === 'Live' ? 'Working' : text === 'Replace Requested' ? 'Change requested' : text
  return fillWords(v) ? `${words}, ${fillWords(v)}` : words
}

/** The later of two versions: an order that ended stays ended, and what filled stays filled. */
const later = (a: OrderVersion | undefined, b: OrderVersion | undefined) => {
  if (!a || !b) return a ?? b
  const [x, y] = [isDone(a), isDone(b)]
  return x !== y ? (x ? a : b) : executedOf(b) > executedOf(a) ? b : a
}

const refused = (i: OrderIntent) => ['reviewed', 'refused', 'expired', 'denied', 'rejected'].includes(i.outcome)

/** Every order that took the place of `id`, or of one that did, and which of them stands now. */
function chainOf(accountNumber: string, id: string, seen: Seen) {
  const orders = seen.orders.filter((o) => o.accountNumber === accountNumber)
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
  const newest = all[all.length - 1]
  const works = (x: string) => {
    const v = stateOf(x)
    return !!v && !isDone(v)
  }
  const last = (is: (status: string) => boolean) =>
    all.filter((x) => {
      const v = stateOf(x)
      return !!v && is(orderStatus(v))
    }).pop()
  // A change can end while the order it was for works on, or after that order
  // filled; one that was rejected never took its place.
  const shown = works(newest) || !stateOf(newest) ? newest : (last((s) => !isTerminal(s)) ?? last((s) => s === 'Filled') ?? last((s) => s !== 'Rejected') ?? newest)

  return { orders, changes, targetOf, stateOf, before, all, shown }
}

/** The terms of the order that stands now where `id` was changed: from its own record, or from the change while that is still on its way. */
function termsNow(accountNumber: string, id: string, seen: Seen): Terms | undefined {
  const { orders, changes, shown } = chainOf(accountNumber, id, seen)
  const own = orders.find((o) => o.id === shown)
  if (shown === id && !own?.replacesOrderId) return undefined
  const change = changes.find((x) => x.broker?.orderId === shown)
  return own ?? (change && changedTerms(change))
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
  const group = i.operation === 'bracket' ? i.broker?.complexOrderId : undefined
  // the first of them still listed: a change takes the group and the role of what it changes
  const exit = (role: 'take profit' | 'stop loss') => {
    const first = group && seen.orders.filter((o) => o.accountNumber === i.accountNumber && o.complexOrderId === group && orderRole(o) === role).sort((a, b) => a.id.localeCompare(b.id, 'en', { numeric: true }))[0]
    return first ? termsNow(i.accountNumber, first.id, all) : undefined
  }
  const now: Changed = { order: termsNow(i.accountNumber, id, all), takeProfit: exit('take profit'), stopLoss: exit('stop loss') }
  return now.order || now.takeProfit || now.stopLoss ? now : undefined
}

/**
 * What became of order `id`, once it was changed or a change of it is under
 * way: "Working · order 1000005 · changed from 1000002". Undefined when no
 * change is known: the order then speaks for itself.
 */
export function followed(accountNumber: string, id: string, seen: Seen): Result | undefined {
  const { changes, targetOf, stateOf, before, all, shown } = chainOf(accountNumber, id, seen)
  const path: string[] = []
  for (let x = before.get(shown); x !== undefined; x = before.get(x)) path.push(x)
  const from = path.length ? ` · changed from ${path.map((x) => named(x, stateOf(x))).join(', ')}` : ''
  const v = stateOf(shown)

  const replaced = [...before.values()].includes(shown)
  const change = replaced ? undefined : changes.find((i) => targetOf(i) === shown && !i.broker?.orderId)
  // an order that filled did, whatever was asked of it
  if (change && !(v && orderStatus(v) === 'Filled')) {
    const order = `order ${named(shown, v)}${from}`
    if (change.outcome === 'accepted' || change.outcome === 'settled') return { text: `Changed · ${order} · the new order is not known yet`, tone: 'wait' }
    return { text: `Change sent, result not known yet · ${order}`, tone: 'wait' }
  }
  if (all.length === 1) return undefined
  if (!v) return { text: `Changed · order ${shown}${from}`, tone: 'wait' }
  // the changes of it that ended instead: "change 1000005 Rejected"
  const ended = all
    .filter((x) => before.get(x) === shown)
    .map((x) => {
      const ofIt = stateOf(x)
      return ` · change ${x} ${ofIt ? stateWords(ofIt) : 'not known yet'}`
    })
    .join('')
  const tone = isDone(v) ? (orderStatus(v) === 'Filled' ? 'ok' : 'bad') : fillWords(v) ? 'wait' : 'ok'
  return { text: `${stateWords(v)} · order ${shown}${from}${ended}`, tone }
}
