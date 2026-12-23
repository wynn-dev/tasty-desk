import { describe, expect, it } from 'vitest'
import { fillPrice, fillsCover } from '../src/orderStatus'
import type { OrderLeg, PriceEffect } from '../src/types'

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

/** An option leg that filled at one price, `filled` of its quantity. */
const option = (price: number, quantity: number, action: OrderLeg['action'] = 'Buy to Open', filled = quantity) =>
  leg(undefined, { instrumentType: 'Equity Option', symbol: `SPY ${action}`, action, quantity, remainingQuantity: quantity - filled, filled, fills: filled ? [{ price, quantity: filled }] : [] })
const shares = (price: number, quantity: number, filled = quantity) => ({ ...option(price, quantity, 'Buy to Open', filled), instrumentType: 'Equity' as const, symbol: 'AAPL' })

describe('a fill price is shown only when the listed fills cover what executed and, for several legs, are whole spreads in one unit on the side of the order', () => {
  const cases: [string, string, OrderLeg[], number | undefined, boolean[], (PriceEffect | 'none stated')?][] = [
    ['the fills cover the whole order', 'Filled', [leg([100, 102])], 101, [true]],
    ['a fill without a price still counts toward the quantity', 'Filled', [leg(undefined, { fills: [{ quantity: 1, price: 10 }, { quantity: 1 }] })], undefined, [true]],
    ['a spread needs every price', 'Filled', [option(3, 1), { ...option(1, 1, 'Sell to Open'), fills: [{ quantity: 1 }] }], undefined, [true, true]],
    ['they cover the part that filled', 'Cancelled', [leg([100], { filled: 1 })], 100, [true]],
    ['a working order, part filled', 'Live', [leg([100], { remainingQuantity: 1 })], 100, [true]],
    ['fractional shares', 'Filled', [leg(undefined, { quantity: 0.3, fills: [0.1, 0.2].map((quantity) => ({ price: 10, quantity })) })], 10, [true]],
    ['short of a filled order', 'Filled', [leg([100])], undefined, [false]],
    ['short of the fill on record', 'Cancelled', [leg([100], { quantity: 3, remainingQuantity: 1, filled: 2 })], undefined, [false]],
    ['short of the remaining quantity', 'Live', [leg([100], { quantity: 3, remainingQuantity: 1 })], undefined, [false]],
    ['filled, none listed', 'Filled', [leg(undefined)], undefined, [false]],
    ['filled, an empty list', 'Filled', [leg([])], undefined, [false]],
    ['nothing filled', 'Cancelled', [leg([])], undefined, [true]],
    ['a 1x1 vertical: its net debit', 'Filled', [option(3.4, 1), option(0.25, 1, 'Sell to Open')], 3.15, [true, true]],
    ['a 1x1 vertical sold: its net credit', 'Filled', [option(0.25, 1), option(3.4, 1, 'Sell to Open')], 3.15, [true, true], 'Credit'],
    ['a 1x2 ratio: the net of one spread', 'Filled', [option(3.4, 1), option(0.25, 2, 'Sell to Open')], 2.9, [true, true]],
    ['a 5x10 ratio: the net of one spread', 'Filled', [option(3.4, 5), option(0.25, 10, 'Sell to Open')], 2.9, [true, true]],
    ['two buys: what both cost together', 'Filled', [leg([100, 102]), leg([1, 3], { symbol: 'MSFT' })], 103, [true, true]],
    ['two legs, only one of them executed', 'Live', [leg([100], { remainingQuantity: 1 }), leg([], { symbol: 'MSFT', action: 'Sell to Open', remainingQuantity: 2 })], undefined, [true, true]],
    ['two legs, the second short', 'Filled', [leg([100, 102]), leg([1], { symbol: 'MSFT' })], undefined, [true, false]],
    ['two legs, the first short', 'Filled', [leg([100]), leg([1, 3], { symbol: 'MSFT' })], undefined, [false, true]],
    ['a 4-leg condor sold: its net credit', 'Filled', [option(0.4, 3), option(1.1, 3, 'Sell to Open'), option(1.3, 3, 'Sell to Open'), option(0.5, 3)], 1.5, [true, true, true, true], 'Credit'],
    ['a covered call: shares and contracts are different units', 'Filled', [shares(200, 100), option(3, 1, 'Sell to Open')], undefined, [true, true]],
    ['stock and option, part filled', 'Live', [shares(200, 200, 100), option(3, 2, 'Sell to Open', 1)], undefined, [true, true]],
    ['a 1x2 cancelled at 1 and 1: no whole spread', 'Cancelled', [option(3.35, 1), option(0.24, 2, 'Sell to Open', 1)], undefined, [true, true]],
    ['a 2x4 cancelled at 1 and 2: one whole spread', 'Cancelled', [option(3.4, 2, 'Buy to Open', 1), option(0.25, 4, 'Sell to Open', 2)], 2.9, [true, true]],
    ['a 2x2 with 1 and 2 filled', 'Live', [option(3.4, 2, 'Buy to Open', 1), option(0.25, 2, 'Sell to Open')], undefined, [true, true]],
    ['a 1x1 with only the buy filled', 'Cancelled', [option(3.4, 1), option(0.25, 1, 'Sell to Open', 0)], undefined, [true, true]],
    ['a debit order that filled at a net credit', 'Filled', [option(0.25, 1), option(3.4, 1, 'Sell to Open')], undefined, [true, true], 'Debit'],
    ['a credit order that filled at a net debit', 'Filled', [option(3.4, 1), option(0.25, 1, 'Sell to Open')], undefined, [true, true], 'Credit'],
    ['a market spread: no side to read its net on', 'Filled', [option(3.4, 1), option(0.25, 1, 'Sell to Open')], undefined, [true, true], 'none stated'],
    ['a market order of one leg', 'Filled', [option(3.4, 1)], 3.4, [true], 'none stated']
  ]
  it.each(cases)('%s', (_name, status, legs, price, covers, effect = 'Debit') => {
    const known = fillPrice({ status, legs, priceEffect: effect === 'none stated' ? undefined : effect })
    if (price === undefined) expect(known).toBeUndefined()
    else expect(known).toBeCloseTo(price, 9)
    expect(legs.map((l) => fillsCover(status, l))).toEqual(covers)
  })
})
