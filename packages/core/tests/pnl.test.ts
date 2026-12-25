import { describe, expect, it } from 'vitest'
import { mapPosition } from '../src/api/tasty'
import { closedToday, positionPnl, realizedToday } from '../src/pnl'
import type { Position } from '../src/types'

const held = (over: Partial<Position> = {}) => ({ quantity: 2, multiplier: 100, averageOpenPrice: 3, closePrice: 4, realizedDayGain: 7, createdAt: '2020-01-02', ...over }) as Position

describe('the profit of a position', () => {
  it('counts the middle of the quote, else the last trade, else the only side, else the previous close', () => {
    const mark = (q?: object) => positionPnl(held(), q).mark
    expect(mark({ bid: 4, ask: 6, last: 9 })).toBe(5)
    expect(mark({ bid: 0, ask: 6, last: 5.5 })).toBe(5.5)
    expect(mark({ bid: 0, ask: 6 })).toBe(6)
    expect(mark({ bid: 4 })).toBe(4)
    expect(positionPnl(held(), undefined)).toEqual({ mark: 4, open: 200, day: 7, value: 800 })
    expect(positionPnl(held({ closePrice: 0 }), { last: 5 }).day).toBeUndefined()
    expect(positionPnl(held({ closePrice: 0 }), undefined)).toEqual({ mark: undefined, open: undefined, day: undefined, value: undefined })
  })

  it("counts the day from the opening price only on New York's date of the opening", () => {
    const day = (now: string) => positionPnl(held({ createdAt: '2026-12-22T15:00:00Z' }), { bid: 5, ask: 5 }, Date.parse(now)).day
    // 20:30 in New York, already the next day in UTC
    expect(day('2026-12-23T01:30:00Z')).toBe(407)
    expect(day('2026-12-23T05:30:00Z')).toBe(207)
  })
})

describe('the day of a position that changed today', () => {
  // 20:30 on the 22nd in New York, already the 23rd in UTC
  const now = Date.parse('2026-12-23T01:30:00Z')
  const report = (over = {}) =>
    mapPosition({
      'account-number': 'A1', symbol: 'AAPL', 'instrument-type': 'Equity', quantity: '2', 'quantity-direction': 'Long', multiplier: 1,
      'average-open-price': '275', 'close-price': '267', 'realized-day-gain': '0', 'realized-day-gain-effect': 'None', 'created-at': '2026-12-01T15:00:00Z', ...over
    })
  const day = (over = {}) => positionPnl(report(over), { bid: 277, ask: 277 }, now).day

  it('measures shares added today from what was paid for them', () => {
    // one held overnight (closed at 267), one bought at 277
    expect(day({ 'average-daily-market-close-price': '272' })).toBe(10)
    expect(day({ quantity: '200', 'average-daily-market-close-price': '272' })).toBe(1000)
  })

  it('measures from the previous close, or the price paid today, when tastytrade does not say', () => {
    for (const missing of [undefined, null, '', 'bad', '0']) {
      expect(day({ 'average-daily-market-close-price': missing })).toBe(20)
      expect(day({ 'average-daily-market-close-price': missing, 'created-at': '2026-12-22T15:00:00Z' })).toBe(4)
    }
  })

  it('knows the day of shares without a cost from the day basis, and not without either', () => {
    const bare = { 'average-open-price': undefined, 'created-at': '2026-12-22T15:00:00Z' }
    const r = positionPnl(report({ ...bare, 'average-daily-market-close-price': '272' }), { bid: 277, ask: 277 }, now)
    expect(r).toMatchObject({ day: 10, open: undefined })
    expect(day(bare)).toBeUndefined()
  })

  it("counts a realized gain on New York's date of it only", () => {
    const gain = { 'realized-day-gain': '25', 'realized-day-gain-effect': 'Credit' }
    expect(day({ ...gain, 'realized-day-gain-date': '2026-12-21' })).toBe(20)
    expect(day({ ...gain, 'realized-day-gain-date': '2026-12-22' })).toBe(45)
    expect(day({ ...gain, 'realized-day-gain-date': '2026-12-23' })).toBe(20)
    expect(day({ ...gain, 'realized-day-gain-effect': 'Debit', 'realized-day-gain-date': '2026-12-22' })).toBe(-5)
    for (const none of [undefined, null, '']) expect(day({ ...gain, 'realized-day-gain-date': none })).toBe(45)
    expect(day({ ...gain, 'realized-day-gain-date': 'bad' })).toBeUndefined()
    // a report kept over midnight
    expect(realizedToday(report({ ...gain, 'realized-day-gain-date': '2026-12-22' }), Date.parse('2026-12-23T05:30:00Z'))).toBe(0)
  })

  it('adds up what closed positions realized, and an unknown amount is not 0', () => {
    const gain = (realizedDayGain?: number, realizedDayGainDate = '2026-12-22') => ({ symbol: 'AAPL', realizedDayGain, realizedDayGainDate })
    const sum = (complete: boolean, ...gains: ReturnType<typeof gain>[]) => closedToday({ gains, complete }, now)
    expect(sum(true, gain(40), gain(-15), gain(7, '2026-12-21'))).toEqual({ gain: 25, known: true })
    expect(sum(true)).toEqual({ gain: 0, known: true })
    expect(sum(false)).toEqual({ gain: undefined, known: false })
    expect(sum(true, gain())).toEqual({ gain: undefined, known: false })
    expect(sum(true, gain(40), gain())).toEqual({ gain: 40, known: false })
    expect(closedToday(undefined, now)).toEqual({ gain: 0, known: true })
  })
})
