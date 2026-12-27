// Keeps the ticket started: what nobody wrote follows the symbol on the chart and
// takes its first price from the market. Whatever somebody changed stays, and is
// never replaced. Nothing here reviews or sends.
import { account, positionQty } from './data'
import { writeFor } from './draftAccount'
import { isClosing } from './draftWords'
import { closeTicket, ticketOpen } from './nav'
import { editTicket, showTicketAccount, ticketPhase, wasSent } from './orders'
import { freshTick, quoteTick } from './quotes'
import { bothSides, firstDraft, priced, remember, startedDraft, untouched, withoutExits } from './startDraft'
import { ticket, ui } from './state'
import { draftOf, type TicketDraft } from './ticket'
import { ticks } from './ticks'
import { viewOf } from './ticketView'

function put(d: TicketDraft) {
  editTicket(() => d)
  // nobody wrote it: it is for the account that is shown
  writeFor(d, undefined)
  // an order being sent takes no edit
  if (ticketPhase.get().kind !== 'sending') startedDraft.set(ticket.get())
}

/** Only what nobody wrote makes room: nothing at all, an order that went out, or what was put here before. */
function start() {
  if (!ticketOpen.get()) return
  const { symbol, contract } = ui.get()
  const d = ticket.get()
  const free = !d.legs.length || untouched() || viewOf(ticketPhase.get()) === 'gone'
  if (bothSides.get() && bothSides.get() !== symbol.symbol) bothSides.set(null)
  if (!free || contract || !symbol.streamerSymbol || bothSides.get() === symbol.symbol) return
  if (untouched() && d.legs[0]?.instrument.symbol === symbol.symbol) return
  put(firstDraft(symbol))
}

let open = ticketOpen.get()
ticketOpen.subscribe(() => {
  if (open === ticketOpen.get()) return
  open = ticketOpen.get()
  if (!open) {
    bothSides.set(null)
    // it is made anew the next time, at the price then
    if (untouched()) put(draftOf([]))
    startedDraft.set(null)
  } else {
    start()
    showTicketAccount()
  }
})
ui.subscribe(start)

/** Its price comes with the first quote, once: it never runs after the market. */
function price() {
  const d = ticket.get()
  if (!untouched() || !d.legs.length || d.limit !== undefined || d.orderType !== 'Limit') return
  const next = priced(d)
  if (next !== d) put(next)
}
for (const s of [quoteTick, freshTick, ticks]) s.subscribe(price)

/** The positions came after it, or changed: exits nobody asked for go from an order that now only brings one down. */
account.subscribe(() => {
  const d = ticket.get()
  if (untouched() && d.bracket && isClosing(d, positionQty)) put(withoutExits(d))
})

let out = false
ticketPhase.subscribe(() => {
  const p = ticketPhase.get()
  // its review was asked for: somebody means it as it stands
  if (p.kind !== 'editing') startedDraft.set(null)
  const before = out
  out = wasSent(p)
  if (out && !before) remember(ticket.get())
  // it is the market's now: a notice says what becomes of it, wherever the app is
  if (viewOf(p) === 'gone') closeTicket()
})
