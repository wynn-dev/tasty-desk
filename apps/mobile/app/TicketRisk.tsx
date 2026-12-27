// What a staged spread can make and lose, in the ticket.
import { useMemo, type RefObject } from 'react'
import { useSpot } from '../lib/analytics'
import { chains } from '../lib/chains'
import { riskMarketOf } from '../lib/options'
import { figuresHeight, graphHeight } from '../lib/riskFit'
import { useQuoteSubs } from '../lib/subs'
import { barText, useTextScale } from '../lib/textScale'
import type { TicketDraft } from '../lib/ticket'
import { Empty } from './bits'
import { RiskGraph } from './RiskGraph'

/** The legs keep their own underlying when another symbol is followed. `plot` and `bare`: as RiskGraph takes them. `box`: around all of it, for whoever measures it. */
export function TicketRisk({ draft, plot, bare, box }: { draft: TicketDraft; plot: number; bare?: boolean; box?: RefObject<HTMLDivElement | null> }) {
  const market = useMemo(() => riskMarketOf(draft.legs, chains.values()), [draft.legs])
  const streamer = typeof market === 'string' ? undefined : market.streamer
  useQuoteSubs(streamer ? [streamer] : [])
  const spot = useSpot(streamer)
  const text = useTextScale()
  // as tall before its prices as with them: the graph, and two lines of figures
  const graph = graphHeight(plot, barText(text))
  return (
    <div ref={box} className="tkRisk" style={{ minHeight: graph + (bare ? 0 : figuresHeight(text)) }}>
      {typeof market !== 'string' ? (
        <RiskGraph draft={draft} spot={spot} market={market} plot={plot} bare={bare} />
      ) : plot ? (
        <div style={{ height: graph }}>
          <Empty>{market}</Empty>
        </div>
      ) : null}
    </div>
  )
}
