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

export interface StagedBar {
  name: string
  /** the first legs, beside the name in the price's place */
  first: string
  /** "New order", where Undo stands */
  mark: string
  rest: string
  /** the legs do not fit whole: the bar counts them, and leads to the ticket */
  count: boolean
  price: boolean
  oneLine: boolean
  /** the buttons draw in */
  tight: boolean
  /** how far the lines draw in; never below standard size */
  drawn: number
}

/**
 * What the staged order's bar says in `width`, at the bar's text size `k`. A leg
 * stands whole or not at all: all legs under the name; else the first half of
 * them beside it; else only how many there are, so two orders never look the
 * same for what was cut off. `measure` gives a text's width at a font size.
 */
export function stagedBar(legs: readonly TicketLeg[], price: string, { width, k, slim, isNew }: { width: number; k: number; slim: boolean; isNew: boolean }, measure: (t: string, size: number, weight?: number) => number): StagedBar {
  const { name, legs: said } = stagedWords(legs)
  const lbl = (t: string) => (measure(t.toUpperCase(), 10, 600) + t.length * 0.8) * k
  const text = (t: string) => measure(t, 11.5) * k
  const all = said.join('  ')
  const buttons = ['RISK', 'TRADE', ...(isNew ? ['UNDO'] : [])]
  const bare = width - 20 - buttons.reduce((w, b) => w + measure(b, 11.5, 600) * k, 0)
  // in the narrowest pane at the largest text the buttons draw in, not the name
  const tight = Math.max(lbl(name), text((isNew ? 'New ' : '') + all)) > bare - 30 * buttons.length
  const room = bare - (tight ? 18 : 30) * buttons.length
  const mark = !isNew ? '' : text(`New order ${all}`) <= room ? 'New order ' : 'New '

  const half = Math.ceil(said.length / 2)
  const on = underlyingsOf(legs).join(', ')
  const dates = new Set(legs.flatMap((l) => contractWords(l.instrument.symbol)?.date ?? [])).size
  const many = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`
  const ways = [
    { name, first: '', mark, rest: all, count: false },
    ...(said.length > 1 ? [{ name, first: said.slice(0, half).join('  '), mark: '', rest: said.slice(half).join('  '), count: false }] : []),
    { name: `${on} · ${many(legs.length, 'leg')}`, first: '', mark: '', rest: many(dates, 'expiration'), count: true }
  ]
  const longest = (w: (typeof ways)[number]) => Math.max(lbl(w.first ? `${w.name} ${w.first}` : w.name), text(w.mark + w.rest))
  const way = ways.find((w) => longest(w) * Math.min(1, 1 / k) <= room) ?? { name: on, first: '', mark: '', rest: many(legs.length, 'leg'), count: true }
  const named = lbl(`${way.name} · ${price}`)
  return {
    ...way,
    price: !way.first && named <= room,
    oneLine: slim && !way.first && named + 12 + text(way.mark + way.rest) <= room,
    tight,
    // the longer line at the reader's size where it fits, else as far in as it needs
    drawn: Math.max(Math.min(1, 1 / k), Math.min(1, room / longest(way)))
  }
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
