import { expect, it } from 'vitest'
import { cancelledOrderText } from '../src/cancels'
import { orderStatusText, quantityText } from '../src/orderStatus'

it('a quantity has every decimal an order can have', () => {
  expect([0, 1, 10, 1200, 0.5, 1.0000004, 0.00000001, 0.1 + 0.2].map(quantityText)).toEqual(['0', '1', '10', '1200', '0.5', '1.0000004', '0.00000001', '0.3'])
})

it('what filled and the whole are said the same only when they are', () => {
  const row = { id: '1000', status: 'Cancelled', filledQuantity: 1, quantity: 1.0000004 }
  expect(orderStatusText(row)).toBe('Cancelled, 1 of 1.0000004 filled')
  expect(cancelledOrderText(row)).toBe('#1000 filled 1 of 1.0000004 (Cancelled)')
  expect(cancelledOrderText({ ...row, filledQuantity: 0.1 + 0.2, quantity: 10 })).toBe('#1000 filled 0.3 of 10 (Cancelled)')
})
