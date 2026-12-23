import { expect, it } from 'vitest'
import type { Order } from '../src/shared/types'
import { orderLines } from '../src/renderer/src/panels/chart/data'

it('a stop-limit is one order with two lines: its trigger says whose it is', () => {
  const order = { id: '7', orderType: 'Stop Limit', status: 'Live', price: 101, stopTrigger: 100, cancellable: true, editable: true, legs: [{ symbol: 'SPY', action: 'Buy to Open', quantity: 1 }] } as unknown as Order
  const lines = orderLines([order], 'SPY', { canModify: true, readOnly: false, locked: false })
  expect(lines.map((l) => [l.id, l.order, l.price])).toEqual([['7', undefined, 101], ['7:stop', '7', 100]])
})

it('a price the report lacks is said on the line of the other one; no order but a market order is called one', () => {
  const line = (order: object) => orderLines([{ id: '7', status: 'Live', legs: [{ symbol: 'SPY', action: 'Buy to Open', quantity: 1 }], ...order } as unknown as Order], 'SPY', { canModify: true, readOnly: false, locked: false }).map((l) => [l.price, l.label])
  expect(line({ orderType: 'Stop Limit', stopTrigger: 100 })).toEqual([[100, 'STP LMT, limit unknown']])
  expect(line({ orderType: 'Stop Limit', price: 101 })).toEqual([[101, 'STP LMT, stop unknown']])
  expect(line({ orderType: 'Limit' })).toEqual([])
})

it('a line says what is left, also when a report lacks the remaining quantity', () => {
  const at = (remainingQuantity?: number) =>
    orderLines([{ id: '7', orderType: 'Limit', status: 'Live', price: 1, legs: [{ symbol: 'AMD', action: 'Buy to Open', quantity: 10, remainingQuantity, fills: [{ price: 1, quantity: 6 }] }] } as unknown as Order], 'AMD', { canModify: true, readOnly: false, locked: false })[0]!.quantity
  expect([at(4), at()]).toEqual([4, 4])
})
