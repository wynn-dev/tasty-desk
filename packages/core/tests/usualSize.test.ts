import { describe, expect, it } from 'vitest'
import type { InstrumentType, LegAction, LegEffect, OrderIntent } from '../src/types'
import { readSizes, sentSize, startSize } from '../src/usualSize'

const SYMBOLS: Partial<Record<InstrumentType, string>> = { Future: '/MESZ6', 'Future Option': './ESZ6 E1AZ6 261204P6800' }
const symbolOf = (type: InstrumentType) => SYMBOLS[type] ?? 'X'
type Leg = [InstrumentType, number, LegAction?, LegEffect['effect']?, string?]
const intent = (legs: Leg[], extra: Partial<OrderIntent> = {}) => {
  const order = { 'order-type': 'Limit', 'time-in-force': 'Day', price: '1', legs: legs.map(([type, quantity, action = 'Buy to Open', , symbol = symbolOf(type)]) => ({ 'instrument-type': type, symbol, quantity, action })) }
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
    expect(sentSize(intent([['Future Option', 4]]))).toEqual({ './ES': 4 })
    expect(sentSize(intent([['Future', 2, 'Sell']]))).toEqual({ '/MES': 2 })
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
    expect(sentSize(intent([['Future', 1, 'Buy', 'opens', '/ESZ6'], ['Future', 1, 'Sell', 'opens', '/MESZ6']]))).toBeUndefined()
  })
})

describe('startSize', () => {
  const usual = { stock: 100, option: 5 }
  const leg = (instrumentType: InstrumentType, held = 0, ratio = 1, symbol = symbolOf(instrumentType)) => ({ symbol, instrumentType, held, ratio })
  it('starts at the last size of the kind, else at one', () => {
    expect(startSize([leg('Equity')], usual)).toEqual({ size: 100, from: 'last' })
    expect(startSize([leg('Future')], usual)).toEqual({ size: 1 })
    expect(startSize([leg('Equity'), leg('Equity Option')], usual)).toEqual({ size: 1 })
    expect(startSize([leg('Cryptocurrency')], usual)).toEqual({ size: 1 })
  })
  it('knows every futures product, and the options on it, by itself', () => {
    const sizes = { ...usual, ...sentSize(intent([['Future', 10, 'Buy']])), ...sentSize(intent([['Future Option', 4]])) }
    const at = (type: InstrumentType, symbol: string) => startSize([leg(type, 0, 1, symbol)], sizes)
    expect(at('Future', '/MESH7')).toEqual({ size: 10, from: 'last' }) // the next month too
    for (const other of ['/ESZ6', '/MNQZ6', '/CLF7', '/M6EZ6']) expect(at('Future', other), other).toEqual({ size: 1 })
    expect(at('Future Option', './ESH7 EW3H7 270319C6900')).toEqual({ size: 4, from: 'last' })
    for (const other of ['./MESZ6 EXZ6 261204P6800', './CLF7 LOF7 261216C70']) expect(at('Future Option', other), other).toEqual({ size: 1 })
    // no contract that can be told: no guess
    expect(at('Future', 'MES')).toEqual({ size: 1 })
  })
  it('never closes more than is held', () => {
    expect(startSize([leg('Equity', 30)], usual)).toEqual({ size: 30, from: 'held' })
    expect(startSize([leg('Equity', 0.5)], usual)).toEqual({ size: 0.5, from: 'held' })
    expect(startSize([leg('Equity', 300)], usual)).toEqual({ size: 100, from: 'last' })
    // two contracts of the second leg a spread: seven held are three spreads
    expect(startSize([leg('Equity Option'), leg('Equity Option', 7, 2)], usual)).toEqual({ size: 3 })
  })
  it('says that it is what is held only when all of it, and no more, is closed', () => {
    const spread = (...legs: [number, number][]) => startSize(legs.map(([held, ratio]) => leg('Equity Option', held, ratio)), usual)
    expect(spread([0, 1], [6, 2])).toEqual({ size: 3, from: 'held' })
    expect(spread([4, 1], [4, 1])).toEqual({ size: 4, from: 'held' })
    // one spread sells two, and one is held
    expect(spread([0, 1], [1, 2])).toEqual({ size: 1 })
    expect(spread([0, 1], [7, 2])).toEqual({ size: 3 })
    expect(spread([4, 1], [3, 1])).toEqual({ size: 3 })
  })
})

it('readSizes takes only what can be a size', () => {
  expect(readSizes({ stock: 2.5, option: 3, '/MES': 10, './ES': 2, '/6E': 1, future: 5, other: 9 })).toEqual({ stock: 2.5, option: 3, '/MES': 10, './ES': 2, '/6E': 1 })
  expect(readSizes({ stock: -1, option: 1.5, '/ES': '2', './ES': 0.5 })).toEqual({})
  for (const v of [undefined, null, 5, 'x', { stock: NaN }, { stock: Infinity }]) expect(readSizes(v)).toEqual({})
})
