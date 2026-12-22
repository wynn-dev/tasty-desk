import { describe, expect, it } from 'vitest'
import { ticketLegs } from '../src/renderer/src/stagedLegs'
import type { Instrument } from '../src/shared/types'

const inst = (symbol: string) => ({ symbol, streamerSymbol: symbol, instrumentType: 'Equity Option' }) as Instrument
const legs = (...ls: ['buy' | 'sell', number][]) => ls.map(([side, ratio], i) => ({ instrument: inst(`L${i}`), side, ratio }))
const shape = (r: ReturnType<typeof ticketLegs>) => [r.qty, ...r.legs.map((l) => `${l.side} ${l.ratio}`)]

describe('staged legs in the ticket', () => {
  it('keeps the ratios of a butterfly', () => {
    expect(shape(ticketLegs(legs(['buy', 1], ['sell', 2], ['buy', 1])))).toEqual([1, 'buy 1', 'sell 2', 'buy 1'])
  })
  it('turns full quantities into units', () => {
    expect(shape(ticketLegs(legs(['buy', 10], ['sell', 20], ['buy', 10])))).toEqual([10, 'buy 1', 'sell 2', 'buy 1'])
    expect(shape(ticketLegs(legs(['sell', 3], ['buy', 3])))).toEqual([3, 'sell 1', 'buy 1'])
  })
  it('a single leg is all quantity, fractions included', () => {
    expect(shape(ticketLegs(legs(['sell', 0.0375])))).toEqual([0.0375, 'sell 1'])
    expect(shape(ticketLegs(legs(['sell', 7])))).toEqual([7, 'sell 1'])
  })
})
