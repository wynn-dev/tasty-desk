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
  expect(line({ stopTrigger: 100 })).toEqual([[100, 'Type unknown, stop']])
  expect(line({ stopTrigger: 100, price: 101 })).toEqual([[101, 'Type unknown'], [100, 'Type unknown, stop']])
})

it('a line says what is left, also when a report lacks the remaining quantity', () => {
  const at = (remainingQuantity?: number) =>
    orderLines([{ id: '7', orderType: 'Limit', status: 'Live', price: 1, legs: [{ symbol: 'AMD', action: 'Buy to Open', quantity: 10, remainingQuantity, fills: [{ price: 1, quantity: 6 }] }] } as unknown as Order], 'AMD', { canModify: true, readOnly: false, locked: false })[0]!.quantity
  expect([at(4), at()]).toEqual([4, 4])
})

it('a leg that the last report leaves out counts: a stop keeps its line, and one leg of a spread gets none', () => {
  const stock = { symbol: 'AMD', action: 'Sell to Close', quantity: 10 }
  const option = { symbol: 'AMD   270115C00200000', action: 'Sell to Open', quantity: 1 }
  const lines = (order: object) => orderLines([{ id: '7', orderType: 'Stop', status: 'Live', stopTrigger: 90, ...order } as unknown as Order], 'AMD', { canModify: true, readOnly: false, locked: false }).map((l) => [l.price, l.side, l.quantity, l.label])
  const line = [[90, 'sell', 10, 'STP']]
  expect(lines({ legs: [stock] })).toEqual(line)
  expect(lines({ legs: [], missingLegs: [stock] })).toEqual(line)
  expect(lines({ legs: [stock, option] })).toEqual([])
  expect(lines({ legs: [stock], missingLegs: [option] })).toEqual([])
})

it('the lines of an order whose reports disagree say that it is unconfirmed', () => {
  const labels = (order: object) => orderLines([{ id: '7', status: 'Live', price: 101, stopTrigger: 100, legs: [{ symbol: 'SPY', action: 'Sell to Close', quantity: 1 }], ...order } as unknown as Order], 'SPY', { canModify: true, readOnly: false, locked: false }).map((l) => l.label)
  for (const [orderType, clear] of [['Stop', ['STP']], ['Limit', ['LMT']], ['Stop Limit', ['STP LMT', 'STP']], ['Market', ['MKT']]] as const) {
    expect(labels({ orderType })).toEqual(clear)
    expect(labels({ orderType, notFound: true })).toEqual(clear.map((x) => `${x}, unconfirmed`))
    expect(labels({ orderType, uncertain: 'the order type is Limit in the last one' })).toEqual(clear.map((x) => `${x}, unconfirmed`))
  }
})
