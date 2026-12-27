import type { Order } from '@tasty-desk/core/types'
import { expect, it } from 'vitest'
import { approvalQuote, distance } from '../app/approvalQuote'
import { intentOf } from './intents'

const effectivePrice = { price: 100, effect: 'Debit', basis: 'limit' } as const
const request = { legs: [{ symbol: 'AAPL' }] }

it('charts the stored entry of a bracket and compares the current price to its limit', () => {
  const intent = intentOf({ operation: 'bracket', request: { 'trigger-order': request, orders: [] }, effectivePrice })
  expect(approvalQuote(intent, [])).toEqual({ symbol: 'AAPL', level: 100 })
  expect(distance(102, 100)).toBe('+2.00%')
  expect(distance(undefined, 100)).toBeUndefined()
  expect(distance(102, 0)).toBeUndefined()
})

it('a spread gets its common underlying and no misleading distance from its net price', () => {
  const legs = [{ symbol: 'SPY   261229C00690000' }, { symbol: 'SPY   261229C00695000' }]
  expect(approvalQuote(intentOf({ request: { legs }, effectivePrice }), [])).toEqual({ symbol: 'SPY', underlying: true })
  expect(approvalQuote(intentOf({ request: { legs: [...legs, { symbol: 'AAPL' }] } }), [])).toBeUndefined()
})

it('changes and cancels match an order only in the account that is being reviewed', () => {
  const change = intentOf({ operation: 'replace', targetOrderId: '51', effectivePrice })
  const other = { id: '51', accountNumber: 'OTHER', ...request } as Order
  expect(approvalQuote(change, [other])).toBeUndefined()
  expect(approvalQuote(change, [other, { ...other, accountNumber: change.accountNumber }])).toEqual({ symbol: 'AAPL', level: 100 })
  expect(approvalQuote(intentOf({ operation: 'cancel', targetOrderId: '51' }), [other])).toBeUndefined()
})

it('an incomplete bracket cannot prevent the server review from being shown', () => {
  expect(approvalQuote(intentOf({ operation: 'bracket', request: { orders: [] } }), [])).toBeUndefined()
})
