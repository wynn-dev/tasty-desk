import { type Bar, BarSeries } from '../src/core/series.ts'

/** Deterministic PRNG (mulberry32). */
export function rng(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export function randomBars(n: number, seed = 1, start = 1_700_000_000, step = 60): Bar[] {
  const r = rng(seed)
  const out: Bar[] = []
  let price = 100
  for (let i = 0; i < n; i++) {
    const open = price
    const close = Math.max(1, open + (r() - 0.48) * 2)
    const high = Math.max(open, close) + r() * 0.8
    const low = Math.min(open, close) - r() * 0.8
    out.push({ time: start + i * step, open, high, low, close, volume: Math.round(1000 + r() * 9000) })
    price = close
  }
  return out
}

export function seriesOf(bars: Bar[]): BarSeries {
  const s = new BarSeries()
  s.setBars(bars)
  return s
}

export function closesSeries(closes: number[], volumes?: number[]): BarSeries {
  return seriesOf(closes.map((c, i) => ({ time: i * 60, open: c, high: c, low: c, close: c, volume: volumes?.[i] ?? 0 })))
}

export function expectClose(a: ArrayLike<number>, b: ArrayLike<number>, tol = 1e-9): void {
  if (a.length !== b.length) throw new Error(`length ${a.length} != ${b.length}`)
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!, y = b[i]!
    if (Number.isNaN(x) && Number.isNaN(y)) continue
    if (!(Math.abs(x - y) <= tol * Math.max(1, Math.abs(y)))) throw new Error(`index ${i}: ${x} != ${y}`)
  }
}
