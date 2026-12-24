import { describe, expect, it } from 'vitest'
import {
  DEFAULT_GRID_DELTAS,
  SURFACE_FLAG,
  bsDelta,
  bsPrice,
  buildSurface,
  daysBetween,
  deltaLabel,
  easternDateOf,
  easternOffsetMinutes,
  enrichChain,
  eventBeforeExpiry,
  expectedMove,
  expirationKind,
  extrinsic,
  ivAtDelta,
  mapMarketMetrics,
  mapMarketMetricsResponse,
  metricsIvFor,
  nearestStrikeIndex,
  normCdf,
  normInv,
  probItm,
  settlementTime,
  straddleMove,
  strikeForDelta,
  yearsToExpiry,
  type SurfaceInputExpiry
} from '../src/options'
import type { OptionChain } from '../src/types'

describe('normal distribution', () => {
  it('inverts the CDF', () => {
    for (const p of [0.001, 0.05, 0.25, 0.5, 0.75, 0.95, 0.999]) expect(normCdf(normInv(p))).toBeCloseTo(p, 6)
    expect(normInv(0.5)).toBeCloseTo(0, 8)
    expect(normInv(0.975)).toBeCloseTo(1.959964, 4)
  })
})

describe('expected move', () => {
  it('is S·σ·√t with t in years', () => {
    // SPY 600, IV 20%, 30 calendar days: 600 × 0.2 × √(30/365) = 34.40
    expect(expectedMove(600, 0.2, 30 / 365)).toBeCloseTo(34.4, 1)
    expect(expectedMove(100, 0.5, 1)).toBeCloseTo(50, 10)
    expect(expectedMove(100, 0.5, -1)).toBe(0)
  })

  it('straddle-implied move is 0.85 × the straddle', () => {
    expect(straddleMove(4, 6)).toBeCloseTo(8.5, 10)
  })

  it('an ATM straddle × 0.85 is close to the 1σ move (sanity)', () => {
    const S = 500
    const t = 45 / 365
    const iv = 0.22
    const st = bsPrice(S, S, t, iv, true) + bsPrice(S, S, t, iv, false)
    expect(straddleMove(st, 0) / expectedMove(S, iv, t)).toBeGreaterThan(0.66)
    expect(straddleMove(st, 0) / expectedMove(S, iv, t)).toBeLessThan(0.72)
  })
})

describe('time to settlement (calendar days / 365)', () => {
  it('knows US Eastern daylight time', () => {
    expect(easternOffsetMinutes(Date.UTC(2026, 6, 1, 12))).toBe(-240)
    expect(easternOffsetMinutes(Date.UTC(2026, 0, 15, 12))).toBe(-300)
    // 2026: DST from Sun Mar 8 07:00 UTC to Sun Nov 1 06:00 UTC
    expect(easternOffsetMinutes(Date.UTC(2026, 2, 8, 6, 59))).toBe(-300)
    expect(easternOffsetMinutes(Date.UTC(2026, 2, 8, 7, 0))).toBe(-240)
    expect(easternOffsetMinutes(Date.UTC(2026, 10, 1, 5, 59))).toBe(-240)
    expect(easternOffsetMinutes(Date.UTC(2026, 10, 1, 6, 0))).toBe(-300)
  })

  it('settles PM at 16:00 ET and AM at 09:30 ET', () => {
    expect(new Date(settlementTime('2026-12-18', 'PM')).toISOString()).toBe('2026-12-18T21:00:00.000Z')
    expect(new Date(settlementTime('2026-12-18', 'AM')).toISOString()).toBe('2026-12-18T14:30:00.000Z')
    expect(new Date(settlementTime('2026-06-19')).toISOString()).toBe('2026-06-19T20:00:00.000Z')
  })

  it('settles PM at 13:00 ET when the exchanges close early', () => {
    const at = (date: string, settlement?: string) => new Date(settlementTime(date, settlement)).toISOString().slice(11, 16)
    // July 3, the day after Thanksgiving, December 24
    expect(['2028-07-03', '2026-11-27', '2024-11-29', '2026-12-24'].map((d) => at(d))).toEqual(['17:00', '18:00', '18:00', '18:00'])
    expect(at('2026-12-24', 'AM')).toBe('14:30')
    // a Friday before a holiday on Saturday is the holiday itself; the days beside them are whole
    expect(['2026-07-03', '2027-12-24', '2027-07-02', '2026-11-20', '2026-12-23'].map((d) => at(d))).toEqual(['20:00', '21:00', '20:00', '21:00', '21:00'])
  })

  it('counts calendar time and never returns zero', () => {
    const now = Date.parse('2026-12-11T21:00:00Z') // Friday 16:00 ET
    expect(yearsToExpiry('2026-12-18', 'PM', now)).toBeCloseTo(7 / 365, 10)
    expect(yearsToExpiry('2026-12-18', 'AM', now)).toBeCloseTo((7 - 6.5 / 24) / 365, 10)
    expect(yearsToExpiry('2026-12-01', 'PM', now)).toBeGreaterThan(0)
    expect(easternDateOf(Date.parse('2026-12-12T03:00:00Z'))).toBe('2026-12-11')
    expect(daysBetween('2026-12-11', '2026-12-18')).toBe(7)
  })
})

describe('expiration classification', () => {
  it('maps tastytrade expiration types', () => {
    expect(expirationKind('Weekly')).toBe('W')
    expect(expirationKind('Regular')).toBe('M')
    expect(expirationKind('Quarterly')).toBe('Q')
    expect(expirationKind('End-Of-Month')).toBe('EOM')
    expect(expirationKind('Something')).toBe('?')
    expect(expirationKind(undefined)).toBe('?')
  })

  it('flags events between today and the expiration', () => {
    expect(eventBeforeExpiry('2026-12-20', '2026-12-24', '2026-12-18')).toBe(true)
    expect(eventBeforeExpiry('2026-12-24', '2026-12-24', '2026-12-18')).toBe(true)
    expect(eventBeforeExpiry('2026-12-25', '2026-12-24', '2026-12-18')).toBe(false)
    expect(eventBeforeExpiry('2026-12-01', '2026-12-24', '2026-12-18')).toBe(false)
    expect(eventBeforeExpiry(undefined, '2026-12-24', '2026-12-18')).toBe(false)
  })
})

// Shape verified against a live account (values made up).
const RAW = {
  symbol: 'AAPL',
  'implied-volatility-index': '0.2431',
  'implied-volatility-index-15-day': '0.2511',
  'implied-volatility-index-5-day-change': '-0.0112',
  'implied-volatility-index-rank': '0.3125',
  'tos-implied-volatility-index-rank': '0.29',
  'tw-implied-volatility-index-rank': '0.3125',
  'implied-volatility-index-rank-source': 'tos',
  'implied-volatility-percentile': '0.61',
  'liquidity-rating': 4,
  'liquidity-rank': '0.081',
  beta: '1.12',
  'corr-spy-3month': '0.71',
  'dividend-yield': '0.0044',
  'dividend-ex-date': '2027-02-09',
  'dividend-pay-date': '2027-02-12',
  earnings: { visible: true, estimated: false, 'late-flag': 0, 'expected-report-date': '2027-01-29', 'time-of-day': 'AMC' },
  'implied-volatility-30-day': '24.8',
  'historical-volatility-30-day': '18.2',
  'historical-volatility-60-day': '19.9',
  'historical-volatility-90-day': '21.0',
  'iv-hv-30-day-difference': '6.6',
  lendability: 'Easy To Borrow',
  'borrow-rate': '0.0',
  'option-expiration-implied-volatilities': [
    { 'expiration-date': '2027-01-15', 'option-chain-type': 'Standard', 'settlement-type': 'PM', 'implied-volatility': '0.2611' },
    { 'expiration-date': '2026-12-24', 'option-chain-type': 'Standard', 'settlement-type': 'PM', 'implied-volatility': '0.2208' },
    { 'expiration-date': '2027-01-08', 'option-chain-type': 'Standard', 'settlement-type': 'PM' }
  ]
}

describe('market metrics mapping', () => {
  it('normalizes strings, percents and ranks', () => {
    const m = mapMarketMetrics(RAW, 1000)!
    expect(m.symbol).toBe('AAPL')
    expect(m.ivIndex).toBeCloseTo(0.2431, 10)
    expect(m.ivRank).toBeCloseTo(0.3125, 10)
    expect(m.ivRankTos).toBeCloseTo(0.29, 10)
    expect(m.ivPercentile).toBeCloseTo(0.61, 10)
    expect(m.iv30).toBeCloseTo(0.248, 10)
    expect(m.hv30).toBeCloseTo(0.182, 10)
    expect(m.hv90).toBeCloseTo(0.21, 10)
    expect(m.ivHv30Diff).toBeCloseTo(0.066, 10)
    expect(m.liquidityRating).toBe(4)
    expect(m.earnings).toEqual({ date: '2027-01-29', estimated: false, timeOfDay: 'AMC', visible: true })
    expect(m.dividendExDate).toBe('2027-02-09')
    expect(m.expirationIvs.map((e) => e.date)).toEqual(['2026-12-24', '2027-01-15'])
    expect(m.fetchedAt).toBe(1000)
  })

  it('takes 0..100 ranks as percent and skips malformed items', () => {
    const m = mapMarketMetrics({ symbol: 'X', 'implied-volatility-index-rank': '45.5', 'implied-volatility-percentile': 80 })!
    expect(m.ivRank).toBeCloseTo(0.455, 10)
    expect(m.ivPercentile).toBeCloseTo(0.8, 10)
    expect(m.expirationIvs).toEqual([])
    expect(mapMarketMetricsResponse({ data: { items: [RAW, null, { nosymbol: 1 }] } })).toHaveLength(1)
    expect(() => mapMarketMetricsResponse({})).toThrow(/Malformed/)
  })

  it('finds an expiration IV, preferring the same settlement', () => {
    const m = mapMarketMetrics({
      symbol: 'SPX',
      'option-expiration-implied-volatilities': [
        { 'expiration-date': '2026-12-18', 'option-chain-type': 'Standard', 'settlement-type': 'AM', 'implied-volatility': '0.15' },
        { 'expiration-date': '2026-12-18', 'option-chain-type': 'Standard', 'settlement-type': 'PM', 'implied-volatility': '0.16' }
      ]
    })
    expect(metricsIvFor(m, '2026-12-18', 'AM')).toBe(0.15)
    expect(metricsIvFor(m, '2026-12-18', 'PM')).toBe(0.16)
    expect(metricsIvFor(m, '2026-12-19', 'PM')).toBeUndefined()
  })
})

describe('chain enrichment', () => {
  it('adds kind, t, IV, expected move and event flags', () => {
    const now = Date.parse('2026-12-18T15:00:00Z')
    const chain: OptionChain = {
      underlying: 'AAPL',
      instrumentType: 'Equity Option',
      sharesPerContract: 100,
      expirations: [
        { date: '2026-12-24', dte: 6, type: 'Weekly', settlement: 'PM', root: 'AAPL', strikes: [] },
        { date: '2027-01-15', dte: 28, type: 'Regular', settlement: 'PM', root: 'AAPL', strikes: [] },
        { date: '2027-02-19', dte: 63, type: 'Regular', settlement: 'PM', root: 'AAPL', strikes: [] }
      ]
    }
    const m = mapMarketMetrics(RAW)!
    enrichChain(chain, { metrics: m, spot: () => 250, straddle: (e) => (e.date === '2026-12-24' ? 10 : undefined), now })
    const [w, jan, feb] = chain.expirations
    expect(w.kind).toBe('W')
    expect(jan.kind).toBe('M')
    expect(w.iv).toBeCloseTo(0.2208, 10)
    expect(w.expectedMove).toBeCloseTo(expectedMove(250, 0.2208, w.t!), 10)
    expect(w.straddleMove).toBeCloseTo(8.5, 10)
    expect(jan.straddleMove).toBeUndefined()
    expect(feb.iv).toBeUndefined()
    expect(feb.expectedMove).toBeUndefined()
    expect([w.earnings, jan.earnings, feb.earnings]).toEqual([false, false, true])
    expect([w.exDividend, jan.exDividend, feb.exDividend]).toEqual([false, false, true])
    expect(chain.roots).toEqual(['AAPL'])
    expect(chain.metrics?.symbol).toBe('AAPL')
  })

  it('finds the nearest strike', () => {
    const s = [90, 95, 100, 105].map((strike) => ({ strike }))
    expect(nearestStrikeIndex(s, 101)).toBe(2)
    expect(nearestStrikeIndex(s, 103)).toBe(3)
    expect(nearestStrikeIndex(s, 50)).toBe(0)
    expect(nearestStrikeIndex(s, 500)).toBe(3)
    expect(nearestStrikeIndex([], 5)).toBe(-1)
  })
})

describe('probabilities and values', () => {
  it('probability ITM from delta and IV', () => {
    const S = 100
    const t = 0.25
    const iv = 0.3
    const K = 110
    const cd = bsDelta(S, K, t, iv, true)
    const pc = probItm(cd, iv, t, true)!
    expect(pc).toBeLessThan(cd)
    expect(pc + probItm(cd - 1, iv, t, false)!).toBeCloseTo(1, 10)
    expect(probItm(0.3, undefined, undefined, true)).toBeCloseTo(0.3, 10)
    expect(probItm(undefined, 0.3, 1, true)).toBeUndefined()
  })

  it('strike for a delta round-trips', () => {
    const K = strikeForDelta(100, 0.5, 0.25, 0.25)
    expect(bsDelta(100, K, 0.5, 0.25, true)).toBeCloseTo(0.25, 6)
  })

  it('extrinsic value', () => {
    expect(extrinsic(12, 90, 100, true)).toBeCloseTo(2, 10)
    expect(extrinsic(1, 90, 100, false)).toBeCloseTo(1, 10)
    expect(extrinsic(9, 90, 100, true)).toBe(0)
    expect(extrinsic(undefined, 90, 100, true)).toBeUndefined()
  })
})

/** A synthetic expiry: smile iv(K) sampled through BS deltas. */
function synth(t: number, ivOf: (k: number) => number, S = 100, step = 2.5, half = 16, now = 1_000_000, ts = now): SurfaceInputExpiry {
  const strikes = []
  for (let i = -half; i <= half; i++) {
    const K = S + i * step
    const iv = ivOf(Math.log(K / S))
    strikes.push({
      strike: K,
      call: { iv, delta: bsDelta(S, K, t, iv, true), bid: 1, ask: 1.2, ts },
      put: { iv, delta: bsDelta(S, K, t, iv, false), bid: 1, ask: 1.2, ts }
    })
  }
  return { date: `d${t}`, dte: Math.round(t * 365), t, kind: 'M', settlement: 'PM', spot: S, strikes }
}

describe('vol surface', () => {
  const skew = (x: number) => 0.2 - 0.3 * x + 0.8 * x * x // put skew + smile

  it('builds a smile, ATM IV and skew metrics', () => {
    const s = buildSurface([synth(30 / 365, skew)], { now: 1_000_000 })
    const e = s.expiries[0]
    expect(e.atmIv).toBeCloseTo(0.2, 3)
    expect(e.rr25).toBeLessThan(0) // puts richer than calls
    expect(e.bf25).toBeGreaterThan(0) // wings richer than ATM
    expect(e.pcSkew).toBeCloseTo(-e.rr25! / e.atmIv!, 6)
    expect(e.quality).toEqual({ points: 33, live: 33, stale: 0, missing: 0 })
    expect(e.straddle).toBeCloseTo(2.2, 10)
    expect(e.expectedMove).toBeCloseTo(100 * e.atmIv! * Math.sqrt(30 / 365), 6)
    // OTM side: put deltas + 1 below spot, so deltas fall monotonically with strike
    for (let i = 1; i < e.deltas.length; i++) expect(e.deltas[i]!).toBeLessThanOrEqual(e.deltas[i - 1]!)
  })

  it('interpolates IV at a delta', () => {
    const s = buildSurface([synth(60 / 365, () => 0.25, 100, 1, 4)], { now: 1_000_000 })
    expect(ivAtDelta(s.expiries[0], 0.5)).toBeCloseTo(0.25, 6)
    expect(ivAtDelta(s.expiries[0], 0.95)).toBeUndefined()
    expect(ivAtDelta(s.expiries[0], 0.95, true)).toBeCloseTo(0.25, 6)
  })

  it('grid rows by expiry, columns by delta, sorted by time', () => {
    const s = buildSurface([synth(90 / 365, () => 0.3), synth(7 / 365, () => 0.2)], { now: 1_000_000 })
    expect(s.expiries.map((e) => e.dte)).toEqual([7, 90])
    expect(s.gridDeltas).toEqual([...DEFAULT_GRID_DELTAS])
    expect(s.grid).toHaveLength(2)
    expect(s.grid[0]).toHaveLength(19)
    expect(s.grid[0][9]).toBeCloseTo(0.2, 3)
    expect(s.grid[1][9]).toBeCloseTo(0.3, 3)
  })

  it('flags missing points as interpolated, wings as extrapolated, old ones as stale', () => {
    const x = synth(30 / 365, () => 0.2)
    x.strikes[10].call = x.strikes[10].put = undefined
    x.strikes[0].call = x.strikes[0].put = undefined
    x.strikes[20].call!.ts = x.strikes[20].put!.ts = 1_000_000 - 600_000
    const e = buildSurface([x], { now: 1_000_000 }).expiries[0]
    expect(e.flags[10]).toBe(SURFACE_FLAG.interpolated)
    expect(e.ivs[10]).toBeCloseTo(0.2, 6)
    expect(e.flags[0]).toBe(SURFACE_FLAG.extrapolated)
    expect(e.flags[20]).toBe(SURFACE_FLAG.stale)
    expect(e.quality).toEqual({ points: 33, live: 30, stale: 1, missing: 2 })
  })

  it('fills an expiry without data from its neighbours in total variance', () => {
    const empty = synth(30 / 365, () => 0.2)
    for (const k of empty.strikes) k.call = k.put = undefined
    const s = buildSurface([synth(10 / 365, () => 0.2), empty, synth(50 / 365, () => 0.4)], { now: 1_000_000 })
    expect(s.gridFlags[1].every((f) => f === SURFACE_FLAG.missing)).toBe(true)
    const w = 0.2 ** 2 * (10 / 365) + ((30 - 10) / (50 - 10)) * (0.4 ** 2 * (50 / 365) - 0.2 ** 2 * (10 / 365))
    expect(s.grid[1][9]).toBeCloseTo(Math.sqrt(w / (30 / 365)), 3)
    expect(s.expiries[1].atmIv).toBeUndefined()
  })

  it('labels deltas', () => {
    expect(deltaLabel(0.75)).toBe('25Δp')
    expect(deltaLabel(0.5)).toBe('ATM')
    expect(deltaLabel(0.1)).toBe('10Δc')
  })
})
