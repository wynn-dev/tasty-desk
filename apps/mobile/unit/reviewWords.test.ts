import { describeOrder } from '../../server/src/orders/engine'
import { exactPrice, orderTerms, toApiBracket, toApiSingle } from '@tasty-desk/core/orders'
import type { BracketRequest, Order, OrderRequest } from '@tasty-desk/core/types'
import { describe, expect, it, vi } from 'vitest'
import { changeWords, orderHead, reviewWords } from '../lib/reviewWords'
import { intentOf } from './intents'

vi.mock('../lib/persist', () => ({ readJson: () => undefined, writeJson() {}, stored: (k: string) => k }))

const account = 'Account SIM0001 (Main) · SIMULATOR'
const shares = (action: OrderRequest['legs'][0]['action'], quantity = 100): OrderRequest => ({
  orderType: 'Limit',
  timeInForce: 'Day',
  price: 185.9,
  priceEffect: action.startsWith('Buy') ? 'Debit' : 'Credit',
  legs: [{ instrumentType: 'Equity', symbol: 'NVDA', quantity, action }]
})
const placed = (o: OrderRequest, lines: string[] = [], x = {}) => intentOf({ request: toApiSingle(o), summary: [...describeOrder(o), ...lines, account], ...x })
const bracketed = (b: BracketRequest, lines: string[] = []) => {
  const [l] = b.entry.legs
  const exits = [b.takeProfit && `take profit ${exactPrice(b.takeProfit)}`, b.stopLoss && `stop loss ${exactPrice(b.stopLoss)}`].filter(Boolean).join(', ')
  return intentOf({ operation: 'bracket', request: toApiBracket(b, 'x'), summary: [...describeOrder(b.entry), ...lines, `Exits (GTC): ${exits} → ${l.action === 'Buy to Open' ? 'Sell' : 'Buy'} to Close ${l.quantity}`, account] })
}

describe('a reviewed order, laid out', () => {
  it('shares with both exits', () => {
    expect(reviewWords(bracketed({ entry: shares('Buy to Open'), takeProfit: 194, stopLoss: 182, exitTif: 'GTC' }))).toEqual({
      title: 'Buy 100 NVDA',
      terms: 'Limit 185.90, good for the day',
      rows: [
        { label: 'Take profit, until cancelled', value: '194.00', tone: 'up' },
        { label: 'Stop loss, until cancelled', value: '182.00', tone: 'down' }
      ],
      notes: [],
      account: 'SIM0001 (Main), simulator'
    })
  })

  it.each([
    ['Buy to Open', 'Buy 100 NVDA'],
    ['Sell to Open', 'Sell to open 100 NVDA'],
    ['Buy to Close', 'Buy to close 100 NVDA'],
    ['Sell to Close', 'Sell to close 100 NVDA']
  ] as const)('%s says whether it opens or closes', (action, title) => {
    expect(reviewWords(placed(shares(action)))?.title).toBe(title)
  })

  it.each([
    [{ orderType: 'Market', price: undefined, priceEffect: undefined }, 'Market, good for the day'],
    [{ orderType: 'Stop', price: undefined, priceEffect: undefined, stopTrigger: 190 }, 'Stop 190.00, good for the day'],
    [{ orderType: 'Stop Limit', stopTrigger: 190.125, timeInForce: 'GTC Ext' }, 'Stop limit 185.90, starts at 190.125, until cancelled, extended hours'],
    [{ timeInForce: 'GTD', gtcDate: '2027-01-05' }, 'Limit 185.90, until Jan 5, 2027'],
    // never left out where it is not the usual one
    [{ priceEffect: 'Credit' }, 'Limit 185.90 credit, good for the day']
  ] as const)('%o', (x, terms) => {
    expect(reviewWords(placed({ ...shares('Buy to Open'), ...x } as OrderRequest))?.terms).toBe(terms)
  })

  it.each([
    ['Buy to Open', 'Buy to open'],
    ['Sell to Open', 'Sell to open'],
    ['Buy to Close', 'Buy to close'],
    ['Sell to Close', 'Sell to close']
  ] as const)('uses the stored option action %s', (action, words) => {
    const option = { ...shares(action), legs: [{ instrumentType: 'Equity Option' as const, symbol: 'NVDA  270115C00190000', quantity: 2, action }] }
    expect(reviewWords(placed(option))?.title).toBe(`${words} 2 NVDA 01/15/27 190C`)
  })

  it('keeps what else the server says of the position, with contracts by name', () => {
    expect(reviewWords(placed(shares('Buy to Open'), ['Adds 100 to long 2 NVDA']))?.notes).toEqual(['Adds 100 to long 2 NVDA'])
    const option = { ...shares('Sell to Open', 1), legs: [{ instrumentType: 'Equity Option' as const, symbol: 'NVDA  270115C00190000', quantity: 1, action: 'Sell to Open' as const }] }
    const r = reviewWords(placed(option, ['Opens short 1 NVDA  270115C00190000']))
    expect([r?.title, r?.notes]).toEqual(['Sell to open 1 NVDA 01/15/27 190C', ['Opens short 1 NVDA 01/15/27 190C']])
  })

  it('names a spread and every leg of it, and says credit or debit', () => {
    const leg = (strike: string, action: 'Buy to Open' | 'Sell to Open') => ({ instrumentType: 'Equity Option' as const, symbol: `NVDA  270115C00${strike}000`, quantity: 2, action })
    const r = reviewWords(placed({ ...shares('Buy to Open'), price: 1.25, priceEffect: 'Debit', legs: [leg('190', 'Buy to Open'), leg('200', 'Sell to Open')] }))
    expect(r).toMatchObject({ title: 'Buy to open 2 NVDA call spread', terms: 'Limit 1.25 debit, good for the day' })
    expect(r?.rows).toEqual([
      { label: 'Buy to open 2', value: 'NVDA 01/15/27 190C' },
      { label: 'Sell to open 2', value: 'NVDA 01/15/27 200C' }
    ])
  })

  it('legs that make no named spread are only counted in the title', () => {
    const leg = (strike: string, quantity: number) => ({ instrumentType: 'Equity Option' as const, symbol: `NVDA  270115C00${strike}000`, quantity, action: 'Buy to Open' as const })
    expect(reviewWords(placed({ ...shares('Buy to Open'), legs: [leg('190', 1), leg('200', 3)] }))?.title).toBe('NVDA, 2 legs')
  })

  it('of two roots it goes by what both are on, and each leg names its own root and day', () => {
    const leg = (symbol: string, action: 'Sell to Open' | 'Buy to Open') => ({ instrumentType: 'Equity Option' as const, symbol, quantity: 1, action })
    const w = reviewWords(placed({ ...shares('Buy to Open'), legs: [leg('SPXW  270108C06850000', 'Sell to Open'), leg('SPX   270115C06850000', 'Buy to Open')] }))
    expect(w?.title).toBe('SPX, 2 legs')
    expect(w?.rows.map((r) => r.value)).toEqual(['SPXW 01/08/27 6850C', 'SPX 01/15/27 6850C'])
  })
})

describe('the server’s own lines are shown instead', () => {
  const both = { entry: shares('Buy to Open'), takeProfit: 194, stopLoss: 182, exitTif: 'GTC' as const }
  it.each([
    ['another price in them', placed(shares('Buy to Open'), [], { summary: ['Buy to Open 100 NVDA (Equity)', 'Limit $185.95 debit, Day', account] })],
    ['another size', placed(shares('Buy to Open'), [], { summary: ['Buy to Open 10 NVDA (Equity)', 'Limit $185.90 debit, Day', account] })],
    ['no line for the exits', { ...bracketed(both), summary: [...describeOrder(both.entry), account] }],
    ['another account', placed(shares('Buy to Open'), [], { accountNumber: 'SIM0002' })],
    ['a change of an order', placed(shares('Buy to Open'), [], { operation: 'replace' })],
    ['a cancel', placed(shares('Buy to Open'), [], { operation: 'cancel' })],
    ['no request', { ...placed(shares('Buy to Open')), request: undefined }]
  ])('%s', (_, i) => {
    expect(reviewWords(i)).toBeUndefined()
  })

  it('an exit that does not close what the entry opens', () => {
    const i = bracketed(both)
    const orders = (i.request!.orders as { legs: { quantity: string }[] }[]).map((o, n) => (n ? o : { ...o, legs: [{ ...o.legs[0], quantity: '50' }] }))
    expect(reviewWords({ ...i, request: { ...i.request, orders } })).toBeUndefined()
  })
})

describe('a reviewed change, laid out', () => {
  const change = (was: OrderRequest, x: Partial<OrderRequest>, lines: string[] = []) => {
    const next = { ...was, ...x }
    const { legs: _, ...body } = toApiSingle(next) as Record<string, unknown>
    return intentOf({ operation: 'replace', targetOrderId: '31', request: body, summary: [`Change order #31 (Live, ${orderTerms(was)}) to:`, ...describeOrder(next), ...lines, account] })
  }

  it('says what the server has it at, and what it becomes', () => {
    expect(changeWords(change(shares('Buy to Open'), { price: 1185.2 }, ['Adds 100 to long 2 NVDA']))).toEqual({
      title: 'Buy 100 NVDA',
      now: 'Limit 185.90, good for the day',
      becomes: 'Limit 1185.20, good for the day',
      notes: ['Adds 100 to long 2 NVDA'],
      account: 'SIM0001 (Main), simulator'
    })
  })

  it.each([
    [{ orderType: 'Stop', price: undefined, priceEffect: undefined, stopTrigger: 1190, timeInForce: 'GTC' }, { stopTrigger: 1189.5 }, 'Stop 1190.00, until cancelled', 'Stop 1189.50, until cancelled'],
    [{ orderType: 'Stop Limit', stopTrigger: 95, price: 94.75, timeInForce: 'GTC Ext' }, { price: 94.5 }, 'Stop limit 94.75, starts at 95.00, until cancelled, extended hours', 'Stop limit 94.50, starts at 95.00, until cancelled, extended hours'],
    [{ timeInForce: 'GTD', gtcDate: '2027-01-05' }, { price: 180 }, 'Limit 185.90, until Jan 5, 2027', 'Limit 180.00, until Jan 5, 2027']
  ] as [Partial<OrderRequest>, Partial<OrderRequest>, string, string][])('%o', (x, to, now, becomes) => {
    expect(changeWords(change({ ...shares('Sell to Close'), ...x }, to))).toMatchObject({ title: 'Sell to close 100 NVDA', now, becomes })
  })

  it('shows the lines of the server as they are, once one is not what was expected', () => {
    const ok = change(shares('Buy to Open'), { price: 185.2 })
    const [head, leg, terms, last] = ok.summary
    for (const summary of [
      [head.replace('#31', '#32'), leg, terms, last],
      [head.replace('Limit $185.90', 'Limit about 185.90'), leg, terms, last],
      [head.replace('Limit $185.90', 'Trailing Stop'), leg, terms, last],
      [head, leg, terms.replace('185.20', '185.30'), last],
      [head, terms, last],
      [head, leg, terms, last.replace('SIM0001', 'SIM0002')],
      [leg, terms, last]
    ])
      expect(changeWords({ ...ok, summary })).toBeUndefined()
    expect(changeWords({ ...ok, operation: 'place' })).toBeUndefined()
  })

  it.each(['place', 'replace'] as const)('two accounts that end the same are told apart by their whole number: %s', (operation) => {
    const own = (n: string) => {
      const i = operation === 'place' ? placed(shares('Buy to Open')) : change({ ...shares('Buy to Open'), price: 185.9 }, { price: 186 })
      return { ...i, accountNumber: n, summary: [...i.summary.slice(0, -1), `Account ${n} · SIMULATOR`] }
    }
    const words = (n: string) => (operation === 'place' ? reviewWords(own(n)) : changeWords(own(n)))?.account
    expect(words('SIM10001')).toBe('SIM10001, simulator')
    expect(words('SIM20001')).toBe('SIM20001, simulator')
  })

  it('a change of a spread shows every line of the server, each leg with its strike and day', () => {
    const leg = (strike: string, action: 'Buy to Open' | 'Sell to Open') => ({ instrumentType: 'Equity Option' as const, symbol: `NVDA  270115C00${strike}000`, quantity: 2, action })
    const spread = { ...shares('Buy to Open'), price: 1.2, priceEffect: 'Debit' as const, legs: [leg('190', 'Buy to Open'), leg('200', 'Sell to Open')] }
    // the server has no line of its own for a leg that opens (engine.ts): only these say which it is
    const i = change(spread, { price: 1.25 })
    expect(i.summary.filter((l) => /270115C00(190|200)000/.test(l))).toHaveLength(2)
    expect(changeWords(i)).toBeUndefined()
  })

  it('names the order the same before it is reviewed, by what is left of it', () => {
    const o = { ...shares('Buy to Open'), id: '31', status: 'Live', legs: [{ ...shares('Buy to Open').legs[0], remainingQuantity: 40 }] } as unknown as Order
    expect(orderHead(o)).toEqual({ title: 'Buy 40 NVDA', terms: 'Limit 185.90, good for the day' })
  })
})
