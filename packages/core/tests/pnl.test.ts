import { describe, expect, it } from 'vitest'
import { positionPnl } from '../src/pnl'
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
