import type { Order, Position } from '@tasty-desk/core/types'
import { expect, it, vi } from 'vitest'
import { dollars, orderTags, positionTags, type Held } from '../lib/chartLines'
import { ordersForChart } from '../lib/orderRows'

vi.mock('../lib/conn', () => ({ call() {}, getClient: () => null }))

const held = (p: Partial<Position> = {}) =>
  ({ key: 'A NVDA', accountNumber: 'A', symbol: 'NVDA', underlying: 'NVDA', instrumentType: 'Equity', quantity: 100, multiplier: 1, averageOpenPrice: 184.1, ...p }) as Position
const order = (id: string, orderType: string, price: number, action = 'Sell to Close', more: Partial<Order> = {}) =>
  ({
    id, accountNumber: 'A', underlying: 'NVDA', status: 'Live', orderType, timeInForce: 'GTC', editable: true, cancellable: true,
    ...(orderType === 'Stop' ? { stopTrigger: price } : { price }),
    legs: [{ symbol: 'NVDA', instrumentType: 'Equity', action, quantity: 100, remainingQuantity: 100, fills: [] }],
    ...more
  }) as unknown as Order
const stop = order('s', 'Stop', 182)
const target = order('t', 'Limit', 194)
const world = (p: Partial<Held> = {}): Held => ({ positions: [held()], working: [stop, target], followed: [], uncertain: () => false, ...p })
const tagOf = (h: Held, last?: number) => {
  const [t] = positionTags('NVDA', h)
  return [t!.words!(last), t!.note?.text]
}
const orders = (h: Held, canDrag = true) => orderTags(ordersForChart(h.working, 'NVDA'), h, canDrag)

it('writes a gain and a loss with signs of one width', () => {
  expect([dollars(243.4), dollars(-1210), dollars(0), dollars(1234567)]).toEqual(['+$243', '−$1,210', '+$0', '+$1,234,567'])
})

it('the position says its size, price and gain, and what protects it when something is missing', () => {
  expect(tagOf(world(), 186.53)).toEqual(['100 at 184.10 +$243', undefined])
  expect(tagOf(world(), undefined)).toEqual(['100 at 184.10', undefined])
  expect(tagOf(world({ working: [] }), 180)).toEqual(['100 at 184.10 −$410', 'No exits'])
  expect(tagOf(world({ working: [target] }), 184.1)).toEqual(['100 at 184.10 +$0', 'No stop'])
  expect(tagOf(world({ positions: [held({ quantity: -2, multiplier: 100, averageOpenPrice: 3 })], working: [] }), 2.5)).toEqual(['2 short at 3.00 +$100', 'No exits'])
})

it('right after a fill it says that what is held is being read again, and makes no money of it', () => {
  const stale = world({ positions: [held({ stale: true })] })
  expect(tagOf(stale, 190)).toEqual(['100 at 184.10', 'Updating'])
  expect(tagOf({ ...stale, settling: 'late' }, 190)).toEqual(['100 at 184.10', 'Position not confirmed yet'])
  expect(orders(stale).map((o) => o.words!(o.price))).toEqual(['Stop 100', 'Target 100'])
})

it('an exit says what it closes and makes, at the price it is dragged to too; its name stays at the edge', () => {
  const [s, t] = orders(world())
  expect([s!.name, s!.tone, s!.words!(182), s!.words!(185)]).toEqual(['Stop', 'down', 'Stop 100 −$210', 'Stop 100 +$90'])
  expect([t!.name, t!.tone, t!.words!(194)]).toEqual(['Target', 'up', 'Target 100 +$990'])
})

it('an order that closes nothing held is an order, whatever its type', () => {
  const [a, b] = orders(world({ positions: [], working: [order('b', 'Limit', 180, 'Buy to Open'), stop] }))
  expect([a!.name, a!.tone, a!.side, a!.words!(180)]).toEqual(['Buy', undefined, 'buy', 'Buy 100 limit'])
  expect([b!.name, b!.words!(182)]).toEqual(['Sell', 'Sell 100 stop'])
  // another account's position is not what it closes
  expect(orders(world({ positions: [held({ accountNumber: 'B', key: 'B NVDA' })], working: [stop] }))[0]!.name).toBe('Sell')
})

it('only an order that can be changed here has a handle, and one in doubt says so', () => {
  expect(orders(world()).map((o) => o.draggable)).toEqual([true, true])
  expect(orders(world(), false).map((o) => o.draggable)).toEqual([false, false])
  const [s] = orders(world({ uncertain: (o) => o.id === 's' }))
  expect([s!.unconfirmed, s!.words!(182)]).toEqual([true, 'Stop 100 −$210, unconfirmed'])
})
