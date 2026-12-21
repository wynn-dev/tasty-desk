import type { Order, OrderRequest, OrderType, TimeInForce } from '@shared/types'

/** Statuses where an order is still working at the exchange (or about to be). */
export const WORKING = new Set(['Received', 'Routed', 'In Flight', 'Live', 'Cancel Requested', 'Replace Requested', 'Contingent'])

/** The replacement for `o` at a new price: the stop trigger for stops, the limit otherwise. */
export function replaceRequest(o: Order, price: number): OrderRequest {
  const stop = o.orderType === 'Stop'
  return {
    orderType: o.orderType as OrderType,
    timeInForce: o.timeInForce as TimeInForce,
    price: stop ? undefined : price,
    priceEffect: o.priceEffect,
    stopTrigger: stop ? price : o.stopTrigger,
    gtcDate: o.gtcDate,
    legs: o.legs.map((l) => ({ instrumentType: l.instrumentType, symbol: l.symbol, quantity: l.quantity, action: l.action }))
  }
}
