import { namedLeg } from '@tasty-desk/core/orderStatus'
import type { Order, OrderIntent, OrderRequest, OrderType, TimeInForce } from '@shared/types'

/** The replacement for `o` at a new price: the stop trigger for stops, the limit otherwise. */
export function replaceRequest(o: Order, price: number): OrderRequest {
  if (!o.legs.every(namedLeg)) throw new Error('Cannot change an order with an unknown leg')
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

/** Can dismissing it also tell the server to stop counting an order that may still be out there? Then it asks first, wherever it is dismissed. */
export const mayBeOut = (i: OrderIntent) => i.outcome === 'unknown' && i.operation !== 'cancel' && !i.gone
/** What dismissing an unknown order does: once a device that may trade did, the server's check against closing twice leaves it out. */
export const CHECK_FIRST = 'Check it at tastytrade first. Once it is dismissed on a device that may trade, it no longer holds back another order that closes the same position. If both fill, that opens the opposite position.'
