import { describe, expect, it } from 'vitest'
import { mapPosition } from '../src/api/tasty'
import { closedToday, dayChange, daysToExpiry, positionGreeks, positionPnl, realizedToday } from '../src/pnl'
import type { Position } from '../src/types'

const held = (over: Partial<Position> = {}) => ({ instrumentType: 'Equity Option', quantity: 2, multiplier: 100, averageOpenPrice: 3, closePrice: 4, streamerSymbol: '.X', realizedDayGain: 7, createdAt: '2020-01-02', ...over }) as Position

describe('the profit of a position', () => {
  it('counts the middle of the quote, else the last trade, else the only side, else the previous close', () => {
    const mark = (q?: object) => positionPnl(held(), q).mark
    expect(mark({ bid: 4, ask: 6, last: 9 })).toBe(5)
    expect(mark({ bid: 0, ask: 6, last: 5.5 })).toBe(5.5)
    expect(mark({ bid: 0, ask: 6 })).toBe(6)
    expect(mark({ bid: 4 })).toBe(4)
    expect(positionPnl(held(), undefined)).toEqual({ mark: 4, open: 200, openPct: 1 / 3, day: 7, value: 800 })
    expect(positionPnl(held({ closePrice: 0 }), { last: 5 }).day).toBeUndefined()
    expect(positionPnl(held({ closePrice: 0 }), undefined)).toEqual({ mark: undefined, open: undefined, openPct: undefined, day: undefined, value: undefined })
  })

  it('has no price at all, not even the previous close, while the contract is not looked up', () => {
    expect(positionPnl(held({ streamerSymbol: undefined }), undefined)).toEqual({ mark: undefined, open: undefined, openPct: undefined, day: undefined, value: undefined })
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

describe('the other figures of a position', () => {
  const at = (mark: number, greeks: object = {}) => ({ bid: mark, ask: mark, ...greeks })
  const stock = (quantity: number) => held({ symbol: 'AAPL', instrumentType: 'Equity', quantity, multiplier: 1, averageOpenPrice: 200, closePrice: 220 })
  const option = (quantity: number) => held({ symbol: 'AAPL  261218P00270000', instrumentType: 'Equity Option', quantity, multiplier: 100, averageOpenPrice: 4, closePrice: 5 })
  const future = (quantity: number) => held({ symbol: '/ESZ6', instrumentType: 'Future', quantity, multiplier: 50, averageOpenPrice: 6000, closePrice: 6100 })
  const futureOption = (quantity: number) => held({ symbol: './ESZ6 E3AZ6 261218C6000', instrumentType: 'Future Option', quantity, multiplier: 50, averageOpenPrice: 40, closePrice: 50 })
  const greeks = { delta: -0.4, gamma: 0.02, theta: -0.1, vega: 0.3 }

  it('market value is what closing brings in, and what it costs for a short', () => {
    const value = (p: Position, mark: number) => positionPnl(p, at(mark)).value
    expect(value(stock(100), 210)).toBe(21000)
    expect(value(stock(-50), 210)).toBe(-10500)
    expect(value(option(2), 6)).toBe(1200)
    expect(value(option(-3), 6)).toBe(-1800)
    expect(value(futureOption(1), 44)).toBe(2200)
    expect(value(futureOption(-2), 44)).toBe(-4400)
    // settled every day: a contract worth 300,000 is not money to be had
    expect(value(future(1), 6090)).toBeUndefined()
    expect(value(held({ instrumentType: undefined }), 6)).toBeUndefined()
    expect(value(held({ multiplier: undefined }), 6)).toBeUndefined()
  })

  it('open P/L % is of what it was opened for, a gain above 0 for a short too', () => {
    const pct = (p: Position, mark: number) => positionPnl(p, at(mark)).openPct
    expect(pct(stock(100), 210)).toBeCloseTo(0.05)
    expect(pct(stock(-50), 210)).toBeCloseTo(-0.05)
    expect(pct(option(2), 1)).toBeCloseTo(-0.75)
    expect(pct(option(-3), 1)).toBeCloseTo(0.75)
    expect(pct(future(-1), 5940)).toBeCloseTo(0.01)
    expect(pct(futureOption(1), 50)).toBeCloseTo(0.25)
    // nothing was paid, or it is not known
    expect(pct({ ...stock(1), averageOpenPrice: 0 }, 210)).toBeUndefined()
    expect(pct({ ...stock(1), averageOpenPrice: undefined }, 210)).toBeUndefined()
    // opened below 0, as oil once was
    expect(pct({ ...future(1), averageOpenPrice: -10 }, 5)).toBeCloseTo(1.5)
  })

  it("the day's change is that of the price: the same long or short, and unknown without a price", () => {
    expect(dayChange(stock(100), at(231))).toBeCloseTo(0.05)
    expect(dayChange(stock(-50), at(231))).toBeCloseTo(0.05)
    expect(dayChange(option(-1), at(4))).toBeCloseTo(-0.2)
    // the market's previous close, as in the watchlist, before the one of the position
    expect(dayChange(stock(1), at(210, { prevClose: 200 }))).toBeCloseTo(0.05)
    expect(dayChange({ ...stock(1), closePrice: undefined }, at(231, { prevClose: 210 }))).toBeCloseTo(0.1)
    expect(dayChange({ ...stock(1), closePrice: undefined }, at(231))).toBeUndefined()
    // the mark falls back to the previous close then: that is no change of 0
    expect(dayChange(stock(1), undefined)).toBeUndefined()
  })

  it('greeks are for the whole position, turned around for a short', () => {
    const of = (p: Position) => Object.values(positionGreeks(p, at(5, greeks))).map((v) => v && Number(v.toFixed(6)))
    expect(of(option(2))).toEqual([-80, 4, -20, 60])
    expect(of(option(-3))).toEqual([120, -6, 30, -90])
    expect(of(futureOption(-1))).toEqual([20, -1, 5, -15])
    expect(of(stock(-50))).toEqual([-50, undefined, undefined, undefined])
    expect(of(future(1))).toEqual([50, undefined, undefined, undefined])
    expect(positionGreeks(option(1), at(5))).toEqual({ delta: undefined, gamma: undefined, theta: undefined, vega: undefined })
    expect(positionGreeks({ ...option(1), multiplier: undefined }, at(5, greeks))).toEqual({ delta: undefined, gamma: undefined, theta: undefined, vega: undefined })
  })

  it('counts calendar days to the expiration in the symbol of an option', () => {
    expect(daysToExpiry(option(-1), '2026-12-11')).toBe(7)
    expect(daysToExpiry(option(1), '2026-12-18')).toBe(0)
    expect(daysToExpiry(futureOption(1), '2026-10-31')).toBe(48)
    // a future's symbol names a month, not a day
    expect(daysToExpiry(future(1), '2026-12-11')).toBeUndefined()
    expect(daysToExpiry(stock(1), '2026-12-11')).toBeUndefined()
    expect(daysToExpiry({ ...option(1), symbol: 'AAPL' }, '2026-12-11')).toBeUndefined()
  })
})
