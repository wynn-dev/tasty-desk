import { memo } from 'react'
import type { ExpirationMark, ExpirationView } from '@shared/options'
import { SideScroll } from '../../components/SideScroll'
import { fmtInt, fmtPrice } from '../../format'

const day = (date: string, opts: Intl.DateTimeFormatOptions) => new Date(`${date}T12:00:00Z`).toLocaleDateString('en-US', { timeZone: 'UTC', ...opts })
export const expirationLabel = (date: string) => {
  const d = day(date, { month: 'short', day: 'numeric' })
  return date.slice(0, 4) === String(new Date().getFullYear()) ? d : `${d} ’${date.slice(2, 4)}`
}
const KIND_NAME: Record<string, string> = { W: 'Weekly', M: 'Monthly', Q: 'Quarterly', EOM: 'End of month' }
const pct = (v: number) => `${(v * 100).toFixed(1)}%`
/** A move is an estimate: three digits say enough, and a column of them stays narrow. */
const points = (v: number) => fmtPrice(v, v >= 1000 ? 0 : v >= 100 ? 1 : 2)

function describe(v: ExpirationView, m?: ExpirationMark): string {
  const out = [`${day(v.date, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })}, ${v.dte} day${v.dte === 1 ? '' : 's'}`]
  const settles = v.settlement === 'AM' ? 'settles at the open (AM)' : v.settlement === 'PM' ? 'settles at the close (PM)' : ''
  out.push([v.root, KIND_NAME[v.kind], settles].filter(Boolean).join(', '))
  if (v.iv !== undefined) out.push(`Implied volatility ${pct(v.iv)}`)
  if (v.move !== undefined) out.push(`Expected move ±${points(v.move)} (±${pct(v.movePct!)}), one standard deviation`)
  if (v.earnings) out.push(`Earnings ${day(v.earnings.date, { month: 'short', day: 'numeric' })}${v.earnings.timeOfDay ? ` ${v.earnings.timeOfDay}` : ''}${v.earnings.estimated ? ' (estimated)' : ''}`)
  if (v.dividend) out.push(`Ex-dividend ${day(v.dividend.date, { month: 'short', day: 'numeric' })}`)
  if (m && (m.long || m.short)) out.push(`Position: ${[m.long && `${fmtInt(m.long)} long`, m.short && `${fmtInt(m.short)} short`].filter(Boolean).join(', ')}${m.stale ? ' (updating)' : ''}`)
  const orders = m ? new Set([...m.buys, ...m.sells]).size : 0
  if (orders) out.push(`${orders} working order${orders === 1 ? '' : 's'}${m!.unconfirmed ? ' (not all confirmed)' : ''}`)
  return out.join('\n')
}

const sides = (a: unknown, b: unknown, first: string, second: string) => (a && b ? 'both' : a ? first : second)

/** A full square for a position, an outlined one for a working order: the strikes' own marks, without the numbers. */
function Marks({ m }: { m: ExpirationMark }) {
  return (
    <span className="exp-marks">
      {(m.long > 0 || m.short > 0) && <i className={`held ${m.stale ? 'unsure' : sides(m.long, m.short, 'long', 'short')}`} />}
      {(m.buys.size > 0 || m.sells.size > 0) && <i className={`working ${m.unconfirmed ? 'unsure' : sides(m.buys.size, m.sells.size, 'buy', 'sell')}`} />}
    </span>
  )
}

/** The same choice on one line, for a panel too short for the strip. */
export function ExpirationPick({ views, selected, onSelect }: { views: ExpirationView[]; selected?: string; onSelect: (key: string) => void }) {
  const names = views.map((v) => expirationLabel(v.date) + (v.settlement === 'AM' ? ' AM' : ''))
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

export const Expirations = memo(function Expirations({ views, marks, selected, onSelect }: { views: ExpirationView[]; marks: ReadonlyMap<string, ExpirationMark>; selected?: string; onSelect: (key: string) => void }) {
  return (
    <SideScroll className="exp-strip" chosen={selected ?? ''}>
      {views.map((v) => {
        const mark = marks.get(v.key)
        return (
          <button key={v.key} className={v.key === selected ? 'on' : ''} onClick={() => onSelect(v.key)} title={describe(v, mark)}>
            <span className="exp-date">{expirationLabel(v.date)}</span>
            <span className="exp-tags">
              {v.earnings && <span className="exp-event earnings">E</span>}
              {v.dividend && <span className="exp-event">D</span>}
              {v.root && <span>{v.root}</span>}
              <span className={v.kind === 'M' ? 'exp-kind monthly' : 'exp-kind'}>{v.kind}</span>
              {v.settlement && <span className={v.settlement === 'AM' ? 'exp-am' : ''}>{v.settlement}</span>}
            </span>
            <span>
              {v.dte}d{mark && <Marks m={mark} />}
            </span>
            <span className="num">{v.iv === undefined ? '—' : pct(v.iv)}</span>
            <span>{v.move === undefined ? '—' : `±${points(v.move)}`}</span>
            <span className="num">{v.movePct === undefined ? '—' : `±${pct(v.movePct)}`}</span>
          </button>
        )
      })}
    </SideScroll>
  )
})
