import { describe, expect, it } from 'vitest'
import { cancelHeadline, describeChanged, describeIntent, describeRequest, describeSummary, leftOf, orderListNotice, orderPrices, orderWords, plainWords, pricesOf, priceText, unknownPrices, withKnownEffect, workingWords } from '../src/orderWords'
import { bracketAsSent, toApiBracket } from '../src/orders'
import type { BracketRequest, Order, OrderIntent, OrderRequest } from '../src/types'

it('warns only for the selected account and gives the local time of its last complete list if known', () => {
  const status = { staleOrders: { A: new Date(2026, 11, 24, 9, 5).getTime(), B: null } }
  expect(orderListNotice(status, 'A')).toBe('Orders may not be current. Last checked 09:05.')
  expect(orderListNotice(status, 'B')).toBe('Orders may not be current.')
  expect(orderListNotice(status, 'C')).toBeUndefined()
  expect(orderListNotice({}, 'A')).toBeUndefined()
})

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
  it('keeps the stop trigger when the report leaves out the type', () => {
    expect(pricesOf({ stopTrigger: 95 }, false)).toBe('stop 95.00')
    expect(pricesOf({ stopTrigger: 95, price: 94.5 }, false)).toBe('stop 95.00/94.50')
  })

  it('says a bracket with both prices and the date of its entry, and each exit with its price and time in force', () => {
    const words = 'BUY 2 AAPL · STP LMT 101.00/101.23456789 · GTD 2026-12-31 · TP 110.0625 GTC / SL 95.50 GTC · SIM'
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
    const words = 'BUY 1.12345679 AAPL · STP LMT 100.12345679/101.00 · GTD 2026-12-31 · TP 110.00000001 GTC / SL 96.00 GTC · SIM'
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

describe('credit or debit on a reported limit', () => {
  const legs: Order['legs'] = [
    { instrumentType: 'Equity Option', symbol: 'SPY   270115C00660000', quantity: 2, action: 'Sell to Open' },
    { instrumentType: 'Equity Option', symbol: 'SPY   270115C00665000', quantity: 2, action: 'Buy to Open' }
  ]
  const accepted = { accountNumber: 'A', operation: 'place', outcome: 'accepted', broker: { orderId: '7', orders: [] }, request: { 'price-effect': 'Credit' } } as unknown as OrderIntent
  const report: Order = { id: '7', accountNumber: 'A', status: 'Live', orderType: 'Limit', timeInForce: 'Day', price: 4.95, underlying: 'SPY', legs, editable: true, cancellable: true }

  for (const orderType of ['Limit', 'Stop Limit']) {
    for (const count of [1, 2]) {
      it.each([
        ['credit', 'Credit', [], ' CR', ' cr'],
        ['debit despite an earlier credit', 'Debit', [accepted], ' DB', ' db'],
        ['missing but known', undefined, [accepted], ' CR', ''],
        ['missing and unknown', undefined, [], ' credit or debit unknown', '']
      ] as const)(`${orderType}, ${count} legs, %s`, (_, priceEffect, intents, spread, single) => {
        const stop = orderType === 'Stop Limit'
        const o = withKnownEffect({ ...report, orderType, stopTrigger: stop ? 5 : undefined, legs: legs.slice(0, count), priceEffect }, intents)
        const words = `${stop ? 'STP LMT 5.00/' : 'LMT '}4.95${count === 2 ? spread : ''} · DAY`
        expect(workingWords(o)).toContain(words)
        expect(describeChanged(accepted, { order: o })).toContain(words)
        expect(orderPrices(o)).toEqual([...(stop ? ['stop 5.00'] : []), `4.95${count === 2 ? spread.toLowerCase() : single}`])
      })
    }
  }

  it('only uses the accepted request for this account and this order number', () => {
    expect(withKnownEffect(report, [
      { ...accepted, accountNumber: 'B' },
      { ...accepted, operation: 'replace', targetOrderId: '7', broker: { orderId: '8', orders: [] } },
      { ...accepted, operation: 'cancel' },
      { ...accepted, outcome: 'refused' },
      { ...accepted, gone: true }
    ])).toBe(report)
  })
})

describe('the size of an order', () => {
  const of = (status: string, leg: Partial<Order['legs'][0]>) => ({ status, legs: [{ instrumentType: 'Equity', symbol: 'AMD', quantity: 10, action: 'Buy to Open', ...leg }] }) as Order
  const fills = [2, 4].map((quantity) => ({ price: 1, quantity }) as never)
  const cases: [string, Order, number][] = [
    ['nothing filled', of('Live', {}), 10],
    ['tastytrade says what is left', of('Live', { remainingQuantity: 4, fills }), 4],
    ['the report lacks it', of('Live', { fills }), 4],
    ['the report lacks it and its fills, and an earlier one had them', of('Live', { filled: 6 }), 4],
    ['fills that came before the remaining quantity followed', of('Live', { remainingQuantity: 8, fills }), 4],
    ['fractional shares', of('Live', { quantity: 0.3, fills: [{ price: 1, quantity: 0.1 } as never] }), 0.2],
    ['done with a part filled', of('Cancelled', { remainingQuantity: 0, fills }), 10],
    ['done, and the report lacks it', of('Cancelled', { fills }), 10],
    ['filled', of('Filled', { remainingQuantity: 0 }), 10],
    ['filled completely, and still called live', of('Live', { remainingQuantity: 0, filled: 10 }), 10]
  ]
  it.each(cases)('%s', (_, o, size) => {
    expect(leftOf(o, o.legs[0])).toBe(size)
    expect(orderWords(o)).toBe(`BUY OPEN ${size} AMD`)
  })
})

describe('a price in words', () => {
  it('has the decimals of a quote, and is always exactly the number that is sent', () => {
    expect([498, 278.1, 277.95, 0, 0.5, 110.0625, 1.23456789, 0.00000001, 6821.25].map(priceText)).toEqual(['498.00', '278.10', '277.95', '0.00', '0.50', '110.0625', '1.23456789', '0.00000001', '6821.25'])
    for (const v of [0.1 + 0.2, 504.15000000000003, 1e-9, 123456789.01, 1e22]) expect(Number(priceText(v))).toBe(v)
  })
})

describe('contracts by name, never by code', () => {
  it('names each one in a text the server or tastytrade wrote', () => {
    expect(plainWords('Buy to Open 1 SPY   261229C00690000 (Equity Option)')).toBe('Buy to Open 1 SPY 12/29/26 690C (Equity Option)')
    expect(plainWords('Sell to Open 2 SPXW  270115P06012500 / Buy to Open 2 SPXW  270115P06000000')).toBe('Sell to Open 2 SPXW 01/15/27 6012.5P / Buy to Open 2 SPXW 01/15/27 6000P')
    expect(plainWords('No quote for SPY261229C00690000.')).toBe('No quote for SPY 12/29/26 690C.')
    expect(plainWords('Sell to Close 1 ./ESH7 ESWF7 270108P6325 (Future Option)')).toBe('Sell to Close 1 ESH7 01/08/27 6325P (ESWF7) (Future Option)')
  })

  it('leaves every other word, number and order id as it is', () => {
    for (const text of ['Buy to Open 1 SPY (Equity)', 'Cancel order #261229001', 'Limit $1.05 debit, Good till 2026-12-29', 'Account SIM0001: 2 orders', '/ESH7 1 @ 6325.25']) expect(plainWords(text)).toBe(text)
    const plain = plainWords('Buy to Open 1 SPY   261229C00690000')
    expect(plainWords(plain)).toBe(plain)
  })

  it('a cancel says the same on its lines, its button and to Face ID', () => {
    const i = { operation: 'cancel', env: 'mock', summary: ['Cancel order #7 SPY   261229C00690000', '#7 Buy to Open 1 SPY   261229C00690000 · Limit $1.05 debit'] } as unknown as OrderIntent
    expect(cancelHeadline(i)).toBe('Cancel order #7 SPY 12/29/26 690C · SIM')
    expect(describeSummary(i)).toBe([...i.summary.map(plainWords), 'SIM'].join(' · '))
    expect(describeSummary(i)).not.toContain('261229C')
  })
})

describe('the prices of an order in the account', () => {
  for (const [order, said, unknown] of [
    [{ orderType: 'Market' }, ['MKT'], []],
    [{ orderType: 'Notional Market' }, ['MKT'], []],
    [{ orderType: 'Limit', price: 400, priceEffect: 'Debit' }, ['400.00 db'], []],
    [{ orderType: 'Limit', priceEffect: 'Debit' }, ['limit unknown'], ['limit unknown']],
    [{ orderType: 'Stop', stopTrigger: 95 }, ['stop 95.00'], []],
    [{ orderType: 'Stop' }, ['stop unknown'], ['stop unknown']],
    [{ orderType: 'Stop Limit', stopTrigger: 95, price: 94.5, priceEffect: 'Credit' }, ['stop 95.00', '94.50 cr'], []],
    [{ orderType: 'Stop Limit', stopTrigger: 95 }, ['stop 95.00', 'limit unknown'], ['limit unknown']],
    [{ orderType: 'Stop Limit', price: 94.5 }, ['stop unknown', '94.50'], ['stop unknown']],
    [{ orderType: 'Stop Limit' }, ['stop unknown', 'limit unknown'], ['stop unknown', 'limit unknown']],
    [{ orderType: 'Trailing Stop', stopTrigger: 95 }, ['stop 95.00'], []],
    [{ orderType: 'Trailing Stop' }, ['price unknown'], ['price unknown']]
  ] as const)
    it(`${JSON.stringify(order)}: ${said.join(' / ')}`, () => {
      expect(orderPrices(order)).toEqual(said)
      expect(unknownPrices(order)).toEqual(unknown)
    })
})
