import { describe, expect, it } from 'vitest'
import { fillPrice, fillsCover } from '../src/orderStatus'
import type { OrderLeg } from '../src/types'

/** A leg of 2 with these fill prices, one unit each. */
const leg = (prices: number[] | undefined, over: Partial<OrderLeg> = {}): OrderLeg => ({
  instrumentType: 'Equity',
  symbol: 'AAPL',
  action: 'Buy to Open',
  quantity: 2,
  remainingQuantity: 0,
  fills: prices?.map((price) => ({ price, quantity: 1 })),
  ...over
})

describe('M20: a fill price is known only when the listed fills add up to what executed', () => {
  const cases: [string, string, OrderLeg[], number | undefined, boolean[]][] = [
    ['the fills cover the whole order', 'Filled', [leg([100, 102])], 101, [true]],
    ['they cover the part that filled', 'Cancelled', [leg([100], { filled: 1 })], 100, [true]],
    ['a working order, part filled', 'Live', [leg([100], { remainingQuantity: 1 })], 100, [true]],
    ['fractional shares', 'Filled', [leg(undefined, { quantity: 0.3, fills: [0.1, 0.2].map((quantity) => ({ price: 10, quantity })) })], 10, [true]],
    ['short of a filled order', 'Filled', [leg([100])], undefined, [false]],
    ['short of the fill on record', 'Cancelled', [leg([100], { quantity: 3, remainingQuantity: 1, filled: 2 })], undefined, [false]],
    ['short of the remaining quantity', 'Live', [leg([100], { quantity: 3, remainingQuantity: 1 })], undefined, [false]],
    ['filled, none listed', 'Filled', [leg(undefined)], undefined, [false]],
    ['filled, an empty list', 'Filled', [leg([])], undefined, [false]],
    ['nothing filled', 'Cancelled', [leg([])], undefined, [true]],
    ['two legs, both covered', 'Filled', [leg([100, 102]), leg([1, 3], { symbol: 'MSFT' })], 51.5, [true, true]],
    ['two legs, the second short', 'Filled', [leg([100, 102]), leg([1], { symbol: 'MSFT' })], undefined, [true, false]],
    ['two legs, the first short', 'Filled', [leg([100]), leg([1, 3], { symbol: 'MSFT' })], undefined, [false, true]]
  ]
  it.each(cases)('%s', (_name, status, legs, price, covers) => {
    const known = fillPrice({ status, legs })
    if (price === undefined) expect(known).toBeUndefined()
    else expect(known).toBeCloseTo(price, 9)
    expect(legs.map((l) => fillsCover(status, l))).toEqual(covers)
  })
})
