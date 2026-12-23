// Dense-table benchmark (test builds only): three dense watchlists side by
// side (the desk's widest case), every row streaming. `mode` picks native text
// rows or the Skia canvas grid; the rate is ~900 quote updates/s, coalesced
// per frame like the live feed. Frame pacing is measured in-app with a rAF
// histogram and by `one test --fps` (CPU). `mode=surface` turns the 3D
// volatility surface every frame under the same feed. See docs/PERFORMANCE.md.
import { normCdf, SURFACE_FLAG, type Slice } from '@tasty-desk/core/options'
import { useValue, type Value } from 'one/values'
import { useEffect, useMemo, useState } from 'react'
import { watchlists } from '../lib/data'
import { injectQuote, stats } from '../lib/quotes'
import { settings } from '../lib/state'
import { useStore } from '../lib/store'
import { useDark, usePalette } from './theme'
import { Surface3D, surfaceModel } from './vol/Surface3D'
import { Watchlist } from './Watchlist'
import './theme.css'

const N = 60
const SYMS = Array.from({ length: N }, (_, i) => `BX${String(i).padStart(2, '0')}`)

export interface FrameStats {
  frames: number
  fps: number
  p50: number
  p95: number
  p99: number
  over25: number
  updatesPerSec: number
  /** surface: time spent drawing one frame, ms */
  draw50?: number
  draw95?: number
}

export function Bench({ mode, seconds = 10, rate = 900 }: { mode: 'text' | 'canvas' | 'surface'; seconds?: number; rate?: number }) {
  const [result, setResult] = useState<FrameStats | null>(null)
  const grid = useStore(settings, (s) => s.grid)
  const spin = useValue(0)
  const [draws] = useState<number[]>(() => [])
  useEffect(() => {
    settings.set((s) => ({ ...s, grid: mode === 'text' ? 'text' : 'canvas' }))
    watchlists.set({ lists: [{ name: 'Bench', items: SYMS.map((s) => ({ symbol: s, instrumentType: 'Equity', streamerSymbol: s })) }], rev: -1 })
    const px = SYMS.map((_, i) => 50 + i * 7.3)
    // feed: every 10 ms, rate/100 random symbols move by a tick
    const perTick = Math.max(1, Math.round(rate / 100))
    const feed = setInterval(() => {
      for (let k = 0; k < perTick; k++) {
        const i = (Math.random() * N) | 0
        px[i] = Math.max(1, px[i] + (Math.random() < 0.5 ? -0.01 : 0.01) * (1 + ((Math.random() * 5) | 0)))
        const last = Number(px[i].toFixed(2))
        injectQuote(SYMS[i], { last, bid: Number((last - 0.01).toFixed(2)), ask: Number((last + 0.01).toFixed(2)), prevClose: 50 + i * 7.3, volume: 1e6 + k })
      }
    }, 10)
    // frame histogram
    const gaps: number[] = []
    let prev = 0
    let raf = 0
    const t0 = performance.now()
    const u0 = stats.updates
    const tick = (t: number) => {
      if (prev) gaps.push(t - prev)
      prev = t
      if (mode === 'surface') spin.set(t / 1500)
      if (t - t0 < seconds * 1000) raf = requestAnimationFrame(tick)
      else {
        clearInterval(feed)
        const s = gaps.slice().sort((a, b) => a - b)
        const at = (v: number[], p: number) => Number((v[Math.min(v.length - 1, Math.floor(p * v.length))] ?? 0).toFixed(1))
        const q = (p: number) => at(s, p)
        const d = draws.slice().sort((a, b) => a - b)
        const total = gaps.reduce((a, b) => a + b, 0)
        setResult({
          frames: gaps.length,
          fps: Number(((gaps.length / total) * 1000).toFixed(1)),
          p50: q(0.5),
          p95: q(0.95),
          p99: q(0.99),
          over25: gaps.filter((g) => g > 25).length,
          updatesPerSec: Math.round(((stats.updates - u0) / (t - t0)) * 1000),
          ...(d.length ? { draw50: at(d, 0.5), draw95: at(d, 0.95) } : null)
        })
      }
    }
    // let the first layout settle
    const start = setTimeout(() => (raf = requestAnimationFrame(tick)), 1000)
    return () => {
      clearInterval(feed)
      clearTimeout(start)
      cancelAnimationFrame(raf)
    }
  }, [mode, seconds, rate, spin, draws])
  return (
    <div className="td">
      <div className="row" style={{ height: 30, gap: 12, padding: '0 12px', paddingTop: 'env(safe-area-inset-top, 0px)' }}>
        <span className="lbl">bench · {grid}</span>
        {/* a control: the test runner reads the text of nothing else */}
        <button type="button" className="mono" style={{ padding: 0, border: 0, textAlign: 'left' }} data-testid="bench-result">
          {result ? JSON.stringify(result) : 'running'}
        </button>
      </div>
      {mode === 'surface' ? (
        <SpinningSurface spin={spin} draws={draws} />
      ) : (
        <div className="row grow" style={{ alignItems: 'stretch', gap: 1 }}>
          <div className="col grow"><Watchlist dense testID="w1" /></div>
          <div className="col grow"><Watchlist dense testID="w2" /></div>
          <div className="col grow"><Watchlist dense testID="w3" /></div>
        </div>
      )}
    </div>
  )
}

/** Twelve expirations of 41 strikes, the most the server sends, updated every second. */
function bumpySlices(n: number): Slice[] {
  const spot = 180 + Math.sin(n) * 0.5
  return [2, 7, 14, 21, 30, 44, 58, 90, 120, 180, 270, 365].map((days, i) => {
    const t = days / 365
    const pts = Array.from({ length: 41 }, (_, j) => {
      const z = 2 - j * 0.1
      const iv = 0.42 + 0.1 / Math.sqrt(1 + i) + 0.05 * z + 0.02 * z * z + 0.004 * Math.sin(n + j)
      const k = -z * iv * Math.sqrt(t)
      return { strike: spot * Math.exp(k), k, iv, flag: SURFACE_FLAG.live, delta: normCdf(z) }
    })
    return { key: `b${i}`, date: `2027-${String(1 + i).padStart(2, '0')}-15`, dte: days, days, t, kind: 'W' as const, spot, pts, missing: 0, state: 'live' as const }
  })
}

function SpinningSurface({ spin, draws }: { spin: Value<number>; draws: number[] }) {
  const pal = usePalette()
  const dark = useDark()
  const [n, setN] = useState(0)
  useEffect(() => {
    const t = setInterval(() => setN((v) => v + 1), 1000)
    return () => clearInterval(t)
  }, [])
  const model = useMemo(() => surfaceModel(bumpySlices(n), (s) => s.date.slice(5)), [n])
  return model ? <Surface3D model={model} selected="b4" w={440} h={440} pal={pal} dark={dark} spin={spin} onDrawn={(ms) => draws.push(ms)} /> : null
}
