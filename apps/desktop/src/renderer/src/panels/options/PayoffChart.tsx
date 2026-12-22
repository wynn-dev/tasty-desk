import { useId, useLayoutEffect, useRef, useState } from 'react'
import { payoffAt, payoffLine, type PayoffLeg } from '@shared/options'
import { fmtPrice } from '../../format'

const H = 104
const TOP = 6
const BOTTOM = 16

/**
 * Profit at expiration against the underlying. Only for legs that expire
 * together: a calendar has no such line. Values are points per unit, shown
 * through `money`.
 */
export function PayoffChart({ legs, net, breakevens, spot, range, money }: { legs: readonly PayoffLeg[]; net: number; breakevens: readonly number[]; spot: number | undefined; range: number; money: (points: number) => string }) {
  const ref = useRef<HTMLDivElement>(null)
  const id = useId()
  const [w, setW] = useState(0)
  const [hover, setHover] = useState<number | undefined>()
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const ro = new ResizeObserver(() => setW(Math.floor(el.clientWidth)))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  // Everything that matters in view: strikes, breakevens, spot, and a move's worth of room on both sides.
  const xs = [...legs.map((l) => l.strike), ...breakevens, ...(spot !== undefined ? [spot] : [])]
  const min = Math.min(...xs)
  const max = Math.max(...xs)
  const pad = Math.max(range * 0.75, (max - min) * 0.2, max * 0.002)
  const lo = Math.max(0, min - pad)
  const hi = max + pad
  const pts = payoffLine(legs, net, lo, hi)
  const ys = pts.map((p) => p.pnl)
  const yMax = Math.max(0, ...ys)
  const yMin = Math.min(0, ...ys)
  const span = yMax - yMin || 1
  const X = (s: number) => ((s - lo) / (hi - lo)) * w
  const Y = (v: number) => TOP + ((yMax - v) / span) * (H - TOP - BOTTOM)
  const line = pts.map((p) => `${X(p.s).toFixed(1)},${Y(p.pnl).toFixed(1)}`).join(' ')
  const zero = Math.round(Y(0)) + 0.5
  // Hairlines sit on whole pixels, or they blur to grey.
  const crisp = (s: number) => Math.round(X(s)) + 0.5
  const area = `${X(lo).toFixed(1)},${zero.toFixed(1)} ${line} ${X(hi).toFixed(1)},${zero.toFixed(1)}`

  // Breakeven labels at the bottom; a second one that would collide is left to the figures beside.
  const labels: { x: number; text: string }[] = []
  for (const b of breakevens) {
    const x = Math.min(w - 24, Math.max(24, X(b)))
    if (!labels.length || x - labels[labels.length - 1].x > 56) labels.push({ x, text: fmtPrice(b) })
  }
  const at = hover !== undefined ? lo + (hover / Math.max(1, w)) * (hi - lo) : undefined
  const pnl = at !== undefined ? payoffAt(legs, net, at) : undefined

  return (
    <div className="sb-chart" ref={ref} onMouseMove={(e) => setHover(Math.min(w, Math.max(0, e.clientX - e.currentTarget.getBoundingClientRect().left)))} onMouseLeave={() => setHover(undefined)}>
      {w > 0 && (
        <svg width={w} height={H} role="img" aria-label="Profit and loss at expiration by underlying price">
          <clipPath id={`${id}up`}>
            <rect x={0} y={0} width={w} height={zero} />
          </clipPath>
          <clipPath id={`${id}dn`}>
            <rect x={0} y={zero} width={w} height={H - zero} />
          </clipPath>
          <polygon points={area} className="gain" clipPath={`url(#${id}up)`} />
          <polygon points={area} className="loss" clipPath={`url(#${id}dn)`} />
          <line x1={0} x2={w} y1={zero} y2={zero} className="zero" />
          {spot !== undefined && <line x1={crisp(spot)} x2={crisp(spot)} y1={TOP} y2={H - BOTTOM} className="spot" />}
          <polyline points={line} className="line" />
          {breakevens.map((b) => (
            <line key={b} x1={crisp(b)} x2={crisp(b)} y1={zero - 3} y2={zero + 3} className="be" />
          ))}
          {hover === undefined &&
            labels.map((l) => (
              <text key={l.text} x={l.x} y={H - 4} textAnchor="middle">
                {l.text}
              </text>
            ))}
          {at !== undefined && pnl !== undefined && (
            <>
              <line x1={hover} x2={hover} y1={TOP} y2={H - BOTTOM} className="cross" />
              <circle cx={hover} cy={Y(pnl)} r={3} className="dot" />
              <text x={Math.min(w - 70, Math.max(70, hover!))} y={H - 4} textAnchor="middle" className="read">
                {fmtPrice(at)}: {pnl >= 0 ? '+' : '−'}
                {money(Math.abs(pnl))}
              </text>
            </>
          )}
        </svg>
      )}
    </div>
  )
}
