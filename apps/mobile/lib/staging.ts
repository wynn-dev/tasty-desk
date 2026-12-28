// What the option chain stages. A tap that does not join the staged order takes
// its place, and a leg of another underlying always does: an order has one. The
// order it took the place of waits here, whole, for Undo in the staged order's bar.
import { underlyingSymbol } from '@tasty-desk/core/symbols'
import { editTicket, newTicket, showTicketAccount } from './orders'
import { atPrice, withMid, type NetPrice } from './pricing'
import { firstDraft, isNobodys } from './startDraft'
import { ticket, ui } from './state'
import { createStore } from './store'
import { closingAll, draftOf, stageLeg, typePrice, type TicketDraft, type TicketLeg } from './ticket'
import type { Phase } from './ticketMachine'
import type { Instrument } from '@tasty-desk/core/types'

const underlying = (l: Pick<TicketLeg, 'instrument'>) => underlyingSymbol(l.instrument.symbol)

/** Every underlying these legs are on; an order staged here has one. */
export const underlyingsOf = (legs: readonly TicketLeg[]) => [...new Set(legs.map(underlying))]

const sameUnderlying = (d: TicketDraft, instrument: Instrument) => d.legs.every((l) => underlying(l) === underlying({ instrument }))

/** A tapped strike joins the staged order (`append`) or takes its place; one of another underlying always starts a new order. */
export function stageOn(d: TicketDraft, instrument: Instrument, side: 'buy' | 'sell', append: boolean): TicketDraft {
  return stageLeg(d, instrument, side, append && sameUnderlying(d, instrument))
}

export interface Aside {
  /** the order the new one took the place of */
  before: TicketDraft
  /** the new order's legs: while the ticket still has these, Undo can bring the other back */
  legs: TicketLeg[]
  /** what waited behind that order */
  behind: Aside | null
}
export const aside = createStore<Aside | null>(null)

/** The order waiting behind this one, if any. */
export const waiting = (a: Aside | null, d: TicketDraft): TicketDraft | undefined => (a && a.legs === d.legs ? a.before : undefined)

/** What waits after a tap: the whole order it `replaced`, unless that is the same one again; after an edit, what waited already. */
export function setAside(a: Aside | null, was: TicketDraft, now: TicketDraft, replaced: boolean): Aside | null {
  if (!now.legs.length) return null
  const behind = waiting(a, was) ? a : null
  if (replaced && was.legs.length && JSON.stringify(was) !== JSON.stringify(now)) return { before: was, legs: now.legs, behind }
  return behind && { ...behind, legs: now.legs }
}

function put(fn: (d: TicketDraft) => TicketDraft, replaces: boolean) {
  const was = ticket.get()
  // one that was sent is not staged any more: it never comes back to be sent again
  const gone = isNobodys()
  editTicket(fn)
  const now = ticket.get()
  // an order being sent takes no edit
  if (now !== was) aside.set(gone ? null : setAside(aside.get(), was, now, replaces))
}
const stage = (fn: (d: TicketDraft) => TicketDraft, replaces: boolean) => put((d) => withMid(fn(d)), replaces)

/** Changes the legs of the order that is written. It stays the same order: what waits behind it still does. */
export const editLegs = (fn: (d: TicketDraft) => TicketDraft) => put(fn, false)

/** Whether a tapped strike becomes part of the staged order: with MULTI-LEG on, or when it is a leg of a spread already. */
const joins = (d: TicketDraft, instrument: Instrument, append: boolean) =>
  sameUnderlying(d, instrument) && (append || (d.legs.length > 1 && d.legs.some((l) => l.instrument.symbol === instrument.symbol)))

export function tapStrike(instrument: Instrument, side: 'buy' | 'sell', append: boolean) {
  // the first tap after a send starts a new order, whatever was sent
  const join = !isNobodys() && joins(ticket.get(), instrument, append)
  stage((d) => stageOn(d, instrument, side, join), !join)
}
export const stageStrategy = (legs: TicketLeg[]) => stage(() => draftOf(legs), true)

/** An order of its own for this instrument; one that was staged waits behind it. */
export const startOrder = (instrument: Instrument, side: 'buy' | 'sell', price?: number) =>
  stage((d) => {
    const next = draftOf([{ instrument, side, ratio: 1 }])
    // the same order again keeps what was typed in it
    if (price === undefined) return d.legs.length === 1 && d.legs[0].instrument.symbol === instrument.symbol && d.legs[0].side === side && !isNobodys() ? d : next
    return typePrice(next, 'limit', '', price)
  }, true)

/** The order in the ticket becomes the one that ends this position: the other way, for all of `held`. */
export const stageClose = (instrument: Instrument, held: number) => stage((d) => closingAll(d, instrument, held), false)

/** This order is for another underlying than the chart's. */
const elsewhere = (d: TicketDraft, chart: Instrument) => d.legs.length > 0 && !sameUnderlying(d, chart)

/** Whether a review leads to an order for the chart's symbol. One on its way to the market never does: it stays until its answer. */
export const makesRoom = (p: Phase, d: TicketDraft, chart: Instrument) => ['reviewing', 'reviewed', 'failed'].includes(p.kind) && elsewhere(d, chart)

/** What the head of a written order leads to: back to the one that waits behind it, unless the chart shows a symbol that neither is for. */
export function leadsTo(d: TicketDraft, a: Aside | null, chart: Instrument): 'back' | 'new' | undefined {
  const before = waiting(a, d)
  if (before?.legs.length && !(elsewhere(d, chart) && elsewhere(before, chart))) return 'back'
  return elsewhere(d, chart) ? 'new' : undefined
}

/** What the ticket starts with for the symbol on the chart, in place of an order for another one, which waits behind it. */
export const startFollowed = () => stage(() => firstDraft(ui.get().symbol), true)

/** A price for the staged legs, as Bid, Mid and Ask give one. */
export const priceStaged = (n: NetPrice) => stage((d) => (d.legs.length ? atPrice(d, n) : d), false)

/** An empty ticket, for one that offers an instrument and no side yet. The order that was staged is kept for when a side is chosen. */
export function clearForNew() {
  const [was, gone] = [ticket.get(), isNobodys()]
  if (!was.legs.length) return
  newTicket()
  const now = ticket.get()
  if (now !== was) aside.set(gone ? null : { before: was, legs: now.legs, behind: waiting(aside.get(), was) ? aside.get() : null })
}

/** Back to the order that was staged before, exactly as it was. */
export function undoNewOrder() {
  const [a, was] = [aside.get(), ticket.get()]
  const before = waiting(a, was)
  if (!a || !before) return
  editTicket(() => before)
  if (ticket.get() === was) return
  aside.set(a.behind)
  showTicketAccount()
}
