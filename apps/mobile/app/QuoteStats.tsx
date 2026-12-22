// Quote stats under the chart: bid/ask with sizes, day range, open, previous
// close, volume, IV. Stale values are greyed until the stream is live.
import type { Instrument } from '@tasty-desk/core/types'
import { useRef } from 'react'
import { statsText } from '../lib/chartFit'
import { compact, ivPct, px } from '../lib/format'
import { useFresh, useQuote } from '../lib/quotes'
import { barText, useTextScale } from '../lib/textScale'
import { Stat } from './bits'
import { useSize } from './size'

/** Four to a row; all eight in one where they fit. Each column is as wide as its longest value needs. */
export function QuoteStats({ inst }: { inst: Instrument }) {
  const q = useQuote(inst.streamerSymbol)
  const fresh = useFresh(inst.streamerSymbol)
  const box = useRef<HTMLDivElement | null>(null)
  const text = barText(useTextScale())
  const { w } = useSize(box)
  const cells: [string, string][] = [
    ['Bid', `${px(q?.bid)} × ${compact(q?.bidSize)}`],
    ['Ask', `${px(q?.ask)} × ${compact(q?.askSize)}`],
    ['Day range', `${px(q?.low)} – ${px(q?.high)}`],
    ['Volume', compact(q?.volume)],
    ['Open', px(q?.open)],
    ['Prev close', px(q?.prevClose)],
    ['Spread', q?.bid !== undefined && q?.ask !== undefined ? px(q.ask - q.bid) : '—'],
    ['IV', ivPct(q?.iv)]
  ]
  const wide = w >= 760 * text
  return (
    <div ref={box} className={wide ? 'stats statsRow' : 'stats'} style={{ '--fs': w ? statsText(w, cells, wide ? 8 : 4, text) : text }} data-testid="quote-stats">
      {cells.map(([k, v]) => (
        <Stat key={k} k={k} v={v} cls={fresh ? '' : 'stale'} />
      ))}
    </div>
  )
}
