import type { Candle } from '@tasty-desk/core/types'

// Historical volatility and IV rank from daily candles. Pure: runs in a worker.

export interface VolatilityInput {
  symbol: string
  bars: Candle[]
}

export interface RankStats {
  current: number
  rank: number
  percentile: number
  high: number
  low: number
  days: number
}

export interface VolatilityResult {
  symbol: string
  bars: number
  from?: string
  to?: string
  /** annualized close-to-close volatility over the last N trading days */
  hv: Record<'10' | '20' | '30' | '60', number | null>
  /** where today's 20-day HV sits in its range over the window */
  hvRank: RankStats | null
  /** implied volatility rank, when the candles carry IV */
  ivRank: RankStats | null
}

const TRADING_DAYS = 252

export function stdev(xs: number[]): number {
  if (xs.length < 2) return NaN
  const m = xs.reduce((a, b) => a + b, 0) / xs.length
  return Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / (xs.length - 1))
}

export function logReturns(closes: number[]): number[] {
  const out: number[] = []
  for (let i = 1; i < closes.length; i++) if (closes[i] > 0 && closes[i - 1] > 0) out.push(Math.log(closes[i] / closes[i - 1]))
  return out
}

/** Annualized volatility of the last `window` returns, or null without enough data. */
export function historicalVol(returns: number[], window: number): number | null {
  if (returns.length < window) return null
  return stdev(returns.slice(-window)) * Math.sqrt(TRADING_DAYS)
}

export function rankStats(series: number[]): RankStats | null {
  const xs = series.filter((x) => Number.isFinite(x))
  if (xs.length < 2) return null
  const current = xs[xs.length - 1]
  const high = Math.max(...xs)
  const low = Math.min(...xs)
  return {
    current,
    rank: high > low ? (current - low) / (high - low) : 0,
    percentile: xs.filter((x) => x < current).length / (xs.length - 1),
    high,
    low,
    days: xs.length
  }
}

export function computeVolatility(input: VolatilityInput, progress?: (p: number, msg: string) => void): VolatilityResult {
  const bars = [...input.bars].filter((b) => b.close > 0).sort((a, b) => a.time - b.time)
  const closes = bars.map((b) => b.close)
  progress?.(0.2, 'returns')
  const r = logReturns(closes)
  const hv = {
    '10': historicalVol(r, 10),
    '20': historicalVol(r, 20),
    '30': historicalVol(r, 30),
    '60': historicalVol(r, 60)
  }
  progress?.(0.5, 'rolling 20-day volatility')
  const rolling: number[] = []
  for (let i = 20; i <= r.length; i++) rolling.push(stdev(r.slice(i - 20, i)) * Math.sqrt(TRADING_DAYS))
  progress?.(0.8, 'implied volatility')
  const ivs = bars.map((b) => b.iv).filter((x): x is number => x !== undefined && Number.isFinite(x) && x > 0)
  const day = (t: number) => new Date(t * 1000).toISOString().slice(0, 10)
  return {
    symbol: input.symbol,
    bars: bars.length,
    from: bars.length ? day(bars[0].time) : undefined,
    to: bars.length ? day(bars[bars.length - 1].time) : undefined,
    hv,
    hvRank: rankStats(rolling),
    ivRank: ivs.length >= 20 ? rankStats(ivs) : null
  }
}
