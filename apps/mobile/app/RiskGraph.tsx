// What the picked legs make or lose over the price of what they are on: at the
// first expiration in amber over its green and red ground, today dashed. Under
// it the most they make, the most they lose and where they break even.
import * as UI from 'one/ui'
import { useMemo, useRef, type RefObject } from 'react'
import { money, px } from '../lib/format'
import { riskCurve, type RiskCurve, type RiskMarket } from '../lib/options'
import { riskInputOf } from '../lib/risk'
import { AXIS, graphHeight, PLOT } from '../lib/riskFit'
import { barText, pt, useTextScale } from '../lib/textScale'
import type { TicketDraft } from '../lib/ticket'
import { Empty } from './bits'
import { useSize } from './size'
import { usePalette } from './theme'
import type { SkContext } from './grid/CanvasGrid'
import { box, dashed, label, line, polygon, polyline, textWidth, type Points } from './grid/ink'
import { ACCENT, type GridPalette } from './grid/textCache'

const limit = (v?: number | null) => (v === null ? 'No limit' : v === undefined ? '–' : money(Math.abs(v), 0))

/** `plot`: its height where there is less room for it (lib/riskFit.ts), 0 for the figures alone. `bare`: without them. `box`: around the graph, for whoever measures it. */
export function RiskGraph({ draft, spot, market, plot = PLOT, bare, box }: { draft: TicketDraft; spot?: number; market: RiskMarket; plot?: number; bare?: boolean; box?: RefObject<HTMLDivElement | null> }) {
  const pal = usePalette()
  const k = barText(useTextScale())
  const own = useRef<HTMLDivElement | null>(null)
  const host = box ?? own
  const { w } = useSize(host)
  const curve = useMemo<RiskCurve | null>(() => {
    const input = riskInputOf(draft, spot, market)
    return input && riskCurve(input)
  }, [draft, spot, market])
  const h = graphHeight(plot, k)
  const figures: [string, string, string][] = [
    ['Most you make', curve ? limit(curve.maxProfit) : '–', 'up'],
    ['Most you lose', curve ? limit(curve.maxLoss) : '–', 'down'],
    ['Breakeven', curve?.breakevens.map((b) => px(b)).join(' and ') || '–', '']
  ]
  return (
    <div className="col bar" style={{ flex: 'none' }} data-testid="risk-graph">
      {plot ? (
        <div ref={host} style={{ height: h }}>
          {w > 0 && curve && spot !== undefined ? (
            <div data-testid="risk-plot">
              <UI.Canvas width={w} height={h} draw={(c) => (c.save(), c.scale(k, k), paintRisk(c, curve, spot, w / k, plot, pal), c.restore())} />
            </div>
          ) : w > 0 ? (
            <Empty>Waiting for prices</Empty>
          ) : null}
        </div>
      ) : null}
      {bare ? null : (
        <div className="row" style={{ justifyContent: 'space-between', alignItems: 'flex-start', gap: 12, paddingTop: 6 }}>
          {figures.map(([name, value, tone]) => (
            <div key={name} className="col" style={{ gap: 1 }}>
              <span className="muted" style={{ fontSize: pt(12) }}>
                {name}
              </span>
              <span className={tone} style={{ fontSize: pt(16), fontWeight: 600 }}>
                {value}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

/** The line cut where it crosses zero, so each part of the ground under it is of one colour. */
function parts(r: RiskCurve): { gain: boolean; pts: [number, number][] }[] {
  const out: { gain: boolean; pts: [number, number][] }[] = []
  r.xs.forEach((x, i) => {
    const v = r.expiry[i]
    const now = out[out.length - 1]
    if (now && v !== 0 && now.gain !== v > 0) {
      const [x0, v0] = [r.xs[i - 1], r.expiry[i - 1]]
      const zero = x0 + ((x - x0) * -v0) / (v - v0)
      now.pts.push([zero, 0])
      out.push({ gain: v > 0, pts: [[zero, 0], [x, v]] })
    } else if (now) now.pts.push([x, v])
    else out.push({ gain: v > 0, pts: [[x, v]] })
  })
  return out
}

function paintRisk(c: SkContext, r: RiskCurve, spot: number, w: number, plot: number, pal: GridPalette) {
  const all = [...r.expiry, ...r.today, 0]
  const lo = Math.min(...all)
  const span = Math.max(...all) - lo || 1
  const [x0, x1] = [r.xs[0], r.xs[r.xs.length - 1]]
  const X = (s: number) => ((s - x0) / (x1 - x0)) * w
  const Y = (v: number) => 4 + (1 - (v - lo) / span) * (plot - 8)
  for (const p of parts(r)) {
    const [a, b] = [p.pts[0][0], p.pts[p.pts.length - 1][0]]
    polygon(c, [[X(a), Y(0)], ...p.pts.map(([x, v]) => [X(x), Y(v)] as const), [X(b), Y(0)]], p.gain ? pal.up : pal.down, 0.28)
  }
  box(c, 0, Y(0) - 0.5, w, 1, pal.faint, 0.6)
  line(c, X(spot), 0, X(spot), plot, pal.muted, 1)
  const curve = (ys: number[]): Points => ys.map((v, i) => [X(r.xs[i]), Y(v)])
  polyline(c, dashed(curve(r.today), 4, 4), pal.muted, 1.25)
  polyline(c, curve(r.expiry), ACCENT.fill, 2)

  // the price is always named, then where it breaks even, then the ends where they fit
  const taken: [number, number][] = []
  const name = (s: number, tone: string, weight = 500) => {
    const text = px(s)
    const half = textWidth(text, 12, weight) / 2
    const x = Math.max(half, Math.min(w - half, X(s)))
    if (taken.some(([a, b]) => x + half + 8 > a && x - half - 8 < b)) return
    taken.push([x - half, x + half])
    label(c, text, x, plot + AXIS / 2 + 2, tone, 12, 'center', weight)
  }
  name(spot, pal.strong, 600)
  for (const b of r.breakevens) name(b, pal.accent, 600)
  name(x0, pal.muted)
  name(x1, pal.muted)
}
