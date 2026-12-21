// Quote stats under the chart: bid/ask with sizes, day range, open, previous
// close, volume, IV. Stale values are greyed until the stream is live.
import type { Instrument } from '@tasty-desk/core/types'
import { compact, ivPct, px } from '../lib/format'
import { useFresh, useQuote } from '../lib/quotes'
import { Stat } from './bits'

export function QuoteStats({ inst }: { inst: Instrument }) {
  const q = useQuote(inst.streamerSymbol)
  const fresh = useFresh(inst.streamerSymbol)
  const cls = fresh ? '' : 'stale'
  return (
    <div className="stats" data-testid="quote-stats">
      <Stat k="Bid" v={`${px(q?.bid)} × ${compact(q?.bidSize)}`} cls={cls} />
      <Stat k="Ask" v={`${px(q?.ask)} × ${compact(q?.askSize)}`} cls={cls} />
      <Stat k="Day range" v={`${px(q?.low)} – ${px(q?.high)}`} cls={cls} />
      <Stat k="Volume" v={compact(q?.volume)} cls={cls} />
      <Stat k="Open" v={px(q?.open)} cls={cls} />
      <Stat k="Prev close" v={px(q?.prevClose)} cls={cls} />
      <Stat k="Spread" v={q?.bid !== undefined && q?.ask !== undefined ? px(q.ask - q.bid) : '—'} cls={cls} />
      <Stat k="IV" v={ivPct(q?.iv)} cls={cls} />
    </div>
  )
}
