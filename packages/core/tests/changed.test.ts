import { describe, expect, it } from 'vitest'
import { changedExits, changedLine } from '../src/changed'
import type { Order, OrderIntent } from '../src/types'

// What the desktop ticket says of an order it sent, once that was changed. How
// the changes are followed is tested with the phone (apps/mobile/unit/changed.test.ts).
const order = (id: string, status: string, price: number, x: Partial<Order> & { quantity?: number; filled?: number } = {}): Order => {
  const { quantity = 1, filled = 0, ...rest } = x
  const legs = [{ symbol: 'AAPL', instrumentType: 'Equity', quantity, filled, action: 'Buy to Open' }]
  return { id, accountNumber: 'SIM0001', status, orderType: 'Limit', timeInForce: 'Day', price, legs, ...rest } as unknown as Order
}
const request = (price: string, legs = 1) => ({
  'order-type': 'Limit',
  'time-in-force': 'Day',
  price,
  'price-effect': 'Debit',
  legs: Array.from({ length: legs }, () => ({ 'instrument-type': 'Equity', symbol: 'AAPL', quantity: 1, action: 'Buy to Open' }))
})
const intent = (x: object) => ({ id: 'i1', operation: 'place', outcome: 'accepted', accountNumber: 'SIM0001', request: request('277.00'), ...x }) as unknown as OrderIntent
const sent = intent({ broker: { orderId: '1', status: 'Cancelled', orders: [{ id: '1', status: 'Cancelled', quantity: 1 }] } })
const line = (orders: Order[], intents: OrderIntent[] = [], i = sent) => changedLine(i, { orders, intents })
const old = order('1', 'Cancelled', 277)

describe('the ticket line of an order that was changed', () => {
  it('names the price and the state of the order that works now, whoever changed it', () => {
    expect(line([old, order('2', 'Live', 277.1, { replacesOrderId: '1' })])).toBe('Changed to 277.10 · Live · order #2, was #1')
    expect(line([old, order('2', 'Cancelled', 277.1, { replacesOrderId: '1' }), order('3', 'Live', 277.25, { replacesOrderId: '2' })])).toBe('Changed to 277.25 · Live · order #3, was #2, #1')
  })

  it('is the same for the entry of a bracket, and names both prices of a stop limit and the side of a spread', () => {
    const bracket = intent({ operation: 'bracket', request: { 'trigger-order': request('277.00'), orders: [] }, broker: sent.broker })
    expect(line([old, order('2', 'Live', 277.1, { replacesOrderId: '1' })], [], bracket)).toBe('Changed to 277.10 · Live · order #2, was #1')
    expect(line([old, order('2', 'Live', 270, { orderType: 'Stop Limit', stopTrigger: 271, replacesOrderId: '1' })])).toContain('Changed to 271.00/270.00 · Live')
    expect(line([old, order('2', 'Live', 1.25, { priceEffect: 'Credit', replacesOrderId: '1' })], [], intent({ request: request('1.20', 2), broker: sent.broker }))).toContain('Changed to 1.25 CR · Live')
  })

  it('says what filled of each order', () => {
    const orders = [order('1', 'Cancelled', 277, { quantity: 3, filled: 1 }), order('2', 'Live', 277.1, { quantity: 2, filled: 1, replacesOrderId: '1' })]
    expect(line(orders)).toBe('Changed to 277.10 · Live, 1 of 2 filled · order #2, was #1 (1 of 3 filled)')
  })

  it('has the change before the new order is listed, and never calls the order cancelled meanwhile', () => {
    const change = (x: object) => intent({ id: 'c1', operation: 'replace', targetOrderId: '1', request: { ...request('277.10'), legs: undefined }, ...x })
    expect(line([old], [change({ broker: { orderId: '2', originalOrderId: '1', status: 'Live', orders: [] } })])).toBe('Changed to 277.10 · not known yet · order #2, was #1')
    expect(line([old], [change({})])).toBe('Changed, the new order is not known yet · order #1')
    expect(line([old], [change({ outcome: 'unknown' })])).toBe('Change sent, result not known yet · order #1')
  })

  it('leaves an order that nothing replaced to its own words', () => {
    expect(line([order('1', 'Live', 277)])).toBeUndefined()
    expect(line([old])).toBeUndefined()
    // the change was refused, or ended without ever taking its place
    expect(line([order('1', 'Live', 277), order('2', 'Rejected', 277.1, { replacesOrderId: '1' })])).toBeUndefined()
    expect(line([old, order('2', 'Cancelled', 277.1, { replacesOrderId: '1' })])).toBe('Changed to 277.10 · Cancelled · order #2, was #1')
  })
})

describe('the ticket lines of the exits of a bracket', () => {
  const exit = (id: string, status: string, price: number, x: Partial<Order> = {}) =>
    order(id, status, price, { complexOrderId: '9', complexOrderTag: 'OTOCO::order', legs: [{ symbol: 'AAPL', instrumentType: 'Equity', quantity: 1, filled: 0, action: 'Sell to Close' }] as unknown as Order['legs'], ...x })
  const stop = (id: string, status: string, stopTrigger: number, x: Partial<Order> = {}) => exit(id, status, 0, { orderType: 'Stop', price: undefined, stopTrigger, ...x })
  const bracket = intent({
    operation: 'bracket',
    request: { 'trigger-order': request('277.00'), orders: [{ ...request('300.00') }, { ...request('0'), 'order-type': 'Stop', price: undefined, 'stop-trigger': '250.00' }] },
    broker: { orderId: '1', complexOrderId: '9', status: 'Filled', orders: [{ id: '1', status: 'Filled', quantity: 1 }] }
  })
  const entry = order('1', 'Filled', 277, { filled: 1, complexOrderId: '9', complexOrderTag: 'OTOCO::trigger-order' })
  const exits = (orders: Order[], intents: OrderIntent[] = []) => changedExits(bracket, { orders: [entry, ...orders], intents })

  it('say what a changed exit is now, while the entry keeps its own result', () => {
    const orders = [exit('2', 'Cancelled', 300), stop('3', 'Live', 250), exit('4', 'Live', 305, { replacesOrderId: '2' })]
    expect(line([entry, ...orders], [], bracket)).toBeUndefined()
    expect(exits(orders)).toEqual(['Take profit: Changed to 305.00 · Live · order #4, was #2'])
    // the one it replaced is not listed any more
    expect(exits(orders.slice(1))).toEqual(['Take profit: Changed to 305.00 · Live · order #4, was #2'])
    expect(exits([...orders.slice(0, 1), stop('3', 'Cancelled', 250), orders[2]!, stop('5', 'Live', 255, { replacesOrderId: '3' })])[1]).toBe('Stop loss: Changed to 255.00 · Live · order #5, was #3')
  })

  it('say a change whose answer is not here, and nothing while both stand as they were sent', () => {
    const orders = [exit('2', 'Live', 300), stop('3', 'Live', 250)]
    expect(exits(orders)).toEqual([])
    expect(exits(orders, [intent({ id: 'c1', operation: 'replace', targetOrderId: '3', outcome: 'unknown' })])).toEqual(['Stop loss: Change sent, result not known yet · order #3'])
  })
})
