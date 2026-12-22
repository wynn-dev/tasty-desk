// Dense-table benchmark (test builds only): three dense watchlists side by
// side (the desk's widest case), every row streaming. `mode` picks native text
// rows or the Skia canvas grid; the rate is ~900 quote updates/s, coalesced
// per frame like the live feed. Frame pacing is measured in-app with a rAF
// histogram and by `one test --fps` (CPU). See docs/PERFORMANCE.md.
import { useEffect, useState } from 'react'
import { watchlists } from '../lib/data'
import { injectQuote, stats } from '../lib/quotes'
import { settings } from '../lib/state'
import { useStore } from '../lib/store'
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
}

export function Bench({ mode, seconds = 10, rate = 900 }: { mode: 'text' | 'canvas'; seconds?: number; rate?: number }) {
  const [result, setResult] = useState<FrameStats | null>(null)
  const grid = useStore(settings, (s) => s.grid)
  useEffect(() => {
    settings.set((s) => ({ ...s, grid: mode }))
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
      if (t - t0 < seconds * 1000) raf = requestAnimationFrame(tick)
      else {
        clearInterval(feed)
        const s = gaps.slice().sort((a, b) => a - b)
        const q = (p: number) => Number((s[Math.min(s.length - 1, Math.floor(p * s.length))] ?? 0).toFixed(1))
        const total = gaps.reduce((a, b) => a + b, 0)
        setResult({
          frames: gaps.length,
          fps: Number(((gaps.length / total) * 1000).toFixed(1)),
          p50: q(0.5),
          p95: q(0.95),
          p99: q(0.99),
          over25: gaps.filter((g) => g > 25).length,
          updatesPerSec: Math.round(((stats.updates - u0) / (t - t0)) * 1000)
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
  }, [mode, seconds, rate])
  return (
    <div className="td">
      <div className="row" style={{ height: 30, gap: 12, padding: '0 12px', paddingTop: 'env(safe-area-inset-top, 0px)' }}>
        <span className="lbl">bench · {grid}</span>
        <span className="mono" data-testid="bench-result">
          {result ? JSON.stringify(result) : 'running'}
        </span>
      </div>
      <div className="row grow" style={{ alignItems: 'stretch', gap: 1 }}>
        <div className="col grow"><Watchlist dense testID="w1" /></div>
        <div className="col grow"><Watchlist dense testID="w2" /></div>
        <div className="col grow"><Watchlist dense testID="w3" /></div>
      </div>
    </div>
  )
}
