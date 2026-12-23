// The result of an order that was changed after it was sent: it follows every
// change of it, and never says more than is known.
import type { Order, OrderIntent } from '@tasty-desk/core/types'
import { describe, expect, it, vi } from 'vitest'

vi.mock('../lib/persist', () => ({ readJson: () => undefined, writeJson: () => {}, load: () => undefined, save: () => {} }))

import { outcomeOf } from '../lib/intents'
import { intentOf } from './intents'

const order = (id: string, status: string, x: Partial<Order> & { quantity?: number; filled?: number } = {}): Order => {
  const { quantity = 1, filled = 0, ...rest } = x
  return {
    id,
    accountNumber: 'SIM0001',
    status,
    orderType: 'Limit',
    timeInForce: 'Day',
    price: 200,
    legs: [{ symbol: 'AAPL', instrumentType: 'Equity', quantity, filled, action: 'Buy to Open' }],
    editable: true,
    cancellable: true,
    ...rest
  } as unknown as Order
}
/** The ticket's own send, as the server reported it: order 1000002, live. */
const sent = (x: Partial<OrderIntent> = {}) => intentOf({ outcome: 'accepted', broker: { orderId: '1000002', status: 'Live', orders: [] }, ...x } as Partial<OrderIntent>)
const change = (id: string, target: string, x: Partial<OrderIntent> = {}) => intentOf({ id, operation: 'replace', targetOrderId: target, outcome: 'accepted', ...x })
const became = (orderId: string, originalOrderId: string) => ({ orderId, originalOrderId, status: 'Live', orders: [] }) as unknown as OrderIntent['broker']
const text = (orders: Order[], intents: OrderIntent[] = [], i = sent()) => outcomeOf(i, { orders, intents }).text

describe('the result of an order that was changed', () => {
  it('is the order alone while nobody changed it', () => {
    expect(text([order('1000002', 'Live')])).toBe('Sent · order 1000002')
  })

  it('follows one change', () => {
    const orders = [order('1000002', 'Cancelled'), order('1000005', 'Live', { replacesOrderId: '1000002' })]
    expect(text(orders)).toBe('Working · order 1000005 · changed from 1000002')
    expect(outcomeOf(sent(), { orders, intents: [] }).tone).toBe('ok')
  })

  it('follows a chain of two changes, whichever way each is known', () => {
    const list = [order('1000002', 'Cancelled'), order('1000005', 'Cancelled', { replacesOrderId: '1000002' }), order('1000009', 'Live', { replacesOrderId: '1000005' })]
    const words = 'Working · order 1000009 · changed from 1000005, 1000002'
    expect(text(list)).toBe(words)
    // the first change is known only from its intent, the second only from the order
    const intents = [change('c1', '1000002', { broker: became('1000005', '1000002') })]
    expect(text([order('1000002', 'Cancelled'), order('1000009', 'Live', { replacesOrderId: '1000005' })], intents)).toBe(words)
  })

  it('says it was changed while the newer order is not known, never that it was cancelled', () => {
    const cancelled = [order('1000002', 'Cancelled')]
    const accepted = text(cancelled, [change('c1', '1000002')])
    expect(accepted).toBe('Changed · order 1000002 · the new order is not known yet')
    // the new number is known, how it is doing is not
    expect(text(cancelled, [change('c1', '1000002', { broker: became('1000005', '1000002') })])).toBe('Changed · order 1000005 · changed from 1000002')
  })

  it('says a change was sent while its answer is not here', () => {
    for (const outcome of ['pending', 'unknown'] as const) {
      const r = outcomeOf(sent(), { orders: [order('1000002', 'Cancelled')], intents: [change('c1', '1000002', { outcome })] })
      expect(r).toEqual({ text: 'Change sent, result not known yet · order 1000002', tone: 'wait' })
    }
  })

  it('waits for the second change of a chain the same way', () => {
    const orders = [order('1000002', 'Cancelled'), order('1000005', 'Cancelled', { replacesOrderId: '1000002' })]
    expect(text(orders, [change('c2', '1000005', { outcome: 'unknown' })])).toBe('Change sent, result not known yet · order 1000005 · changed from 1000002')
  })

  it('says what filled of each order, and never adds it up', () => {
    const orders = [order('1000002', 'Cancelled', { quantity: 3, filled: 1 }), order('1000005', 'Live', { quantity: 2, replacesOrderId: '1000002' })]
    expect(text(orders)).toBe('Working · order 1000005 · changed from 1000002 (1 of 3 filled)')
    orders[1] = order('1000005', 'Live', { quantity: 2, filled: 1, replacesOrderId: '1000002' })
    expect(text(orders)).toBe('Working, 1 of 2 filled · order 1000005 · changed from 1000002 (1 of 3 filled)')
    expect(outcomeOf(sent(), { orders, intents: [] }).tone).toBe('wait')
  })

  it('says cancelled only once nothing of it works', () => {
    const last = (status: string, filled = 0) => outcomeOf(sent(), { orders: [order('1000002', 'Cancelled'), order('1000005', status, { filled, replacesOrderId: '1000002' })], intents: [] })
    expect(last('Cancelled')).toEqual({ text: 'Cancelled · order 1000005 · changed from 1000002', tone: 'bad' })
    expect(last('Filled', 1)).toEqual({ text: 'Filled · order 1000005 · changed from 1000002', tone: 'ok' })
  })

  it('keeps the order that works when its change was rejected', () => {
    expect(text([order('1000002', 'Live'), order('1000005', 'Rejected', { replacesOrderId: '1000002' })])).toBe('Working · order 1000002 · change 1000005 Rejected')
    // refused before it reached the market: nothing changed
    expect(text([order('1000002', 'Live')], [change('c1', '1000002', { outcome: 'rejected' })])).toBe('Sent · order 1000002')
  })

  it('says filled when it filled before the change reached it', () => {
    const filled = sent({ broker: { orderId: '1000002', status: 'Filled', orders: [{ id: '1000002', status: 'Filled', quantity: 1, filledQuantity: 1 }] } } as unknown as Partial<OrderIntent>)
    expect(text([], [change('c1', '1000002', { outcome: 'unknown' })], filled)).toBe('Filled · order 1000002')
  })

  it('leads with the fill when the order filled and its change was rejected', () => {
    const orders = [order('1000002', 'Filled', { filled: 1 }), order('1000005', 'Rejected', { replacesOrderId: '1000002' })]
    expect(outcomeOf(sent(), { orders, intents: [] })).toEqual({ text: 'Filled · order 1000002 · change 1000005 Rejected', tone: 'ok' })
    // after an earlier change too, and when the late change reads cancelled
    const chain = [order('1000002', 'Cancelled'), order('1000005', 'Filled', { filled: 1, replacesOrderId: '1000002' }), order('1000009', 'Cancelled', { replacesOrderId: '1000005' })]
    expect(text(chain)).toBe('Filled · order 1000005 · changed from 1000002 · change 1000009 Cancelled')
  })

  it('leads with what filled in part when its change was rejected', () => {
    const orders = [order('1000002', 'Cancelled', { quantity: 3, filled: 1 }), order('1000005', 'Rejected', { quantity: 2, replacesOrderId: '1000002' })]
    expect(outcomeOf(sent(), { orders, intents: [] })).toEqual({ text: 'Cancelled, 1 of 3 filled · order 1000002 · change 1000005 Rejected', tone: 'bad' })
  })

  it('says so when a change beside the shown one is not known', () => {
    const orders = [order('1000002', 'Live'), order('1000006', 'Rejected', { replacesOrderId: '1000002' })]
    expect(text(orders, [change('c1', '1000002', { broker: became('1000005', '1000002') })])).toBe('Working · order 1000002 · change 1000005 not known yet · change 1000006 Rejected')
  })

  it("never follows another account's order of the same number", () => {
    expect(text([order('1000005', 'Live', { replacesOrderId: '1000002', accountNumber: 'SIM0002' })])).toBe('Sent · order 1000002')
  })

  it('ends on orders that name each other', () => {
    expect(text([order('1000002', 'Cancelled', { replacesOrderId: '1000005' }), order('1000005', 'Live', { replacesOrderId: '1000002' })])).toBe('Working · order 1000005 · changed from 1000002')
  })
})
