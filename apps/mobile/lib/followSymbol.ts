// Keeps the ticket started: what nobody wrote follows the symbol on the chart, and
// a price nobody set follows the market. Whatever somebody changed stays, and is
// never replaced. Nothing here reviews or sends.
import { account, positionQty } from './data'
import { writeFor } from './draftAccount'
import { isClosing } from './draftWords'
import { closeTicket, ticketOpen } from './nav'
import { editTicket, showTicketAccount, ticketPhase, wasSent } from './orders'
import { withMid } from './pricing'
import { freshTick, quoteTick } from './quotes'
import { bothSides, firstDraft, remember, startedDraft, untouched, withLastExits, withoutExits } from './startDraft'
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

/** The offered price goes along with the market this often at most: it is there to be read. */
export const FOLLOW_MS = 500
let rests: ReturnType<typeof setTimeout> | undefined

/**
 * Until somebody sets a price, the limit is the ticket's own offer: the mid as
 * it is now, and the exits of the last order as far away from it. Only while the
 * order is written: from the tap on Review on it stands still (lib/orders.ts).
 */
function price() {
  const d = ticket.get()
  if (!d.offered || !d.legs.length || ticketPhase.get().kind !== 'editing') return
  // the first one is waited for
  if (rests && d.limit !== undefined) return
  const at = withMid(d)
  if (at === d) return
  clearTimeout(rests)
  rests = setTimeout(() => {
    rests = undefined
    price()
  }, FOLLOW_MS)
  const first = untouched() && d.limit === undefined
  const now = at.limit !== undefined && (first || d.bracket) ? withLastExits(at) : at
  if (untouched()) put(now)
  else editTicket(() => now)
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
