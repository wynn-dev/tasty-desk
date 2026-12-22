import { memo, useLayoutEffect, useRef } from 'react'
import type { ExpirationView } from '@shared/options'
import { fmtPrice } from '../../format'

const day = (date: string, opts: Intl.DateTimeFormatOptions) => new Date(`${date}T12:00:00Z`).toLocaleDateString('en-US', { timeZone: 'UTC', ...opts })
const label = (date: string) => {
  const d = day(date, { month: 'short', day: 'numeric' })
  return date.slice(0, 4) === String(new Date().getFullYear()) ? d : `${d} ’${date.slice(2, 4)}`
}
const KIND_NAME: Record<string, string> = { W: 'Weekly', M: 'Monthly', Q: 'Quarterly', EOM: 'End of month' }
const pct = (v: number) => `${(v * 100).toFixed(1)}%`
/** A move is an estimate: three digits say enough, and a column of them stays narrow. */
const points = (v: number) => fmtPrice(v, v >= 1000 ? 0 : v >= 100 ? 1 : 2)

function describe(v: ExpirationView): string {
  const out = [`${day(v.date, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })}, ${v.dte} day${v.dte === 1 ? '' : 's'}`]
  const settles = v.settlement === 'AM' ? 'settles at the open (AM)' : v.settlement === 'PM' ? 'settles at the close (PM)' : ''
  out.push([v.root, KIND_NAME[v.kind], settles].filter(Boolean).join(', '))
  if (v.iv !== undefined) out.push(`Implied volatility ${pct(v.iv)}`)
  if (v.move !== undefined) out.push(`Expected move ±${points(v.move)} (±${pct(v.movePct!)}), one standard deviation`)
  if (v.earnings) out.push(`Earnings ${day(v.earnings.date, { month: 'short', day: 'numeric' })}${v.earnings.timeOfDay ? ` ${v.earnings.timeOfDay}` : ''}${v.earnings.estimated ? ' (estimated)' : ''}`)
  if (v.dividend) out.push(`Ex-dividend ${day(v.dividend.date, { month: 'short', day: 'numeric' })}`)
  return out.join('\n')
}

/** The same choice on one line, for a panel too short for the strip. */
export function ExpirationPick({ views, selected, onSelect }: { views: ExpirationView[]; selected?: string; onSelect: (key: string) => void }) {
  const names = views.map((v) => label(v.date) + (v.settlement === 'AM' ? ' AM' : ''))
  const on = views.find((v) => v.key === selected)
  return (
    <select className="exp-pick" aria-label="Expiration" title={on && describe(on)} value={selected} onChange={(e) => onSelect(e.target.value)}>
      {views.map((v, i) => (
        <option key={v.key} value={v.key}>
          {names.filter((n) => n === names[i]).length > 1 ? [names[i], v.root].filter(Boolean).join(' ') : names[i]}
        </option>
      ))}
    </select>
  )
}

export const Expirations = memo(function Expirations({ views, selected, onSelect }: { views: ExpirationView[]; selected?: string; onSelect: (key: string) => void }) {
  const ref = useRef<HTMLDivElement>(null)
  // The chosen date is in view when it changes, and when the strip appears or changes size.
  useLayoutEffect(() => {
    const strip = ref.current
    if (!strip) return
    const show = () => {
      const on = strip.querySelector<HTMLElement>('button.on')
      if (!on) return
      const { scrollLeft, clientWidth } = strip
      if (on.offsetLeft < scrollLeft || on.offsetLeft + on.offsetWidth > scrollLeft + clientWidth) strip.scrollLeft = on.offsetLeft - (clientWidth - on.offsetWidth) / 2
    }
    // It also calls back once when it starts, before the next paint.
    const ro = new ResizeObserver(show)
    ro.observe(strip)
    return () => ro.disconnect()
  }, [selected])
  return (
    <div
      className="exp-strip"
      ref={ref}
      // a plain mouse wheel moves along the strip
      onWheel={(e) => {
        if (!e.deltaX) e.currentTarget.scrollLeft += e.deltaY
      }}
    >
      {views.map((v) => (
        <button key={v.key} className={v.key === selected ? 'on' : ''} onClick={() => onSelect(v.key)} title={describe(v)}>
          <span className="exp-date">{label(v.date)}</span>
          <span className="exp-tags">
            {v.earnings && <span className="exp-event earnings">E</span>}
            {v.dividend && <span className="exp-event">D</span>}
            {v.root && <span>{v.root}</span>}
            <span className={v.kind === 'M' ? 'exp-kind monthly' : 'exp-kind'}>{v.kind}</span>
            {v.settlement && <span className={v.settlement === 'AM' ? 'exp-am' : ''}>{v.settlement}</span>}
          </span>
          <span>{v.dte}d</span>
          <span className="num">{v.iv === undefined ? '—' : pct(v.iv)}</span>
          <span>{v.move === undefined ? '—' : `±${points(v.move)}`}</span>
          <span className="num">{v.movePct === undefined ? '—' : `±${pct(v.movePct)}`}</span>
        </button>
      ))}
    </div>
  )
})
