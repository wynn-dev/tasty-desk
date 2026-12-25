import { useState } from 'react'
import { LOOKS, type Look } from '@shared/looks'
import { tasty } from '../api'
import { useLook } from '../look'
import { chartThemes } from '../panels/chart/chartThemes'
import { cleanError } from './common'
import { Modal } from './Modal'
import './look.css'

/** Made-up quotes: the same small desk in every preview. */
const ROWS = [
  ['ACME', '184.20', '184.22', '+1.24%', 1],
  ['BOLT', '61.05', '61.07', '−0.83%', -1],
  ['CRUX', '402.10', '402.35', '+0.40%', 1],
  ['DUNE', '27.98', '27.99', '−2.15%', -1]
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
          <line key={y} x1="0" x2="206" y1={y - 0.5} y2={y - 0.5} stroke={c.grid} strokeDasharray={c.gridDash?.join(' ')} />
        ))}
        {BARS.map(([o, h, l, cl], i) => (
          <g key={i} fill={cl <= o ? c.up : c.down} transform={`translate(${7 + i * 12.3} 0)`}>
            <rect x="3" y={h} width="1" height={l - h} />
            <rect y={Math.min(o, cl)} width="7" height={Math.max(1, Math.abs(cl - o))} />
          </g>
        ))}
      </svg>
      <span className="lp-order">
        <i className="lp-field">184.20</i>
        <i className="lp-buy">BUY</i>
        <i className="lp-sell">SELL</i>
      </span>
    </span>
  )
}

export function LookDialog({ onClose }: { onClose: () => void }) {
  const look = useLook()
  const [err, setErr] = useState<string | null>(null)
  const pick = (l: Look) => {
    setErr(null)
    tasty.setLook(l).catch((e) => setErr(cleanError(e)))
  }
  return (
    <Modal className="look-dialog" label="Look" onEscape={onClose} onBackdrop={onClose}>
      <h2>Look</h2>
      <div className="look-choices" role="radiogroup" aria-label="Look">
        {LOOKS.map((l) => (
          <label key={l.id} className={`look-choice check${l.id === look ? ' on' : ''}`}>
            <Preview look={l.id} />
            <span className="look-name">
              <input type="radio" name="look" value={l.id} checked={l.id === look} data-safe={l.id === look || undefined} onChange={() => pick(l.id)} />
              <b>{l.name}</b>
            </span>
          </label>
        ))}
      </div>
      {err && <p className="error-box">{err}</p>}
      <div className="modal-actions">
        <span className="spacer" />
        <button className="primary" onClick={onClose}>
          Done
        </button>
      </div>
    </Modal>
  )
}
