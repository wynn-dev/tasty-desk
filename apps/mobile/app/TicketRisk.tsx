// What a staged spread can make and lose, in the ticket.
import { useMemo } from 'react'
import { useSpot } from '../lib/analytics'
import { chains } from '../lib/chains'
import { riskMarketOf } from '../lib/options'
import { useQuoteSubs } from '../lib/subs'
import type { TicketDraft } from '../lib/ticket'
import { Empty } from './bits'
import { RiskGraph } from './RiskGraph'

/** The legs keep their own underlying when another symbol is followed. */
export function TicketRisk({ draft }: { draft: TicketDraft }) {
  const market = useMemo(() => riskMarketOf(draft.legs, chains.values()), [draft.legs])
  const streamer = typeof market === 'string' ? undefined : market.streamer
  useQuoteSubs(streamer ? [streamer] : [])
  const spot = useSpot(streamer)
  return <div className="tkRisk">{typeof market === 'string' ? <Empty>{market}</Empty> : <RiskGraph draft={draft} spot={spot} market={market} />}</div>
}
