// The expirations: date and kind, days and IV, and how far the price is
// expected to move by then. The selected one is scrolled into view.
import { easternDateOf, type ExpirationView } from '@tasty-desk/core/options'
import * as UI from 'one/ui'
import { memo, useEffect, useRef } from 'react'
import { expiryDate, moveText } from '../../lib/chain'
import { haptic } from '../../lib/haptics'
import { barText, useTextScale } from '../../lib/textScale'
import type { ScrollHandle } from '../grid/openAt'

/** Room for the date and kind; a later year and each event mark need more. */
const cellWidth = (v: ExpirationView, today: string) => 98 + (v.date.slice(0, 4) === today.slice(0, 4) ? 0 : 22) + (v.earnings ? 14 : 0) + (v.dividend ? 14 : 0)
const GAP = 4
const PAD = 8

export const ExpirationStrip = memo(function ExpirationStrip({
  views,
  selected,
  width,
  onSelect
}: {
  views: ExpirationView[]
  selected?: string
  width: number
  onSelect: (key: string) => void
}) {
  const k = barText(useTextScale())
  const scroller = useRef<ScrollHandle | null>(null)
  const today = easternDateOf(Date.now())
  const at = views.findIndex((v) => v.key === selected)
  const shown = useRef('')
  useEffect(() => {
    if (at < 0 || !width) return
    const id = `${selected}|${width}|${k}`
    if (shown.current === id) return
    const first = !shown.current
    shown.current = id
    const widths = views.map((v) => cellWidth(v, today) * k + GAP)
    const sum = (n: number) => widths.slice(0, n).reduce((a, b) => a + b, 0)
    const x = PAD + sum(at) - (width - widths[at]) / 2
    const max = PAD * 2 + sum(views.length) - GAP - width
    // after the cells are laid out: a scroll view clamps to the content it has
    const r = requestAnimationFrame(() => scroller.current?.scrollTo({ x: Math.max(0, Math.min(x, max)), y: 0, animated: !first }))
    return () => cancelAnimationFrame(r)
  }, [at, selected, width, views, today, k])

  return (
    <UI.Scroll axis="x" ref={scroller as never} style={{ flex: 'none', height: Math.round(50 * k) + 11, borderBottom: '1px solid var(--line)' }}>
      <div className="row bar" style={{ gap: GAP, padding: `5px ${PAD}px`, height: Math.round(50 * k) + 10 }} data-testid="chain-expirations">
        {views.map((v) => (
          <button
            key={v.key}
            type="button"
            className={v.key === selected ? 'exp expOn' : 'exp'}
            style={{ width: cellWidth(v, today) * k, height: Math.round(50 * k) }}
            data-testid={`exp-${v.date}`}
            onClick={() => {
              if (v.key !== selected) haptic.select()
              onSelect(v.key)
            }}
          >
            <span className="row" style={{ gap: 4, width: '100%' }}>
              <span className="expDate">{expiryDate(v.date, today)}</span>
              {v.kind !== '?' ? <span className="expKind">{v.kind}</span> : null}
              {v.settlement ? <span className="expKind expQuiet">{v.settlement}</span> : null}
              <span className="grow" />
              {v.earnings ? <span className="expMark">E</span> : null}
              {v.dividend ? <span className="expMark">D</span> : null}
            </span>
            <span className="expLine">
              {v.dte}d{v.iv !== undefined ? ` · ${(v.iv * 100).toFixed(1)}%` : ''}
              {v.root ? ` · ${v.root}` : ''}
            </span>
            <span className="expLine expMove">{v.move !== undefined && v.movePct !== undefined ? `${moveText(v.move)} · ${(v.movePct * 100).toFixed(1)}%` : ' '}</span>
          </button>
        ))}
      </div>
    </UI.Scroll>
  )
})
