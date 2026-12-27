// What a notice leads with once an action went through: what was just done, and
// at which price ("Bought 1 QQQ at 619.41", "Stop moved to 583.38"). Words
// only: they are read from what the account lists, and nothing decides by them.
import { followed } from '@tasty-desk/core/changed'
import { isDone, isUnconfirmed, namedLeg, orderStatus } from '@tasty-desk/core/orderStatus'
import { orderRole } from '@tasty-desk/core/orders'
import { replacements, type Seen } from '@tasty-desk/core/replaced'
import type { Order, OrderIntent, OrderRequest } from '@tasty-desk/core/types'
import { exactPx } from './format'
import { donePrice } from './orderRows'
import { askedWords, priceTerms } from './reviewWords'

/** The order that stands now where `id` was changed, by whoever changed it. */
export function standsNow(accountNumber: string, id: string, seen: Seen): string {
  const { successor } = replacements(seen)
  const path = [id]
  for (;;) {
    const next = successor({ accountNumber, id: path[path.length - 1] })
    if (!next?.accepted || path.includes(next.id)) return path[path.length - 1]
    path.push(next.id)
  }
}

const lower = (s: string) => s.charAt(0).toLowerCase() + s.slice(1)
/** "Buy to close 1 SPY". Undefined of an order whose report lacks a leg. */
const nameOf = (o: Order) => (o.legs.length && o.legs.every(namedLeg) && !o.missingLegs?.length ? askedWords(o as OrderRequest).title : undefined)
const done = (title: string) => (/^(Buy|Sell)\b/.test(title) ? title.replace(/^Buy/, 'Bought').replace(/^Sell/, 'Sold') : `${title}, filled`)
const exit = (o: Order | undefined) => (o && orderRole(o) === 'take profit' ? 'Take profit' : undefined)

export interface ResultWords {
  title: string
  /** instead of the outcome, where the title says that one already or knows more */
  says?: string
  /** what stands smaller: the limit of an order that filled, or which order was changed or cancelled */
  more?: string
}

/** Undefined while there is nothing to lead with but the order as it was signed. */
export function resultWords(i: OrderIntent, known: Seen): ResultWords | undefined {
  if (i.outcome !== 'accepted') return undefined
  const seen = { ...known, intents: [i, ...known.intents] }
  const find = (id: string | undefined) => seen.orders.find((o) => o.accountNumber === i.accountNumber && o.id === id)
  if (i.operation === 'cancel') {
    if (i.broker?.cancelResult !== 'cancelled') return undefined
    const o = i.targetComplexOrderId ? undefined : find(i.targetOrderId)
    const name = o && nameOf(o)
    return { title: `${exit(o) ?? (i.targetComplexOrderId ? 'Bracket' : o?.orderType?.startsWith('Stop') ? 'Stop' : 'Order')} cancelled`, ...(name ? { says: `Order ${o.id}`, more: lower(name) } : null) }
  }
  if (!i.broker?.orderId) return undefined
  const o = find(standsNow(i.accountNumber, i.broker.orderId, seen))
  const name = o && nameOf(o)
  if (!o || !name || isUnconfirmed(o)) return undefined
  // a change names the order it was for
  const changed = i.operation === 'replace' && i.targetOrderId ? followed(i.accountNumber, i.targetOrderId, seen)?.text.replaceAll(' · ', ', ') : undefined
  if (orderStatus(o) === 'Filled') {
    const at = donePrice(o, seen.intents).replace(/ CR$/, ' credit').replace(/ DB$/, ' debit')
    const terms = lower(priceTerms(o as OrderRequest, o.legs.length === 1 ? o.priceEffect : undefined))
    // the account can list the fill a moment before the action's own report has it
    const early = o.id === i.broker.orderId && !i.broker.orders.some((x) => x.id === o.id && orderStatus(x) === 'Filled')
    return { title: `${done(name)}${/^\d/.test(at) ? ` at ${at}` : ''}`, says: changed ?? (early ? `Filled, order ${o.id}` : undefined), more: terms }
  }
  // an order that ended some other way, or works on as it was, was not moved
  if (i.operation !== 'replace' || isDone(o) || o.id === i.targetOrderId) return undefined
  const limit = o.orderType === 'Limit'
  const price = limit ? o.price : o.orderType === 'Stop' ? o.stopTrigger : undefined
  return {
    title: price === undefined ? `Order changed to ${lower(priceTerms(o as OrderRequest))}` : `${exit(o) ?? (limit ? 'Limit' : 'Stop')} moved to ${exactPx(price)}`,
    says: changed,
    more: lower(name)
  }
}
