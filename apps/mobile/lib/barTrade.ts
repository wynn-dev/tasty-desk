// What the bar's button says beside the symbol all follow. It opens the ticket,
// and an order that was started stays in that one: so the button never says
// Trade beside one instrument and opens another.
import type { Conn } from './conn'
import { draftTitle } from './draftWords'
import type { UiState } from './state'
import type { TicketDraft } from './ticket'
import type { Phase } from './ticketMachine'
import { viewOf } from './ticketView'

export interface BarTrade {
  label: 'Trade' | 'Resume'
  /** for VoiceOver, where the label is not all of it */
  says?: string
}

export function barTrade(d: TicketDraft, phase: Phase, { symbol, contract }: Pick<UiState, 'symbol' | 'contract'>, c: Pick<Conn, 'state' | 'device'>): BarTrade {
  // one that went out makes room for the symbol; an option that was tapped is offered as long as nothing is written
  const legs = viewOf(phase) === 'gone' ? [] : d.legs.length || !contract ? d.legs : [{ instrument: contract, side: 'buy' as const, ratio: 1 }]
  const same = legs.length === 1 && legs[0].instrument.symbol === symbol.symbol
  // a phone that may not trade can only have it reviewed
  const mayTrade = c.state !== 'ready' || !!c.device?.permissions.includes('trade')
  if (!legs.length || same || !mayTrade) return { label: 'Trade' }
  return { label: 'Resume', says: `Resume order, ${draftTitle({ legs }).title}` }
}
