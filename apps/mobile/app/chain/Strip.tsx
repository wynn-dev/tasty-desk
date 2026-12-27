// The expirations: the date, its days and how far the price is expected to
// move by then. As many as stand there whole, wherever it comes to rest, and a
// sign at each end that has more. The picked one is scrolled into view. Holding
// one shows all there is about it. Text too large for a strip folds it into one menu.
import { easternDateOf, type ExpirationView } from '@tasty-desk/core/options'
import * as UI from 'one/ui'
import { memo, useEffect, useMemo, useRef, useState, type ComponentRef } from 'react'
import { chipWords, expirationLine, moveText, stripFirst, stripFit, twinName } from '../../lib/chain'
import { ivPct } from '../../lib/format'
import { haptic } from '../../lib/haptics'
import { dateWords } from '../../lib/legWords'
import { barText, useTextScale } from '../../lib/textScale'
import { Sign } from '../Sign'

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
  const scroller = useRef<ComponentRef<typeof UI.Scroll>>(null)
  const today = easternDateOf(Date.now())
  const { count, cell, ends } = useMemo(() => stripFit(views, width, k, (d) => dateWords(d, today)), [views, width, k, today])
  const at = views.findIndex((v) => v.key === selected)
  const last = Math.max(0, views.length - count)
  /** the first date in view */
  const [first, setFirst] = useState<number | undefined>()
  const go = (to: number, animated: boolean) => {
    setFirst(to)
    scroller.current?.scrollTo({ x: to * cell, y: 0, animated })
  }
  const shown = useRef('')
  useEffect(() => {
    if (at < 0 || !cell) return
    const id = [selected, cell, count, views.length].join()
    if (shown.current === id) return
    const opened = !shown.current
    shown.current = id
    // after the dates are laid out: a scroll view goes no further than the content it has
    const r = requestAnimationFrame(() => go(stripFirst(at, first, count, views.length), !opened))
    return () => cancelAnimationFrame(r)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [at, selected, cell, count, views.length])

  const high = Math.round(46 * k)
  const more = (way: -1 | 1) => {
    const from = first ?? 0
    const to = Math.max(0, Math.min(last, from + way * count))
    return (
      <button type="button" className="expMore" style={{ width: ends }} disabled={to === from} aria-hidden={to === from} aria-label={way < 0 ? 'Earlier expirations' : 'Later expirations'} data-testid={way < 0 ? 'exp-earlier' : 'exp-later'} onClick={() => go(to, true)}>
        {to === from ? null : <Sign name={way < 0 ? 'chevron.left' : 'chevron.right'} size={12} tone="muted" />}
      </button>
    )
  }
  return (
    <div className="row bar" style={{ flex: 'none', height: high }}>
      {more(-1)}
      <UI.Scroll
        axis="x"
        showsHorizontalScrollIndicator={false}
        ref={scroller}
        style={{ flex: 'none', width: count * cell, height: high }}
        snapOffsets={Array.from({ length: last + 1 }, (_, i) => i * cell)}
        onScroll={({ offset }) => setFirst(Math.max(0, Math.min(last, Math.round(offset.x / cell))))}
      >
        <div className="row bar" style={{ width: views.length * cell, height: high }} data-testid="chain-expirations">
          {views.map((v) => (
            <Chip key={v.key} v={v} width={cell} today={today} twin={twinName(v, views)} on={v.key === selected} onSelect={onSelect} />
          ))}
        </div>
      </UI.Scroll>
      {more(1)}
    </div>
  )
}

function Chip({ v, width, today, twin, on, onSelect }: { v: ExpirationView; width: number; today: string; twin?: string; on: boolean; onSelect: (key: string) => void }) {
  const date = dateWords(v.date, today)
  const [day, line] = chipWords(v, date)
  const events = [v.earnings && 'earnings', v.dividend && 'ex-dividend'].filter(Boolean).join(' and ')
  const pick = () => {
    if (!on) haptic.select()
    onSelect(v.key)
  }
  return (
    <UI.ContextMenu.Root>
      <UI.ContextMenu.Trigger>
        <button
          type="button"
          className={on ? 'exp expOn' : 'exp'}
          style={{ width }}
          aria-pressed={on}
          aria-label={[date, twin, expirationLine(v), events && `before it ${events}`].filter(Boolean).join(', ')}
          data-testid={`exp-${v.date}`}
          onClick={pick}
        >
          <span className="row" style={{ gap: 4 }}>
            <span className="expDate">{day}</span>
            {twin ? <span className="expTwin">{twin}</span> : null}
            {v.earnings ? <span className="expMark">E</span> : null}
            {v.dividend ? <span className="expMark">D</span> : null}
          </span>
          <span className="expLine">{line}</span>
        </button>
      </UI.ContextMenu.Trigger>
      <UI.ContextMenu.Popup>
        <UI.ContextMenu.Group>
          <UI.ContextMenu.GroupLabel>{[KINDS[v.kind], date].filter(Boolean).join(', ')}</UI.ContextMenu.GroupLabel>
          {factsOf(v, today).map(([name, value]) => (
            <UI.ContextMenu.Item key={name} onClick={pick}>
              {name}
              <UI.ContextMenu.ItemSubtitle>{value}</UI.ContextMenu.ItemSubtitle>
            </UI.ContextMenu.Item>
          ))}
        </UI.ContextMenu.Group>
      </UI.ContextMenu.Popup>
    </UI.ContextMenu.Root>
  )
}

/** Everything known of one expiration. */
function factsOf(v: ExpirationView, today: string) {
  const facts: [name: string, value: string | undefined][] = [
    ['Expires in', `${v.dte} ${v.dte === 1 ? 'day' : 'days'}`],
    ['Settles', v.settlement && (v.settlement === 'AM' ? 'In the morning' : 'In the afternoon')],
    ['Contracts', v.root],
    ['Implied volatility', v.iv === undefined ? undefined : ivPct(v.iv)],
    ['Expected move', v.move === undefined || v.movePct === undefined ? undefined : `${moveText(v.move)}, ${(v.movePct * 100).toFixed(1)}%`],
    ['Earnings', v.earnings && dateWords(v.earnings.date, today)],
    ['Ex-dividend', v.dividend && dateWords(v.dividend.date, today)]
  ]
  return facts.filter((f): f is [string, string] => !!f[1])
}

function ExpirationMenu({ views, selected, onSelect }: StripProps) {
  const k = barText(useTextScale())
  const today = easternDateOf(Date.now())
  const v = views.find((x) => x.key === selected)
  const words = (x: ExpirationView) => [dateWords(x.date, today), twinName(x, views)].filter(Boolean).join(' ')
  return (
    <div className="row bar" style={{ flex: 'none', height: Math.round(46 * k), padding: `0 ${PAD}px` }}>
      <UI.Menu.Root>
        <UI.Menu.Trigger className="exp expOn" style={{ padding: '0 10px' }} aria-label={`Expiration ${v ? words(v) : ''}`} data-testid="chain-expiration">
          <span className="row" style={{ gap: 4 }}>
            <span className="expDate">{v ? words(v) : 'Expiration'}</span>
            <Sign name="chevron.up.chevron.down" size={11} tone="accent" />
          </span>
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
