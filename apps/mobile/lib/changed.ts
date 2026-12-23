// What an order has become. tastytrade changes an order by ending it and
// putting another in its place, under a new number, so an order that was
// changed reads "Cancelled" while it still works. Here the whole chain of
// changes is followed, through what the account lists and what the server says
// of each change. Pure; unit tested.
import { executedOf, isDone, isTerminal, orderStatus, orderStatusText, type OrderVersion } from '@tasty-desk/core/orderStatus'
import { orderRole } from '@tasty-desk/core/orders'
import { changedTerms, partsOf, type Changed, type Terms } from '@tasty-desk/core/orderWords'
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
  const group = i.operation === 'bracket' && i.request ? i.broker?.complexOrderId : undefined
  if (group) {
    const listed = exitsOf(i.accountNumber, group, all)
    const sent = (partsOf(i).exits ?? []).map((x) => {
      const isLimit = x.orderType === 'Limit'
      return { x, name: isLimit ? ('takeProfit' as const) : ('stopLoss' as const), first: listed.find((o) => orderRole(o) === (isLimit ? 'take profit' : 'stop loss')) }
    })
    // an exit whose first order is not listed any more can be of the other type by now
    const rest = listed.filter((o) => !sent.some((s) => s.first === o))
    for (const { x, name, first = rest.shift() } of sent) {
      const terms = first && termsNow(i.accountNumber, first.id, all)
      changed ||= !!terms
      now[name] = terms ?? x
    }
  }
  return changed ? now : undefined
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
