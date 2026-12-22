import type { Order, OrderIntent, OrderRequest, OrderType, TimeInForce } from '@shared/types'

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

/** The price a reviewed intent will send (limit price, or the trigger of a stop), exactly as frozen. */
export function frozenPrice(i: OrderIntent): number | undefined {
  const r = (i.request ?? {}) as Record<string, unknown>
  const body = (i.operation === 'bracket' ? r['trigger-order'] : r) as Record<string, unknown> | undefined
  const v = body?.['order-type'] === 'Stop' ? body?.['stop-trigger'] : body?.price
  const n = v === undefined || v === null || v === '' ? Number.NaN : Number(v)
  return Number.isFinite(n) ? n : undefined
}

/** How an environment is named wherever an order is authorized. */
export const ENV_NAME: Record<string, string> = { production: 'LIVE', sandbox: 'SANDBOX', mock: 'SIMULATOR' }

/** Who checks and takes orders in an environment. */
export const BROKER_NAME: Record<string, string> = { production: 'tastytrade', sandbox: 'the tastytrade sandbox', mock: 'the simulator' }

/** What a cancel achieved, in words (the cancel request and the order's fate are separate). */
export const CANCEL_RESULT_TEXT: Record<string, string> = {
  requested: 'cancel requested',
  cancelled: 'cancelled',
  filled: 'FILLED before the cancel took effect',
  partial: 'partly filled, rest cancelled',
  mixed: 'group ended mixed (some filled, some cancelled): check positions',
  other: 'ended without a confirmed cancel (expired, rejected or removed)'
}

/** What happened to the orders of a cancel: "partly filled, rest cancelled · #1000 filled 5 of 10 (Cancelled)". */
export function cancelResultText(i: OrderIntent): string {
  const orders = (i.broker?.orders ?? []).map((o) => `#${o.id} ${o.filledQuantity ? `filled ${o.filledQuantity}${o.quantity ? ` of ${o.quantity}` : ''} (${o.status})` : o.status}`)
  const result = i.broker?.cancelResult
  return [result && (CANCEL_RESULT_TEXT[result] ?? result), ...orders].filter(Boolean).join(' · ')
}
