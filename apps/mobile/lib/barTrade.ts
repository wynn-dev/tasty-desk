// What the bar's button says beside the symbol all follow. It opens the ticket,
// and an order that was started stays in that one: so the button never says
// Trade beside one instrument and opens another.
import { draftTitle } from './draftWords'
import type { UiState } from './state'
import type { TicketDraft } from './ticket'
import type { Phase } from './ticketMachine'
import { stagedOf } from './ticketView'

export interface BarTrade {
  label: 'Trade' | 'Resume' | 'Review'
  /** for VoiceOver, where the label is not all of it */
  says?: string
}

export function barTrade(d: TicketDraft, phase: Phase, { symbol, contract }: Pick<UiState, 'symbol' | 'contract'>, review?: boolean): BarTrade {
  if (review) return { label: 'Review' }
  // an option that was tapped is offered as long as nothing is written
  const staged = stagedOf(d, phase).legs
  const legs = staged.length || !contract ? staged : [{ instrument: contract, side: 'buy' as const, ratio: 1 }]
  const same = legs.length === 1 && legs[0].instrument.symbol === symbol.symbol
  if (!legs.length || same) return { label: 'Trade' }
  return { label: 'Resume', says: `Resume order, ${draftTitle({ legs }).title}` }
}
