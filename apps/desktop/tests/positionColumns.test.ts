import { describe, expect, it } from 'vitest'
import { normalizePositionColumns, POSITION_COLUMNS, positionFigures } from '../src/renderer/src/panels/positionColumns'
import type { Position, Quote } from '../src/shared/types'

const position = (over: Partial<Position>) =>
  ({ key: 'k', accountNumber: 'A', underlying: 'AAPL', multiplier: 100, averageOpenPrice: 4, closePrice: 5, realizedDayGain: 0, createdAt: '2020-01-02', ...over }) as Position
const row = (p: Position, q?: Quote) => {
  const f = positionFigures(p, q, '2026-12-11')
  return Object.fromEntries(POSITION_COLUMNS.map((c) => [c.id, c.text(f)]))
}
const quote = { bid: 6, ask: 6, iv: 0.2534, delta: -0.4, gamma: 0.02, theta: -0.1, vega: 0.3 } as Quote

describe('the columns of Positions', () => {
  it('a short option', () => {
    expect(row(position({ symbol: 'AAPL  261218P00270000', instrumentType: 'Equity Option', quantity: -3 }), quote)).toEqual({
      qty: '-3', dte: '7', avg: '4.00', mark: '6.00', chg: '+20.00%', value: '-1,800.00', day: '-300.00', open: '-600.00', openPct: '-50.00%',
      delta: '120', gamma: '-6.00', theta: '30.00', vega: '-90.00', iv: '25.3%'
    })
  })

  it('stock and futures have a dash where only an option has a number', () => {
    const stock = row(position({ symbol: 'AAPL', instrumentType: 'Equity', quantity: 10, multiplier: 1 }), quote)
    expect(stock).toMatchObject({ value: '60.00', open: '+20.00', openPct: '+50.00%', delta: '10', dte: '—', gamma: '—', theta: '—', vega: '—', iv: '—' })
    const future = row(position({ symbol: '/ESZ6', instrumentType: 'Future', quantity: -1, multiplier: 50 }), quote)
    expect(future).toMatchObject({ value: '—', open: '-100.00', openPct: '-50.00%', delta: '-50', dte: '—', gamma: '—', theta: '—', vega: '—', iv: '—' })
  })

  it('what is not known is a dash, and nothing reads -0.00', () => {
    const option = position({ symbol: 'AAPL  261218P00270000', instrumentType: 'Equity Option', quantity: -1, closePrice: undefined })
    expect(row(option)).toEqual({ ...Object.fromEntries(POSITION_COLUMNS.map((c) => [c.id, '—'])), qty: '-1', dte: '7', avg: '4.00' })
    expect(row(option, { gamma: 0.00001 } as Quote).gamma).toBe('0.00')
  })

  it('shows Value after Qty by default, with DTE beside Qty when chosen', () => {
    expect(normalizePositionColumns(undefined)).toEqual(['qty', 'value', 'open', 'day', 'avg', 'mark', 'delta'])
    expect(normalizePositionColumns(['qty', 'dte', 'open', 'mark', 'value'])).toEqual(['qty', 'dte', 'value', 'open', 'mark'])
  })

  it('keeps a saved choice without adding Value', () => {
    const previous = ['qty', 'open', 'day', 'avg', 'mark', 'delta']
    expect(normalizePositionColumns(previous)).toEqual(previous)
    expect(normalizePositionColumns(['iv', 'gone', 'qty'])).toEqual(['qty', 'iv'])
    expect(normalizePositionColumns([])).toEqual([])
  })
})
