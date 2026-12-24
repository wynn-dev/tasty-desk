import { describe, expect, it } from 'vitest'
import { decimalsFor, fmtExact, fmtFill, fmtLeft, fmtPrice, fmtQty, fmtTimeET, priceDecimals } from '../src/renderer/src/format'
import { frozenPrice } from '../src/renderer/src/orders'

describe('H14: prices a trader authorizes are never rounded', () => {
  it('fmtExact keeps every decimal the request has (2 to 8), without grouping', () => {
    expect(fmtPrice(1.23456789)).toBe('1.23')
    expect(fmtExact(1.23456789)).toBe('1.23456789')
    expect(fmtExact(1.5)).toBe('1.50')
    expect(fmtExact(1234.0625)).toBe('1234.0625')
    expect(fmtExact(undefined)).toBe('—')
  })

  it('frozenPrice reads the price the intent will send (limit, stop trigger, bracket trigger)', () => {
    const i = (request: Record<string, unknown>, operation = 'replace') => ({ operation, request }) as never
    expect(frozenPrice(i({ 'order-type': 'Limit', price: '1.23456789' }))).toBe(1.23456789)
    expect(frozenPrice(i({ 'order-type': 'Stop', 'stop-trigger': 95.125 }))).toBe(95.125)
    expect(frozenPrice(i({ 'trigger-order': { 'order-type': 'Limit', price: 100.0625 } }, 'bracket'))).toBe(100.0625)
    expect(frozenPrice(i({ 'order-type': 'Market' }))).toBeUndefined()
  })
})

describe('M20: the Fill column', () => {
  const filled = (prices: number[], status = 'Filled') => ({ status, legs: [{ symbol: 'AAPL', action: 'Buy to Open', quantity: 2, remainingQuantity: status === 'Filled' ? 0 : 2, fills: prices.map((price) => ({ price, quantity: 1 })) }] }) as never
  it('shows the average only of fills that cover the order, a dash when they are short, and nothing before a fill', () => {
    expect(fmtFill(filled([100, 102]))).toBe('101.00')
    expect(fmtFill(filled([100]))).toBe('—')
    expect(fmtFill(filled([], 'Live'))).toBe('')
  })

  it('keeps the decimals of a fill, and rounds an average of several prices to 4', () => {
    expect(fmtFill(filled([0.0123, 0.0123]))).toBe('0.0123')
    expect(fmtFill(filled([110.015625, 110.015625]))).toBe('110.015625')
    expect(fmtFill(filled([110.015625, 110.03125]))).toBe('110.0234')
  })
})

describe('an order whose last report leaves out a leg', () => {
  const at = (price: number, action: string, over: object = {}) => ({ symbol: 'SPY', instrumentType: 'Equity', action, quantity: 2, remainingQuantity: 0, fills: [{ price, quantity: 2 }], ...over })
  const [sell, buy] = [at(8, 'Sell to Open'), at(5, 'Buy to Open')]
  const missing = { uncertain: 'one leaves out a leg', missingLegs: [{ symbol: 'SPY 665C', action: 'Buy to Open', quantity: 2 }] }

  it('has no fill price, not the one of the leg that is there', () => {
    const fill = (o: object) => fmtFill({ status: 'Filled', priceEffect: 'Credit', legs: [sell, buy], ...o } as never)
    expect([fill({}), fill({ ...missing, legs: [sell] }), fill({ ...missing, legs: [] })]).toEqual(['3.00', '—', '—'])
    expect(fill({ legs: [sell, buy].map((l) => ({ ...l, instrumentType: '' })) })).toBe('—')
    // one that ended: whether the missing leg filled is not known; of a whole report it is
    const none = { ...sell, fills: [] }
    expect([fill({ status: 'Cancelled', legs: [none] }), fill({ ...missing, status: 'Cancelled', legs: [none] })]).toEqual(['', '—'])
  })

  it('a size that was never read is not shown as 0', () => {
    expect(fmtLeft({ status: 'Live', legs: [] } as never, { ...sell, quantity: 0 } as never)).toBe('?')
  })
})

describe('the size of an order', () => {
  it('is what is left while it works, also when a report lacks the remaining quantity, and the original once it is done', () => {
    const size = (status: string, remainingQuantity?: number) => {
      const l = { symbol: 'AMD', action: 'Buy to Open', quantity: 10, remainingQuantity, fills: [{ price: 1, quantity: 2 }, { price: 1, quantity: 4 }] }
      return fmtLeft({ status, legs: [l] } as never, l as never)
    }
    expect([size('Live', 4), size('Live'), size('Cancelled', 0), size('Cancelled')]).toEqual(['4 of 10', '4 of 10', '10', '10'])
  })
})

describe('P3: tables keep the decimals a price has', () => {
  it('shows every decimal of a very small tick (/6J)', () => {
    expect([undefined, 1, 0.05, 0.03125, 0.000005, 0.0000005].map((t) => decimalsFor(t))).toEqual([2, 2, 2, 5, 6, 7])
    expect(fmtPrice(0.0000435, decimalsFor(0.0000005))).toBe('0.0000435')
    expect([0.0000005, 0.0064235].map((v) => fmtPrice(v, priceDecimals(v, 8)))).toEqual(['0.0000005', '0.0064235'])
  })

  it('priceDecimals is 2 to 4, never fewer than the price needs', () => {
    expect([690, 4.1, 265.333333, 0.0123, 6870.25, 110.015625].map((v) => fmtPrice(v, priceDecimals(v)))).toEqual(['690.00', '4.10', '265.3333', '0.0123', '6,870.25', '110.0156'])
  })

  it('fmtTimeET is Eastern and starts the day at 00', () => {
    expect(fmtTimeET(Date.UTC(2026, 11, 22, 9, 30, 54))).toBe('04:30:54')
    expect(fmtTimeET(Date.UTC(2026, 11, 22, 5, 0, 1))).toBe('00:00:01')
  })
})

describe('quantities', () => {
  it('a small quantity is never shown as 0', () => {
    expect([0.00001, 0.00000001, 1.12345679, 100, 1500].map((q) => fmtQty(q))).toEqual(['0.00001', '0.00000001', '1.12345679', '100', '1500'])
  })
})
