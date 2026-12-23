// What the option chain stages. An order has one underlying: a leg of another
// starts a new order, and the one it took the place of waits here, whole, for
// Undo in the staged order's bar.
import { underlyingSymbol } from '@tasty-desk/core/symbols'
import { contractWords } from './options'
import { editTicket } from './orders'
import { withMid } from './pricing'
import { ticket } from './state'
import { createStore } from './store'
import { draftOf, stageLeg, type TicketDraft, type TicketLeg } from './ticket'
import type { Instrument } from '@tasty-desk/core/types'

const underlying = (l: Pick<TicketLeg, 'instrument'>) => underlyingSymbol(l.instrument.symbol)

/** Every underlying these legs are on; an order staged here has one. */
export const underlyingsOf = (legs: readonly TicketLeg[]) => [...new Set(legs.map(underlying))]

/** A tapped strike joins the staged order (`append`) or takes its place; one of another underlying always starts a new order. */
export function stageOn(d: TicketDraft, instrument: Instrument, side: 'buy' | 'sell', append: boolean): TicketDraft {
  return d.legs.some((l) => underlying(l) !== underlying({ instrument })) ? stageLeg(d, instrument, side, false) : stageLeg(d, instrument, side, append)
}

/**
 * A staged order in its bar. The words of the contracts' shared names that all
 * legs have in common stand once, in `name`: "SPXW 01/15/27" over "+1 6025C".
 * A leg says the others itself, so no two contracts read alike.
 */
export function stagedWords(legs: readonly TicketLeg[]): { name: string; legs: string[] } {
  const words = legs.map((l) => contractWords(l.instrument.symbol))
  const options = words.flatMap((w) => w ?? [])
  const common = (k: 'root' | 'date' | 'series') => options.length > 0 && options.every((w) => w[k] === options[0][k])
  const [root, date, series] = [common('root'), common('date'), common('series')]
  const say = (...parts: (string | false | undefined)[]) => parts.filter(Boolean).join(' ')
  return {
    name: say(root ? options[0].root : underlyingsOf(legs).join(', '), date && options[0].date, series && options[0].series),
    legs: legs.map((l, i) => {
      const w = words[i]
      return say(`${l.side === 'buy' ? '+' : '−'}${l.ratio}`, ...(w ? [!root && w.root, !date && w.date, w.strike, !series && w.series] : [l.instrument.symbol]))
    })
  }
}

/** The bar's two lines: the name over its legs or, where those are longer than their line, the first half of them beside the name. */
export function stagedLines(legs: readonly string[], fit: boolean): { first: string; rest: string } {
  const up = fit || legs.length < 2 ? 0 : Math.ceil(legs.length / 2)
  return { first: legs.slice(0, up).join('  '), rest: legs.slice(up).join('  ') }
}

export interface Aside {
  /** the order the new one took the place of */
  before: TicketDraft
  /** the new order's legs: while the ticket still has these, Undo can bring the other back */
  legs: TicketLeg[]
}
export const aside = createStore<Aside | null>(null)

/** The order waiting behind this one, if any. */
export const waiting = (a: Aside | null, d: TicketDraft): TicketDraft | undefined => (a && d.legs.length && a.legs === d.legs ? a.before : undefined)

/** What waits after an edit: the order an edit moved to another underlying, else what waited already. */
export function setAside(a: Aside | null, was: TicketDraft, now: TicketDraft): Aside | null {
  if (!now.legs.length) return null
  if (was.legs.length && underlyingsOf(was.legs).join() !== underlyingsOf(now.legs).join()) return { before: was, legs: now.legs }
  const before = waiting(a, was)
  return before ? { before, legs: now.legs } : null
}

function stage(fn: (d: TicketDraft) => TicketDraft) {
  const was = ticket.get()
  editTicket((d) => withMid(fn(d)))
  const now = ticket.get()
  // an order being sent takes no edit
  if (now !== was) aside.set(setAside(aside.get(), was, now))
}

export const tapStrike = (instrument: Instrument, side: 'buy' | 'sell', append: boolean) => stage((d) => stageOn(d, instrument, side, append || d.legs.some((l) => l.instrument.symbol === instrument.symbol && d.legs.length > 1)))
export const stageStrategy = (legs: TicketLeg[]) => stage(() => draftOf(legs))

/** Back to the order that was staged before. */
export function undoNewOrder() {
  const before = waiting(aside.get(), ticket.get())
  if (!before) return
  editTicket(() => before)
  aside.set(null)
}
