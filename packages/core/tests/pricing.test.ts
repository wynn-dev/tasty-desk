import { describe, expect, it } from 'vitest'
import { closingAction, netMid, toApiBracket, validateBracket, validateOrder } from '../src/orders'
import { commonMultiplier, midNet, naturalNet, signedNet, spreadUnits, strictMid } from '../src/pricing'
import type { BracketRequest, OrderRequest } from '../src/types'

const leg = (action: OrderRequest['legs'][number]['action'], quantity: number, symbol = 'X') => ({ instrumentType: 'Equity Option' as const, symbol, quantity, action })

describe('spread units (finding #13)', () => {
  it('prices a 1:2 ratio spread per gcd unit, not per smallest leg', () => {
    // 4 long, 6 short: gcd 2 → two units of a 2:3. The old netMid divided by
    // the smallest quantity (4) and priced it as 1:1.5 = 0.50 instead of 1.00.
    const legs = [leg('Buy to Open', 4, 'A'), leg('Sell to Open', 6, 'B')]
    const u = spreadUnits(legs)
    expect(u).toEqual({ units: 2, ratios: [2, 3] })
    // A at 2.00, B at 1.00: per unit 2×2 − 3×1 = 1.00 debit
    expect(signedNet(legs, [2, 1])).toEqual({ net: 1, magnitude: 1, effect: 'Debit' })
    expect(netMid(legs, [{ bid: 1.9, ask: 2.1 }, { bid: 0.9, ask: 1.1 }])).toBeCloseTo(1)
  })

  it('keeps the sign: a credit spread nets negative with effect Credit', () => {
    const legs = [leg('Sell to Open', 1, 'A'), leg('Buy to Open', 1, 'B')]
    expect(midNet(legs, [{ bid: 2, ask: 2.2 }, { bid: 1, ask: 1.2 }])).toEqual({ net: expect.closeTo(-1, 9), magnitude: expect.closeTo(1, 9), effect: 'Credit' })
  })

  it('natural price crosses: buys at the ask, sells at the bid, signed (not abs)', () => {
    const legs = [leg('Buy to Open', 1, 'A'), leg('Sell to Open', 2, 'B')]
    const q = [{ bid: 1, ask: 1.2 }, { bid: 0.7, ask: 0.8 }]
    // 1.2 − 2×0.7 = −0.2 → a 0.20 credit, not a 0.20 debit
    const nat = naturalNet(legs, q)!
    expect(nat.net).toBeCloseTo(-0.2)
    expect(nat.effect).toBe('Credit')
  })

  it('refuses one-sided books (no last-trade fallback)', () => {
    expect(strictMid({ bid: undefined, ask: 1, last: 0.9 })).toBeUndefined()
    expect(netMid([leg('Buy to Open', 1)], [{ last: 5 }])).toBeUndefined()
  })

  it('refuses fractional multi-leg quantities and mixed multipliers', () => {
    expect(spreadUnits([leg('Buy to Open', 1.5), leg('Sell to Open', 1)])).toHaveProperty('error')
    expect(commonMultiplier([100, 1])).toHaveProperty('error')
    expect(commonMultiplier([100, undefined])).toHaveProperty('error')
    expect(commonMultiplier([50, 50])).toEqual({ multiplier: 50 })
  })
})

const eq = (over: Partial<OrderRequest> = {}): OrderRequest => ({
  orderType: 'Limit',
  timeInForce: 'Day',
  price: 100,
  priceEffect: 'Debit',
  legs: [{ instrumentType: 'Equity', symbol: 'AAPL', quantity: 10, action: 'Buy to Open' }],
  ...over
})

describe('order validation (finding #11)', () => {
  it('rejects GTD without a date, with a malformed date, or in the past', () => {
    expect(validateOrder(eq({ timeInForce: 'GTD' }), '2026-12-21')).toContain('GTD needs a date')
    expect(validateOrder(eq({ timeInForce: 'GTD', gtcDate: 'tomorrow' }), '2026-12-21')).toContain('GTD date must be YYYY-MM-DD')
    expect(validateOrder(eq({ timeInForce: 'GTD', gtcDate: '2026-12-20' }), '2026-12-21')).toContain('GTD date is in the past')
    expect(validateOrder(eq({ timeInForce: 'GTD', gtcDate: '2026-12-22' }), '2026-12-21')).toEqual([])
  })

  it('rejects non-finite prices, fractional contracts and a mismatched single-leg effect', () => {
    expect(validateOrder(eq({ price: Number.NaN }))).toContain('Limit price required')
    expect(validateOrder(eq({ legs: [leg('Buy to Open', 1.5)] , priceEffect: 'Debit' }))).toContain('Quantity for X must be a whole number')
    expect(validateOrder(eq({ priceEffect: 'Credit' }))).toContain('A buy must be a debit')
    expect(validateOrder(eq({ legs: [{ instrumentType: 'Equity', symbol: 'A', quantity: 1, action: 'Buy' }] }))).toContain('Buy without open/close is for futures only')
  })
})

describe('brackets (finding #12)', () => {
  const b = (entry: OrderRequest, tp?: number, sl?: number): BracketRequest => ({ entry, takeProfit: tp, stopLoss: sl, exitTif: 'GTC' })

  it('refuses a closing entry', () => {
    const closing = eq({ priceEffect: 'Credit', legs: [{ instrumentType: 'Equity', symbol: 'AAPL', quantity: 10, action: 'Sell to Close' }] })
    expect(validateBracket(b(closing, 90, 105)).join()).toMatch(/must open a position/)
    expect(() => closingAction('Sell to Close')).toThrow(/open a position/)
  })

  it('refuses multi-leg entries and market entries', () => {
    const spread = eq({ legs: [leg('Buy to Open', 1, 'A'), leg('Sell to Open', 1, 'B')] })
    expect(validateBracket(b(spread, 110, 90))).toContain('Brackets support a single-leg entry only')
    expect(validateBracket(b(eq({ orderType: 'Market', price: undefined, priceEffect: undefined }), 110, 90))).toContain('Bracket entries must be limit or stop orders')
  })

  it('builds exits that close a short entry with a debit take-profit', () => {
    const short = eq({ priceEffect: 'Credit', legs: [{ instrumentType: 'Equity', symbol: 'AAPL', quantity: 10, action: 'Sell to Open' }] })
    expect(validateBracket(b(short, 90, 105))).toEqual([])
    const body = toApiBracket(b(short, 90, 105), 'x') as { orders: any[] }
    expect(body.orders[0]).toMatchObject({ 'price-effect': 'Debit', legs: [{ action: 'Buy to Close', quantity: '10' }] })
    expect(body.orders[1]).toMatchObject({ 'order-type': 'Stop', legs: [{ action: 'Buy to Close' }] })
  })
})
