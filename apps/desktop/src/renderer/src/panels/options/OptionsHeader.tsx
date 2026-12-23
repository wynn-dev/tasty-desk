import type { ReactNode } from 'react'
import { easternDateOf, daysBetween, putCallRatio } from '@shared/options'
import type { ChainExpiration, Instrument, MarketMetrics, OptionChain } from '@shared/types'
import { SideScroll } from '../../components/SideScroll'
import { fmtInt } from '../../format'
import { useMetrics } from '../../store/analytics'
import { useExpirationScan, useSettled } from './scan'
import './options.css'

/** After this long without an answer, "…" becomes "n/a". */
const WAIT_MS = 6000

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
/** "Jan 28", with the year once it is not this one's. */
export function shortDate(date: string, today: string): string {
  const [y, m, d] = date.slice(0, 10).split('-').map(Number)
  return `${MONTHS[m - 1]} ${d}${date.slice(0, 4) !== today.slice(0, 4) && Math.abs(daysBetween(today, date.slice(0, 10))) > 300 ? ` ’${String(y).slice(2)}` : ''}`
}

const pct1 = (v: number | undefined) => (v === undefined ? undefined : `${(v * 100).toFixed(1)}%`)

function Cell({ label, value, note, title, children, tone = '' }: { label: string; value: ReactNode; note?: ReactNode; title?: string; children?: ReactNode; tone?: string }) {
  return (
    <div className="oh-cell" title={title}>
      <span className="oh-label">{label}</span>
      <span className="oh-value">
        <b className={tone}>{value}</b>
        {note && <em>{note}</em>}
      </span>
      {children}
    </div>
  )
}

/** Where a 0..1 reading sits in its year: a hairline with a tick, neutral. */
const Gauge = ({ at }: { at: number | undefined }) => (
  <i className="oh-gauge" aria-hidden="true">
    {at !== undefined && <i style={{ left: `${Math.min(1, Math.max(0, at)) * 100}%` }} />}
  </i>
)

function earningsText(m: MarketMetrics | undefined, today: string) {
  const e = m?.earnings
  const date = e?.date?.slice(0, 10)
  if (!date) return undefined
  const days = daysBetween(today, date)
  const when = e?.timeOfDay === 'BTO' ? 'before the open' : e?.timeOfDay === 'AMC' ? 'after the close' : 'time not announced'
  const tag = e?.timeOfDay === 'BTO' ? 'BMO' : e?.timeOfDay === 'AMC' ? 'AMC' : ''
  if (days < 0) return { value: 'TBA', note: `last ${shortDate(date, today)}`, muted: true, title: `Last reported ${date}. The next date is not announced.` }
  return {
    value: shortDate(date, today),
    note: [days === 0 ? 'today' : `${days}d`, tag].filter(Boolean).join(' '),
    muted: false,
    estimated: !!e?.estimated,
    title: `Next earnings ${date}, ${when}${e?.estimated ? '. The date is an estimate, not confirmed by the company' : ''}`
  }
}

/** Volatility, events and liquidity of the chain's underlying, and put/call ratios of the expiration shown. */
export function OptionsHeader({ chain, exp, under }: { chain: OptionChain | null; exp: ChainExpiration | undefined; under: Instrument | undefined }) {
  const symbol = under?.symbol ?? chain?.underlying
  const future = !!symbol?.startsWith('/')
  const live = useMetrics(symbol)
  const m = live ?? (chain && chain.underlying === symbol ? chain.metrics : undefined)
  const scan = useExpirationScan(exp)
  const gaveUp = useSettled(symbol ?? '', WAIT_MS)
  if (!symbol) return null

  const today = easternDateOf(Date.now())
  const wait = (v: string | undefined): { value: string; tone: string } => (v !== undefined ? { value: v, tone: '' } : { value: m || gaveUp ? 'n/a' : '…', tone: 'oh-na' })
  const earn = earningsText(m, today)
  // An ETF or index has metrics but no earnings; that is an answer, not a gap.
  const earnings = earn ? { value: earn.value, tone: earn.muted ? 'oh-na' : '' } : m ? { value: 'None', tone: 'oh-na' } : wait(undefined)
  const ex = m?.dividendExDate?.slice(0, 10)
  const exDays = ex ? daysBetween(today, ex) : undefined
  const exDiv = ex && exDays !== undefined ? { value: shortDate(ex, today), tone: exDays < 0 ? 'oh-na' : '' } : m ? { value: 'None', tone: 'oh-na' } : wait(undefined)
  const iv30 = m?.iv30 ?? m?.ivIndex
  const diff = m?.ivHv30Diff ?? (iv30 !== undefined && m?.hv30 !== undefined ? iv30 - m.hv30 : undefined)
  const rating = m?.liquidityRating

  const expName = exp ? `${shortDate(exp.date, today)}${exp.root && exp.root !== symbol ? ` ${exp.root}` : ''}` : ''
  const pcVol = scan && putCallRatio(scan.putVolume, scan.callVolume)
  const pcOi = scan && putCallRatio(scan.putOi, scan.callOi)
  const pc = (v: number | undefined) => (scan ? { value: v === undefined ? 'n/a' : v.toFixed(2), tone: v === undefined ? 'oh-na' : '' } : { value: '…', tone: 'oh-na' })
  const pcTitle = (what: string, puts: number | undefined, calls: number | undefined) =>
    scan
      ? `Put/call ratio by ${what}, ${exp?.date} expiration: ${fmtInt(puts)} puts / ${fmtInt(calls)} calls. ${scan.reported} of ${scan.contracts} contracts reported, read ${new Date(scan.at).toLocaleTimeString([], { hour12: false })}`
      : `Reading every strike of ${exp?.date ?? 'the expiration'}…`

  return (
    <SideScroll className={`opt-header${future ? ' future' : ''}`} aria-label={`Options overview for ${symbol}`}>
      {future ? (
        <div className="oh-none">
          <b>{symbol}</b> Futures have no IV rank, historical volatility, earnings or dividend data.
        </div>
      ) : (
        <>
          <Cell label="IV rank" {...wait(m?.ivRank === undefined ? undefined : (m.ivRank * 100).toFixed(1))} title="Where today's implied volatility sits between its 52-week low (0) and high (100)">
            <Gauge at={m?.ivRank} />
          </Cell>
          <Cell label="IV %ile" {...wait(m?.ivPercentile === undefined ? undefined : (m.ivPercentile * 100).toFixed(1))} title="Share of the last 52 weeks' days with lower implied volatility than today">
            <Gauge at={m?.ivPercentile} />
          </Cell>
          <Cell label="IV 30" {...wait(pct1(iv30))} title="30-day implied volatility" />
          <Cell label="HV 30" {...wait(pct1(m?.hv30))} title="Historical (realised) volatility over 30 days" />
          <Cell
            label="IV − HV"
            {...wait(diff === undefined ? undefined : `${diff > 0 ? '+' : diff < 0 ? '−' : ''}${Math.abs(diff * 100).toFixed(1)}`)}
            note={diff !== undefined ? 'pts' : undefined}
            title="30-day implied minus 30-day historical volatility, in volatility points. Positive: options price in more movement than there has been."
          />
          <Cell label={earn?.estimated ? 'Earnings (est.)' : 'Earnings'} {...earnings} note={earn?.note} title={earn?.title ?? (m ? `${symbol} has no earnings date` : undefined)} />
          <Cell
            label="Ex-div"
            {...exDiv}
            note={exDays === undefined ? undefined : exDays < 0 ? 'last' : exDays === 0 ? 'today' : `${exDays}d`}
            title={ex ? `${exDays! < 0 ? 'Last' : 'Next'} ex-dividend date ${ex}${m?.dividendYield ? `, yield ${pct1(m.dividendYield)}` : ''}` : m ? `${symbol} has no dividend date` : undefined}
          />
          <Cell label="Liquidity" {...wait(rating === undefined ? undefined : String(rating))} note={rating === undefined ? undefined : '/ 5'} title="tastytrade's options liquidity rating, 0 to 5 (higher trades tighter)" />
        </>
      )}
      <Cell label="P/C vol" {...pc(pcVol)} note={<span className="oh-exp">{expName}</span>} title={pcTitle('volume', scan?.putVolume, scan?.callVolume)} />
      <Cell label="P/C OI" {...pc(pcOi)} note={<span className="oh-exp">{expName}</span>} title={pcTitle('open interest', scan?.putOi, scan?.callOi)} />
    </SideScroll>
  )
}
