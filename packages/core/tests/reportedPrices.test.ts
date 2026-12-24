import { describe, expect, it } from 'vitest'
import { mapOrder, mapPosition } from '../src/api/tasty'
import { executedOf, fillPrice } from '../src/orderStatus'
import { positionLines, positionPnl } from '../src/pnl'

const stock = { 'account-number': 'SIM', symbol: 'AMD', 'instrument-type': 'Equity', quantity: '10', 'quantity-direction': 'Long' }
const today = '2026-12-22T15:00:00Z'
const holding = (fields = {}) => mapPosition({ ...stock, 'created-at': today, 'close-price': '210', ...fields })
const pnl = (fields = {}) => positionPnl(holding(fields), { bid: 214.86, ask: 214.90 }, Date.parse(today))
const filled = (fields = {}) => mapOrder({
  id: 3, 'replaces-order-id': 2, 'account-number': 'SIM', status: 'Filled', 'order-type': 'Limit', 'time-in-force': 'Day', price: '222', 'price-effect': 'Debit',
  legs: [{ ...stock, action: 'Buy to Open', fills: [{ quantity: '10', 'filled-at': today, ...fields }] }]
})

describe('a price left out of a broker report', () => {
  it('keeps the mark and value of ten shares without counting the value as profit', () => {
    expect(pnl()).toEqual({ mark: 214.88, value: 2148.8, open: undefined, day: undefined })
  })

  it('counts ten shares filled on the replacement without showing a zero fill price', () => {
    expect(executedOf(filled())).toBe(10)
    expect(fillPrice(filled())).toBeUndefined()
  })

  it('uses the prices on complete reports, including an explicit zero', () => {
    const known = pnl({ 'average-open-price': '214.90' })
    expect(known.open).toBeCloseTo(-0.2)
    expect(known.day).toBeCloseTo(-0.2)
    expect(fillPrice(filled({ 'fill-price': '215.00' }))).toBe(215)
    for (const zero of [0, '0.00']) {
      expect(pnl({ 'average-open-price': zero })).toMatchObject({ open: 2148.8, day: 2148.8 })
      expect(fillPrice(filled({ 'fill-price': zero }))).toBe(0)
    }
  })

  it('can still count the day from the previous close on an older holding', () => {
    const older = pnl({ 'created-at': '2026-12-21T15:00:00Z', 'realized-day-gain': '2' })
    expect(older.day).toBeCloseTo(50.8)
    expect(older.open).toBeUndefined()
  })

  it('draws no line without a cost on either chart, but keeps a genuine zero', () => {
    const known = { ...holding({ 'average-open-price': '0' }), streamerSymbol: 'AMD' }
    expect(positionLines([holding(), known], 'AMD')).toEqual([{ id: known.key, price: 0, quantity: 10, multiplier: 1 }])
    expect(positionLines([known], undefined, 'AMD')).toHaveLength(1)
    expect(positionLines([known], 'SPY')).toEqual([])
  })

  it('does not coerce unreadable prices to numbers', () => {
    for (const bad of [null, '', '  ', false, [], {}, 'bad', 'Infinity']) {
      expect(holding({ 'average-open-price': bad }).averageOpenPrice).toBeUndefined()
      expect(filled({ 'fill-price': bad }).legs[0].fills![0].price).toBeUndefined()
    }
  })
})
