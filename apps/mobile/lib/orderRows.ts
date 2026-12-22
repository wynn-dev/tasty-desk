// What a row of the Orders screen says about an order. Words only: what is
// sent and signed is worded in lib/ticket.ts.
import { executedLeg, filledOf, orderStatusText } from '@tasty-desk/core/orderStatus'
import type { Order, OrderLeg } from '@tasty-desk/core/types'
import { exactPx } from './format'
import { orderPrice, orderWords, tifWords } from './ticket'

/** "95.00/94.50", "1.25 CR": a working order's price as the row's button shows it. */
export const priceOf = (o: Order) =>
  `${o.orderType === 'Stop Limit' ? `${exactPx(o.stopTrigger)}/` : ''}${exactPx(orderPrice(o))}${o.priceEffect === 'Credit' ? ' CR' : o.legs.length > 1 ? ' DB' : ''}`

/** That button's name: enough to tell it from every other one. "Change price, SELL CLOSE 1 JPM, Stop 290.00" */
export const priceName = (o: Order) => `Change price, ${orderWords(o)}, ${o.orderType} ${priceOf(o)}, ${tifWords(o)}`

/** An order that is done, in what it was for: nothing of it remains to be named by. */
export const doneWords = (o: Order) => orderWords({ ...o, legs: o.legs.map((l) => ({ ...l, remainingQuantity: l.quantity })) })

/** "Filled", "Cancelled, 1 of 2 filled" */
export const doneStatus = (o: Order) => orderStatusText(o)

const average = (l: OrderLeg) => (l.fills ?? []).reduce((a, f) => a + f.price * f.quantity, 0) / filledOf(l)

/** What a done order traded at, per unit; the price it asked for when nothing filled. */
export function donePrice(o: Order): string {
  const [l] = o.legs
  if (o.legs.length === 1 && l && filledOf(l) > 0) return exactPx(Number(average(l).toFixed(4)))
  if (o.legs.some((x) => executedLeg(o.status, x) > 0) && o.legs.every((x) => filledOf(x) > 0)) {
    const unit = Math.min(...o.legs.map((x) => x.quantity))
    if (o.legs.every((x) => Number.isInteger(x.quantity / unit))) {
      const net = o.legs.reduce((a, x) => a + (x.action.startsWith('Sell') ? 1 : -1) * average(x) * (x.quantity / unit), 0)
      return `${exactPx(Number(Math.abs(net).toFixed(4)))}${net >= 0 ? ' CR' : ' DB'}`
    }
  }
  return orderPrice(o) === undefined ? '—' : priceOf(o)
}
