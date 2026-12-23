// The expirations: date and kind, days and IV, and how far the price is
// expected to move by then. The selected one is scrolled into view. In a low
// panel (`slim`) each is one line, beside the button that opened them.
import { easternDateOf, type ExpirationView } from '@tasty-desk/core/options'
import * as UI from 'one/ui'
import { memo, useEffect, useRef } from 'react'
import { expiryDate, expirationLines } from '../../lib/chain'
import { haptic } from '../../lib/haptics'
import { barText, useTextScale } from '../../lib/textScale'
import type { ScrollHandle } from '../grid/openAt'

const GAP = 4
const PAD = 8
/** An expiration is as wide as its longest line, and at least this. */
const LEAST = 98

export const ExpirationStrip = memo(function ExpirationStrip({
  views,
  selected,
  width,
  slim = 0,
  onSelect
}: {
  views: ExpirationView[]
  selected?: string
  width: number
  /** height of the row it stands in, when each expiration is one line */
  slim?: number
  onSelect: (key: string) => void
}) {
  const k = barText(useTextScale())
  const scroller = useRef<ScrollHandle | null>(null)
  const today = easternDateOf(Date.now())
  const row = useRef<HTMLDivElement | null>(null)
  const on = useRef<HTMLButtonElement | null>(null)
  const listed = views.some((v) => v.key === selected)
  const shown = useRef('')
  useEffect(() => {
    if (!listed || !width) return
    const id = `${selected}|${width}|${k}`
    if (shown.current === id) return
    const first = !shown.current
    shown.current = id
    // after the cells are laid out: a scroll view clamps to the content it has
    const r = requestAnimationFrame(() => {
      if (!row.current || !on.current) return
      const all = row.current.getBoundingClientRect()
      const cell = on.current.getBoundingClientRect()
      const x = cell.left - all.left - (width - cell.width) / 2
      scroller.current?.scrollTo({ x: Math.max(0, Math.min(x, all.width - width)), y: 0, animated: !first })
    })
    return () => cancelAnimationFrame(r)
  }, [listed, selected, width, k])

  const high = slim || Math.round(50 * k) + 10
  return (
    // the line under it is no part of what scrolls
    <div style={slim ? { flex: 1, minWidth: 0 } : { flex: 'none', borderBottom: '1px solid var(--line)' }}>
      <UI.Scroll axis="x" ref={scroller as never} style={{ height: high }}>
        <div ref={row} className="row bar" style={{ gap: GAP, padding: `5px ${PAD}px`, height: high, boxSizing: 'border-box' }} data-testid="chain-expirations">
          {views.map((v) => {
            const [line, move] = expirationLines(v, slim > 0)
            return (
              <button
                key={v.key}
                ref={v.key === selected ? on : undefined}
                type="button"
                className={v.key === selected ? 'exp expOn' : 'exp'}
                style={{ minWidth: slim ? 0 : LEAST * k, height: high - 10 }}
                data-testid={`exp-${v.date}`}
                onClick={() => {
                  if (v.key !== selected) haptic.select()
                  onSelect(v.key)
                }}
              >
                <span className="row" style={{ gap: 4, width: '100%' }}>
                  <span className="expDate">{expiryDate(v.date, today)}</span>
                  {v.kind !== '?' ? <span className="expKind">{v.kind}</span> : null}
                  {v.settlement && !slim ? <span className="expKind expQuiet">{v.settlement}</span> : null}
                  {slim ? <span className="expLine">{line}</span> : null}
                  <span className="grow" />
                  {v.earnings ? <span className="expMark">E</span> : null}
                  {v.dividend ? <span className="expMark">D</span> : null}
                </span>
                {slim ? null : (
                  <>
                    <span className="expLine">{line}</span>
                    <span className="expLine expMove">{move}</span>
                  </>
                )}
              </button>
            )
          })}
        </div>
      </UI.Scroll>
    </div>
  )
})
