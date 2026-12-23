import { describe, expect, it } from 'vitest'
import { defaultPriceEffect, netMid, resolveAction, roundToTick, toApiBracket, toApiOrder, toApiSingle, validateBracket, validateOrder } from '../src/orders'
import type { OrderRequest } from '../src/types'

const eq = (over: Partial<OrderRequest> = {}): OrderRequest => ({
  orderType: 'Limit',
  timeInForce: 'Day',
  price: 100,
  priceEffect: 'Debit',
  legs: [{ instrumentType: 'Equity', symbol: 'AAPL', quantity: 10, action: 'Buy to Open' }],
  ...over
})

describe('actions', () => {
  it('uses open/close intent from the position', () => {
    expect(resolveAction('buy', 'Equity', 0)).toBe('Buy to Open')
    expect(resolveAction('buy', 'Equity', -100)).toBe('Buy to Close')
    expect(resolveAction('sell', 'Equity', 100)).toBe('Sell to Close')
    expect(resolveAction('sell', 'Equity Option', 0)).toBe('Sell to Open')
    expect(resolveAction('buy', 'Future', 3)).toBe('Buy')
    expect(resolveAction('sell', 'Future', 3, false)).toBe('Sell to Close')
  })
  it('derives price effect and net mid for spreads', () => {
    const legs = [
      { action: 'Buy to Open' as const, quantity: 1 },
      { action: 'Sell to Open' as const, quantity: 1 }
    ]
    const net = netMid(legs, [{ bid: 2.0, ask: 2.2 }, { bid: 1.0, ask: 1.1 }])!
    expect(net).toBeCloseTo(1.05)
    expect(defaultPriceEffect(legs, net)).toBe('Debit')
    expect(defaultPriceEffect(legs, -0.5)).toBe('Credit')
    expect(roundToTick(1.234, 0.05)).toBe(1.25)
    expect(roundToTick(4512.37, 0.25)).toBe(4512.25)
  })
})

describe('order JSON', () => {
  it('serializes a limit order with dasherized keys and string numbers', () => {
    expect(toApiOrder(eq(), 'ext-1')).toEqual({
      'order-type': 'Limit',
      'time-in-force': 'Day',
      price: '100',
      'price-effect': 'Debit',
      'external-identifier': 'ext-1',
      legs: [{ 'instrument-type': 'Equity', symbol: 'AAPL', quantity: '10', action: 'Buy to Open' }]
    })
  })
  it('asks tastytrade to refuse a stock or option close with nothing to close, and changes nothing else', () => {
    const leg = (instrumentType: OrderRequest['legs'][0]['instrumentType'], action: OrderRequest['legs'][0]['action']) => ({ instrumentType, symbol: `${instrumentType} ${action}`, quantity: 1, action })
    const strict = { 'advanced-instructions': { 'strict-position-effect-validation': true } }
    for (const legs of [
      [leg('Equity', 'Sell to Close')],
      [leg('Equity Option', 'Buy to Close')],
      [leg('Future Option', 'Sell to Close')],
      [leg('Equity Option', 'Sell to Open'), leg('Equity Option', 'Buy to Close')]
    ])
      expect(toApiSingle(eq({ legs }), 'x')).toEqual({ ...toApiOrder(eq({ legs }), 'x'), ...strict })
    for (const legs of [[leg('Equity', 'Buy to Open')], [leg('Future', 'Sell')], [leg('Future', 'Sell to Close')]]) expect(toApiSingle(eq({ legs }), 'x')).toEqual(toApiOrder(eq({ legs }), 'x'))
    expect(JSON.stringify(toApiBracket({ entry: eq(), takeProfit: 110, stopLoss: 95, exitTif: 'GTC' }, 'x'))).not.toContain('strict')
  })
  it('omits price for market and adds stop trigger', () => {
    const m = toApiOrder(eq({ orderType: 'Market', price: undefined, priceEffect: undefined }))
    expect(m.price).toBeUndefined()
    const s = toApiOrder(eq({ orderType: 'Stop', stopTrigger: 95 }))
    expect(s['stop-trigger']).toBe('95')
    expect(s.price).toBeUndefined()
  })
  it('validates', () => {
    expect(validateOrder(eq())).toEqual([])
    expect(validateOrder(eq({ orderType: 'Market', timeInForce: 'GTC' }))).toContain('Market orders cannot be GTC')
    expect(validateOrder(eq({ price: undefined }))).toContain('Limit price required')
    expect(validateOrder(eq({ timeInForce: 'GTD' }))).toContain('GTD needs a date')
  })
  it('builds OTOCO brackets with closing exits', () => {
    const b = toApiBracket({ entry: eq(), takeProfit: 110, stopLoss: 95, exitTif: 'GTC' }, 'x')
    expect(b.type).toBe('OTOCO')
    const orders = b.orders as any[]
    expect(orders[0]).toMatchObject({ 'order-type': 'Limit', price: '110', 'price-effect': 'Credit' })
    expect(orders[0].legs[0].action).toBe('Sell to Close')
    expect(orders[1]).toMatchObject({ 'order-type': 'Stop', 'stop-trigger': '95' })
    expect((b['trigger-order'] as any)['external-identifier']).toBe('x')
  })
  it('rejects mis-ordered bracket prices like the server would', () => {
    expect(validateBracket({ entry: eq(), takeProfit: 90, stopLoss: 95, exitTif: 'GTC' })).toContain('Take-profit must be above entry (100)')
    const short = eq({ priceEffect: 'Credit', legs: [{ instrumentType: 'Equity', symbol: 'AAPL', quantity: 10, action: 'Sell to Open' }] })
    expect(validateBracket({ entry: short, takeProfit: 90, stopLoss: 105, exitTif: 'GTC' })).toEqual([])
  })
  it('refuses exits that would need a date they cannot carry', () => {
    const dated = eq({ timeInForce: 'GTD', gtcDate: '2099-01-15' })
    expect(validateBracket({ entry: dated, takeProfit: 110, stopLoss: 95, exitTif: 'GTD' })).toEqual(['Bracket exits cannot be GTD: they have no date. Use GTC'])
    expect(validateBracket({ entry: dated, takeProfit: 110, stopLoss: 95, exitTif: 'GTC' })).toEqual([])
  })
})

describe('the values that are sent are the ones checked', () => {
  const tiny = 0.000000001
  const qty = (quantity: number) => eq({ legs: [{ instrumentType: 'Cryptocurrency', symbol: 'BTC/USD', quantity, action: 'Buy to Open' }] })
  const small = (what: string) => [`${what} is too small: the smallest is 0.00000001`]
  it('refuses a quantity or price that would be sent as 0, and says why', () => {
    expect(validateOrder(qty(tiny))).toEqual(small('Quantity for BTC/USD'))
    expect(validateOrder(eq({ price: tiny }))).toEqual(small('Limit price'))
    expect(validateOrder(eq({ orderType: 'Stop', stopTrigger: tiny }))).toEqual(small('Stop trigger'))
    expect(validateOrder(eq({ orderType: 'Stop Limit', stopTrigger: tiny, price: tiny }))).toEqual([...small('Limit price'), ...small('Stop trigger')])
    const b = { entry: eq(), takeProfit: 110, stopLoss: 95, exitTif: 'GTC' as const }
    expect(validateBracket({ ...b, stopLoss: tiny })).toEqual(small('Stop-loss'))
    expect(validateBracket({ ...b, takeProfit: tiny })).toEqual(small('Take-profit'))
    expect(validateBracket({ ...b, entry: qty(tiny) })).toEqual(small('Quantity for BTC/USD'))
  })
  it('takes the smallest value that can be sent, and ignores a price its type does not send', () => {
    expect(validateOrder(qty(0.00000001))).toEqual([])
    expect(validateOrder(eq({ orderType: 'Market', price: tiny }))).toEqual([])
  })
  it('compares exits with the entry after rounding: one that rounds to the entry price is refused', () => {
    expect(validateBracket({ entry: eq(), takeProfit: 100.000000001, exitTif: 'GTC' })).toEqual(['Take-profit must be above entry (100)'])
    expect(validateBracket({ entry: eq(), stopLoss: 99.999999999, exitTif: 'GTC' })).toEqual(['Stop-loss must be below entry (100)'])
  })
})

describe('empty tickets', () => {
  it('does not throw with no legs', () => {
    expect(defaultPriceEffect([])).toBe('Debit')
    expect(netMid([], [])).toBeUndefined()
  })
})
