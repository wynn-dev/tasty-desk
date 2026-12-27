// The expirations: the date, its days and how far the price is expected to
// move by then. The picked one is scrolled into view. Holding one shows all
// there is about it. Text too large for a strip folds it into one menu.
import { easternDateOf, type ExpirationView } from '@tasty-desk/core/options'
import { Gestures, useGesture } from 'one/gestures'
import * as UI from 'one/ui'
import { memo, useEffect, useMemo, useRef, useState } from 'react'
import { expirationLine, moveText, twinName } from '../../lib/chain'
import { ivPct } from '../../lib/format'
import { haptic } from '../../lib/haptics'
import { dateWords } from '../../lib/legWords'
import { barText, useTextScale } from '../../lib/textScale'
import type { ScrollHandle } from '../grid/openAt'
import { useDark } from '../theme'

const PAD = 10

export interface StripProps {
  views: ExpirationView[]
  selected?: string
  width: number
  onSelect: (key: string) => void
}

export const ExpirationStrip = memo(function ExpirationStrip(p: StripProps) {
  return useTextScale() > 1.5 ? <ExpirationMenu {...p} /> : <Chips {...p} />
})

const KINDS: Record<ExpirationView['kind'], string | undefined> = { W: 'Weekly', M: 'Monthly', Q: 'Quarterly', EOM: 'End of month', '?': undefined }

function Chips({ views, selected, width, onSelect }: StripProps) {
  const k = barText(useTextScale())
  const scroller = useRef<ScrollHandle | null>(null)
  const today = easternDateOf(Date.now())
  const row = useRef<HTMLDivElement | null>(null)
  const on = useRef<HTMLElement | null>(null)
  const listed = views.some((v) => v.key === selected)
  const shown = useRef('')
  const [held, setHeld] = useState<{ view: ExpirationView; at: HTMLElement } | null>(null)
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

  const high = Math.round(46 * k)
  return (
    <>
      <UI.Scroll axis="x" ref={scroller as never} style={{ flex: 'none', height: high }}>
        <div ref={row} className="row bar" style={{ gap: 2, padding: `0 ${PAD}px`, height: high, boxSizing: 'border-box' }} data-testid="chain-expirations">
          {views.map((v) => (
            <Chip key={v.key} v={v} today={today} twin={twinName(v, views)} on={v.key === selected} take={v.key === selected ? on : undefined} onSelect={onSelect} onHold={(at) => setHeld({ view: v, at })} />
          ))}
        </div>
      </UI.Scroll>
      <UI.Popover.Root open={!!held} anchor={held?.at} onOpenChange={(open) => !open && setHeld(null)}>
        <UI.Popover.Popup side="bottom">{held ? <About v={held.view} today={today} /> : null}</UI.Popover.Popup>
      </UI.Popover.Root>
    </>
  )
}

function Chip({ v, today, twin, on, take, onSelect, onHold }: { v: ExpirationView; today: string; twin?: string; on: boolean; take?: { current: HTMLElement | null }; onSelect: (key: string) => void; onHold: (at: HTMLElement) => void }) {
  const box = useRef<HTMLButtonElement | null>(null)
  const hold = useRef(onHold)
  hold.current = onHold
  // the finger that held it lifts on it: that is no tap
  const held = useRef(false)
  const gesture = useGesture(
    useMemo(
      () =>
        Gestures.longPress({
          minDurationMs: 400,
          onStart: () => {
            held.current = true
            haptic.tap()
            if (box.current) hold.current(box.current)
          }
        }),
      []
    )
  )
  const date = dateWords(v.date, today)
  const events = [v.earnings && 'earnings', v.dividend && 'ex-dividend'].filter(Boolean).join(' and ')
  return (
    <button
      ref={(el: HTMLButtonElement | null) => {
        box.current = el
        if (take) take.current = el
        return gesture(el)
      }}
      type="button"
      className={on ? 'exp expOn' : 'exp'}
      aria-pressed={on}
      aria-label={[date, twin, expirationLine(v), events && `before it ${events}`].filter(Boolean).join(', ')}
      data-testid={`exp-${v.date}`}
      onPointerDown={() => (held.current = false)}
      onClick={() => {
        if (held.current) return void (held.current = false)
        if (!on) haptic.select()
        onSelect(v.key)
      }}
    >
      <span className="row" style={{ gap: 4 }}>
        <span className="expDate">{date}</span>
        {twin ? <span className="expTwin">{twin}</span> : null}
        {v.earnings ? <span className="expMark">E</span> : null}
        {v.dividend ? <span className="expMark">D</span> : null}
      </span>
      <span className="expLine">{expirationLine(v)}</span>
    </button>
  )
}

/** Everything known of one expiration. */
function About({ v, today }: { v: ExpirationView; today: string }) {
  const facts: [string, string | undefined][] = [
    ['Expires in', `${v.dte} ${v.dte === 1 ? 'day' : 'days'}`],
    ['Settles', v.settlement && (v.settlement === 'AM' ? 'In the morning' : 'In the afternoon')],
    ['Contracts', v.root],
    ['Implied volatility', v.iv === undefined ? undefined : ivPct(v.iv)],
    ['Expected move', v.move === undefined || v.movePct === undefined ? undefined : `${moveText(v.move)}, ${(v.movePct * 100).toFixed(1)}%`],
    ['Earnings', v.earnings && dateWords(v.earnings.date, today)],
    ['Ex-dividend', v.dividend && dateWords(v.dividend.date, today)]
  ]
  return (
    <div className={useDark() ? 'td bare expAbout' : 'td td-light bare expAbout'} data-testid="exp-about">
      <span className="expTitle">{[KINDS[v.kind], dateWords(v.date, today)].filter(Boolean).join(', ')}</span>
      {facts.map(([k, value]) =>
        value ? (
          <div key={k} className="row" style={{ justifyContent: 'space-between', gap: 24 }}>
            <span className="muted">{k}</span>
            <span>{value}</span>
          </div>
        ) : null
      )}
    </div>
  )
}

function ExpirationMenu({ views, selected, onSelect }: StripProps) {
  const k = barText(useTextScale())
  const today = easternDateOf(Date.now())
  const v = views.find((x) => x.key === selected)
  const words = (x: ExpirationView) => [dateWords(x.date, today), twinName(x, views)].filter(Boolean).join(' ')
  return (
    <div className="row bar" style={{ flex: 'none', height: Math.round(46 * k), padding: `0 ${PAD}px` }}>
      <UI.Menu.Root>
        <UI.Menu.Trigger className="exp expOn" aria-label={`Expiration ${v ? words(v) : ''}`} data-testid="chain-expiration">
          <span className="expDate">{v ? words(v) : 'Expiration'}</span>
          {v ? <span className="expLine">{expirationLine(v)}</span> : null}
        </UI.Menu.Trigger>
        <UI.Menu.Popup>
          <UI.Menu.RadioGroup
            value={selected}
            onValueChange={(key: string) => {
              haptic.select()
              onSelect(key)
            }}
          >
            {views.map((x) => (
              <UI.Menu.RadioItem key={x.key} value={x.key}>
                {`${words(x)}, ${expirationLine(x)}`}
              </UI.Menu.RadioItem>
            ))}
          </UI.Menu.RadioGroup>
        </UI.Menu.Popup>
      </UI.Menu.Root>
    </div>
  )
}
