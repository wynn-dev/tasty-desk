import { AccountStore } from '../src/account'
import { mapOrder } from '../src/api/tasty'

// The account and order number identify the row. Vary every other top-level
// field except legs, keeping a complete, unrelated working order beside it.
export const neighbor = mapOrder({
  id: 82, 'account-number': 'SIM', status: 'Live', 'order-type': 'Limit', 'time-in-force': 'Day',
  price: '21', 'price-effect': 'Debit', editable: true, cancellable: true,
  legs: [{ symbol: 'INTC', 'instrument-type': 'Equity', action: 'Buy to Open', quantity: 1, 'remaining-quantity': 1 }]
})

export const reports = ['Live', 'Filled'].flatMap((status) => {
  const working = status === 'Live'
  const fields: Record<string, unknown> = {
    status, 'order-type': 'Stop Limit', 'time-in-force': 'GTD', 'gtc-date': '2027-01-15',
    price: '94.50', 'price-effect': 'Credit', 'stop-trigger': '95', 'underlying-symbol': 'AMD',
    editable: working, cancellable: working, 'complex-order-id': 12, 'complex-order-tag': 'OTOCO::order',
    'replaces-order-id': 79, 'external-identifier': 'test', 'received-at': '2026-12-22T15:00:00Z',
    'updated-at': 100, 'terminal-at': '2026-12-22T15:05:00Z', 'reject-reason': 'Broker note'
  }
  return Object.keys(fields).flatMap((field) => ['absent', 'unreadable'].map((how) => {
    const raw = { ...fields }
    if (how === 'absent') delete raw[field]
    else raw[field] = {}
    const order = mapOrder({
      id: 81, 'account-number': 'SIM', ...raw,
      legs: [{ symbol: 'AMD', 'instrument-type': 'Equity', action: 'Sell to Close', quantity: 10,
        'remaining-quantity': working ? 5 : 0, fills: [{ quantity: working ? 5 : 10, 'fill-price': '94.75' }] }]
    })
    return { status, working, field, how, order }
  }))
})

// A first report, so no earlier leg can supply the missing side or contract.
export const option = 'SPY   270115C00660000'
const leg = { symbol: option, action: 'Buy to Open', 'instrument-type': 'Equity Option', quantity: 2, 'remaining-quantity': 2 }
function firstReport(fields: object) {
  const report = { 'account-number': 'A1', status: 'Live', 'order-type': 'Limit', 'time-in-force': 'Day', price: 2, 'price-effect': 'Debit', editable: true, cancellable: true }
  const store = new AccountStore('A1', {} as never, {} as never, () => [], () => {})
  store.apply({ type: 'Order', data: { id: 80, ...report, legs: [leg] } })
  store.apply({ type: 'Order', data: { id: 81, ...report, ...fields } })
  const [order, other] = store.snapshot().orders
  store.dispose()
  return { order: order!, other: other! }
}

export const legReports = ['action', 'symbol', 'action and symbol', 'action, status and type'].flatMap((field) =>
  ['absent', 'unreadable'].map((how) => {
    const bad = how === 'absent' ? undefined : {}
    const rows = firstReport({
      ...(field.includes('status') && { status: bad, 'order-type': bad }),
      legs: [{ ...leg, ...(field.includes('action') && { action: bad }), ...(field.includes('symbol') && { symbol: bad }) }]
    })
    return { field, how, ...rows }
  })
)

export const noLegReports = [false, true].flatMap((replacement) =>
  Object.entries({ absent: {}, empty: { legs: [] }, unreadable: { legs: {} } }).map(([how, fields]) => ({
    replacement, how, ...firstReport({ ...fields, ...(replacement && { 'replaces-order-id': 80 }) })
  }))
)

// Received with everything said, then Live without what `over` leaves out.
export function thenLive(over: object) {
  const store = new AccountStore('A1', {} as never, {} as never, () => [], () => {})
  const data = { id: 84, 'account-number': 'A1', status: 'Received', 'order-type': 'Limit', 'time-in-force': 'Day', price: 2, 'price-effect': 'Debit', editable: true, cancellable: true, legs: [leg] }
  store.apply({ type: 'Order', data: { ...data, 'updated-at': 100 } })
  store.apply({ type: 'Order', data: { ...data, status: 'Live', 'updated-at': 101, ...over } })
  const [order] = store.snapshot().orders
  store.dispose()
  return order!
}

// Both legs filled one contract, but the partial fill report omitted the buy.
export function partialVertical(omitBuy: boolean) {
  const store = new AccountStore('A1', {} as never, {} as never, () => [], () => {})
  const legs = [
    { ...leg, symbol: 'SPY   270115C00685000', action: 'Sell to Open' },
    { ...leg, symbol: 'SPY   270115C00690000' }
  ]
  const data = { id: 83, 'account-number': 'A1', status: 'Live', 'order-type': 'Limit', 'time-in-force': 'Day', price: 1, 'price-effect': 'Credit', editable: true, cancellable: true }
  store.apply({ type: 'Order', data: { ...data, 'updated-at': 100, legs } })
  const filled = legs.map((l) => ({ ...l, 'remaining-quantity': 1, fills: [{ quantity: 1, 'fill-price': '3' }] }))
  store.apply({ type: 'Order', data: { ...data, 'updated-at': 200, legs: omitBuy ? filled.slice(0, 1) : filled } })
  const [order] = store.snapshot().orders
  store.dispose()
  return order!
}
