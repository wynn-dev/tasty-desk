// Risk graph for the staged trade: P/L at the first expiration (solid) and
// today (dashed, Black-Scholes with each leg's live IV) across ±15% of spot,
// with breakevens, max profit and max loss.
import * as UI from 'one/ui'
import { useEffect, useMemo, useRef, useState } from 'react'
import { pnl, px } from '../lib/format'
import { riskCurve, riskLegsOf, type RiskCurve } from '../lib/options'
import { netPrices } from '../lib/pricing'
import { getQuote } from '../lib/quotes'
import { barText, useTextScale } from '../lib/textScale'
import type { TicketDraft } from '../lib/ticket'
import { Empty, Stat } from './bits'
import { usePalette } from './theme'
import type { SkContext } from './grid/CanvasGrid'
import { textCache, type GridPalette } from './grid/textCache'

export function RiskGraph({ draft, spot, multiplier }: { draft: TicketDraft; spot?: number; multiplier: number }) {
  const pal = usePalette()
  const k = barText(useTextScale())
  const host = useRef<HTMLDivElement | null>(null)
  const [size, setSize] = useState({ w: 0, h: 0 })
  useEffect(() => {
    const el = host.current
    if (!el) return
    const m = () => {
      const r = el.getBoundingClientRect()
      setSize({ w: Math.round(r.width), h: Math.round(r.height) })
    }
    m()
    const ro = new ResizeObserver(m)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const curve = useMemo<RiskCurve | null>(() => {
    if (!draft.legs.length || spot === undefined) return null
    const n = netPrices(draft)
    const unit = draft.limit ?? n?.mid.price
    if (unit === undefined) return null
    const effect = draft.legs.length > 1 ? (draft.priceEffect ?? n?.mid.effect ?? 'Debit') : draft.legs[0].side === 'buy' ? 'Debit' : 'Credit'
    const legs = riskLegsOf(draft.legs, (s) => getQuote(s)?.iv)
    const mult = draft.legs.some((l) => l.instrument.instrumentType.includes('Option')) ? multiplier : 1
    return riskCurve({ legs, quantity: draft.quantity, multiplier: mult, netPrice: effect === 'Debit' ? unit : -unit, spot })
  }, [draft, spot, multiplier])

  if (!curve || spot === undefined) return <Empty>Stage legs from the chain to see the risk graph.</Empty>
  return (
    <div className="col grow" data-testid="risk-graph">
      <div className="paneHead">
        <span className="lbl">Risk · {draft.quantity}×</span>
        <span className="grow" />
        <span className="lbl accent">— at expiry</span>
        <span className="lbl">┄ today</span>
      </div>
      <div className="stats">
        <Stat k="Max profit" v={curve.maxProfit === null ? 'Unlimited' : pnl(curve.maxProfit, 0)} cls="up" />
        <Stat k="Max loss" v={curve.maxLoss === null ? 'Unlimited' : pnl(curve.maxLoss, 0)} cls="down" />
        <Stat k="Breakeven" v={curve.breakevens.map((b) => px(b)).join(' / ') || '—'} />
        <Stat k="Spot" v={px(spot)} />
      </div>
      <div ref={host} style={{ flex: 1, minHeight: 160 }}>
        {size.w > 0 && size.h > 0 ? <UI.Canvas width={size.w} height={size.h} draw={(c) => (c.save(), c.scale(k, k), paintRisk(c, curve, spot, size.w / k, size.h / k, pal), c.restore())} /> : null}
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
  lab('0', w - pad.r + 4, Y(0), pal.muted)
  lab(pnl(lo, 0), w - pad.r + 4, Y(lo) - 6, pal.down)
  lab(px(x0), pad.l, h - 10, pal.faint)
  lab(px(spot), X(spot) - 20, h - 10, pal.text)
  lab(px(x1), w - pad.r - 50, h - 10, pal.faint)
  paint.dispose()
}
