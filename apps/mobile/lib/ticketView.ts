// Which of its faces the ticket has. A result is never one of them: an order
// that went out closes the ticket, and its notice tells what became of it.
import { showInTicket } from './answers'
import { ticketPhase, wasSent } from './orders'
import { ticket } from './state'
import { useStore } from './store'
import { emptyDraft, type TicketDraft } from './ticket'
import type { Phase } from './ticketMachine'

/**
 * `form`: it can be written, also after nothing went out.
 * `review`: what the server answered stands there, or is on its way there or to the market.
 * `unknown`: it went out, and nobody knows yet what became of it.
 * `gone`: it is the market's now.
 */
export type TicketView = 'form' | 'review' | 'unknown' | 'gone'

export function viewOf(p: Phase): TicketView {
  if (p.kind === 'editing') return 'form'
  // a refusal has the order it is about; what is wrong with the draft itself is said beside it
  if (p.kind === 'failed') return p.intent ? 'review' : 'form'
  if (p.kind !== 'sent') return 'review'
  if (!wasSent(p)) return 'form'
  return ['reviewed', 'pending', 'unknown'].includes(p.intent.outcome) ? 'unknown' : 'gone'
}

const NONE = emptyDraft()
/**
 * The order that waits in the ticket. One that went out waits no more, though
 * the ticket keeps it until it is opened again: whatever shows an order and
 * opens the ticket for it takes it from here, so that it never names another.
 */
export const stagedOf = (d: TicketDraft, p: Phase): TicketDraft => (viewOf(p) === 'gone' ? NONE : d)
export const useStaged = (): TicketDraft => stagedOf(useStore(ticket), useStore(ticketPhase))

/**
 * The ticket is open and says `p`; `visible`: to somebody. An answer it says is
 * seen there. One that nobody knows yet is not: its notice is still to tell what
 * became of it, after the ticket has closed.
 */
export function saysInTicket(p: Phase, visible: boolean): (() => void) | undefined {
  const view = viewOf(p)
  return view === 'gone' ? undefined : showInTicket(p, visible && view !== 'unknown')
}
