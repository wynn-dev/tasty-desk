import { cancelFailure, cancelWaiting, followed } from '@shared/cancels'
import type { CancelJobResult } from '@shared/ipc'
import type { Order, OrderIntent, OrderRequest, OrderType, TimeInForce } from '@shared/types'

export { WORKING } from '@shared/cancels'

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

/** What a cancel achieved, in words (the cancel request and the order's fate are separate). */
export const CANCEL_RESULT_TEXT: Record<string, string> = {
  requested: 'cancel requested',
  cancelled: 'cancelled',
  filled: 'FILLED before the cancel took effect',
  partial: 'partly filled, rest cancelled',
  mixed: 'the orders ended differently',
  other: 'ended without a confirmed cancel (expired, rejected or removed)'
}

/** A send that would be lost with a restart, because this device could not write it down. */
export const UNSAVED_TEXT = 'could not be saved on this Mac and will not be shown after quitting'

/** What happened to the orders of a cancel: "partly filled, rest cancelled · #1000 filled 5 of 10 (Cancelled)". */
export function cancelResultText(i: OrderIntent): string {
  const orders = (i.broker?.orders ?? []).map((o) => `#${o.id} ${o.filledQuantity ? `filled ${o.filledQuantity}${o.quantity ? ` of ${o.quantity}` : ''} (${o.status})` : o.status}`)
  const result = i.broker?.cancelResult
  const check = result === 'mixed' && i.broker?.orders.some((o) => o.filledQuantity) && 'check positions'
  return [result && (CANCEL_RESULT_TEXT[result] ?? result), ...orders, check].filter(Boolean).join(' · ')
}

/**
 * A Cancel All as it stands now, from each cancel's latest state (never its
 * first answer): what failed, what is unknown and what is still being
 * cancelled. Fills and other endings have their own notice (CancelResults).
 */
export function batchStatus(results: CancelJobResult[], intents: ReadonlyMap<string, OrderIntent>): string[] {
  const failed: string[] = []
  const unknown: string[] = []
  let waiting = 0
  let unsaved = 0
  for (const r of results) {
    const i = r.intent && (followed(intents, r.intent.id) ?? r.intent)
    if (!i) {
      failed.push(`${r.label}: ${r.error ?? 'not sent'}`)
      continue
    }
    if (i.unsaved && !i.acknowledgedAt) unsaved++
    const why = cancelFailure(i)
    if (why) failed.push(`${r.label}: ${why}`)
    else if (i.outcome === 'unknown') {
      if (!i.acknowledgedAt && !i.gone) unknown.push(r.label)
    } else if (cancelWaiting(i)) waiting++
  }
  return [
    failed.length && `${failed.length} of ${results.length} cancel(s) did not go through: ${failed.join('; ')}`,
    unknown.length && `${unknown.length} cancel outcome(s) unknown (never resent automatically): ${unknown.join('; ')}`,
    waiting && `${waiting} cancel(s) requested, not confirmed yet`,
    unsaved && `${unsaved} of ${results.length} ${UNSAVED_TEXT}`
  ].filter((x): x is string => !!x)
}
