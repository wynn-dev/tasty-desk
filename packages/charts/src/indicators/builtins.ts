/**
 * Built-in indicators. Formulas follow TradingView's built-ins (Pine `ta.*`) so values
 * match what traders expect. Each `compute` is incremental (see math.ts).
 */
import { FLAG_SESSION_START } from '../core/time.ts'
import type { BarColumns } from '../core/series.ts'
import { ema, fillSource, highest, lowest, rma, sma, sourceAt, stdev, trueRange, wma } from './math.ts'
import type { IndicatorDef, ParamSpec, Source } from './types.ts'

const SRC: ParamSpec = { key: 'source', label: 'Source', kind: 'source' }
function lengthParam(key = 'length', label = 'Length'): ParamSpec {
  return { key, label, kind: 'int', min: 1, max: 2000 }
}
function multParam(key = 'mult', label = 'Multiplier'): ParamSpec {
  return { key, label, kind: 'float', min: 0, max: 50, step: 0.1 }
}

// ---------------------------------------------------------------------------
// Moving averages

type MaP = { length: number; source: Source }

function maDef(type: string, name: string, fn: typeof sma, length: number, color: number): IndicatorDef<MaP> {
  return {
    type,
    name,
    placement: 'overlay',
    defaults: { length, source: 'close' },
    params: [lengthParam(), SRC],
    states: 1,
    label: (p) => `${type.toUpperCase()} ${p.length}${p.source !== 'close' ? ' ' + p.source : ''}`,
    outputs: (_p, t) => [{ key: 'ma', name: type.toUpperCase(), style: 'line', color: t.palette[color]!, width: 1.5 }],
    compute({ bars, from, params, out, state }) {
      fillSource(bars, params.source, state[0]!, from)
      fn(state[0]!, out[0]!, from, bars.length, params.length)
    }
  }
}

export const SMA = maDef('sma', 'Simple Moving Average', sma, 20, 0)
export const EMA = maDef('ema', 'Exponential Moving Average', ema, 21, 1)
export const WMA = maDef('wma', 'Weighted Moving Average', wma, 20, 2)

// ---------------------------------------------------------------------------
// VWAP, session anchored

export const VWAP: IndicatorDef<{ source: Source; bands: number }> = {
  type: 'vwap',
  name: 'VWAP (session)',
  placement: 'overlay',
  defaults: { source: 'hlc3', bands: 0 },
  params: [SRC, multParam('bands', 'Band ×σ')],
  states: 3,
  label: (p) => (p.bands > 0 ? `VWAP ${p.bands}σ` : 'VWAP'),
  outputs: (_p, t) => [
    { key: 'vwap', name: 'VWAP', style: 'line', color: t.palette[0]!, width: 1.5 },
    { key: 'upper', name: 'Upper', style: 'line', color: t.palette[5]!, legend: false },
    { key: 'lower', name: 'Lower', style: 'line', color: t.palette[5]!, legend: false }
  ],
  compute({ bars, flags, from, params, out, state }) {
    const [pv, vv, p2v] = state as [Float64Array, Float64Array, Float64Array]
    for (let i = from; i < bars.length; i++) {
      const price = sourceAt(bars, params.source, i)
      const v = bars.volume[i]!
      const reset = i === 0 || (flags[i]! & FLAG_SESSION_START) !== 0
      pv[i] = (reset ? 0 : pv[i - 1]!) + price * v
      vv[i] = (reset ? 0 : vv[i - 1]!) + v
      p2v[i] = (reset ? 0 : p2v[i - 1]!) + price * price * v
      const vw = vv[i]! > 0 ? pv[i]! / vv[i]! : price
      out[0]![i] = vw
      if (params.bands > 0 && vv[i]! > 0) {
        const sd = Math.sqrt(Math.max(0, p2v[i]! / vv[i]! - vw * vw))
        out[1]![i] = vw + params.bands * sd
        out[2]![i] = vw - params.bands * sd
      } else {
        out[1]![i] = NaN
        out[2]![i] = NaN
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Bands and channels

export const BB: IndicatorDef<{ length: number; mult: number; source: Source }> = {
  type: 'bb',
  name: 'Bollinger Bands',
  placement: 'overlay',
  defaults: { length: 20, mult: 2, source: 'close' },
  params: [lengthParam(), multParam('mult', 'StdDev'), SRC],
  states: 2,
  label: (p) => `BB ${p.length} ${p.mult}`,
  outputs: (_p, t) => [
    { key: 'basis', name: 'Basis', style: 'line', color: t.palette[0]! },
    { key: 'upper', name: 'Upper', style: 'line', color: t.palette[5]! },
    { key: 'lower', name: 'Lower', style: 'line', color: t.palette[5]! }
  ],
  fills: () => [{ a: 1, b: 2, color: 'rgba(200,200,200,0.05)' }],
  compute({ bars, from, params, out, state }) {
    const n = bars.length
    const [src, dev] = state as [Float64Array, Float64Array]
    fillSource(bars, params.source, src, from)
    sma(src, out[0]!, from, n, params.length)
    stdev(src, out[0]!, dev, from, n, params.length)
    for (let i = from; i < n; i++) {
      out[1]![i] = out[0]![i]! + params.mult * dev[i]!
      out[2]![i] = out[0]![i]! - params.mult * dev[i]!
    }
  }
}

export const KELTNER: IndicatorDef<{ length: number; mult: number; atrLength: number }> = {
  type: 'keltner',
  name: 'Keltner Channels',
  placement: 'overlay',
  defaults: { length: 20, mult: 2, atrLength: 10 },
  params: [lengthParam(), multParam(), lengthParam('atrLength', 'ATR length')],
  states: 3,
  label: (p) => `KC ${p.length} ${p.mult}`,
  outputs: (_p, t) => [
    { key: 'basis', name: 'Basis', style: 'line', color: t.palette[2]! },
    { key: 'upper', name: 'Upper', style: 'line', color: t.palette[5]! },
    { key: 'lower', name: 'Lower', style: 'line', color: t.palette[5]! }
  ],
  fills: () => [{ a: 1, b: 2, color: 'rgba(196,122,74,0.05)' }],
  compute({ bars, from, params, out, state }) {
    const n = bars.length
    const [src, tr, atr] = state as [Float64Array, Float64Array, Float64Array]
    fillSource(bars, 'close', src, from)
    ema(src, out[0]!, from, n, params.length)
    trueRange(bars, tr, from, true)
    rma(tr, atr, from, n, params.atrLength)
    for (let i = from; i < n; i++) {
      out[1]![i] = out[0]![i]! + params.mult * atr[i]!
      out[2]![i] = out[0]![i]! - params.mult * atr[i]!
    }
  }
}

export const DONCHIAN: IndicatorDef<{ length: number }> = {
  type: 'donchian',
  name: 'Donchian Channels',
  placement: 'overlay',
  defaults: { length: 20 },
  params: [lengthParam()],
  label: (p) => `DC ${p.length}`,
  outputs: (_p, t) => [
    { key: 'basis', name: 'Basis', style: 'line', color: t.palette[3]! },
    { key: 'upper', name: 'Upper', style: 'line', color: t.palette[5]! },
    { key: 'lower', name: 'Lower', style: 'line', color: t.palette[5]! }
  ],
  fills: () => [{ a: 1, b: 2, color: 'rgba(168,163,90,0.05)' }],
  compute({ bars, from, params, out }) {
    const p = params.length
    for (let i = from; i < bars.length; i++) {
      if (i < p - 1) {
        out[0]![i] = out[1]![i] = out[2]![i] = NaN
        continue
      }
      const hi = highest(bars.high as Float64Array, i, p)
      const lo = lowest(bars.low as Float64Array, i, p)
      out[1]![i] = hi
      out[2]![i] = lo
      out[0]![i] = (hi + lo) / 2
    }
  }
}

// ---------------------------------------------------------------------------
// Oscillators

export const RSI: IndicatorDef<{ length: number; source: Source }> = {
  type: 'rsi',
  name: 'Relative Strength Index',
  placement: 'pane',
  defaults: { length: 14, source: 'close' },
  params: [lengthParam(), SRC],
  states: 4,
  range: [0, 100],
  format: 'fixed2',
  label: (p) => `RSI ${p.length}`,
  outputs: (_p, t) => [{ key: 'rsi', name: 'RSI', style: 'line', color: t.palette[4]!, width: 1.5 }],
  levels: () => [{ value: 70 }, { value: 50 }, { value: 30 }],
  compute({ bars, from, params, out, state }) {
    const n = bars.length
    const [gain, loss, ag, al] = state as [Float64Array, Float64Array, Float64Array, Float64Array]
    for (let i = from; i < n; i++) {
      if (i === 0) {
        gain[i] = loss[i] = NaN
        continue
      }
      const d = sourceAt(bars, params.source, i) - sourceAt(bars, params.source, i - 1)
      gain[i] = d > 0 ? d : 0
      loss[i] = d < 0 ? -d : 0
    }
    rma(gain, ag, from, n, params.length)
    rma(loss, al, from, n, params.length)
    for (let i = from; i < n; i++) {
      const g = ag[i]!, l = al[i]!
      out[0]![i] = g !== g ? NaN : l === 0 ? 100 : g === 0 ? 0 : 100 - 100 / (1 + g / l)
    }
  }
}

export const MACD: IndicatorDef<{ fast: number; slow: number; signal: number; source: Source }> = {
  type: 'macd',
  name: 'MACD',
  placement: 'pane',
  defaults: { fast: 12, slow: 26, signal: 9, source: 'close' },
  params: [lengthParam('fast', 'Fast'), lengthParam('slow', 'Slow'), lengthParam('signal', 'Signal'), SRC],
  states: 3,
  format: 'fixed2',
  label: (p) => `MACD ${p.fast} ${p.slow} ${p.signal}`,
  outputs: (_p, t) => [
    { key: 'hist', name: 'Hist', style: 'histogram', color: t.upDim, colorUp: t.upDim, colorDown: t.downDim },
    { key: 'macd', name: 'MACD', style: 'line', color: t.palette[1]!, width: 1.5 },
    { key: 'signal', name: 'Signal', style: 'line', color: t.palette[0]!, width: 1.5 }
  ],
  levels: () => [{ value: 0 }],
  compute({ bars, from, params, out, state }) {
    const n = bars.length
    const [src, f, s] = state as [Float64Array, Float64Array, Float64Array]
    fillSource(bars, params.source, src, from)
    ema(src, f, from, n, params.fast)
    ema(src, s, from, n, params.slow)
    for (let i = from; i < n; i++) out[1]![i] = f[i]! - s[i]!
    ema(out[1]!, out[2]!, from, n, params.signal)
    for (let i = from; i < n; i++) out[0]![i] = out[1]![i]! - out[2]![i]!
  }
}

export const STOCH: IndicatorDef<{ k: number; smoothK: number; d: number }> = {
  type: 'stoch',
  name: 'Stochastic',
  placement: 'pane',
  defaults: { k: 14, smoothK: 1, d: 3 },
  params: [lengthParam('k', '%K length'), lengthParam('smoothK', '%K smoothing'), lengthParam('d', '%D smoothing')],
  states: 1,
  range: [0, 100],
  format: 'fixed2',
  label: (p) => `Stoch ${p.k} ${p.smoothK} ${p.d}`,
  outputs: (_p, t) => [
    { key: 'k', name: '%K', style: 'line', color: t.palette[1]!, width: 1.5 },
    { key: 'd', name: '%D', style: 'line', color: t.palette[0]!, width: 1.5 }
  ],
  levels: () => [{ value: 80 }, { value: 20 }],
  compute({ bars, from, params, out, state }) {
    const n = bars.length
    const raw = state[0]!
    for (let i = from; i < n; i++) {
      if (i < params.k - 1) {
        raw[i] = NaN
        continue
      }
      const hh = highest(bars.high as Float64Array, i, params.k)
      const ll = lowest(bars.low as Float64Array, i, params.k)
      raw[i] = hh === ll ? 0 : (100 * (bars.close[i]! - ll)) / (hh - ll)
    }
    sma(raw, out[0]!, from, n, params.smoothK)
    sma(out[0]!, out[1]!, from, n, params.d)
  }
}

export const ATR: IndicatorDef<{ length: number }> = {
  type: 'atr',
  name: 'Average True Range',
  placement: 'pane',
  defaults: { length: 14 },
  params: [lengthParam()],
  states: 1,
  label: (p) => `ATR ${p.length}`,
  outputs: (_p, t) => [{ key: 'atr', name: 'ATR', style: 'line', color: t.palette[2]!, width: 1.5 }],
  compute({ bars, from, params, out, state }) {
    trueRange(bars, state[0]!, from, true)
    rma(state[0]!, out[0]!, from, bars.length, params.length)
  }
}

export const ADX: IndicatorDef<{ length: number; smoothing: number }> = {
  type: 'adx',
  name: 'ADX / DMI',
  placement: 'pane',
  defaults: { length: 14, smoothing: 14 },
  params: [lengthParam('length', 'DI length'), lengthParam('smoothing', 'ADX smoothing')],
  states: 7,
  format: 'fixed2',
  label: (p) => `DMI ${p.length} ${p.smoothing}`,
  outputs: (_p, t) => [
    { key: 'adx', name: 'ADX', style: 'line', color: t.palette[0]!, width: 1.5 },
    { key: 'plus', name: '+DI', style: 'line', color: t.up },
    { key: 'minus', name: '−DI', style: 'line', color: t.down }
  ],
  levels: () => [{ value: 25 }],
  compute({ bars, from, params, out, state }) {
    const n = bars.length
    const [pdm, mdm, tr, spdm, smdm, str, dx] = state as Float64Array[] as [Float64Array, Float64Array, Float64Array, Float64Array, Float64Array, Float64Array, Float64Array]
    for (let i = from; i < n; i++) {
      if (i === 0) {
        pdm[i] = mdm[i] = NaN
        continue
      }
      const up = bars.high[i]! - bars.high[i - 1]!
      const down = bars.low[i - 1]! - bars.low[i]!
      pdm[i] = up > down && up > 0 ? up : 0
      mdm[i] = down > up && down > 0 ? down : 0
    }
    trueRange(bars, tr, from, false)
    rma(pdm, spdm, from, n, params.length)
    rma(mdm, smdm, from, n, params.length)
    rma(tr, str, from, n, params.length)
    for (let i = from; i < n; i++) {
      const p = (100 * spdm[i]!) / str[i]!
      const m = (100 * smdm[i]!) / str[i]!
      out[1]![i] = p
      out[2]![i] = m
      const sum = p + m
      dx[i] = sum === 0 ? 0 : (100 * Math.abs(p - m)) / sum
    }
    rma(dx, out[0]!, from, n, params.smoothing)
  }
}

export const OBV: IndicatorDef<Record<string, never>> = {
  type: 'obv',
  name: 'On Balance Volume',
  placement: 'pane',
  defaults: {},
  params: [],
  format: 'volume',
  label: () => 'OBV',
  outputs: (_p, t) => [{ key: 'obv', name: 'OBV', style: 'line', color: t.palette[1]!, width: 1.5 }],
  compute({ bars, from, out }) {
    const o = out[0]!
    for (let i = from; i < bars.length; i++) {
      if (i === 0) {
        o[i] = 0
        continue
      }
      const d = bars.close[i]! - bars.close[i - 1]!
      o[i] = o[i - 1]! + (d > 0 ? bars.volume[i]! : d < 0 ? -bars.volume[i]! : 0)
    }
  }
}

export const CCI: IndicatorDef<{ length: number; source: Source }> = {
  type: 'cci',
  name: 'Commodity Channel Index',
  placement: 'pane',
  defaults: { length: 20, source: 'hlc3' },
  params: [lengthParam(), SRC],
  states: 2,
  format: 'fixed2',
  label: (p) => `CCI ${p.length}`,
  outputs: (_p, t) => [{ key: 'cci', name: 'CCI', style: 'line', color: t.palette[6]!, width: 1.5 }],
  levels: () => [{ value: 100 }, { value: 0 }, { value: -100 }],
  compute({ bars, from, params, out, state }) {
    const n = bars.length
    const p = params.length
    const [src, ma] = state as [Float64Array, Float64Array]
    fillSource(bars, params.source, src, from)
    sma(src, ma, from, n, p)
    for (let i = from; i < n; i++) {
      const m = ma[i]!
      if (m !== m) {
        out[0]![i] = NaN
        continue
      }
      let dev = 0
      for (let k = 0; k < p; k++) dev += Math.abs(src[i - k]! - m)
      dev /= p
      out[0]![i] = dev === 0 ? 0 : (src[i]! - m) / (0.015 * dev)
    }
  }
}

// ---------------------------------------------------------------------------
// Trend overlays

export const ICHIMOKU: IndicatorDef<{ conversion: number; base: number; spanB: number; displacement: number }> = {
  type: 'ichimoku',
  name: 'Ichimoku Cloud',
  placement: 'overlay',
  defaults: { conversion: 9, base: 26, spanB: 52, displacement: 26 },
  params: [lengthParam('conversion', 'Conversion'), lengthParam('base', 'Base'), lengthParam('spanB', 'Span B'), lengthParam('displacement', 'Displacement')],
  label: (p) => `Ichimoku ${p.conversion} ${p.base} ${p.spanB} ${p.displacement}`,
  outputs: (p, t) => [
    { key: 'conversion', name: 'Conv', style: 'line', color: t.palette[1]! },
    { key: 'base', name: 'Base', style: 'line', color: t.palette[2]! },
    { key: 'lagging', name: 'Lag', style: 'line', color: t.palette[5]!, offset: -(p.displacement - 1) },
    { key: 'spanA', name: 'A', style: 'line', color: 'rgba(38,182,124,0.7)', offset: p.displacement - 1 },
    { key: 'spanB', name: 'B', style: 'line', color: 'rgba(240,68,79,0.7)', offset: p.displacement - 1 }
  ],
  fills: () => [{ a: 3, b: 4, color: 'rgba(38,182,124,0.10)', colorAlt: 'rgba(240,68,79,0.10)' }],
  compute({ bars, from, params, out }) {
    const H = bars.high as Float64Array
    const L = bars.low as Float64Array
    const mid = (i: number, p: number) => (i < p - 1 ? NaN : (highest(H, i, p) + lowest(L, i, p)) / 2)
    for (let i = from; i < bars.length; i++) {
      const c = mid(i, params.conversion)
      const b = mid(i, params.base)
      out[0]![i] = c
      out[1]![i] = b
      out[2]![i] = bars.close[i]!
      out[3]![i] = (c + b) / 2
      out[4]![i] = mid(i, params.spanB)
    }
  }
}

export const SUPERTREND: IndicatorDef<{ length: number; factor: number }> = {
  type: 'supertrend',
  name: 'Supertrend',
  placement: 'overlay',
  defaults: { length: 10, factor: 3 },
  params: [lengthParam('length', 'ATR length'), multParam('factor', 'Factor')],
  states: 5,
  label: (p) => `Supertrend ${p.length} ${p.factor}`,
  outputs: (_p, t) => [
    { key: 'up', name: 'Up', style: 'step', color: t.up, width: 1.5 },
    { key: 'down', name: 'Down', style: 'step', color: t.down, width: 1.5 }
  ],
  compute({ bars, from, params, out, state }) {
    const n = bars.length
    const [tr, atr, lower, upper, st] = state as [Float64Array, Float64Array, Float64Array, Float64Array, Float64Array]
    trueRange(bars, tr, from, true)
    rma(tr, atr, from, n, params.length)
    for (let i = from; i < n; i++) {
      const a = atr[i]!
      if (a !== a) {
        lower[i] = upper[i] = st[i] = NaN
        out[0]![i] = out[1]![i] = NaN
        continue
      }
      const hl2 = (bars.high[i]! + bars.low[i]!) / 2
      let lb = hl2 - params.factor * a
      let ub = hl2 + params.factor * a
      const pl = i > 0 && lower[i - 1] === lower[i - 1] ? lower[i - 1]! : 0
      const pu = i > 0 && upper[i - 1] === upper[i - 1] ? upper[i - 1]! : 0
      const pc = i > 0 ? bars.close[i - 1]! : NaN
      lb = lb > pl || pc < pl ? lb : pl
      ub = ub < pu || pc > pu ? ub : pu
      const c = bars.close[i]!
      let dir: number
      const prevAtr = i > 0 ? atr[i - 1]! : NaN
      if (prevAtr !== prevAtr) dir = 1
      else if (st[i - 1] === pu) dir = c > ub ? -1 : 1
      else dir = c < lb ? 1 : -1
      lower[i] = lb
      upper[i] = ub
      st[i] = dir === -1 ? lb : ub
      out[0]![i] = dir === -1 ? lb : NaN
      out[1]![i] = dir === 1 ? ub : NaN
    }
  }
}

export const PSAR: IndicatorDef<{ start: number; increment: number; maximum: number }> = {
  type: 'psar',
  name: 'Parabolic SAR',
  placement: 'overlay',
  defaults: { start: 0.02, increment: 0.02, maximum: 0.2 },
  params: [multParam('start', 'Start'), multParam('increment', 'Increment'), multParam('maximum', 'Maximum')],
  states: 3,
  label: (p) => `SAR ${p.start} ${p.increment} ${p.maximum}`,
  outputs: (_p, t) => [{ key: 'sar', name: 'SAR', style: 'dots', color: t.palette[0]! }],
  compute({ bars, from, params, out, state }) {
    const [maxMinA, accA, belowA] = state as [Float64Array, Float64Array, Float64Array]
    const H = bars.high, L = bars.low, C = bars.close
    for (let i = from; i < bars.length; i++) {
      if (i === 0) {
        out[0]![i] = NaN
        maxMinA[i] = accA[i] = belowA[i] = NaN
        continue
      }
      let result: number, maxMin: number, acc: number, below: boolean
      let firstTrendBar = false
      if (i === 1) {
        below = C[1]! > C[0]!
        maxMin = below ? H[1]! : L[1]!
        result = below ? L[0]! : H[0]!
        firstTrendBar = true
        acc = params.start
      } else {
        result = out[0]![i - 1]!
        maxMin = maxMinA[i - 1]!
        acc = accA[i - 1]!
        below = belowA[i - 1] === 1
      }
      result = result + acc * (maxMin - result)
      if (below) {
        if (result > L[i]!) {
          firstTrendBar = true
          below = false
          result = Math.max(H[i]!, maxMin)
          maxMin = L[i]!
          acc = params.start
        }
      } else if (result < H[i]!) {
        firstTrendBar = true
        below = true
        result = Math.min(L[i]!, maxMin)
        maxMin = H[i]!
        acc = params.start
      }
      if (!firstTrendBar) {
        if (below) {
          if (H[i]! > maxMin) {
            maxMin = H[i]!
            acc = Math.min(acc + params.increment, params.maximum)
          }
        } else if (L[i]! < maxMin) {
          maxMin = L[i]!
          acc = Math.min(acc + params.increment, params.maximum)
        }
      }
      if (below) {
        result = Math.min(result, L[i - 1]!)
        if (i > 1) result = Math.min(result, L[i - 2]!)
      } else {
        result = Math.max(result, H[i - 1]!)
        if (i > 1) result = Math.max(result, H[i - 2]!)
      }
      out[0]![i] = result
      maxMinA[i] = maxMin
      accA[i] = acc
      belowA[i] = below ? 1 : 0
    }
  }
}

// ---------------------------------------------------------------------------
// Volume profile, visible range

export interface VolumeProfileResult {
  rows: number
  lo: number
  hi: number
  up: Float64Array
  down: Float64Array
  poc: number
  vaLow: number
  vaHigh: number
  total: number
}

/**
 * Distribute each bar's volume evenly over the price rows its high–low range covers;
 * value area grows from the point of control toward the larger neighbour until it holds
 * `valueArea` of the total. Writes into `res` (reuses its arrays when large enough).
 */
export function computeVolumeProfile(bars: BarColumns, from: number, to: number, rows: number, valueArea: number, res: VolumeProfileResult): VolumeProfileResult {
  if (res.up.length < rows) {
    res.up = new Float64Array(rows)
    res.down = new Float64Array(rows)
  }
  res.rows = rows
  res.up.fill(0, 0, rows)
  res.down.fill(0, 0, rows)
  let lo = Infinity, hi = -Infinity
  for (let i = from; i <= to; i++) {
    if (bars.low[i]! < lo) lo = bars.low[i]!
    if (bars.high[i]! > hi) hi = bars.high[i]!
  }
  res.lo = lo
  res.hi = hi
  res.total = 0
  res.poc = -1
  if (!(hi > lo)) return res
  const step = (hi - lo) / rows
  for (let i = from; i <= to; i++) {
    const v = bars.volume[i]!
    if (!(v > 0)) continue
    const a = Math.min(rows - 1, Math.floor((bars.low[i]! - lo) / step))
    const b = Math.min(rows - 1, Math.floor((bars.high[i]! - lo) / step))
    const share = v / (b - a + 1)
    const target = bars.close[i]! >= bars.open[i]! ? res.up : res.down
    for (let r = a; r <= b; r++) target[r]! += share
    res.total += v
  }
  let poc = 0
  for (let r = 1; r < rows; r++) if (res.up[r]! + res.down[r]! > res.up[poc]! + res.down[poc]!) poc = r
  res.poc = poc
  let vaLo = poc, vaHi = poc
  let acc = res.up[poc]! + res.down[poc]!
  const goal = res.total * valueArea
  while (acc < goal && (vaLo > 0 || vaHi < rows - 1)) {
    const below = vaLo > 0 ? res.up[vaLo - 1]! + res.down[vaLo - 1]! : -1
    const above = vaHi < rows - 1 ? res.up[vaHi + 1]! + res.down[vaHi + 1]! : -1
    if (above >= below) acc += res.up[++vaHi]! + res.down[vaHi]!
    else acc += res.up[--vaLo]! + res.down[vaLo]!
  }
  res.vaLow = vaLo
  res.vaHigh = vaHi
  return res
}

export function emptyVolumeProfile(): VolumeProfileResult {
  return { rows: 0, lo: 0, hi: 0, up: new Float64Array(0), down: new Float64Array(0), poc: -1, vaLow: 0, vaHigh: 0, total: 0 }
}

const vpScratch = emptyVolumeProfile()

export const VOLUME_PROFILE: IndicatorDef<{ rows: number; valueArea: number; width: number }> = {
  type: 'vprofile',
  name: 'Volume Profile (visible range)',
  placement: 'overlay',
  defaults: { rows: 32, valueArea: 0.7, width: 0.28 },
  params: [
    { key: 'rows', label: 'Rows', kind: 'int', min: 4, max: 400 },
    { key: 'valueArea', label: 'Value area', kind: 'float', min: 0.1, max: 1, step: 0.05 },
    { key: 'width', label: 'Width', kind: 'float', min: 0.05, max: 1, step: 0.05 }
  ],
  format: 'volume',
  label: (p) => `VPVR ${p.rows}`,
  outputs: () => [],
  compute() {},
  draw({ painter, theme, bars, params, from, to, left, right, toY }) {
    const r = computeVolumeProfile(bars, from, to, params.rows, params.valueArea, vpScratch)
    if (r.poc < 0) return
    const step = (r.hi - r.lo) / r.rows
    let max = 0
    for (let k = 0; k < r.rows; k++) max = Math.max(max, r.up[k]! + r.down[k]!)
    const width = (right - left) * params.width
    const pr = painter.pixelRatio
    for (let pass = 0; pass < 2; pass++) {
      for (let k = 0; k < r.rows; k++) {
        const inVa = k >= r.vaLow && k <= r.vaHigh
        const y0 = toY(r.lo + (k + 1) * step)
        const y1 = toY(r.lo + k * step)
        const h = Math.max(1 / pr, Math.abs(y1 - y0) - 1 / pr)
        const top = Math.min(y0, y1)
        const wUp = (r.up[k]! / max) * width
        const wDown = (r.down[k]! / max) * width
        if (pass === 0) {
          painter.setFillColor(inVa ? 'rgba(38,182,124,0.30)' : 'rgba(38,182,124,0.14)')
          painter.fillRect(right - wUp, top, wUp, h)
        } else {
          painter.setFillColor(inVa ? 'rgba(240,68,79,0.30)' : 'rgba(240,68,79,0.14)')
          painter.fillRect(right - wUp - wDown, top, wDown, h)
        }
      }
    }
    const yPoc = toY(r.lo + (r.poc + 0.5) * step)
    painter.setStrokeColor(theme.accent)
    painter.setLineWidth(1)
    painter.setLineDash([])
    painter.beginPath()
    const y = Math.round(yPoc * pr) / pr + 0.5 / pr
    painter.moveTo(right - width * 1.15, y)
    painter.lineTo(right, y)
    painter.stroke()
  }
}

