import { cancelFailure, cancelLabel, cancelWaiting, type CancelItem } from '@shared/cancels'
import type { Order, OrderIntent, OrderRequest, OrderType, TimeInForce } from '@shared/types'

export { cancelResultText } from '@tasty-desk/core/cancels'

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

/**
 * The confirmed cancels as they stand now, from each cancel's latest state (never its
 * first answer): what failed, what is unknown and what is still being
 * cancelled. Fills and other endings have their own notice (CancelResults), and
 * so does a failure that was unknown first, with its Dismiss (InFlight).
 */
export function batchStatus(results: CancelItem[], intents: ReadonlyMap<string, OrderIntent>): string[] {
  const failed: string[] = []
  const unknown: string[] = []
  let waiting = 0
  for (const r of results) {
    const i = r.intent && (intents.get(r.intent.id) ?? r.intent)
    const label = cancelLabel(r)
    if (!i) {
      failed.push(`${label}: ${r.error ?? 'not sent'}`)
      continue
    }
    const why = cancelFailure(i)
    if (why) {
      if (!i.wasUnknown) failed.push(`${label}: ${why}`)
    } else if (i.outcome === 'unknown') {
      if (!i.acknowledgedAt && !i.gone) unknown.push(label)
    } else if (cancelWaiting(i)) waiting++
  }
  return [
    failed.length && `${failed.length} of ${results.length} cancel(s) did not go through: ${failed.join('; ')}`,
    unknown.length && `${unknown.length} cancel outcome(s) unknown (never resent automatically): ${unknown.join('; ')}`,
    waiting && `${waiting} cancel(s) requested, not confirmed yet`
  ].filter((x): x is string => !!x)
}
