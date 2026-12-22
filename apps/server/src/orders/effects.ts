import { isBuy, isTerminal, QTY_EPS } from '@tasty-desk/core'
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
export const isPlain = (l: Pick<Leg, 'action'>) => l.action === 'Buy' || l.action === 'Sell'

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
  quantity: number
}

export const taken = (others: OtherClose[]) => others.reduce((a, o) => a + o.quantity, 0)

/**
 * What else is closing the position a leg closes: the working orders on the
 * same side, and sends of ours that tastytrade does not list yet. The orders
 * of a group cancel each other and a replacement takes the place of its
 * original, so of those only the largest counts; an exit waiting for its entry
 * does not.
 */
export function otherCloses(leg: Leg, store: { workingOrders(): Order[]; order(id: string): Order | undefined; findOrderByExternalId(ext: string): Order[] }, sends: IntentRow[]): OtherClose[] {
  const same = (l: { symbol: string; action: LegAction }) => l.symbol === leg.symbol && isBuy(l.action) === isBuy(leg.action) && !l.action.endsWith('to Open')
  const working = store.workingOrders()
  const placeOf = (o: Order) => (o.complexOrderId ? `group ${o.complexOrderId}` : working.some((x) => x.id === o.replacesOrderId) ? o.replacesOrderId! : o.id)
  const found = new Map<string, OtherClose>()
  for (const o of working) {
    const l = o.status !== 'Contingent' && o.legs.find(same)
    if (!l) continue
    const quantity = l.remainingQuantity ?? l.quantity
    if (quantity > (found.get(placeOf(o))?.quantity ?? 0)) found.set(placeOf(o), { what: `order #${o.id}`, quantity })
  }
  for (const r of sends) {
    const l = r.context.legs?.find(same)
    const listed = (r.externalId && store.findOrderByExternalId(r.externalId).length) || r.broker?.orders.some((o) => store.order(o.id)) || (r.operation === 'replace' && working.some((o) => o.id === r.targetOrderId))
    if (!l || listed) continue
    const open = r.broker?.orders.find((o) => !isTerminal(o.status))
    found.set(r.id, { what: open ? `order #${open.id}` : r.dispatch === 'unknown' ? 'an order whose outcome is unknown (check it at tastytrade, then acknowledge it)' : 'an order that is being sent', quantity: l.quantity })
  }
  return [...found.values()]
}

/** Why an order would not just close what is held (signed), if it would not. */
export function opensInstead(leg: Leg, held: number, others: OtherClose[] = [], now = ''): string | undefined {
  const side = isBuy(leg.action) ? 'long' : 'short'
  const left = isBuy(leg.action) ? -held : held
  if (left < leg.quantity - QTY_EPS) return `You ${now}hold ${held} ${leg.symbol}, so this would ${left < 0 ? `add to the ${side}` : `open a ${side}`}`
  if (left < leg.quantity + taken(others) - QTY_EPS)
    return `You ${now}hold ${held} ${leg.symbol} and ${others.map((o) => `${o.what} may already close ${o.quantity}`).join(', ')}, so this could open a ${side}`
  return undefined
}
