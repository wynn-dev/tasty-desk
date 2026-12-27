// Which of its faces the ticket has. A result is never one of them: an order
// that went out closes the ticket, and its notice tells what became of it.
import { wasSent } from './orders'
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
  return p.intent.outcome === 'reviewed' || p.intent.outcome === 'unknown' ? 'unknown' : 'gone'
}
