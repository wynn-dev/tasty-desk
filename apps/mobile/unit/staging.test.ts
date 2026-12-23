import type { Instrument } from '@tasty-desk/core/types'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { aside, legName, legsName, setAside, stageOn, stageStrategy, tapStrike, underlyingsOf, undoNewOrder, waiting } from '../lib/staging'
import { ticket } from '../lib/state'
import { draftOf } from '../lib/ticket'

vi.mock('../lib/conn', () => ({ call: async () => undefined, conn: { get: () => ({}), subscribe: () => () => {} }, onServer: () => {}, getClient: () => undefined, signingClient: () => undefined }))
vi.mock('../lib/persist', () => ({ readJson: () => undefined, writeJson: () => {}, stored: (k: string) => k }))
vi.mock('../lib/quotes', () => ({ getQuote: () => undefined, isFresh: () => false }))
vi.mock('../lib/device', () => ({ confirmTrade: async () => {} }))

const option = (symbol: string): Instrument => ({ symbol, streamerSymbol: `.${symbol.replace(/\s/g, '')}`, instrumentType: 'Equity Option', multiplier: 100 })
const spy660 = option('SPY   261229C00660000')
const spy665 = option('SPY   261229C00665000')
const meta = option('META  270108C00700000')
const symbols = () => ticket.get().legs.map((l) => l.instrument.symbol)

beforeEach(() => {
  ticket.set(draftOf([]))
  aside.set(null)
})

describe('a staged order has one underlying', () => {
  it('a strike of another one starts a new order, also while adding legs', () => {
    const d = stageOn(stageOn(draftOf([]), spy660, 'buy', false), spy665, 'sell', true)
    expect(d.legs).toHaveLength(2)
    const other = stageOn(d, meta, 'buy', true)
    expect(other.legs.map((l) => l.instrument.symbol)).toEqual([meta.symbol])
    expect(underlyingsOf(other.legs)).toEqual(['META'])
  })

  it('the order it took the place of comes back whole, also after more legs', () => {
    tapStrike(spy660, 'buy', false)
    tapStrike(spy665, 'sell', true)
    const before = ticket.get()
    expect(waiting(aside.get(), before)).toBeUndefined()
    tapStrike(meta, 'buy', true)
    expect(symbols()).toEqual([meta.symbol])
    expect(waiting(aside.get(), ticket.get())).toBe(before)
    tapStrike(option('META  270108C00710000'), 'sell', true)
    expect(symbols()).toHaveLength(2)
    undoNewOrder()
    expect(symbols()).toEqual([spy660.symbol, spy665.symbol])
    expect(aside.get()).toBeNull()
  })

  it('a strategy of another underlying is a new order too', () => {
    tapStrike(spy660, 'buy', false)
    stageStrategy([{ instrument: meta, side: 'buy', ratio: 1 }])
    expect(symbols()).toEqual([meta.symbol])
    undoNewOrder()
    expect(symbols()).toEqual([spy660.symbol])
  })

  it('nothing waits once the order was cleared, sent, or changed elsewhere', () => {
    const spy = stageOn(draftOf([]), spy660, 'buy', false)
    const other = stageOn(spy, meta, 'buy', false)
    const a = setAside(null, spy, other)
    expect(waiting(a, other)).toBe(spy)
    expect(setAside(a, other, draftOf([]))).toBeNull()
    expect(waiting(a, draftOf([{ instrument: meta, side: 'buy', ratio: 1 }]))).toBeUndefined()
    // a leg swapped for one of the same underlying keeps nothing
    expect(setAside(null, spy, stageOn(spy, spy665, 'buy', false))).toBeNull()
  })
})

describe('the staged bar names its own legs', () => {
  it('by underlying and dates, whatever symbol is followed', () => {
    const legs = (...l: Instrument[]) => l.map((instrument) => ({ instrument, side: 'buy' as const, ratio: 1 }))
    expect(legsName(legs(meta), '2026-12-22')).toBe('META 01/08 ’27')
    expect(legsName(legs(spy660, spy665), '2026-12-22')).toBe('SPY 12/29')
    expect(legsName(legs(spy660, option('SPY   270219C00660000')), '2026-12-22')).toBe('SPY 12/29, 02/19 ’27')
    expect(legName({ instrument: spy660, side: 'sell', ratio: 2 })).toBe('−2 C660')
    const es: Instrument = { symbol: './ESH7 ESW 270108P6325', streamerSymbol: './ESW2F27P6325:XCME', instrumentType: 'Future Option', multiplier: 50 }
    expect(legsName(legs(es), '2026-12-22')).toBe('/ESH7 01/08 ’27')
    expect(legName({ instrument: es, side: 'buy', ratio: 1 })).toBe('+1 P6325')
  })
})
