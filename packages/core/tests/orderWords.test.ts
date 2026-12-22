import { describe, expect, it } from 'vitest'
import { describeIntent, describeRequest, workingWords } from '../src/orderWords'
import { bracketAsSent, toApiBracket } from '../src/orders'
import type { BracketRequest, Order, OrderIntent, OrderRequest } from '../src/types'

const entry: OrderRequest = {
  orderType: 'Stop Limit',
  timeInForce: 'GTD',
  gtcDate: '2026-12-31',
  price: 101.23456789,
  priceEffect: 'Debit',
  stopTrigger: 101,
  legs: [{ instrumentType: 'Equity', symbol: 'AAPL', quantity: 2, action: 'Buy to Open' }]
}
const bracket: BracketRequest = { entry, takeProfit: 110.0625, stopLoss: 95.5, exitTif: 'GTC' }

describe('an order in words', () => {
  it('says a bracket with both prices and the date of its entry, and each exit with its price and time in force', () => {
    const words = 'BUY 2 AAPL · STP LMT 101/101.23456789 · GTD 2026-12-31 · TP 110.0625 GTC / SL 95.5 GTC · SIM'
    expect(describeRequest(bracket, 'mock')).toBe(words)
    // and the same once the server has stored it
    expect(describeIntent({ operation: 'bracket', env: 'mock', request: toApiBracket(bracket, 'td-1') } as unknown as OrderIntent)).toBe(words)
  })

  it('says the values that are sent, not as typed: every quantity and price at 8 decimals, exits included', () => {
    const typed: BracketRequest = {
      entry: { ...entry, price: 101.000000004, stopTrigger: 100.123456789, legs: [{ ...entry.legs[0], quantity: 1.123456789 }] },
      takeProfit: 110.000000006,
      stopLoss: 95.999999999,
      exitTif: 'GTC'
    }
    const words = 'BUY 1.12345679 AAPL · STP LMT 100.12345679/101 · GTD 2026-12-31 · TP 110.00000001 GTC / SL 96 GTC · SIM'
    expect(describeRequest(typed, 'mock')).toBe(words)
    expect(describeIntent({ operation: 'bracket', env: 'mock', request: toApiBracket(bracketAsSent(typed), 'td-1') } as unknown as OrderIntent)).toBe(words)
    // a price or date its type does not have is neither sent nor said
    expect(describeRequest({ ...entry, orderType: 'Market', timeInForce: 'Day' }, 'mock')).toBe('BUY 2 AAPL · MKT · DAY · SIM')
  })

  it('says what is missing: a bracket without exits never reads as a plain order', () => {
    expect(describeRequest({ ...bracket, takeProfit: undefined, stopLoss: undefined }, 'mock')).toContain('TP ? GTC / SL ? GTC')
    expect(describeRequest({ ...bracket, takeProfit: undefined, stopLoss: NaN }, 'mock')).toContain('· SL ? GTC ·')
    expect(describeRequest({ ...entry, price: undefined, stopTrigger: undefined, gtcDate: undefined }, 'mock')).toContain('STP LMT ?/? · GTD ?')
  })

  it('says a working spread with the effect of its net price, and its time in force', () => {
    const legs = [
      { instrumentType: 'Equity Option' as const, symbol: 'SPY   261218C00600000', quantity: 1, action: 'Sell to Close' as const },
      { instrumentType: 'Equity Option' as const, symbol: 'SPY   261218C00605000', quantity: 1, action: 'Buy to Close' as const }
    ]
    expect(workingWords({ id: '7', orderType: 'Limit', timeInForce: 'GTC', price: 1.25, priceEffect: 'Credit', legs } as unknown as Order)).toBe('#7 SELL CLOSE 1 SPY 12/18/26 600C / BUY CLOSE 1 SPY 12/18/26 605C · LMT 1.25 CR · GTC')
  })
})
