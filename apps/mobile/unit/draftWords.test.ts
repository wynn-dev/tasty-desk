import type { Instrument } from '@tasty-desk/core/types'
import { expect, it, vi } from 'vitest'
import { afterOrder, draftTitle, holdingWords, isClosing, legName, legNames, rewardFor1, unitName } from '../lib/draftWords'
import { draftOf, type TicketDraft } from '../lib/ticket'

vi.mock('one', () => ({ One: { AppState: { current: () => 'active' } } }))
vi.mock('one/values', () => ({ Values: { create: () => ({}), value: () => ({}) } }))
vi.mock('../lib/persist', () => ({ readJson: () => undefined, writeJson() {}, stored: (k: string) => k }))
vi.mock('../lib/quotes', () => ({ getQuote: () => undefined, isFresh: () => false }))
vi.mock('../lib/device', () => ({}))
vi.mock('../lib/conn', () => ({ conn: { get: () => ({}), subscribe: () => () => {} }, onServer() {} }))

const NVDA: Instrument = { symbol: 'NVDA', instrumentType: 'Equity', streamerSymbol: 'NVDA' }
const ES: Instrument = { symbol: '/ESH7', instrumentType: 'Future', streamerSymbol: '/ESH27', multiplier: 50 }
const opt = (rest: string): Instrument => ({ symbol: `NVDA  ${rest}`, instrumentType: 'Equity Option', streamerSymbol: rest, multiplier: 100 })
const [C190, C195, P180] = [opt('261231C00190000'), opt('261231C00195000'), opt('270115P00180000')]
const now = new Date(2026, 11, 27)
const of = (...legs: [Instrument, 'buy' | 'sell'][]) => draftOf(legs.map(([instrument, side]) => ({ instrument, side, ratio: 1 })))

it('names an order by what it is, with its dates beside it', () => {
  expect(draftTitle(of(), now)).toEqual({ title: '', when: '' })
  expect(draftTitle(of([NVDA, 'buy']), now)).toEqual({ title: 'NVDA', when: '' })
  expect(draftTitle(of([C190, 'buy']), now)).toEqual({ title: 'NVDA 190 call', when: 'Dec 31' })
  const ESW: Instrument = { symbol: './ESH7 ESW 270108P6325', instrumentType: 'Future Option', streamerSymbol: './ESH27', multiplier: 50 }
  expect(draftTitle(of([ESW, 'buy']), now)).toEqual({ title: 'ESH7 01/08/27 6325P (ESW)', when: '' })
  expect(draftTitle(of([C190, 'sell'], [C195, 'buy']), now)).toEqual({ title: 'NVDA call spread', when: 'Dec 31' })
  expect(draftTitle(of([C190, 'sell'], [P180, 'buy'], [C195, 'buy']), now)).toEqual({ title: 'NVDA 3 legs', when: 'Dec 31, Jan 15, 2027' })
  expect([C190, P180, ES].map((instrument) => legName({ instrument, side: 'buy', ratio: 1 }))).toEqual(['190 call', '180 put', '/ESH7'])
  expect([unitName(of([NVDA, 'buy']), 1), unitName(of([ES, 'buy']), 2), unitName(of([C190, 'buy'], [C195, 'sell']), 3)]).toEqual(['share', 'contracts', 'spreads'])
})

it('tells the legs of several days or roots apart, and says once what they share', () => {
  const spx = (rest: string): Instrument => ({ symbol: rest, instrumentType: 'Equity Option', streamerSymbol: rest, multiplier: 100 })
  const names = (...all: Instrument[]) => legNames(of(...all.map((x) => [x, 'sell'] as [Instrument, 'sell'])).legs, now)
  expect(names(C190, C195)).toEqual(['190 call', '195 call'])
  expect(names(C190, P180)).toEqual(['190 call, Dec 31', '180 put, Jan 15, 2027'])
  const [week, month] = [spx('SPXW  270108C06850000'), spx('SPX   270115C06850000')]
  expect(names(week, month)).toEqual(['SPXW 6850 call, Jan 8, 2027', 'SPX 6850 call, Jan 15, 2027'])
  // one day, two roots: one settles in the morning, the other after the close
  expect(names(spx('SPXW  270115C06850000'), month)).toEqual(['SPXW 6850 call', 'SPX 6850 call'])
  expect(names(NVDA, C190)).toEqual(['NVDA', '190 call'])
  expect(draftTitle(of([week, 'sell'], [month, 'buy']), now).title).toBe('SPX 2 legs')
})

it('knows an order that only closes', () => {
  const [sell, buy] = [of([NVDA, 'sell']), of([NVDA, 'buy'])]
  expect([isClosing(sell, () => 100), isClosing(sell, () => 0), isClosing(buy, () => 100), isClosing(buy, () => -5)]).toEqual([true, false, false, true])
  expect([isClosing(of([ES, 'sell']), () => 2), isClosing(of([ES, 'sell']), () => 0)]).toEqual([true, false])
  expect(isClosing(of([C190, 'sell'], [C195, 'buy']), () => 1)).toBe(false)
})

it('sets the gain against the loss, only when both are real', () => {
  const d: TicketDraft = { ...of([NVDA, 'buy']), quantity: 100, limit: 185.9 }
  const at = (takeProfit?: number, stopLoss?: number) => rewardFor1({ ...d, bracket: { takeProfit, stopLoss } })
  expect(at(194.1, 182)).toBe('2.1')
  expect([at(194.1), at(180, 182), at(194.1, 190), rewardFor1({ ...d, limit: undefined, bracket: { takeProfit: 194, stopLoss: 182 } })]).toEqual([undefined, undefined, undefined, undefined])
})

it('says the position there will be', () => {
  const held = { quantity: 100, at: 184.1 }
  expect(holdingWords(afterOrder(held, 'buy', 100, 185.9))).toBe('200 at 185.00')
  expect(holdingWords(afterOrder(held, 'sell', 40, 190))).toBe('60 at 184.10')
  expect(holdingWords(afterOrder(held, 'sell', 100, 190))).toBe('None')
  expect(holdingWords(afterOrder(held, 'sell', 150, 190))).toBe('−50 at 190.00')
  expect(holdingWords(afterOrder({ quantity: -50, at: 190 }, 'sell', 50, 192))).toBe('−100 at 191.00')
  expect(holdingWords(afterOrder(held, 'buy', 100, undefined))).toBe('200')
  expect(holdingWords(afterOrder({ quantity: 0 }, 'buy', 1, 10))).toBe('1 at 10.00')
})
