import { describe, expect, it } from 'vitest'
import { BarSeries } from '../src/core/series.ts'
import { FLAG_SESSION_START } from '../src/core/time.ts'
import { computeVolumeProfile, emptyVolumeProfile } from '../src/indicators/builtins.ts'
import { computeIndicator, IndicatorInstance, getIndicator, listIndicators } from '../src/indicators/registry.ts'
import { darkTheme } from '../src/render/theme.ts'
import { closesSeries, expectClose, randomBars, seriesOf } from './helpers.ts'

const bars = seriesOf(randomBars(400, 7))
const nan = NaN

// ---------------------------------------------------------------------------
// Independent textbook implementations used as references.

function refSma(x: number[], p: number): number[] {
  return x.map((_, i) => (i < p - 1 ? nan : x.slice(i - p + 1, i + 1).reduce((a, b) => a + b, 0) / p))
}
function refExp(x: number[], p: number, alpha: number): number[] {
  const out: number[] = []
  const f = x.findIndex((v) => !Number.isNaN(v))
  for (let i = 0; i < x.length; i++) {
    if (f < 0 || i < f + p - 1) out.push(nan)
    else if (i === f + p - 1) out.push(x.slice(f, f + p).reduce((a, b) => a + b, 0) / p)
    else out.push(alpha * x[i]! + (1 - alpha) * out[i - 1]!)
  }
  return out
}
const refEma = (x: number[], p: number) => refExp(x, p, 2 / (p + 1))
const refRma = (x: number[], p: number) => refExp(x, p, 1 / p)
const col = (a: Float64Array) => Array.from(a.subarray(0, bars.length))
const C = col(bars.close), H = col(bars.high), L = col(bars.low)
function refTr(first: boolean): number[] {
  return C.map((_, i) => (i === 0 ? (first ? H[0]! - L[0]! : nan) : Math.max(H[i]! - L[i]!, Math.abs(H[i]! - C[i - 1]!), Math.abs(L[i]! - C[i - 1]!))))
}

describe('moving averages', () => {
  it('SMA known values', () => {
    const s = closesSeries([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
    expectClose(computeIndicator('sma', s, { length: 3 })[0]!, [nan, nan, 2, 3, 4, 5, 6, 7, 8, 9])
  })
  it('EMA known values (seeded with SMA)', () => {
    const s = closesSeries([1, 2, 3, 4, 5])
    expectClose(computeIndicator('ema', s, { length: 3 })[0]!, [nan, nan, 2, 3, 4])
  })
  it('WMA known values', () => {
    const s = closesSeries([1, 2, 3, 4, 5])
    expectClose(computeIndicator('wma', s, { length: 3 })[0]!, [nan, nan, 14 / 6, 20 / 6, 26 / 6])
  })
  it('match references on random data', () => {
    expectClose(computeIndicator('sma', bars, { length: 20 })[0]!, refSma(C, 20), 1e-9)
    expectClose(computeIndicator('ema', bars, { length: 21 })[0]!, refEma(C, 21), 1e-9)
  })
})

describe('oscillators', () => {
  it('RSI matches the StockCharts/Wilder table', () => {
    const closes = [
      44.3389, 44.0902, 44.1497, 43.6124, 44.3278, 44.8264, 45.0955, 45.4245, 45.8433, 46.0826, 45.8931, 46.0328, 45.614, 46.282, 46.282, 46.0028, 46.0328,
      46.4116, 46.2222, 45.6439, 46.2122, 46.2521, 45.7137, 46.4515, 45.7835, 45.3548, 44.0288, 44.1783, 44.2181, 44.5672, 43.4205, 42.6628, 43.1314
    ]
    const expected = [70.53, 66.32, 66.55, 69.41, 66.36, 57.97, 62.93, 63.26, 56.06, 62.38, 54.71, 50.42, 39.99, 41.46, 41.87, 45.46, 37.3, 33.08, 37.77]
    const rsi = computeIndicator('rsi', closesSeries(closes), { length: 14 })[0]!
    for (let i = 0; i < 14; i++) expect(rsi[i]).toBeNaN()
    for (let k = 0; k < expected.length; k++) expect(rsi[14 + k]).toBeCloseTo(expected[k]!, 1)
  })
  it('RSI saturates at 100 on a rising series', () => {
    const rsi = computeIndicator('rsi', closesSeries(Array.from({ length: 30 }, (_, i) => i + 1)), { length: 14 })[0]!
    expect(rsi[29]).toBe(100)
  })
  it('MACD is zero on a constant series and matches EMA references', () => {
    const [hist, macd, sig] = computeIndicator('macd', closesSeries(Array(60).fill(10)))
    expect(macd![59]).toBeCloseTo(0, 12)
    expect(sig![59]).toBeCloseTo(0, 12)
    expect(hist![59]).toBeCloseTo(0, 12)
    const m = computeIndicator('macd', bars)
    const ref = refEma(C, 12).map((v, i) => v - refEma(C, 26)[i]!)
    expectClose(m[1]!, ref, 1e-9)
    expectClose(m[2]!, refEma(ref, 9), 1e-9)
    expect(Number.isNaN(m[2]![32])).toBe(true)
    expect(Number.isNaN(m[2]![33])).toBe(false)
  })
  it('Stochastic %K is 100 at the high of the window', () => {
    const s = seriesOf(Array.from({ length: 20 }, (_, i) => ({ time: i, open: i, high: i + 1, low: i - 1, close: i + 1 })))
    const [k, d] = computeIndicator('stoch', s, { k: 14, smoothK: 1, d: 3 })
    expect(k![19]).toBe(100)
    expect(d![19]).toBe(100)
    expect(k![12]).toBeNaN()
  })
  it('Stochastic matches reference', () => {
    const raw = C.map((c, i) => {
      if (i < 13) return nan
      const hh = Math.max(...H.slice(i - 13, i + 1)), ll = Math.min(...L.slice(i - 13, i + 1))
      return (100 * (c - ll)) / (hh - ll)
    })
    const k = refSma(raw.map((v) => v), 3).map((v, i) => (i < 13 + 2 ? nan : v))
    const [kk, dd] = computeIndicator('stoch', bars, { k: 14, smoothK: 3, d: 3 })
    expectClose(kk!, k, 1e-9)
    const d = refSma(k.map((v) => v), 3).map((v, i) => (i < 13 + 4 ? nan : v))
    expectClose(dd!, d, 1e-9)
  })
  it('ATR = RMA(true range) seeded with SMA', () => {
    expectClose(computeIndicator('atr', bars, { length: 14 })[0]!, refRma(refTr(true), 14), 1e-9)
  })
  it('ADX/DMI matches a Wilder reference', () => {
    const pdm = C.map((_, i) => (i === 0 ? nan : (() => { const u = H[i]! - H[i - 1]!, d = L[i - 1]! - L[i]!; return u > d && u > 0 ? u : 0 })()))
    const mdm = C.map((_, i) => (i === 0 ? nan : (() => { const u = H[i]! - H[i - 1]!, d = L[i - 1]! - L[i]!; return d > u && d > 0 ? d : 0 })()))
    const tr = refRma(refTr(false), 14)
    const plus = refRma(pdm, 14).map((v, i) => (100 * v) / tr[i]!)
    const minus = refRma(mdm, 14).map((v, i) => (100 * v) / tr[i]!)
    const dx = plus.map((p, i) => (Number.isNaN(p) ? nan : (100 * Math.abs(p - minus[i]!)) / (p + minus[i]!)))
    const [adx, pdi, mdi] = computeIndicator('adx', bars, { length: 14, smoothing: 14 })
    expectClose(pdi!, plus, 1e-9)
    expectClose(mdi!, minus, 1e-9)
    expectClose(adx!, refRma(dx, 14), 1e-9)
    expect(Number.isNaN(adx![26])).toBe(true)
    expect(Number.isNaN(adx![27])).toBe(false)
  })
  it('OBV known values', () => {
    const s = closesSeries([10, 11, 10.5, 10.5, 12], [100, 200, 300, 400, 500])
    expectClose(computeIndicator('obv', s)[0]!, [0, 200, -100, -100, 400])
  })
  it('CCI matches reference', () => {
    const tp = C.map((c, i) => (H[i]! + L[i]! + c) / 3)
    const ma = refSma(tp, 20)
    const ref = tp.map((v, i) => {
      if (i < 19) return nan
      const md = tp.slice(i - 19, i + 1).reduce((a, b) => a + Math.abs(b - ma[i]!), 0) / 20
      return (v - ma[i]!) / (0.015 * md)
    })
    expectClose(computeIndicator('cci', bars, { length: 20 })[0]!, ref, 1e-9)
  })
})

describe('bands and channels', () => {
  it('Bollinger Bands use population stdev', () => {
    const s = closesSeries([2, 4, 4, 4, 5, 5, 7, 9])
    const [basis, upper, lower] = computeIndicator('bb', s, { length: 8, mult: 2 })
    expect(basis![7]).toBe(5)
    expect(upper![7]).toBeCloseTo(9, 12) // stdev = 2
    expect(lower![7]).toBeCloseTo(1, 12)
  })
  it('Keltner = EMA ± mult × ATR', () => {
    const [b, u, l] = computeIndicator('keltner', bars, { length: 20, mult: 2, atrLength: 10 })
    const e = refEma(C, 20), atr = refRma(refTr(true), 10)
    expectClose(b!, e, 1e-9)
    expectClose(u!, e.map((v, i) => v + 2 * atr[i]!), 1e-9)
    expectClose(l!, e.map((v, i) => v - 2 * atr[i]!), 1e-9)
  })
  it('Donchian known values', () => {
    const s = seriesOf([
      { time: 1, open: 1, high: 5, low: 1, close: 2 },
      { time: 2, open: 2, high: 4, low: 0, close: 3 },
      { time: 3, open: 3, high: 6, low: 2, close: 4 }
    ])
    const [mid, up, lo] = computeIndicator('donchian', s, { length: 2 })
    expectClose(up!, [nan, 5, 6])
    expectClose(lo!, [nan, 0, 0])
    expectClose(mid!, [nan, 2.5, 3])
  })
  it('VWAP is session anchored', () => {
    const s = seriesOf([
      { time: 1, open: 10, high: 12, low: 9, close: 9, volume: 100 }, // hlc3 10
      { time: 2, open: 10, high: 14, low: 13, close: 15, volume: 300 }, // hlc3 14
      { time: 3, open: 20, high: 21, low: 19, close: 20, volume: 50 } // new session, hlc3 20
    ])
    const flags = new Uint8Array(s.capacity)
    flags[0] = FLAG_SESSION_START
    flags[2] = FLAG_SESSION_START
    const [vw] = computeIndicator('vwap', s, {}, flags)
    expectClose(vw!, [10, (10 * 100 + 14 * 300) / 400, 20])
  })
})

describe('trend overlays', () => {
  it('Ichimoku lines are Donchian midpoints', () => {
    const [conv, base, lag, a, b] = computeIndicator('ichimoku', bars)
    const mid = (i: number, p: number) => (i < p - 1 ? nan : (Math.max(...H.slice(i - p + 1, i + 1)) + Math.min(...L.slice(i - p + 1, i + 1))) / 2)
    for (const i of [51, 120, 250, 399]) {
      expect(conv![i]).toBeCloseTo(mid(i, 9), 12)
      expect(base![i]).toBeCloseTo(mid(i, 26), 12)
      expect(b![i]).toBeCloseTo(mid(i, 52), 12)
      expect(a![i]).toBeCloseTo((mid(i, 9) + mid(i, 26)) / 2, 12)
      expect(lag![i]).toBe(C[i])
    }
    const outs = getIndicator('ichimoku')!.outputs(getIndicator('ichimoku')!.defaults, darkTheme)
    expect(outs[3]!.offset).toBe(25)
    expect(outs[2]!.offset).toBe(-25)
  })
  it('Supertrend flips with the trend and stays on the correct side', () => {
    const up = Array.from({ length: 60 }, (_, i) => 100 + i)
    const down = Array.from({ length: 60 }, (_, i) => 159 - i * 1.5)
    const closes = [...up, ...down]
    const s = seriesOf(closes.map((c, i) => ({ time: i, open: c, high: c + 0.5, low: c - 0.5, close: c })))
    const [u, d] = computeIndicator('supertrend', s, { length: 10, factor: 3 })
    expect(Number.isNaN(u![50])).toBe(false) // uptrend line present
    expect(u![50]!).toBeLessThan(closes[50]!)
    expect(Number.isNaN(d![115])).toBe(false) // downtrend after the turn
    expect(d![115]!).toBeGreaterThan(closes[115]!)
    for (let i = 10; i < closes.length; i++) expect(Number.isNaN(u![i]!) !== Number.isNaN(d![i]!)).toBe(true)
  })
  it('Parabolic SAR first value and accelerating uptrend', () => {
    const s = seriesOf(Array.from({ length: 30 }, (_, i) => ({ time: i, open: 10 + i, high: 11 + i, low: 9 + i, close: 10.5 + i })))
    const [sar] = computeIndicator('psar', s)
    expect(sar![0]).toBeNaN()
    expect(sar![1]).toBe(9) // low[0]
    // bar 2: 9 + 0.04*(12-9) = 9.12, capped by low[1]=10 and low[0]=9 → 9
    expect(sar![2]).toBeCloseTo(9, 12)
    for (let i = 3; i < 30; i++) {
      expect(sar![i]!).toBeLessThan(s.low[i]!)
      expect(sar![i]!).toBeGreaterThanOrEqual(sar![i - 1]!)
    }
  })
  it('Parabolic SAR matches a TradingView-port reference on random data', () => {
    const ref: number[] = [nan]
    let result = nan, maxMin = nan, acc = nan, below = false
    for (let i = 1; i < C.length; i++) {
      let first = false
      if (i === 1) {
        below = C[1]! > C[0]!
        maxMin = below ? H[1]! : L[1]!
        result = below ? L[0]! : H[0]!
        first = true
        acc = 0.02
      }
      result = result + acc * (maxMin - result)
      if (below) {
        if (result > L[i]!) { first = true; below = false; result = Math.max(H[i]!, maxMin); maxMin = L[i]!; acc = 0.02 }
      } else if (result < H[i]!) { first = true; below = true; result = Math.min(L[i]!, maxMin); maxMin = H[i]!; acc = 0.02 }
      if (!first) {
        if (below) { if (H[i]! > maxMin) { maxMin = H[i]!; acc = Math.min(acc + 0.02, 0.2) } }
        else if (L[i]! < maxMin) { maxMin = L[i]!; acc = Math.min(acc + 0.02, 0.2) }
      }
      if (below) { result = Math.min(result, L[i - 1]!); if (i > 1) result = Math.min(result, L[i - 2]!) }
      else { result = Math.max(result, H[i - 1]!); if (i > 1) result = Math.max(result, H[i - 2]!) }
      ref.push(result)
    }
    expectClose(computeIndicator('psar', bars)[0]!, ref, 1e-12)
  })
})

describe('volume profile', () => {
  it('distributes volume, finds POC and value area', () => {
    const s = seriesOf([
      { time: 1, open: 0, high: 10, low: 0, close: 10, volume: 100 }, // spans all 10 rows, up
      { time: 2, open: 5.5, high: 5.5, low: 5.5, close: 5, volume: 900 } // row 5, down
    ])
    const r = computeVolumeProfile(s, 0, 1, 10, 0.7, emptyVolumeProfile())
    expect(r.total).toBe(1000)
    expect(r.poc).toBe(5)
    expect(r.up[0]).toBeCloseTo(10, 12)
    expect(r.down[5]).toBe(900)
    expect(r.vaLow).toBe(5)
    expect(r.vaHigh).toBe(5) // 910 / 1000 ≥ 70 %
  })
})

describe('incremental computation', () => {
  const all = randomBars(300, 11)
  for (const def of listIndicators()) {
    it(`${def.type}: streaming updates equal a full recompute`, () => {
      const full = computeIndicator(def.type, seriesOf(all))
      const live = new BarSeries()
      live.setBars(all.slice(0, 200))
      const inst = new IndicatorInstance('x', def, undefined, undefined, false, darkTheme)
      inst.update(live, new Uint8Array(live.capacity), 0)
      live.markClean()
      for (let i = 200; i < 300; i++) {
        const b = all[i]!
        // a partial bar first, then the final one, like a live feed
        live.update({ ...b, close: b.open, high: Math.max(b.open, b.low), volume: 1 })
        inst.update(live, new Uint8Array(live.capacity), live.dirtyFrom)
        live.markClean()
        live.update(b)
        inst.update(live, new Uint8Array(live.capacity), live.dirtyFrom)
        live.markClean()
      }
      inst.out.forEach((o, k) => expectClose(o.subarray(0, 300), full[k]!, 1e-7))
    })
  }
})
