// What a row of the Orders screen says about an order. Words only: what is
// sent and signed is worded in lib/ticket.ts.
import { executedOf, fillPrice, orderStatusText } from '@tasty-desk/core/orderStatus'
import type { Order } from '@tasty-desk/core/types'
import { exactPx } from './format'
import { orderPrice, orderWords, tifWords } from './ticket'

/** "95.00/94.50", "1.25 CR": a working order's price as the row's button shows it. */
export const priceOf = (o: Order) =>
  `${o.orderType === 'Stop Limit' ? `${exactPx(o.stopTrigger)}/` : ''}${exactPx(orderPrice(o))}${o.priceEffect === 'Credit' ? ' CR' : o.legs.length > 1 ? ' DB' : ''}`

/** That button's name: enough to tell it from every other one. "Change price, SELL CLOSE 1 JPM, Stop 290.00" */
export const priceName = (o: Order) => `Change price, ${orderWords(o)}, ${o.orderType} ${priceOf(o)}, ${tifWords(o)}`

/**
 * What an opened order offers, each of them only a way to its review. `canModify`: this phone may change orders now.
 * `bracket`: none when it is in no bracket, and off when it cannot be cancelled from here.
 */
export const orderActions = (o: Order, canModify: boolean) => ({
  change: canModify && !!o.editable && orderPrice(o) !== undefined,
  cancel: canModify && !!o.cancellable,
  bracket: o.complexOrderId ? (canModify ? ('on' as const) : ('off' as const)) : undefined
})

/** An order that is done, in what it was for: nothing of it remains to be named by. */
export const doneWords = (o: Order) => orderWords({ ...o, legs: o.legs.map((l) => ({ ...l, remainingQuantity: l.quantity })) })

/** "Filled", "Cancelled, 1 of 2 filled" */
export const doneStatus = (o: Order) => orderStatusText(o)

const decimals = (v: number) => (String(Number(v.toFixed(8))).split('.')[1] ?? '').length

/** What a done order traded at, per unit: a dash when its fills do not say. The price it asked for when nothing filled. */
export function donePrice(o: Order): string {
  if (executedOf(o) <= 0) return orderPrice(o) === undefined ? '—' : priceOf(o)
  const at = fillPrice(o)
  if (at === undefined) return '—'
  // the price of one fill is exact (/ZB trades in 0.03125); an average is rounded, to no less than its fills have
  const places = Math.max(4, ...o.legs.flatMap((l) => (l.fills ?? []).map((f) => decimals(f.price))))
  return `${exactPx(Number(at.toFixed(places)))}${o.legs.length > 1 ? (o.priceEffect === 'Credit' ? ' CR' : ' DB') : ''}`
}
