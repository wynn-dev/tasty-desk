// What a row of the Orders screen says about an order. Words only: what is
// sent and signed is worded in lib/ticket.ts.
import { filledNothing, fillPrice, isUnconfirmed, namedLeg, orderStatusText, unconfirmedText, wholeOrder } from '@tasty-desk/core/orderStatus'
import { canChangeOrder, decimalsIn } from '@tasty-desk/core/orders'
import { doubtText, orderPrices, plainWords, spreadEffect, unknownPrices, withKnownEffect } from '@tasty-desk/core/orderWords'
import type { LegKnown, Order, OrderIntent } from '@tasty-desk/core/types'
import { exactPx } from './format'
import { orderPrice, orderWords, tifWords } from './ticket'

/** "95.00/94.50", "1.25 CR": a working order's price as the row's button shows it. One its report lacks is said to be unknown, and only a market order is "MKT". */
export function priceOf(order: Order, intents: readonly OrderIntent[] = []): string {
  const o = withKnownEffect(order, intents)
  if (orderPrices(o)[0] === 'MKT') return 'MKT'
  const stop = o.stopTrigger === undefined ? 'stop unknown' : exactPx(o.stopTrigger)
  const own = linePrice(o)
  const effect = wholeOrder(o).legs.length > 1 ? spreadEffect(o.priceEffect) : o.priceEffect === 'Credit' ? ' CR' : ''
  if (o.orderType === 'Stop Limit' || (!o.orderType && o.stopTrigger !== undefined && o.price !== undefined)) return `${stop}/${o.price === undefined ? 'limit unknown' : `${exactPx(o.price)}${effect}`}`
  return unknownPrices(o)[0] ?? `${exactPx(own)}${effect}`
}

/** The same in the detail of what is held, whose size says already which way the money goes: a stock's has no "CR" there. */
export function priceHeld(o: Order, intents: readonly OrderIntent[] = []): string {
  const { legs } = wholeOrder(o)
  return priceOf(legs.length === 1 && legs[0].instrumentType === 'Equity' ? { ...o, priceEffect: undefined } : o, intents)
}

// A chart line needs one known contract and side, even when only one leg was reported.
export const ordersForChart = (working: readonly Order[], symbol: string) =>
  working
    .map((o) => ({ ...wholeOrder(o), editable: canChangeOrder(o) }))
    .filter((o): o is Order & { legs: [LegKnown] } => o.legs.length === 1 && namedLeg(o.legs[0]) && o.legs[0].symbol === symbol && linePrice(o) !== undefined)

/** Where an order's line stands on the chart: at its own price, else at the one that is known of it. */
export const linePrice = (o: Order) => orderPrice(o) ?? o.stopTrigger ?? o.price

const LINE: Record<string, string> = { Limit: 'LMT', Stop: 'STP', 'Stop Limit': 'STP LMT', Market: 'MKT' }
/** "LMT", "STP LMT, limit unknown" for one whose report lacks a price, or "STP, unconfirmed" while its reports disagree. */
export const lineLabel = (o: Order) => [o.orderType ? LINE[o.orderType] ?? o.orderType : 'Type unknown', ...unknownPrices(o), ...(isUnconfirmed(o) ? ['unconfirmed'] : [])].join(', ')

/** That button's name: enough to tell it from every other one. "Change price, SELL CLOSE 1 JPM, Stop 290.00" */
export const priceName = (o: Order, price = priceOf(o)) => `Change price, ${orderWords(o)}, ${o.orderType ?? 'Type unknown'} ${price}, ${tifWords(o)}${unconfirmedText(o)}`

/**
 * What an opened order offers, each of them only a way to its review. `canModify`: this phone may change orders now.
 * `bracket`: none when it is in no bracket, and off when it cannot be cancelled from here.
 */
export const orderActions = (o: Order, canModify: boolean) => ({
  change: canModify && canChangeOrder(o) && orderPrice(o) !== undefined,
  cancel: canModify && !!o.cancellable,
  bracket: o.complexOrderId ? (canModify ? ('on' as const) : ('off' as const)) : undefined
})

/** Under a done order's legs: "Filled", "Cancelled, 1 of 2 filled", or what took its place (`now`); then why it was rejected, and what its reports disagree in. */
export const doneStatus = (o: Order, now = orderStatusText(o)) => [now, o.rejectReason && plainWords(o.rejectReason), doubtText(o)].filter(Boolean).join(' · ')

/** What a done order traded at, per unit: a dash when its fills do not say, or a leg is missing from its report. The price it asked for when nothing filled. */
export function donePrice(order: Order, intents: readonly OrderIntent[] = []): string {
  const o = withKnownEffect(order, intents)
  if (filledNothing(o)) return priceOf(o)
  const at = fillPrice(o)
  if (at === undefined) return '—'
  // the price of one fill is exact (/ZB trades in 0.03125); an average is rounded, to no less than its fills have
  const places = Math.max(4, ...o.legs.flatMap((l) => (l.fills ?? []).map((f) => f.price === undefined ? 0 : decimalsIn(f.price))))
  return `${exactPx(Number(at.toFixed(places)))}${o.legs.length > 1 ? spreadEffect(o.priceEffect) : ''}`
}
