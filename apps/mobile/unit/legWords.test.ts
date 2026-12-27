import { TastyApi } from '@tasty-desk/core'
import type { Instrument } from '@tasty-desk/core/types'
import { describe, expect, it, vi } from 'vitest'
import { FUTURE_PRODUCTS } from '../../server/src/sim/market'
import { MockTransport } from '../../server/src/sim/transport'
import { ems } from '../lib/gridFit'
import { dateWords, legWords, lineSize, priceWords } from '../lib/legWords'
import type { TicketLeg } from '../lib/ticket'

vi.mock('../lib/conn', () => ({ call: async () => undefined, conn: { get: () => ({}), subscribe: () => () => {} }, onServer: () => {} }))
vi.mock('../lib/persist', () => ({ readJson: () => undefined, writeJson: () => {}, stored: (k: string) => k }))
vi.mock('../lib/quotes', () => ({ getQuote: () => undefined, isFresh: () => false }))

const TODAY = '2026-12-22'
const option = (symbol: string): Instrument => ({ symbol, streamerSymbol: symbol, instrumentType: 'Equity Option', multiplier: 100 })
const future = (symbol: string): Instrument => ({ symbol, streamerSymbol: symbol, instrumentType: 'Future Option', multiplier: 50 })
const leg = (i: Instrument | string, side: 'buy' | 'sell', ratio = 1): TicketLeg => ({ instrument: typeof i === 'string' ? option(i) : i, side, ratio })
const words = (legs: TicketLeg[], followed = 'NVDA', quantity = 1) => legWords({ legs, quantity }, followed, TODAY)
const spread = [leg('NVDA  261231C00190000', 'sell'), leg('NVDA  261231C00195000', 'buy')]

describe('the picked legs in the bar', () => {
  // the bar still stands for a moment after an order is cleared or sent
  it('an order with no legs says nothing, and does not fail', () => {
    expect(words([])).toEqual({ legs: '', short: '', date: undefined })
  })

  it('say what they share once', () => {
    expect(words(spread)).toEqual({ legs: 'Sell 190, buy 195 call', short: '2 legs, 190 to 195', date: 'Dec 31' })
    expect(words([leg('NVDA  261231C00190000', 'buy')])).toEqual({ legs: 'Buy 190 call', short: 'Buy 190 call', date: 'Dec 31' })
    const strangle = [leg('NVDA  261231C00190000', 'sell'), leg('NVDA  261231P00180000', 'sell')]
    expect(words(strangle).legs).toBe('Sell 190 call, sell 180 put')
  })

  it('name the date of each where they differ', () => {
    const w = words([leg('NVDA  261231C00190000', 'sell'), leg('NVDA  270219C00190000', 'buy')])
    expect(w).toMatchObject({ legs: 'Sell 190 Dec 31, buy 190 Feb 19 call', date: undefined })
  })

  it('name their underlying when another one is followed', () => {
    expect(words(spread, 'SPY').legs).toBe('NVDA sell 190, buy 195 call')
    expect(words(spread, 'SPY').short).toBe('NVDA 2 legs, 190 to 195')
    // two roots of one underlying: each leg says its own, and the count what they share
    const roots = [leg('SPXW  261231C06850000', 'sell'), leg('SPX   270115C06900000', 'buy')]
    expect(words(roots, 'SPY')).toMatchObject({ legs: 'Sell SPXW 6850 Dec 31, buy SPX 6900 Jan 15 call', short: 'SPX 2 legs, 6850 to 6900' })
    expect(words(roots, 'SPX').short).toBe('2 legs, 6850 to 6900')
  })

  it('say the year only once the month alone could mean two', () => {
    expect(dateWords('2027-01-15', TODAY)).toBe('Jan 15')
    expect(dateWords('2027-12-17', TODAY)).toBe('Dec 17, 2027')
  })
})

describe('what stands under them', () => {
  const credit = { price: 1.58, effect: 'Credit' as const }

  it('is the price, whether it is paid or received, and the date', () => {
    expect(priceWords({ legs: spread, quantity: 1 }, credit, 'Dec 31')).toBe('Credit 1.58, Dec 31')
    expect(priceWords({ legs: spread, quantity: 1 }, undefined, 'Dec 31')).toBe('No quote, Dec 31')
  })

  it('says the size that goes out: the total of one leg, how many spreads of several', () => {
    expect(words([leg('NVDA  261231C00190000', 'buy')], 'NVDA', 12).legs).toBe('Buy 12 × 190 call')
    expect(words([leg('NVDA  261231C00190000', 'buy', 2)], 'NVDA', 3).legs).toBe('Buy 6 × 190 call')
    // a spread's legs show their ratio, and the line under them how many go out
    expect(words([leg('NVDA  261231C00190000', 'buy'), leg('NVDA  261231C00195000', 'sell', 2)], 'NVDA', 12).legs).toBe('Buy 190, sell 2 × 195 call')
    expect(priceWords({ legs: spread, quantity: 12 }, credit, 'Dec 31')).toBe('Credit 1.58, 12 spreads, Dec 31')
  })

  it('stands whole in the narrowest bar beside Trade and Undo, at 11 points or more', () => {
    const line = priceWords({ legs: spread, quantity: 12 }, credit, 'Dec 31')
    // the bar of the closed Duo beside its buttons, and of a small iPhone
    for (const room of [186, 240, 300])
      for (const text of [0.9, 1, 1.3]) {
        const size = lineSize(line, 13.5 * text, room)
        expect(size).toBeGreaterThanOrEqual(11)
        expect(size).toBeLessThanOrEqual(13.5 * text)
        expect(ems(line) * size).toBeLessThanOrEqual(room + 0.01)
      }
  })
})

it("no two contracts of the simulator's chains read alike, alone or beside another leg", async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-12-22T14:00:00Z') })
  const api = new TastyApi(new MockTransport())
  const chains = await Promise.all([...['SPX', 'SPY', 'QQQ', 'IWM', 'NVDA', 'AAPL', 'TSLA'].map((s) => api.equityChain(s)), ...FUTURE_PRODUCTS.map((p) => api.futuresChain(p.code))]).finally(() => vi.useRealTimers())
  const contracts = [...new Set(chains.flatMap((c) => c.expirations.flatMap((e) => e.strikes.flatMap((k) => [k.call, k.put]))))].map((s) => (s.startsWith('.') ? future(s) : option(s)))
  const text = (...l: Instrument[]) => {
    const w = words(l.map((i) => leg(i, 'buy')), '')
    return `${w.legs} ${w.date}`
  }
  expect(contracts.length).toBeGreaterThan(1000)
  expect(new Set(contracts.map((c) => text(c))).size).toBe(contracts.length)
  const spx = contracts.filter((c) => c.symbol.startsWith('SPX'))
  expect(spx.some((c) => c.symbol.startsWith('SPXW'))).toBe(true)
  expect(new Set(spx.map((c) => text(spx[0], c))).size).toBe(spx.length)
})
