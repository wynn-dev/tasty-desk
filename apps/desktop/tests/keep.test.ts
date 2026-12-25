import { expect, it } from 'vitest'
import type { AccountSnapshot, Order, Position } from '@shared/types'
import { keepUnchanged } from '../src/renderer/src/store/keep'

const position = (symbol: string, more: Partial<Position> = {}): Position => ({ key: `1|${symbol}`, accountNumber: '1', symbol, instrumentType: 'Equity', underlying: symbol, quantity: 1, ...more })
const order = (id: string, more: Partial<Order> = {}) =>
  ({ id, accountNumber: '1', status: 'Live', price: 1, legs: [{ symbol: 'A', quantity: 2, remainingQuantity: 2, fills: [] }], ...more }) as unknown as Order
const snapshot = (positions: Position[], orders: Order[]): AccountSnapshot => structuredClone({ accounts: [], positions, orders })

it('an update that changes one order leaves every other position and order the same object', () => {
  const was = snapshot([position('A'), position('B')], [order('1'), order('2'), order('3')])
  const now = keepUnchanged(was, snapshot([position('A'), position('B')], [order('3'), order('2', { status: 'Filled' }), order('1')]))
  expect(now.positions).toBe(was.positions)
  expect(now.orders.map((o) => o.id)).toEqual(['3', '2', '1'])
  expect(now.orders[0]).toBe(was.orders[2])
  expect(now.orders[2]).toBe(was.orders[0])
  expect(now.orders[1].status).toBe('Filled')
})

it('any change shows: a mark that comes or goes, a fill inside a leg, one that is gone or moved to another account', () => {
  const was = snapshot([position('A'), position('B', { stale: true })], [order('1')])
  const leg = { symbol: 'A', quantity: 2, remainingQuantity: 1, fills: [{ price: 1, quantity: 1 }] }
  const next = snapshot([position('A', { stale: true }), position('B')], [order('1', { legs: [leg] } as unknown as Partial<Order>)])
  expect(keepUnchanged(was, next)).toEqual(next)
  const missing = snapshot([position('A', { closePrice: undefined })], [])
  const other = snapshot([position('A', { multiplier: 5 })], [])
  expect(keepUnchanged(missing, other).positions[0].multiplier).toBe(5)
  expect(keepUnchanged(was, snapshot([position('B')], [])).positions).toEqual([position('B')])
  const moved = snapshot([{ ...position('A'), accountNumber: '2' }], [])
  expect(keepUnchanged(was, moved).positions[0].accountNumber).toBe('2')
})
