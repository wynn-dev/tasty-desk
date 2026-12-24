import { describe, expect, it } from 'vitest'
import { unreadOf } from '../src/unread'
import { mapOrder, mapPosition } from '../src/api/tasty'
import { executedOf, fillPrice } from '../src/orderStatus'
import { positionLines, positionPnl, positionGreeks } from '../src/pnl'

const stock = { 'account-number': 'SIM', symbol: 'AMD', 'instrument-type': 'Equity', quantity: '10', 'quantity-direction': 'Long' }
const today = '2026-12-22T15:00:00Z'
const holding = (fields = {}) => mapPosition({ ...stock, 'created-at': today, 'close-price': '210', 'realized-day-gain': '0', 'realized-day-gain-effect': 'Credit', ...fields })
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
    expect(positionLines([{ ...known, stale: true }], 'AMD')[0].stale).toBe(true)
  })

  it('does not coerce unreadable prices to numbers', () => {
    for (const bad of [null, '', '  ', false, [], {}, 'bad', 'Infinity']) {
      expect(holding({ 'average-open-price': bad }).averageOpenPrice).toBeUndefined()
      expect(filled({ 'fill-price': bad }).legs[0].fills![0].price).toBeUndefined()
    }
  })
})

describe('one field omitted from a position report', () => {
  const full = {
    ...stock, quantity: '2', 'underlying-symbol': 'SPY', 'average-open-price': '22.05', 'close-price': '20',
    'realized-day-gain': '4', 'realized-day-gain-effect': 'Debit', 'created-at': today, 'updated-at': today, multiplier: 1
  }
  const quote = { bid: 21.85, ask: 21.95, delta: 0.73135, theta: -0.02 }
  const rows = [
    { symbol: 'SPY', 'instrument-type': 'Equity', multiplier: 1 },
    { symbol: 'SPY   270115C00670000', 'instrument-type': 'Equity Option', multiplier: 100 },
    { symbol: '/ESH7', 'instrument-type': 'Future', 'underlying-symbol': '/ES', multiplier: 50 }
  ]

  it('prices two calls at the verified size or shows only the mark', () => {
    const call = { ...full, ...rows[1] }
    const p = mapPosition(call)
    const pnl = positionPnl(p, quote, Date.parse(today))
    expect(pnl.open).toBeCloseTo(-30)
    expect(pnl.day).toBeCloseTo(-34)
    expect(pnl.value).toBeCloseTo(4380)
    expect(positionGreeks(p, quote).delta).toBeCloseTo(146.27)
    const missing = mapPosition({ ...call, multiplier: undefined })
    expect(positionPnl(missing, quote)).toEqual({ mark: pnl.mark, open: undefined, day: undefined, value: undefined })
    expect(positionGreeks(missing, quote)).toEqual({ delta: undefined, theta: undefined })
  })

  it('only assumes one for units, never for unreadable option or futures sizes', () => {
    for (const multiplier of [undefined, null, '', '  ', false, true, [], [1], {}, 'bad', 'Infinity', -1, 0]) {
      for (const row of rows) {
        const p = mapPosition({ ...full, ...row, multiplier })
        expect(p.multiplier).toBe(row.multiplier === 1 ? 1 : undefined)
      }
    }
  })

  it.each(rows)('$symbol keeps correct figures or leaves them unknown', (row) => {
    const report = { ...full, ...row }
    const complete = mapPosition(report)
    for (const key of Object.keys(report)) {
      const partial: Record<string, unknown> = { ...report }
      delete partial[key]
      const p = mapPosition(partial)
      if (['quantity', 'quantity-direction', 'symbol'].includes(key)) {
        expect(unreadOf(p)).toContain(key)
        continue
      }
      expect(p.quantity).toBe(complete.quantity)
      for (const now of [Date.parse(today), Date.parse(today) + 86400000]) {
        const figures = (pos: typeof p) => ({
          ...positionPnl(pos, quote, now), ...positionGreeks(pos, quote),
          cost: pos.averageOpenPrice, realized: pos.realizedDayGain, multiplier: pos.multiplier
        })
        const expected = figures(complete)
        for (const [name, value] of Object.entries(figures(p))) {
          if (value !== undefined) expect.soft(value, `without ${key}: ${name}`).toBe(expected[name as keyof typeof expected])
        }
      }
    }
  })
})
