import { describe, expect, it } from 'vitest'
import type { InstrumentType, LegAction, LegEffect, OrderIntent } from '../src/types'
import { readSizes, sentSize, startSize } from '../src/usualSize'

type Leg = [InstrumentType, number, LegAction?, LegEffect['effect']?]
const intent = (legs: Leg[], extra: Partial<OrderIntent> = {}) => {
  const order = { 'order-type': 'Limit', 'time-in-force': 'Day', price: '1', legs: legs.map(([type, quantity, action = 'Buy to Open'], i) => ({ 'instrument-type': type, symbol: `X${i}`, quantity, action })) }
  return {
    operation: 'place',
    outcome: 'accepted',
    request: extra.operation === 'bracket' ? { 'trigger-order': order, orders: [] } : order,
    effects: legs.map(([, , , effect = 'opens']) => ({ effect })),
    ...extra
  } as unknown as OrderIntent
}

describe('sentSize', () => {
  it('is the size of an accepted order that opened, by kind', () => {
    expect(sentSize(intent([['Equity', 100]]))).toEqual({ stock: 100 })
    expect(sentSize(intent([['Equity', 100, 'Buy to Open', 'adds']]))).toEqual({ stock: 100 })
    expect(sentSize(intent([['Equity Option', 3, 'Sell to Open']]))).toEqual({ option: 3 })
    expect(sentSize(intent([['Future Option', 4]]))).toEqual({ option: 4 })
    expect(sentSize(intent([['Future', 2, 'Sell']]))).toEqual({ future: 2 })
    expect(sentSize(intent([['Equity', 50]], { operation: 'bracket' }))).toEqual({ stock: 50 })
    // spreads, not contracts
    expect(sentSize(intent([['Equity Option', 10], ['Equity Option', 20, 'Sell to Open'], ['Equity Option', 10]]))).toEqual({ option: 10 })
  })

  it('is nothing for an order that did not go out for sure', () => {
    for (const outcome of ['reviewed', 'pending', 'rejected', 'refused', 'expired', 'denied', 'unknown', 'settled'] as const) expect(sentSize(intent([['Equity', 100]], { outcome })), outcome).toBeUndefined()
    expect(sentSize(intent([['Equity', 100]], { broker: { status: 'Rejected', orders: [] } }))).toBeUndefined()
  })

  it('is nothing for a close, a reversal, a roll, a change, a mix or a coin', () => {
    expect(sentSize(intent([['Equity', 100, 'Sell to Close', 'closes']]))).toBeUndefined()
    expect(sentSize(intent([['Future', 2, 'Sell', 'reduces']]))).toBeUndefined()
    expect(sentSize(intent([['Future', 2, 'Sell', 'reverses']]))).toBeUndefined()
    expect(sentSize(intent([['Equity Option', 5, 'Sell to Close', 'closes'], ['Equity Option', 5]]))).toBeUndefined()
    expect(sentSize(intent([['Equity', 100]], { operation: 'replace' }))).toBeUndefined()
    expect(sentSize(intent([['Equity', 100]], { effects: undefined }))).toBeUndefined()
    expect(sentSize(intent([['Equity', 100], ['Equity Option', 1, 'Sell to Open']]))).toBeUndefined()
    expect(sentSize(intent([['Cryptocurrency', 0.5]]))).toBeUndefined()
  })
})

describe('startSize', () => {
  const usual = { stock: 100, option: 5 }
  const leg = (instrumentType: InstrumentType, held = 0, ratio = 1) => ({ instrumentType, held, ratio })
  it('starts at the last size of the kind, else at one', () => {
    expect(startSize([leg('Equity')], usual)).toEqual({ size: 100, from: 'last' })
    expect(startSize([leg('Future Option')], usual)).toEqual({ size: 5, from: 'last' })
    expect(startSize([leg('Future')], usual)).toEqual({ size: 1 })
    expect(startSize([leg('Equity'), leg('Equity Option')], usual)).toEqual({ size: 1 })
    expect(startSize([leg('Cryptocurrency')], usual)).toEqual({ size: 1 })
  })
  it('never closes more than is held', () => {
    expect(startSize([leg('Equity', 30)], usual)).toEqual({ size: 30, from: 'held' })
    expect(startSize([leg('Equity', 0.5)], usual)).toEqual({ size: 0.5, from: 'held' })
    expect(startSize([leg('Equity', 300)], usual)).toEqual({ size: 100, from: 'last' })
    // two contracts of the second leg a spread: seven held are three spreads
    expect(startSize([leg('Equity Option'), leg('Equity Option', 7, 2)], usual)).toEqual({ size: 3, from: 'held' })
  })
})

it('readSizes takes only what can be a size', () => {
  expect(readSizes({ stock: 2.5, option: 3, future: 1, other: 9 })).toEqual({ stock: 2.5, option: 3, future: 1 })
  expect(readSizes({ stock: -1, option: 1.5, future: '2' })).toEqual({})
  for (const v of [undefined, null, 5, 'x', { stock: NaN }, { stock: Infinity }]) expect(readSizes(v)).toEqual({})
})
