import { describe, expect, it } from 'bun:test'
import type { Candle } from '@tasty-desk/core/types'
import { computeVolatility, historicalVol, logReturns, rankStats } from '../src/jobs/volatility'

/** Daily closes alternating +x / -x: every log return has magnitude ln(1+x) / ln(1-x). */
function bars(n: number, step = 0.01, iv?: (i: number) => number): Candle[] {
  const out: Candle[] = []
  let p = 100
  for (let i = 0; i < n; i++) {
    p = p * (i % 2 ? 1 + step : 1 - step)
    out.push({ time: 1_700_000_000 + i * 86400, open: p, high: p, low: p, close: p, volume: 1, iv: iv?.(i) })
  }
  return out
}

describe('volatility math', () => {
  it('annualizes close-to-close stdev', () => {
    const r = logReturns(bars(61).map((b) => b.close))
    const hv = historicalVol(r, 20)!
    // Alternating ±1% moves: stdev ≈ 1.0% per day → about 16% a year.
    expect(hv).toBeGreaterThan(0.15)
    expect(hv).toBeLessThan(0.17)
    expect(historicalVol(r, 100)).toBeNull()
  })

  it('ranks the latest value in its range', () => {
    expect(rankStats([10, 20, 30, 15])).toMatchObject({ current: 15, high: 30, low: 10, rank: 0.25 })
    expect(rankStats([1])).toBeNull()
  })

  it('builds the full result, with IV rank only when IV is present', () => {
    const r = computeVolatility({ symbol: 'X', bars: bars(300, 0.01, (i) => 0.2 + i / 1000) })
    expect(r.bars).toBe(300)
    expect(r.hv['60']).toBeGreaterThan(0.1)
    expect(r.ivRank?.rank).toBeCloseTo(1, 5) // rising IV: today is the high
    expect(computeVolatility({ symbol: 'X', bars: bars(300) }).ivRank).toBeNull()
  })
})
