import { partsOf } from '@tasty-desk/core/orderWords'
import { underlyingSymbol } from '@tasty-desk/core/symbols'
import type { Order, OrderIntent } from '@tasty-desk/core/types'
import { pct } from '../lib/format'

// Chart context only. A change or cancel names an order, not its legs. Never
// borrow the selected account or compare the cost of a spread to one leg.
export function approvalQuote(intent: OrderIntent | undefined, orders: readonly Order[]) {
  if (!intent) return
  const editing = intent.operation === 'replace' || intent.operation === 'cancel'
  const original = editing && orders.find((o) => o.accountNumber === intent.accountNumber &&
    (intent.targetOrderId ? o.id === intent.targetOrderId : !!intent.targetComplexOrderId && o.complexOrderId === intent.targetComplexOrderId))
  if (editing && !original) return
  if (!original && !intent.request) return
  let legs
  try {
    legs = original ? original.legs : partsOf(intent).order.legs
  } catch {
    // An incomplete request cannot supply a chart. The review still has its own lines.
    return
  }
  const first = legs[0]?.symbol
  if (!first) return
  if (legs.length > 1) {
    const symbol = underlyingSymbol(first)
    if (legs.every((leg) => leg.symbol && underlyingSymbol(leg.symbol) === symbol)) return { symbol, underlying: true }
    return
  }
  const price = intent.effectivePrice
  const level = price && (price.basis === 'limit' || price.basis === 'stop') ? price.price : undefined
  return { symbol: first, level }
}

export function distance(last?: number, level?: number) {
  return last !== undefined && level !== undefined && level > 0 && Number.isFinite(last) ? pct((last / level - 1) * 100) : undefined
}
