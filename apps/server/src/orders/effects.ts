import { executedLeg, isBuy, isDone, isEntry, isTerminal, isUnconfirmed, QTY_EPS } from '@tasty-desk/core'
import type { LegAction, LegEffect, Order } from '@tasty-desk/core/types'
import type { IntentRow } from './intents'

// A review states what the order does to each position, and the order goes out
// only while that is still true. See "What an order does to a position" in
// apps/server/PROTOCOL.md.

type Leg = Pick<LegEffect, 'symbol' | 'action' | 'quantity'>

/** What a leg does to a (signed) position. */
export function effectOf(leg: Pick<Leg, 'action' | 'quantity'>, held: number): LegEffect['effect'] {
  const against = isBuy(leg.action) ? -held : held
  if (against <= QTY_EPS) return against < -QTY_EPS ? 'adds' : 'opens'
  const left = against - leg.quantity
  return left > QTY_EPS ? 'reduces' : left < -QTY_EPS ? 'reverses' : 'closes'
}

/** It takes nothing from the position. */
export const isOpeningEffect = (effect: LegEffect['effect']) => effect === 'opens' || effect === 'adds'

/** A future's plain Buy or Sell: the action does not tell tastytrade whether it opens or closes, so only the position does. */
export const isPlain = (l: Pick<Side, 'action'>) => l.action === 'Buy' || l.action === 'Sell'

/** Which part of a bracket an order is, by its tag: one order triggers the others. The two of a plain OCO say nothing about a position. */
export function bracketRole(o: Order): 'entry' | 'exit' | undefined {
  const [type, part] = o.complexOrderTag?.split('::') ?? []
  return !type?.startsWith('OTO') ? undefined : part === 'trigger-order' ? 'entry' : 'exit'
}

/** "Closes 1 of long 2 /ESZ6" */
export function effectWords(e: LegEffect): string {
  const held = `${e.position < 0 ? 'short' : 'long'} ${Math.abs(e.position)} ${e.symbol}`
  const side = isBuy(e.action) ? 'long' : 'short'
  switch (e.effect) {
    case 'opens':
      return `Opens ${side} ${e.quantity} ${e.symbol}`
    case 'adds':
      return `Adds ${e.quantity} to ${held}`
    case 'reduces':
      return `Closes ${e.quantity} of ${held}`
    case 'closes':
      return `Closes ${held}`
    case 'reverses':
      return `Closes ${held} and opens ${side} ${Number((e.quantity - Math.abs(e.position)).toFixed(8))}`
  }
}

/** The legs that must only close: every "to Close" one. A plain futures Buy or Sell does not say; `closes` is its client saying so. */
export function closingLegs<L extends Leg>(legs: L[], closes?: boolean): L[] {
  const opening = closes && legs.find((l) => l.action.endsWith('to Open'))
  if (opening) throw new Error(`${opening.action} ${opening.symbol} opens a position, so this order is not a close`)
  return closes ? legs : legs.filter((l) => l.action.endsWith('to Close'))
}

/** Something else that closes the same position. */
export interface OtherClose {
  what: string
  /** Infinity: how much is not known */
  quantity: number
  /** a bracket, whose exits will close it: its id, or '' while that is not known */
  bracket?: string
}

export const taken = (others: OtherClose[]) => others.reduce((a, o) => a + o.quantity, 0)

interface OrderBook {
  openOrders(): Order[]
  records(): Order[]
  order(id: string): Order | undefined
  lineage(id: string): Map<string, Order | undefined>
  groupIdOf(id: string): string | undefined
  findOrderByExternalId(ext: string): Order[]
}
type Side = { symbol?: string; action?: LegAction }
const sameSide = (leg: Leg) => (l: Side) => l.symbol === leg.symbol && !!l.action && isBuy(l.action) === isBuy(leg.action) && !l.action.endsWith('to Open')
/** What a bracket's entry does to the position a leg closes. */
const makesIt = (leg: Leg) => (l: Side) => l.symbol === leg.symbol && !!l.action && isBuy(l.action) !== isBuy(leg.action)

/**
 * The brackets in whose position a leg closes, while their entry works or their exits wait for it: once live, an
 * exit counts like any other order. One that a list left out is not over for that: its bracket is read to tell. So is
 * that of an order of which nothing says what it trades.
 */
export function bracketsOver(leg: Leg, store: Pick<OrderBook, 'openOrders' | 'records' | 'groupIdOf'>): string[] {
  const exit = sameSide(leg)
  const listed = store.openOrders()
  const over = store
    .records()
    .filter((o) => !isDone(o) && (!o.legs.length || (bracketRole(o) === 'entry' ? o.legs.some(makesIt(leg)) : (o.status === 'Contingent' || !listed.some((x) => x.id === o.id)) && o.legs.some(exit))))
  return [...new Set(over.flatMap((o) => store.groupIdOf(o.id) ?? []))]
}

/**
 * May an order still work? That tastytrade says it does not have it (`gone`) is no more than one report: its reads can
 * lag behind each other, so by itself that ends nothing. Together with another order that took its place (a rejected one did not) it does.
 */
export const mayWork = (o: Order, all: Order[], gone: string[]) => !isDone(o) && !(gone.includes(o.id) && all.some((x) => x.replacesOrderId === o.id && x.status !== 'Rejected' && !isUnconfirmed(x)))

/** Is an order the entry of its group, or does nothing say which part of it it is? */
export const mayOpen = (o: Order) => isEntry(o) || (!o.complexOrderTag && !o.legs.length)

/** May an order have filled more than our record says: is it all there is to say, or does no report say its legs or what is left of them? */
export const mayHaveFilled = (o: Order, gone: string[]) =>
  (gone.includes(o.id) && (!isDone(o) || !!o.uncertain)) || !o.legs.length || (o.status !== 'Filled' && o.legs.some((l) => l.remainingQuantity === undefined))

/**
 * How much of the position a leg closes is for the exits of a bracket to close,
 * by the bracket's orders: what its entry filled less what its exits closed of
 * it, and never more than the largest of those still open can close. But never
 * less than that one can close beyond what the entry can still fill: a fill of
 * one exit need not make its sibling smaller. Nothing once every exit is done.
 * The entry is also the orders it replaced, which may have filled in part
 * before. Undefined when what it filled is not known. `gone`: tastytrade says
 * it does not have these.
 */
export function reservedBy(leg: Leg, orders: Order[], gone: string[]): number | undefined {
  const makes = makesIt(leg)
  const closes = sameSide(leg)
  const isEntry = (o: Order) => (bracketRole(o) ? bracketRole(o) === 'entry' : o.legs.some(makes))
  const entries = orders.filter(isEntry)
  const exits = orders.filter((o) => !isEntry(o) && o.legs.some(closes))
  const open = exits.filter((o) => mayWork(o, orders, gone))
  // One of which nothing says what it trades may be an exit, too.
  if (orders.some((o) => !o.legs.length && bracketRole(o) !== 'entry' && mayWork(o, orders, gone))) return undefined
  if (exits.length && !open.length) return 0
  const known = (o: Order) => !mayHaveFilled(o, gone) && (!o.replacesOrderId || entries.some((x) => x.id === o.replacesOrderId))
  if (!entries.length || !entries.every(known)) return undefined
  const filled = entries.flatMap((o) => o.legs.filter(makes).map((l) => executedLeg(o.status, l))).reduce((a, n) => a + n, 0)
  // The largest, not all: a fill of one exit can also show as less remaining of its sibling.
  const closed = Math.max(0, ...exits.flatMap((o) => o.legs.filter(closes).map((l) => executedLeg(o.status, l))))
  // An answer without any exit does not say that there is none.
  if (!exits.length) return filled
  const most = Math.max(...open.flatMap((o) => o.legs.filter(closes).map((l) => l.remainingQuantity ?? l.quantity)))
  // Of an entry and the order that replaces it only one fills.
  const working = entries.filter((o) => !isDone(o)).flatMap((o) => o.legs.filter(makes).map((l) => l.quantity - executedLeg(o.status, l)))
  const toFill = working.length ? Math.min(...working) : 0
  return Math.max(0, most - toFill, Math.min(most, filled - closed))
}

/**
 * What else is closing the position a leg closes: the working orders on the
 * same side, and sends of ours that tastytrade does not list yet. The orders
 * of a group cancel each other and a replacement takes the place of its
 * original, so of those only the largest counts. An exit waiting for its entry
 * counts with what `reserved` says is for the exits of its bracket.
 */
export function otherCloses(leg: Leg, store: OrderBook, sends: IntentRow[], reserved: (bracket: string) => number | undefined): OtherClose[] {
  const same = sameSide(leg)
  const working = store.openOrders()
  // That it replaced one may be known only from our own change.
  const before = (o: Order) => o.replacesOrderId ?? sends.find((r) => r.operation === 'replace' && r.broker?.orderId === o.id)?.targetOrderId
  const groupOf = (o: Order) => o.complexOrderId ?? store.groupIdOf(o.id)
  const placeOf = (o: Order, among = working): string => {
    const group = groupOf(o)
    if (group) return `group ${group}`
    const was = among.find((x) => x.id === before(o))
    return was ? placeOf(was, among.filter((x) => x !== o)) : o.id
  }
  const found = new Map<string, OtherClose>()
  for (const o of working) {
    const l = o.legs.find(same)
    if (!l) continue
    const group = groupOf(o)
    // Only a bracket exit counts through its group below. Without a tag,
    // look for the group's trigger on the opposite side of this position.
    if (o.status === 'Contingent' && group) {
      const tagged = [...store.lineage(o.id).values()].find((x) => x?.complexOrderTag)
      if (tagged ? bracketRole(tagged) === 'exit' : store.records().some((x) => bracketRole(x) === 'entry' && x.legs.some(makesIt(leg)) && store.groupIdOf(x.id) === group)) continue
    }
    const place = placeOf(o)
    const quantity = l.remainingQuantity ?? l.quantity
    if (quantity > (found.get(place)?.quantity ?? 0)) found.set(place, { what: `order #${o.id}`, quantity })
  }
  for (const id of bracketsOver(leg, store)) {
    const quantity = reserved(id) ?? Infinity
    if (quantity > QTY_EPS) found.set(`group ${id}`, { what: `bracket #${id}`, quantity: Math.max(quantity, found.get(`group ${id}`)?.quantity ?? 0), bracket: id })
  }
  for (const r of sends) {
    const entry = r.operation === 'bracket' && r.context.legs?.some(makesIt(leg))
    const l = r.context.legs?.find(same)
    const listed = (r.externalId && store.findOrderByExternalId(r.externalId).length) || r.broker?.orders.some((o) => store.order(o.id) || working.some((x) => x.id === o.id)) || (r.operation === 'replace' && working.some((o) => o.id === r.targetOrderId))
    if ((!l && !entry) || listed) continue
    const open = r.broker?.orders.find((o) => !isTerminal(o.status))
    const what = (kind: string) => (open ? `order #${open.id}` : r.dispatch === 'unknown' ? `an ${kind} whose outcome is unknown (check it at tastytrade, then acknowledge it)` : `an ${kind} that is being sent`)
    found.set(r.id, l ? { what: what('order'), quantity: l.quantity } : { what: r.broker?.complexOrderId ? `bracket #${r.broker.complexOrderId}` : what('entry'), quantity: Infinity, bracket: r.broker?.complexOrderId ?? '' })
  }
  return [...found.values()]
}

const closesWords = (o: OtherClose) =>
  o.bracket === undefined ? `${o.what} may already close ${o.quantity}` : o.quantity === Infinity ? `how much of ${o.what} has filled, for its exits to close, is not known` : `the exits of ${o.what} will close ${o.quantity}`

/** Why an order would not just close what is held (signed), if it would not. */
export function opensInstead(leg: Leg, held: number, others: OtherClose[] = [], now = ''): string | undefined {
  const side = isBuy(leg.action) ? 'long' : 'short'
  const left = isBuy(leg.action) ? -held : held
  if (left < leg.quantity - QTY_EPS) return `You ${now}hold ${held} ${leg.symbol}, so this would ${left < 0 ? `add to the ${side}` : `open a ${side}`}`
  if (left < leg.quantity + taken(others) - QTY_EPS) {
    const brackets = others.flatMap((o) => (o.bracket ? [`#${o.bracket}`] : []))
    return `You ${now}hold ${held} ${leg.symbol} and ${others.map(closesWords).join(', ')}, so this could open a ${side}${brackets.length ? `. Cancel bracket ${brackets.join(' and ')} first` : ''}`
  }
  return undefined
}
