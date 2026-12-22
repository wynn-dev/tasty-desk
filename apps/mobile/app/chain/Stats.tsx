// The options header: how expensive volatility is, what is coming up, how
// liquid the options are and which way they trade. Same figures and order as
// the desktop's options header.
import { easternDateOf, putCallRatio } from '@tasty-desk/core/options'
import type { ChainExpiration, Instrument } from '@tasty-desk/core/types'
import * as UI from 'one/ui'
import { memo } from 'react'
import { useActivity, useMetrics } from '../../lib/analytics'
import { headerStats, type HeaderStat } from '../../lib/chain'
import { barText, pt, useTextScale } from '../../lib/textScale'

export const OptionStats = memo(function OptionStats({ underlying, exp, width }: { underlying: Instrument; exp?: ChainExpiration; width: number }) {
  const h = Math.round(36 * barText(useTextScale()))
  const metrics = useMetrics(underlying.symbol)
  const activity = useActivity(exp)
  const future = underlying.instrumentType === 'Future'
  const ratio = (id: string, label: string, puts?: number, calls?: number): HeaderStat => {
    const r = puts === undefined || calls === undefined ? undefined : putCallRatio(puts, calls)
    return { id, label, value: activity ? (r === undefined ? 'n/a' : r.toFixed(2)) : '…', dim: r === undefined }
  }
  const stats = [
    ...(future || metrics === null ? [] : headerStats(metrics, easternDateOf(Date.now()))),
    ratio('pcv', 'P/C vol', activity?.putVolume, activity?.callVolume),
    ratio('pco', 'P/C OI', activity?.putOi, activity?.callOi)
  ]
  return (
    <UI.Scroll axis="x" style={{ flex: 'none', height: h + 1, borderBottom: '1px solid var(--line)' }}>
      <div className="row bar" style={{ minWidth: width, height: h, padding: '0 8px', gap: 10, justifyContent: future || metrics === null ? 'flex-start' : 'space-between' }} data-testid="option-stats">
        {future || metrics === null ? (
          <span className="faint" style={{ fontSize: pt(11) }}>
            {future ? 'Futures: no IV rank, historical volatility, earnings or dividend data' : 'This server does not send market metrics'}
          </span>
        ) : null}
        {stats.map((s) => (
          <div key={s.id} className="col" style={{ gap: 1, flex: 'none' }} data-testid={`stat-${s.id}`}>
            <span className="statK">{s.label}</span>
            <span className={s.dim ? 'statV statDim' : 'statV'}>
              {s.value}
              {s.note ? ` ${s.note}` : ''}
            </span>
          </div>
        ))}
      </div>
    </UI.Scroll>
  )
})
