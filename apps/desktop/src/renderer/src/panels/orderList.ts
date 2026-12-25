import { easternDate, roundToTick, tickFor } from '@tasty-desk/core/orders'
import { fillPrice, fillsCover, filledOf, isUnconfirmed, namedLeg, orderStatus, wholeOrder } from '@tasty-desk/core/orderStatus'
import { contractOf, orderPrice } from '@tasty-desk/core/orderWords'
import { midNet, naturalNet, strictMid, type SignedPrice } from '@tasty-desk/core/pricing'
import type { CancelTarget } from '@shared/cancels'
import type { Instrument, Order, OrderIntent, PriceEffect, Quote } from '@shared/types'
import type { SortValue } from '../components/sort'
import { fmtTimeET } from '../format'

// What the Orders panel works out from the orders: how they sort, which a
// search finds, what a cancel covers, and the market of each. Pure.

export const keyOf = (o: Pick<Order, 'accountNumber' | 'id'>) => `${o.accountNumber}:${o.id}`

export type OrderColumn = 'time' | 'order' | 'type' | 'price' | 'mid' | 'tif' | 'status' | 'fill'
/** The columns whose first click sorts by name, A to Z. */
export const NAMES: readonly OrderColumn[] = ['order', 'type', 'tif', 'status']

const receivedAt = (o: Order) => Date.parse(o.receivedAt ?? '')
/** The panel's own order: the newest first. The server lists the last changed first, which moves rows with every report. */
export const newestFirst = (orders: readonly Order[]) => [...orders].sort((a, b) => Number(b.id) - Number(a.id))

export function sortValue(o: Order, by: OrderColumn, mid: (o: Order) => number | undefined): SortValue {
  switch (by) {
    case 'time':
      return receivedAt(o)
    case 'order':
      return o.underlying
    case 'type':
      return o.orderType
    case 'price':
      return orderPrice(o)
    case 'mid':
      return mid(o)
    case 'tif':
      return `${o.timeInForce ?? ''} ${o.gtcDate ?? ''}`.trim()
    case 'status':
      return orderStatus(o)
    case 'fill':
      return fillPrice(o)
  }
}

/** When an order was received, market time: the time today, and the date of an earlier day. `whole` has both. */
export function received(o: Order, now = Date.now()): { short: string; whole?: string } {
  const at = receivedAt(o)
  if (!Number.isFinite(at)) return { short: '' }
  const day = easternDate(at)
  const time = fmtTimeET(at)
  const date = `${day.slice(5, 7)}/${day.slice(8)}/${day.slice(2, 4)}`
  return { short: day === easternDate(now) ? time : date, whole: `${date} ${time} ET` }
}

// ------------------------------------------------------------------- find

const lower = (s: string | undefined) => (s ?? '').toLowerCase()

/**
 * Which orders `text` finds: every word of it starts a word of the order (its
 * number, symbol, contracts, side, type, time in force or status), or ends its
 * number. A word that is the symbol of a listed order finds that symbol only,
 * so that F does not also find what was filled.
 */
export function finder(text: string, listed: readonly Order[]): (o: Order) => boolean {
  const words = lower(text).split(/\s+/).filter(Boolean)
  const symbols = new Set(listed.map((o) => lower(o.underlying)))
  return (o) => {
    const has = [o.id, `#${o.id}`, o.underlying, o.underlying.replace(/^[./]+/, ''), o.orderType, o.timeInForce, orderStatus(o), o.complexOrderTag, ...wholeOrder(o).legs.flatMap((l) => [contractOf(l), l.action])]
      .flatMap((s) => lower(s).split(/[\s:]+/))
      .filter(Boolean)
    return words.every((w) => (symbols.has(w) ? lower(o.underlying) === w : has.some((h) => h.startsWith(w)) || (/^\d{2,}$/.test(w) && o.id.endsWith(w))))
  }
}

const ON_ITS_WAY = new Set(['Routed', 'In Flight', 'Cancel Requested', 'Replace Requested'])

/**
 * The orders no search leaves out: on their way or being changed or cancelled,
 * of a status or an outcome that is not known. `unsure`: what the list says of
 * an order that may have been replaced.
 */
export function openQuestions(intents: Iterable<OrderIntent>): (o: Order, unsure?: string) => boolean {
  const about = new Set<string>()
  for (const i of intents) {
    if (i.outcome !== 'pending' && !(i.outcome === 'unknown' && (!i.acknowledgedAt || i.cancelAgain))) continue
    for (const id of [i.targetOrderId, i.broker?.orderId, ...(i.broker?.orders ?? []).map((o) => o.id), ...(i.cancelAgain ?? []).map((c) => c.orderId)]) if (id) about.add(`${i.accountNumber}:${id}`)
    if (i.targetComplexOrderId) about.add(`${i.accountNumber}:complex:${i.targetComplexOrderId}`)
  }
  return (o, unsure) => !!unsure || isUnconfirmed(o) || !o.status || ON_ITS_WAY.has(orderStatus(o)!) || about.has(keyOf(o)) || (!!o.complexOrderId && about.has(`${o.accountNumber}:complex:${o.complexOrderId}`))
}

// ----------------------------------------------------------------- cancel

/**
 * What to cancel for exactly these orders. A bracket goes as one only when all
 * of it that still works is among them; else each by itself, so that no order
 * is cancelled that was not asked for.
 */
export function cancelsFor(orders: readonly Order[], working: readonly Order[]): CancelTarget[] {
  const asked = new Set(orders.map(keyOf))
  const group = (o: Order) => `${o.accountNumber}:${o.complexOrderId}`
  const split = new Set(working.filter((o) => o.complexOrderId && !asked.has(keyOf(o))).map(group))
  const done = new Set<string>()
  return orders.flatMap((o): CancelTarget[] => {
    if (!o.complexOrderId || split.has(group(o))) return [{ accountNumber: o.accountNumber, orderId: o.id }]
    if (done.has(group(o))) return []
    done.add(group(o))
    return [{ accountNumber: o.accountNumber, complexOrderId: o.complexOrderId }]
  })
}

/** "Cancel 3 TSLA orders" */
export function cancelWords(orders: readonly Order[]): string {
  const symbols = new Set(orders.map((o) => o.underlying))
  return `Cancel ${orders.length}${symbols.size === 1 ? ` ${[...symbols][0]}` : ''} order${orders.length === 1 ? '' : 's'}`
}

// ----------------------------------------------------------------- market

export interface Side {
  price: number
  /** of a spread: is that paid or received */
  effect?: PriceEffect
}
/** The market for an order: of a spread the net price of one, the lower one as its bid. A side with a leg that has no quote is missing. */
export interface Market {
  bid?: Side
  mid?: Side
  ask?: Side
  /** its smallest step at that price */
  tick: (price: number) => number
}

export const legSymbols = (o: Order) => wholeOrder(o).legs.flatMap((l) => l.symbol ?? [])

/** Undefined where a leg is not known or shares and options are mixed: those have no price in one unit. */
export function marketOf(o: Order, instrument: (symbol: string) => Instrument | undefined, quote: (streamerSymbol: string) => Quote | undefined): Market | undefined {
  const { legs } = wholeOrder(o)
  if (!legs.length || !legs.every(namedLeg) || legs.some((l) => l.instrumentType !== legs[0].instrumentType)) return
  const insts = legs.map((l) => instrument(l.symbol))
  if (!insts.every((i) => !!i)) return
  const quotes = insts.map((i) => quote(i.streamerSymbol))
  const tick = (price: number) => tickFor(insts[0], price)
  if (legs.length === 1) {
    const side = (v: number | undefined): Side | undefined => (v !== undefined && Number.isFinite(v) && v > 0 ? { price: v } : undefined)
    return { bid: side(quotes[0]?.bid), mid: side(strictMid(quotes[0])), ask: side(quotes[0]?.ask), tick }
  }
  const mid = midNet(legs, quotes)
  const effect = o.priceEffect ?? mid?.effect
  const [natural, far] = [naturalNet(legs, quotes, 'natural'), naturalNet(legs, quotes, 'far')]
  // the bid is what a credit order gets at once, the ask what a debit order pays at once
  const [bid, ask] = effect === 'Credit' ? [natural, far] : [far, natural]
  const side = (p: SignedPrice | undefined): Side | undefined => p && { price: p.magnitude, effect: p.effect }
  return { bid: side(bid), mid: side(mid), ask: side(ask), tick }
}

/** What a click on that price puts in the price box: on the order's tick. Undefined where it is on the other side of zero, which a change of price cannot reach. */
export function priceFrom(o: Order, side: Side | undefined, tick: Market['tick']): number | undefined {
  if (!side) return
  const price = roundToTick(side.price, tick(side.price))
  if (price === 0) return side.effect ? 0 : undefined
  return !side.effect || side.effect === o.priceEffect ? price : undefined
}

// --------------------------------------------------------------- averages

export interface Average {
  quantity: number
  price: number
}
export interface Averages {
  /** each contract by itself, the shares first */
  each: { symbol: string; name: string; bought?: Average; sold?: Average }[]
  /** filled orders that are in none of them: spreads, and fills whose price is not known */
  spreads: number
  unknown: number
}

/** The average prices bought and sold at, when all these filled orders are of one underlying. */
export function averagesOf(orders: readonly Order[]): Averages | undefined {
  if (!orders.length || orders.some((o) => o.underlying !== orders[0].underlying)) return
  const sums = new Map<string, { name: string; shares: boolean; bought: Average; sold: Average }>()
  let [spreads, unknown] = [0, 0]
  for (const o of orders) {
    const { legs } = wholeOrder(o)
    if (legs.length > 1) {
      spreads++
      continue
    }
    const [l] = legs
    const fills = l?.fills ?? []
    const quantity = l ? filledOf(l) : 0
    if (!l || !namedLeg(l) || isUnconfirmed(o) || !(quantity > 0) || !fillsCover(o.status, l) || fills.some((f) => f.price === undefined)) {
      unknown++
      continue
    }
    const s = sums.get(l.symbol) ?? { name: contractOf(l), shares: l.instrumentType === 'Equity', bought: { quantity: 0, price: 0 }, sold: { quantity: 0, price: 0 } }
    sums.set(l.symbol, s)
    const side = l.action.startsWith('Buy') ? s.bought : s.sold
    side.quantity += quantity
    // the total until all are in
    side.price += fills.reduce((a, f) => a + f.price! * f.quantity, 0)
  }
  const mean = ({ quantity, price }: Average) => (quantity ? { quantity, price: Number((price / quantity).toFixed(4)) } : undefined)
  const each = [...sums]
    .sort(([, a], [, b]) => Number(b.shares) - Number(a.shares) || a.name.localeCompare(b.name, 'en', { numeric: true }))
    .map(([symbol, s]) => ({ symbol, name: s.name, bought: mean(s.bought), sold: mean(s.sold) }))
  return { each, spreads, unknown }
}
