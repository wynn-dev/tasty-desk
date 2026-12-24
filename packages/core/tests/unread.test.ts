import { describe, expect, it } from 'vitest'
import { mapOrder, mapPosition, mapPositions } from '../src/api/tasty'
import { canChangeOrder, describeOpenOrder } from '../src/orders'
import { unreadOf } from '../src/unread'

// What tastytrade sent and can't be read is marked, so that a decision to send
// never takes the 0 or nothing shown in its place for the real value.

const position = (over: object = {}) => ({ 'account-number': 'A1', symbol: 'AAPL', 'instrument-type': 'Equity', quantity: '2', 'quantity-direction': 'Short', ...over })
const order = (over: object = {}, leg: object = {}) => ({
  id: 1, 'account-number': 'A1', status: 'Live', 'order-type': 'Limit', 'time-in-force': 'Day', price: '1.0', 'price-effect': 'Debit', 'updated-at': 1, cancellable: true, editable: true,
  legs: [{ 'instrument-type': 'Equity', symbol: 'AAPL', action: 'Buy to Open', quantity: '2', 'remaining-quantity': '1', fills: [{ quantity: '1', 'fill-price': '1.0' }], ...leg }],
  ...over
})
const BAD = [null, '', ' ', 'abc', 'NaN', 'Infinity', {}, [], true, -1]

describe('positions', () => {
  it.each([['2', -2], [2, -2], ['0.5', -0.5], ['1e1', -10]])('reads %j', (quantity, shown) => {
    const p = mapPosition(position({ quantity }))
    expect([p.quantity, unreadOf(p)]).toEqual([shown, []])
  })
  it('a closed one is left out, with or without a direction; an unreadable one is not', () => {
    expect(mapPositions([position({ quantity: '0' }), position({ quantity: 0, 'quantity-direction': 'Zero' }), position({ quantity: '0', 'quantity-direction': undefined })])).toEqual([])
    expect(mapPositions([position({ quantity: null })])).toHaveLength(1)
  })
  it.each([undefined, ...BAD])('quantity %j', (quantity) => expect(unreadOf(mapPosition(position({ quantity })))).toContain('quantity'))
  it.each([undefined, null, '', 'short', 'Zero', 1])('direction %j', (d) => expect(unreadOf(mapPosition(position({ 'quantity-direction': d })))).toEqual(['quantity-direction']))
})

describe('orders', () => {
  it.each([
    ['as tastytrade sends them', order()],
    ['numbers as numbers and a full fill', order({ price: 1 }, { quantity: 2, 'remaining-quantity': 0, fills: [{ quantity: 2, 'fill-price': 1 }] })],
    ['what may be left out', order({ cancellable: undefined, editable: undefined }, { 'remaining-quantity': undefined, fills: undefined })],
    ['null in its place, which says the same', order({ cancellable: null, editable: null, 'gtc-date': null, 'complex-order-id': null }, { 'remaining-quantity': null, fills: null })],
    ['a market order without a price', order({ 'order-type': 'Market', price: undefined, 'price-effect': undefined })],
    ['a stop with its trigger', order({ 'order-type': 'Stop', price: undefined, 'price-effect': undefined, 'stop-trigger': '3' })],
    ['an amount of money without a quantity', order({ 'order-type': 'Notional Market', price: undefined, 'price-effect': undefined }, { quantity: undefined, 'remaining-quantity': undefined })]
  ])('reads %s', (_what, raw) => expect(unreadOf(mapOrder(raw))).toEqual([]))

  it('quotes an unrecognized action in a cancel review without assigning a side', () => {
    const o = mapOrder(order({}, { action: 'Sell Short' }))
    expect(unreadOf(o)).toContain('legs')
    expect(o.legs[0]!.action).toBeUndefined()
    expect(canChangeOrder(o)).toBe(false)
    expect(describeOpenOrder(o)).toContain('(unrecognized action: Sell Short)')
  })

  const cases: [string, unknown[], (v: unknown) => object][] = [
    ['quantity', [undefined, ...BAD], (v) => order({}, { quantity: v })],
    ['remaining-quantity', BAD.slice(1), (v) => order({}, { 'remaining-quantity': v })],
    ['fills', ['', 'abc', {}, 1], (v) => order({}, { fills: v })],
    ['fills', [undefined, ...BAD], (v) => order({}, { fills: [{ quantity: v, 'fill-price': '1' }] })],
    ['legs', [undefined, null, '', {}, [], [null]], (v) => order({ legs: v })],
    ['legs', [undefined, null, '', 'Buy to open'], (v) => order({}, { action: v })],
    ['legs', [undefined, null, ''], (v) => order({}, { symbol: v })],
    ['status', [undefined, null, '', 1], (v) => order({ status: v })],
    ['order-type', [undefined, null, ''], (v) => order({ 'order-type': v })],
    ['time-in-force', [undefined, null, ''], (v) => order({ 'time-in-force': v })],
    ['price', [undefined, null, '', 'abc'], (v) => order({ price: v })],
    ['price-effect', [undefined, null, 'debit'], (v) => order({ 'price-effect': v })],
    ['stop-trigger', [undefined, null, 'abc'], (v) => order({ 'order-type': 'Stop', price: undefined, 'stop-trigger': v })],
    ['cancellable', ['true', 1, {}], (v) => order({ cancellable: v })],
    ['editable', ['true', 1, {}], (v) => order({ editable: v })]
  ]
  for (const [field, values, raw] of cases)
    for (const v of values)
      it(`${field} ${JSON.stringify(v)}`, () => expect(unreadOf(mapOrder(raw(v)))).toContain(field))

  it('the mark goes with a copy, and never into JSON', () => {
    const o = mapOrder(order({ status: null }))
    expect(unreadOf({ ...o })).toEqual(['status'])
    expect(unreadOf(structuredClone(JSON.parse(JSON.stringify(o))))).toEqual([])
  })
})
