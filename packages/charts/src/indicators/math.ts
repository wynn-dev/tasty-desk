/**
 * Incremental building blocks. Every function fills `out` for indexes [from, len) and may
 * read `out`/inputs before `from` (which the caller guarantees are already valid), so a
 * streaming update of the last bar costs O(period) at most.
 */
import type { BarColumns } from '../core/series.ts'
import type { Source } from './types.ts'

export function sourceAt(b: BarColumns, s: Source, i: number): number {
  switch (s) {
    case 'open':
      return b.open[i]!
    case 'high':
      return b.high[i]!
    case 'low':
      return b.low[i]!
    case 'hl2':
      return (b.high[i]! + b.low[i]!) / 2
    case 'hlc3':
      return (b.high[i]! + b.low[i]! + b.close[i]!) / 3
    case 'ohlc4':
      return (b.open[i]! + b.high[i]! + b.low[i]! + b.close[i]!) / 4
    default:
      return b.close[i]!
  }
}

export function fillSource(b: BarColumns, s: Source, out: Float64Array, from: number): void {
  for (let i = from; i < b.length; i++) out[i] = sourceAt(b, s, i)
}

/** Index of the first finite value at or after 0 (len if none). */
function firstFinite(a: Float64Array, len: number): number {
  for (let i = 0; i < len; i++) if (a[i] === a[i]) return i
  return len
}

/** Simple moving average over a series that may start with NaN. */
export function sma(input: Float64Array, out: Float64Array, from: number, len: number, p: number): void {
  const f = firstFinite(input, len)
  const start = f + p - 1
  let i = from
  for (; i < len && i < start; i++) out[i] = NaN
  if (i >= len) return
  let sum = 0
  for (let j = i - p + 1; j < i; j++) sum += input[j]!
  const i0 = i
  for (; i < len; i++) {
    sum += input[i]!
    if (i > i0) sum -= input[i - p]!
    out[i] = sum / p
  }
}

/** Exponential average with smoothing `alpha`, seeded by the SMA of the first p values. */
function expAvg(input: Float64Array, out: Float64Array, from: number, len: number, p: number, alpha: number): void {
  const f = firstFinite(input, len)
  const seed = f + p - 1
  for (let i = from; i < len; i++) {
    if (i < seed) out[i] = NaN
    else if (i === seed) {
      let s = 0
      for (let j = f; j <= seed; j++) s += input[j]!
      out[i] = s / p
    } else out[i] = alpha * input[i]! + (1 - alpha) * out[i - 1]!
  }
}

export function ema(input: Float64Array, out: Float64Array, from: number, len: number, p: number): void {
  expAvg(input, out, from, len, p, 2 / (p + 1))
}

/** Wilder's running moving average (RMA / SMMA). */
export function rma(input: Float64Array, out: Float64Array, from: number, len: number, p: number): void {
  expAvg(input, out, from, len, p, 1 / p)
}

export function wma(input: Float64Array, out: Float64Array, from: number, len: number, p: number): void {
  const f = firstFinite(input, len)
  const denom = (p * (p + 1)) / 2
  for (let i = from; i < len; i++) {
    if (i < f + p - 1) {
      out[i] = NaN
      continue
    }
    let s = 0
    for (let k = 0; k < p; k++) s += (p - k) * input[i - k]!
    out[i] = s / denom
  }
}

/** Population standard deviation over the window (matches TradingView ta.stdev). */
export function stdev(input: Float64Array, mean: Float64Array, out: Float64Array, from: number, len: number, p: number): void {
  for (let i = from; i < len; i++) {
    const m = mean[i]!
    if (m !== m) {
      out[i] = NaN
      continue
    }
    let s = 0
    for (let k = 0; k < p; k++) {
      const d = input[i - k]! - m
      s += d * d
    }
    out[i] = Math.sqrt(s / p)
  }
}

export function highest(a: Float64Array, i: number, p: number): number {
  let m = -Infinity
  for (let k = Math.max(0, i - p + 1); k <= i; k++) if (a[k]! > m) m = a[k]!
  return m
}

export function lowest(a: Float64Array, i: number, p: number): number {
  let m = Infinity
  for (let k = Math.max(0, i - p + 1); k <= i; k++) if (a[k]! < m) m = a[k]!
  return m
}

/** True range; with `firstBar` the first bar uses high - low, otherwise NaN. */
export function trueRange(b: BarColumns, out: Float64Array, from: number, firstBar: boolean): void {
  for (let i = from; i < b.length; i++) {
    const h = b.high[i]!, l = b.low[i]!
    if (i === 0) {
      out[i] = firstBar ? h - l : NaN
      continue
    }
    const pc = b.close[i - 1]!
    out[i] = Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc))
  }
}
