import type { ChainExpiration, OptionChain } from '@tasty-desk/core/types'
import { expect, test } from 'vitest'
import { dayRange, quoteDetails, shownExpiration } from '../lib/quoteDetails'

const q = { bid: 186.52, ask: 186.54, bidSize: 3, askSize: 12, last: 186.53, low: 183.42, high: 191.16, open: 190.08, prevClose: 184.56, volume: 142_600_000, iv: 0.467 }
const by = (rows: ReturnType<typeof quoteDetails>) => Object.fromEntries(rows.map((r) => [r.id, r]))

test('the quote sheet has every figure the old stats had, and what the options cost', () => {
  const rows = by(quoteDetails(q, { symbol: 'NVDA', ivRank: 0.38, ivPercentile: 0.52, hv30: 0.406, ivHv30Diff: 0.061, liquidityRating: 4, expirationIvs: [], fetchedAt: 0 }, { putVolume: 82, callVolume: 100, putOi: 50, callOi: 100, counted: 9 }, '2026-12-27'))
  expect(rows.bid).toMatchObject({ value: '186.52', note: '× 3' })
  expect(rows.ask).toMatchObject({ value: '186.54', note: '× 12' })
  expect([rows.low.value, rows.high.value, rows.open.value, rows.prev.value, rows.volume.value, rows.iv.value]).toEqual(['183.42', '191.16', '190.08', '184.56', '142.60M', '46.7%'])
  expect(rows.spread.value).toBe('0.02')
  expect([rows.ivhv.label, rows.ivhv.value]).toEqual(['IV less HV 30', '+6.1'])
  expect([rows.pcv.value, rows.pco.value]).toEqual(['0.82', '0.50'])
})

test('no quote yet is a dash, what is being fetched is dots, and what a symbol cannot have is left out', () => {
  const loading = by(quoteDetails(undefined, undefined, undefined, '2026-12-27'))
  expect([loading.bid.value, loading.bid.note, loading.spread.value, loading.ivr.value, loading.pcv.value]).toEqual(['—', undefined, '—', '…', '…'])
  const future = quoteDetails(q, null, null, '2026-12-27')
  expect(future.map((r) => r.id)).toEqual(['bid', 'ask', 'spread', 'low', 'high', 'open', 'prev', 'volume', 'iv'])
})

test('the place in the day is within it, and there is none before it has a range', () => {
  expect(dayRange({ low: 10, high: 20, last: 15, open: 12 })).toEqual({ last: 0.5, open: 0.2 })
  expect(dayRange({ low: 10, high: 20, last: 21 })).toEqual({ last: 1, open: undefined })
  expect(dayRange({ low: 10, high: 10, last: 10 })).toBeUndefined()
  expect(dayRange(undefined)).toBeUndefined()
})

test('puts and calls are counted for the expiration Options is on', () => {
  const e = (date: string, dte: number, strikes = 1) => ({ date, dte, strikes: Array(strikes).fill({}) }) as unknown as ChainExpiration
  const chain = (...expirations: ChainExpiration[]) => ({ expirations }) as OptionChain
  expect(shownExpiration(chain(e('2027-01-15', 19), e('2026-12-28', 1), e('2027-01-04', 8)))?.date).toBe('2027-01-04')
  expect(shownExpiration(chain(e('2026-12-28', 1), e('2027-01-04', 8, 0)))?.date).toBe('2026-12-28')
  expect(shownExpiration(chain())).toBeUndefined()
})
