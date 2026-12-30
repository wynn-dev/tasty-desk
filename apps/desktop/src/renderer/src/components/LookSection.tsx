import { useEffect, useRef, useState } from 'react'
import { LOOKS, type Look } from '@shared/looks'
import { tasty } from '../api'
import { useLook } from '../look'
import { chartThemes } from '../panels/chart/chartThemes'
import { cleanError, Icon } from './common'
import { Field } from './SettingsParts'
import './look.css'

/** Made-up quotes: the same small desk in every preview, so tighter rows show more of them. */
const ROWS = [
  ['ACME', '184.20', '184.22', '+1.24%', 1],
  ['BOLT', '61.05', '61.07', '−0.83%', -1],
  ['CRUX', '402.10', '402.35', '+0.40%', 1],
  ['DUNE', '27.98', '27.99', '−2.15%', -1],
  ['ECHO', '118.44', '118.47', '+0.92%', 1],
  ['FLUX', '9.13', '9.14', '−0.11%', -1],
  ['GROM', '256.70', '256.81', '+3.06%', 1]
] as const
/** open, high, low, close, in px from the top */
const BARS = [
  [36, 30, 40, 32], [32, 28, 37, 35], [35, 24, 38, 26], [26, 21, 30, 23], [23, 20, 33, 31], [31, 27, 36, 29],
  [29, 17, 31, 19], [19, 14, 24, 22], [22, 16, 28, 26], [26, 12, 27, 14], [14, 9, 19, 11], [11, 8, 22, 20],
  [20, 15, 25, 17], [17, 7, 18, 9], [9, 5, 15, 13], [13, 6, 16, 8]
]

/** A small desk with the look's own tokens, rules and chart colours: whatever changes there changes here. */
function Preview({ look }: { look: Look }) {
  const c = chartThemes[look]
  return (
    <span className="lp" data-look={look} aria-hidden="true">
      <span className="lp-tabs">
        <b>Watchlist</b>
        <span>Orders</span>
      </span>
      <span className="lp-desk">
      <span className="lp-grid">
        <span className="lp-head">
          <i>Symbol</i>
          <i>Bid</i>
          <i>Ask</i>
          <i>Chg</i>
        </span>
        {ROWS.map(([sym, bid, ask, chg, dir]) => (
          <span key={sym}>
            <b>{sym}</b>
            <i className="lp-bid">{bid}</i>
            <i className="lp-ask">{ask}</i>
            <i className={dir > 0 ? 'lp-up' : 'lp-down'}>{chg}</i>
          </span>
        ))}
      </span>
      <svg className="lp-chart" viewBox="0 0 206 46" preserveAspectRatio="none" style={{ background: c.background }}>
        {[12, 24, 36].map((y) => (
          <line key={y} x1="0" x2="206" y1={y - 0.5} y2={y - 0.5} stroke={c.grid} strokeDasharray={c.gridDash?.join(' ')} vectorEffect="non-scaling-stroke" />
        ))}
        {BARS.map(([o, h, l, cl], i) => (
          <g key={i} fill={cl <= o ? c.up : c.down} transform={`translate(${7 + i * 12.3} 0)`}>
            <rect x="3" y={h} width="1" height={l - h} />
            <rect y={Math.min(o, cl)} width="7" height={Math.max(1, Math.abs(cl - o))} />
          </g>
        ))}
      </svg>
      </span>
      <span className="lp-order">
        <i className="lp-field">184.20</i>
        <i className="lp-buy">BUY</i>
        <i className="lp-sell">SELL</i>
      </span>
    </span>
  )
}

/** View > Zoom In and Out go by these steps too, and all windows share the one size. */
function TextSize() {
  const [zoom, setZoom] = useState(tasty.zoom)
  const row = useRef<HTMLSpanElement>(null)
  // whoever changes it: a window has less room then, or more
  useEffect(() => {
    const read = () => {
      setZoom(tasty.zoom())
      // the buttons stay in view while the page grows around them
      if (row.current!.contains(document.activeElement)) requestAnimationFrame(() => row.current?.scrollIntoView({ block: 'nearest' }))
    }
    window.addEventListener('resize', read)
    return () => window.removeEventListener('resize', read)
  }, [])
  return (
    <Field name="Text size">
      <span ref={row} className="text-size" role="group" aria-label="Text size">
        <button className="icon" aria-label="Smaller" title="Smaller" disabled={zoom < 0.7} onClick={() => tasty.stepZoom(-1)}>
          <Icon name="minus" />
        </button>
        <output>{Math.round(zoom * 100)}%</output>
        <button className="icon" aria-label="Larger" title="Larger" disabled={zoom > 1.7} onClick={() => tasty.stepZoom(1)}>
          <Icon name="plus" />
        </button>
      </span>
      <button className="small" disabled={Math.abs(zoom - 1) < 0.01} onClick={() => tasty.stepZoom(0)}>
        Actual size
      </button>
    </Field>
  )
}

export function LookSection() {
  const look = useLook()
  const [err, setErr] = useState<string | null>(null)
  const pick = (l: Look) => {
    setErr(null)
    tasty.setLook(l).catch((e) => setErr(cleanError(e)))
  }
  return (
    <>
      <div className="look-choices" role="radiogroup" aria-label="Look">
        {LOOKS.map((l) => (
          <label key={l.id} className={`look-choice check${l.id === look ? ' on' : ''}`}>
            <Preview look={l.id} />
            <span className="look-name">
              <input type="radio" name="look" value={l.id} checked={l.id === look} onChange={() => pick(l.id)} />
              <b>{l.name}</b>
            </span>
          </label>
        ))}
      </div>
      {err && <p className="error-box">{err}</p>}
      <TextSize />
    </>
  )
}
