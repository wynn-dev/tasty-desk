import type { InstrumentType } from '@tasty-desk/core/types'
import { describe, expect, it, vi } from 'vitest'
import { dateToDay, dayToDate, gtdDefault, gtdRange, withGtd } from '../lib/gtd'
import { emptyDraft, type TicketDraft } from '../lib/ticket'

vi.mock('../lib/persist', () => ({ readJson: () => undefined, writeJson: () => {}, stored: (k: string) => k }))

// 23 December 2026, 10:00 in New York
const NOW = Date.parse('2026-12-23T15:00:00Z')
const staged = (symbols: string[], x: Partial<TicketDraft> = {}): TicketDraft => ({
  ...emptyDraft(),
  tif: 'GTD',
  legs: symbols.map((symbol) => ({ instrument: { symbol, instrumentType: (symbol.includes(' ') ? 'Equity Option' : 'Equity') as InstrumentType, streamerSymbol: symbol }, side: 'buy', ratio: 1 })),
  ...x
})
const NEAR = 'SPY   261224C00690000'
const LATER = 'SPY   261229C00690000'
const FAR = 'SPY   270115C00690000'

describe('the date of a good-till-date order', () => {
  it('starts a week from today, or at the expiration when that comes first', () => {
    expect(gtdDefault(staged(['SPY']), NOW)).toBe('2026-12-30')
    expect(gtdDefault(staged([FAR]), NOW)).toBe('2026-12-30')
    expect(gtdDefault(staged([LATER]), NOW)).toBe('2026-12-29')
    expect(gtdDefault(staged([NEAR]), NOW)).toBe('2026-12-24')
  })

  it('can be from today to the first expiration of its legs; without an option there is no last day', () => {
    expect(gtdRange(staged([FAR, NEAR, LATER]), NOW)).toEqual({ min: '2026-12-23', max: '2026-12-24' })
    expect(gtdRange(staged(['SPY']), NOW)).toEqual({ min: '2026-12-23', max: undefined })
    // a futures option too
    expect(gtdRange(staged(['./ESH7 E4AZ6 261228P6325']), NOW).max).toBe('2026-12-28')
    // one that expired is no range that ends before it starts
    expect(gtdRange(staged(['SPY   261222C00690000']), NOW)).toEqual({ min: '2026-12-23', max: '2026-12-23' })
  })

  it('today is the exchange’s day, not the phone’s or UTC’s', () => {
    expect(gtdRange(staged(['SPY']), Date.parse('2026-12-24T03:00:00Z')).min).toBe('2026-12-23')
  })

  it('keeps the picked date, brought back when another contract or day leaves it outside', () => {
    const picked = staged([FAR], { gtdDate: '2027-01-08' })
    expect(withGtd(picked, NOW)).toBe(picked)
    expect(withGtd({ ...picked, legs: staged([FAR, LATER]).legs }, NOW).gtdDate).toBe('2026-12-29')
    expect(withGtd({ ...picked, gtdDate: '2026-12-20' }, NOW).gtdDate).toBe('2026-12-23')
    expect(withGtd({ ...picked, gtdDate: undefined }, NOW).gtdDate).toBe('2026-12-30')
  })

  it('an order of another kind has no date, and is left as it is', () => {
    const day = staged([FAR], { tif: 'Day' })
    expect(withGtd(day, NOW)).toBe(day)
    expect(withGtd({ ...day, gtdDate: '2027-01-08' }, NOW).gtdDate).toBeUndefined()
  })

  it('is the same day in the picker and back, in any time zone', () => {
    for (const day of ['2026-12-31', '2027-03-14', '2027-11-07']) expect(dateToDay(dayToDate(day))).toBe(day)
  })
})
