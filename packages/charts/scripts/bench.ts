declare const process: { memoryUsage(): { heapUsed: number } }

// Engine micro-benchmark (no rasterizer: measures the engine's own CPU per frame).
// Run: pnpm bench   (node --experimental-strip-types --expose-gc scripts/bench.ts)
import { ChartEngine } from '../src/chart/chart.ts'
import { LAYER_ALL, LAYER_MAIN, LAYER_OVERLAY } from '../src/chart/types.ts'
import { BarSeries, type Bar } from '../src/core/series.ts'
import { computeIndicator, IndicatorInstance, listIndicators } from '../src/indicators/registry.ts'
import { NullPainter } from '../src/render/recording.ts'
import { darkTheme } from '../src/render/theme.ts'

function bars(n: number): Bar[] {
  let p = 100
  let s = 7
  const r = () => ((s = (s * 16807) % 2147483647) / 2147483647)
  const out: Bar[] = []
  for (let i = 0; i < n; i++) {
    const o = p
    p = Math.max(1, p + (r() - 0.5))
    out.push({ time: 1_700_000_000 + i * 60, open: o, high: Math.max(o, p) + r() * 0.3, low: Math.min(o, p) - r() * 0.3, close: p, volume: 1000 + r() * 9000 })
  }
  return out
}

function stats(xs: number[]) {
  xs.sort((a, b) => a - b)
  const q = (f: number) => xs[Math.min(xs.length - 1, Math.floor(xs.length * f))]!
  return { median: +q(0.5).toFixed(3), p95: +q(0.95).toFixed(3), max: +q(1).toFixed(3) }
}

const gc = (globalThis as { gc?: () => void }).gc
const heap = () => (gc?.(), process.memoryUsage().heapUsed)

// ---- rendering --------------------------------------------------------------
const data = bars(20_000)
const chart = new ChartEngine({ interval: '1m', symbol: 'BENCH', now: () => (data.at(-1)!.time + 30) * 1000 })
chart.setBars(data)
chart.resize(2560, 1300)
const painter = new NullPainter(2)
const P = { background: painter, main: painter, overlay: painter }
chart.render(P)
chart.showLast(5000)
chart.render(P)
chart.render(P)

function runFrames(label: string, mask: number, frames: number, withIndicators: boolean) {
  const xs: number[] = []
  for (let k = 0; k < frames; k++) {
    chart.handleGesture({ type: 'pointer-move', x: 200 + (k % 100) * 15, y: 300, pointer: 'mouse', time: k })
    chart.invalidate(mask)
    const t = performance.now()
    chart.render(P)
    xs.push(performance.now() - t)
  }
  const h0 = heap()
  for (let k = 0; k < 500; k++) {
    chart.handleGesture({ type: 'pointer-move', x: 200 + (k % 100) * 15, y: 300, pointer: 'mouse', time: k })
    chart.invalidate(mask)
    chart.render(P)
  }
  const perFrame = gc ? Math.max(0, (heap() - h0) / 500) : NaN
  console.log(
    `${label.padEnd(44)} ${JSON.stringify(stats(xs))} ms/frame${gc ? `  retained ≈${perFrame.toFixed(0)} B/frame` : ''}${withIndicators ? '' : ''}`
  )
}

console.log(`visible bars: ${Math.round(chart.timeScale.visibleBars)}, viewport 2560x1300 @2x, NullPainter`)
runFrames('full repaint (3 layers), candles + volume', LAYER_ALL, 400, false)
runFrames('main layer only (data tick)', LAYER_MAIN, 400, false)
runFrames('overlay only (crosshair move)', LAYER_OVERLAY, 400, false)
for (const t of ['ema', 'vwap', 'bb', 'rsi', 'macd', 'ichimoku']) chart.addIndicator(t)
chart.render(P)
runFrames('full repaint + EMA/VWAP/BB/RSI/MACD/Ichimoku', LAYER_ALL, 400, true)

// streaming: update last bar + repaint main+overlay
{
  const xs: number[] = []
  const last = chart.series.bar(chart.series.length - 1)
  for (let k = 0; k < 400; k++) {
    const t = performance.now()
    chart.updateBar({ ...last, close: last.close + Math.sin(k) * 0.1 })
    chart.render(P)
    xs.push(performance.now() - t)
  }
  console.log(`${'tick → indicators → repaint (6 indicators)'.padEnd(44)} ${JSON.stringify(stats(xs))} ms/frame`)
}

// ---- indicators -------------------------------------------------------------
console.log('\nindicator full compute on 100k bars / incremental last-bar update:')
const big = new BarSeries()
big.setBars(bars(100_000))
for (const def of listIndicators()) {
  if (def.type === 'vprofile') continue
  const t0 = performance.now()
  computeIndicator(def.type, big, undefined, undefined, darkTheme)
  const full = performance.now() - t0
  const inst = new IndicatorInstance('x', def, undefined, undefined, false, darkTheme)
  inst.update(big, big.flags, 0)
  const t1 = performance.now()
  for (let k = 0; k < 1000; k++) inst.update(big, big.flags, big.length - 1)
  const inc = ((performance.now() - t1) / 1000) * 1000
  console.log(`  ${def.type.padEnd(11)} full ${full.toFixed(2).padStart(7)} ms   update ${inc.toFixed(2).padStart(6)} µs`)
}
