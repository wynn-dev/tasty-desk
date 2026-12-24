// Risk graph for the staged trade: P/L at the first expiration (solid) and
// today (dashed, Black-Scholes with each leg's live IV) over the strikes, the
// breakevens and the expected move, with max profit and max loss.
import * as UI from 'one/ui'
import { useMemo, useRef } from 'react'
import { pnl, px } from '../lib/format'
import { riskCurve, riskLegsOf, type RiskCurve, type RiskMarket } from '../lib/options'
import { netPrices } from '../lib/pricing'
import { getQuote } from '../lib/quotes'
import { barText, useTextScale } from '../lib/textScale'
import type { TicketDraft } from '../lib/ticket'
import { Empty, Stat } from './bits'
import { useSize } from './size'
import { usePalette } from './theme'
import type { SkContext } from './grid/CanvasGrid'
import { textCache, type GridPalette } from './grid/textCache'

const limit = (v?: number | null) => (v === null ? 'Unlimited' : v === undefined ? '—' : pnl(v, 0))

export function RiskGraph({ draft, spot, market }: { draft: TicketDraft; spot?: number; market: RiskMarket }) {
  const pal = usePalette()
  const k = barText(useTextScale())
  const host = useRef<HTMLDivElement | null>(null)
  const size = useSize(host)

  const curve = useMemo<RiskCurve | null>(() => {
    if (!draft.legs.length || spot === undefined) return null
    const n = netPrices(draft)
    const unit = draft.limit ?? n?.mid.price
    if (unit === undefined) return null
    const effect = draft.legs.length > 1 ? (draft.priceEffect ?? n?.mid.effect ?? 'Debit') : draft.legs[0].side === 'buy' ? 'Debit' : 'Credit'
    const legs = riskLegsOf(draft.legs, (s) => getQuote(s)?.iv)
    return riskCurve({ legs, quantity: draft.quantity, multiplier: market.multiplier, rate: market.rate, american: market.american, netPrice: effect === 'Debit' ? unit : -unit, spot })
  }, [draft, spot, market])

  if (!curve || spot === undefined) return <Empty>Waiting for prices.</Empty>
  return (
    <div className="col grow" data-testid="risk-graph">
      <div className="paneHead">
        <span className="lbl">Risk · {draft.quantity}×</span>
        <span className="grow" />
        <span className="lbl accent">— at expiry</span>
        <span className="lbl">┄ today</span>
      </div>
      <div className="stats">
        <Stat k="Max profit" v={limit(curve.maxProfit)} cls="up" />
        <Stat k="Max loss" v={limit(curve.maxLoss)} cls="down" />
        <Stat k="Breakeven" v={curve.breakevens.map((b) => px(b)).join(' / ') || '—'} />
        <Stat k="Spot" v={px(spot)} />
      </div>
      <div ref={host} style={{ flex: 1, minHeight: 160 }}>
        {size.w > 0 && size.h > 0 ? (
          <div data-testid="risk-plot">
            <UI.Canvas width={size.w} height={size.h} draw={(c) => (c.save(), c.scale(k, k), paintRisk(c, curve, spot, size.w / k, size.h / k, pal), c.restore())} />
          </div>
        ) : null}
      </div>
    </div>
  )
}

function paintRisk(c: SkContext, r: RiskCurve, spot: number, w: number, h: number, pal: GridPalette) {
  const D = UI.Drawing
  const pad = { l: 8, r: 64, t: 12, b: 22 }
  const all = [...r.expiry, ...r.today, 0]
  const lo = Math.min(...all)
  const hi = Math.max(...all)
  const span = hi - lo || 1
  const x0 = r.xs[0]
  const x1 = r.xs[r.xs.length - 1]
  const X = (s: number) => pad.l + ((s - x0) / (x1 - x0)) * (w - pad.l - pad.r)
  const Y = (v: number) => pad.t + (1 - (v - lo) / span) * (h - pad.t - pad.b)
  const paint = D.Paint()
  paint.setAntiAlias(true)
  paint.setColor(D.Color(pal.panel))
  c.drawRect(D.XYWHRect(0, 0, w, h), paint)
  // profit / loss zones
  paint.setColor(D.Color('rgba(38,182,124,0.06)'))
  c.drawRect(D.XYWHRect(pad.l, pad.t, w - pad.l - pad.r, Y(0) - pad.t), paint)
  paint.setColor(D.Color('rgba(240,68,79,0.06)'))
  c.drawRect(D.XYWHRect(pad.l, Y(0), w - pad.l - pad.r, h - pad.b - Y(0)), paint)
  paint.setStyle(1 as never)
  paint.setStrokeWidth(1)
  paint.setColor(D.Color(pal.line))
  c.drawLine(pad.l, Y(0), w - pad.r, Y(0), paint)
  // spot and breakevens
  paint.setColor(D.Color(pal.faint))
  c.drawLine(X(spot), pad.t, X(spot), h - pad.b, paint)
  for (const b of r.breakevens) {
    paint.setColor(D.Color(pal.muted))
    c.drawLine(X(b), Y(0) - 4, X(b), Y(0) + 4, paint)
  }
  const line = (ys: number[], color: string, dashed: boolean) => {
    paint.setColor(D.Color(color))
    paint.setStrokeWidth(dashed ? 1.25 : 2)
    for (let i = 1; i < r.xs.length; i++) {
      if (dashed && i % 2) continue
      c.drawLine(X(r.xs[i - 1]), Y(ys[i - 1]), X(r.xs[i]), Y(ys[i]), paint)
    }
  }
  line(r.today, pal.muted, true)
  line(r.expiry, pal.accent, false)
  // axis labels
  const lab = (t: string, x: number, y: number, color: string) => textCache.draw(c, t, color, 10.5, 500, x, 60, y - 8, 16, 'left')
  lab(pnl(hi, 0), w - pad.r + 4, Y(hi) + 6, pal.up)
  if (Y(lo) - Y(0) > 18 && Y(0) - Y(hi) > 18) lab('0', w - pad.r + 4, Y(0), pal.muted)
  lab(pnl(lo, 0), w - pad.r + 4, Y(lo) - 6, pal.down)
  // the price is always named; an end too near to it is not
  if (X(spot) - pad.l > 76) lab(px(x0), pad.l, h - 10, pal.faint)
  lab(px(spot), Math.max(pad.l, X(spot) - 20), h - 10, pal.text)
  if (w - pad.r - X(spot) > 84) lab(px(x1), w - pad.r - 50, h - 10, pal.faint)
  paint.dispose()
}
