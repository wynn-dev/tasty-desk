// The hours Close is offered in. Every moment is written in UTC, so that nothing here leans on the zone it tests.
import { describe, expect, it } from 'vitest'
import { FIRST_YEAR, LAST_YEAR, usSession } from '../lib/usSession'

const at = (utc: string) => usSession(Date.parse(utc))
/** 11:00 in New York, or noon in summer: in every session of the year. */
const noon = (day: string) => at(`${day}T16:00:00Z`)

describe('an ordinary day', () => {
  it.each([
    ['Monday 9:29:59 in winter', '2026-12-28T14:29:59Z', 'closed'],
    ['Monday 9:30', '2026-12-28T14:30:00Z', 'open'],
    ['Monday 15:59:59', '2026-12-28T20:59:59Z', 'open'],
    ['Monday 16:00', '2026-12-28T21:00:00Z', 'closed'],
    ['Wednesday 9:29:59 in summer', '2027-07-14T13:29:59Z', 'closed'],
    ['Wednesday 9:30 in summer', '2027-07-14T13:30:00Z', 'open'],
    ['Wednesday 16:00 in summer', '2027-07-14T20:00:00Z', 'closed'],
    ['Saturday noon', '2027-01-09T17:00:00Z', 'closed'],
    ['Sunday noon', '2027-01-10T17:00:00Z', 'closed'],
    // Monday already in UTC, Sunday evening still in New York
    ['Sunday 20:00', '2027-01-11T01:00:00Z', 'closed']
  ])('%s', (_, utc, is) => expect(at(utc)).toBe(is))
})

describe('the clocks change', () => {
  it.each([
    ['the Friday before March: 9:30 is 14:30 UTC', '2027-03-12T14:29:00Z', '2027-03-12T14:30:00Z'],
    ['the Monday after: 9:30 is 13:30 UTC', '2027-03-15T13:29:00Z', '2027-03-15T13:30:00Z'],
    ['the Friday before November: 13:30 UTC', '2027-11-05T13:29:00Z', '2027-11-05T13:30:00Z'],
    ['the Monday after: 14:30 UTC', '2027-11-08T14:29:00Z', '2027-11-08T14:30:00Z']
  ])('%s', (_, before, open) => {
    expect(at(before)).toBe('closed')
    expect(at(open)).toBe('open')
  })
  it('and so does the end of the day', () => {
    expect(at('2027-03-12T20:59:00Z')).toBe('open')
    expect(at('2027-03-15T20:00:00Z')).toBe('closed')
    expect(at('2027-11-05T20:00:00Z')).toBe('closed')
    expect(at('2027-11-08T20:59:00Z')).toBe('open')
  })
})

describe('holidays', () => {
  it.each([
    ['Good Friday', ['2026-04-03', '2027-03-26', '2028-04-14']],
    ['a holiday on a Saturday: the Friday before', ['2026-07-03', '2027-06-18', '2027-12-24']],
    ['a holiday on a Sunday: the Monday after', ['2027-07-05']],
    ['those that move', ['2026-01-19', '2026-02-16', '2026-05-25', '2026-09-07', '2026-11-26', '2027-01-18', '2027-02-15', '2027-05-31', '2027-09-06', '2027-11-25', '2028-01-17', '2028-02-21', '2028-05-29', '2028-09-04', '2028-11-23']],
    ['those on their own day', ['2026-01-01', '2026-06-19', '2026-12-25', '2027-01-01', '2028-06-19', '2028-07-04', '2028-12-25']]
  ])('%s', (_, days) => {
    for (const d of days) expect([d, noon(d)]).toEqual([d, 'closed'])
  })
  it("New Year's Day on a Saturday closes neither the Friday before nor the Monday after", () => {
    expect(at('2027-12-31T14:30:00Z')).toBe('open')
    expect(at('2027-12-31T20:59:00Z')).toBe('open')
    expect(noon('2028-01-03')).toBe('open')
  })
  it('the days beside a holiday are open, those with an early end until 13:00 only', () => {
    for (const d of ['2026-04-02', '2026-04-06', '2026-07-02', '2026-07-06', '2027-07-02', '2027-07-06', '2027-12-23', '2027-12-27']) expect([d, at(`${d}T19:30:00Z`)]).toEqual([d, 'open'])
  })
  it.each(['2026-11-27', '2026-12-24', '2027-11-26', '2028-11-24'])('%s ends at 13:00', (d) => {
    expect(at(`${d}T17:59:59Z`)).toBe('open')
    expect(at(`${d}T18:00:00Z`)).toBe('closed')
  })
  it('the 3rd of July 2028 too, in summer time', () => {
    expect(at('2028-07-03T16:59:59Z')).toBe('open')
    expect(at('2028-07-03T17:00:00Z')).toBe('closed')
  })
  it('has as many of each year as the NYSE lists', () => {
    const count = (year: number) => {
      let closed = 0
      let early = 0
      for (let t = Date.UTC(year, 0, 1, 16); new Date(t).getUTCFullYear() === year; t += 86400_000) {
        if ([0, 6].includes(new Date(t).getUTCDay())) continue
        if (usSession(t) === 'closed') closed++
        else if (usSession(t + 3 * 3600_000 - 60_000) === 'closed') early++
      }
      return [closed, early]
    }
    expect(count(2026)).toEqual([10, 2])
    expect(count(2027)).toEqual([10, 1])
    expect(count(2028)).toEqual([9, 2])
  })
})

it('past its last year, and before its first, it does not know', () => {
  expect([FIRST_YEAR, LAST_YEAR]).toEqual([2026, 2028])
  expect(at('2028-12-29T17:00:00Z')).toBe('open')
  // 23:59 in New York on the last day, and midnight
  expect(at('2029-01-01T04:59:00Z')).toBe('closed')
  expect(at('2029-01-01T05:00:00Z')).toBe('unknown')
  expect(at('2029-01-03T17:00:00Z')).toBe('unknown')
  expect(at('2025-12-31T17:00:00Z')).toBe('unknown')
  expect(usSession(NaN)).toBe('unknown')
})
