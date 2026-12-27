// What the option chain stages. A tap that does not join the staged order takes
// its place, and a leg of another underlying always does: an order has one. The
// order it took the place of waits here, whole, for Undo in the staged order's bar.
import { underlyingSymbol } from '@tasty-desk/core/symbols'
import { contractWords } from './options'
import { editTicket, newTicket, showTicketAccount } from './orders'
import { atPrice, withMid, type NetPrice } from './pricing'
import { firstDraft, isNobodys } from './startDraft'
import { ticket, ui } from './state'
import { createStore } from './store'
import { draftOf, stageLeg, typePrice, type TicketDraft, type TicketLeg } from './ticket'
import type { Instrument } from '@tasty-desk/core/types'

const underlying = (l: Pick<TicketLeg, 'instrument'>) => underlyingSymbol(l.instrument.symbol)

/** Every underlying these legs are on; an order staged here has one. */
export const underlyingsOf = (legs: readonly TicketLeg[]) => [...new Set(legs.map(underlying))]

const sameUnderlying = (d: TicketDraft, instrument: Instrument) => d.legs.every((l) => underlying(l) === underlying({ instrument }))

/** A tapped strike joins the staged order (`append`) or takes its place; one of another underlying always starts a new order. */
export function stageOn(d: TicketDraft, instrument: Instrument, side: 'buy' | 'sell', append: boolean): TicketDraft {
  return stageLeg(d, instrument, side, append && sameUnderlying(d, instrument))
}

const times = (quantity: number) => (quantity === 1 ? '' : `${quantity} × `)

/**
 * A staged order in its bar. The words of the contracts' shared names that all
 * legs have in common stand once, in `name`: "SPXW 01/15/27" over "+1 6025C".
 * A leg says the others itself, so no two contracts read alike. One leg has its
 * whole size, "+2 180P"; of several each has its ratio, and the name how many
 * spreads go out: "2 × SPXW 01/15/27".
 */
export function stagedWords(legs: readonly TicketLeg[], quantity = 1): { name: string; legs: string[] } {
  const words = legs.map((l) => contractWords(l.instrument.symbol))
  const options = words.flatMap((w) => w ?? [])
  const common = (k: 'root' | 'date' | 'series') => options.length > 0 && options.every((w) => w[k] === options[0][k])
  const [root, date, series] = [common('root'), common('date'), common('series')]
  const say = (...parts: (string | false | undefined)[]) => parts.filter(Boolean).join(' ')
  return {
    name: times(legs.length > 1 ? quantity : 1) + say(root ? options[0].root : underlyingsOf(legs).join(', '), date && options[0].date, series && options[0].series),
    legs: legs.map((l, i) => {
      const w = words[i]
      return say(`${l.side === 'buy' ? '+' : '−'}${legs.length > 1 ? l.ratio : l.ratio * quantity}`, ...(w ? [!root && w.root, !date && w.date, w.strike, !series && w.series] : [l.instrument.symbol]))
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
  /** the price, always there: beside the name, or else after the legs */
  price: string
  priceBy: 'name' | 'legs'
  oneLine: boolean
  /** the buttons draw in */
  tight: boolean
  /** how far the lines draw in; never below standard size */
  drawn: number
}

/** The bar's two lines as they are written. */
export const barLines = (b: Pick<StagedBar, 'name' | 'first' | 'mark' | 'rest' | 'price' | 'priceBy'>): [string, string] => [
  [b.name, b.priceBy === 'name' && b.price].filter(Boolean).join(' · ') + (b.first ? ` ${b.first}` : ''),
  b.mark + [b.rest, b.priceBy === 'legs' && b.price].filter(Boolean).join(' · ')
]

/**
 * What the staged order's bar says in `width`, at the bar's text size `k`. The
 * price is never left out: what the legs take of its room, they give up first.
 * A leg stands whole or not at all: all legs under the name; else the first
 * half of them beside it; else only how many there are, so two orders never
 * look the same for what was cut off. `measure` gives a text's width at a font size.
 */
export function stagedBar({ legs, quantity }: Pick<TicketDraft, 'legs' | 'quantity'>, price: string, { width, k, slim, isNew }: { width: number; k: number; slim: boolean; isNew: boolean }, measure: (t: string, size: number, weight?: number) => number): StagedBar {
  const { name, legs: said } = stagedWords(legs, quantity)
  // digits of one width, and the wider of the two words: a tick never moves anything to another line
  const still = (t: string) => t.replace(/\d/g, '0').replace(/\bCR\b/, 'DB')
  const lbl = (t: string) => (measure(still(t).toUpperCase(), 10, 600) + t.length * 0.8) * k
  const text = (t: string) => measure(still(t), 11.5) * k
  const all = said.join('  ')
  const buttons = ['RISK', 'TRADE', ...(isNew ? ['UNDO'] : [])]
  const bare = width - 20 - buttons.reduce((w, b) => w + measure(b, 11.5, 600) * k, 0)

  const half = Math.ceil(said.length / 2)
  const on = times(quantity) + underlyingsOf(legs).join(', ')
  const dates = new Set(legs.flatMap((l) => contractWords(l.instrument.symbol)?.date ?? [])).size
  const many = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`
  type Way = Pick<StagedBar, 'name' | 'first' | 'mark' | 'rest' | 'count' | 'price' | 'priceBy'>
  const way = (w: Partial<Way>): Way => ({ name, first: '', mark: '', rest: '', count: false, price, priceBy: 'legs', ...w })
  const whole = (['name', 'legs'] as const).flatMap((priceBy) => (isNew ? ['New order ', 'New ', ''] : ['']).map((mark) => way({ mark, rest: all, priceBy })))
  const counted = { name: `${on} · ${many(legs.length, 'leg')}`, count: true }
  const least = { name: on, rest: many(legs.length, 'leg'), count: true }
  const short = price.replace(' mid', '')
  const halves = way({ first: said.slice(0, half).join('  '), rest: said.slice(half).join('  ') })
  const ways = [
    ...whole,
    ...(said.length > 1 ? [halves, { ...halves, price: short }] : [way({ rest: all, price: short })]),
    way({ ...counted, rest: many(dates, 'expiration'), priceBy: 'name' }),
    way({ ...counted, rest: many(dates, 'expiration') }),
    way(counted),
    way(least),
    way({ ...least, price: short }),
    way({ ...least, rest: '', price: short })
  ]
  const longest = (w: Way) => {
    const [a, b] = barLines(w)
    return Math.max(lbl(a), text(b))
  }
  // in the narrowest pane at the largest text the buttons draw in, not the words
  const loose = whole.find((w) => longest(w) <= bare - 30 * buttons.length)
  const room = bare - (loose ? 30 : 18) * buttons.length
  // else as far in as the lines need, to standard size
  const chosen = loose ?? ways.find((w) => longest(w) * Math.min(1, 1 / k) <= room) ?? ways[ways.length - 1]
  const [a, b] = barLines(chosen)
  return {
    ...chosen,
    oneLine: slim && !chosen.first && lbl(a) + 12 + text(b) <= room,
    tight: !loose,
    drawn: Math.max(Math.min(1, 1 / k), Math.min(1, room / longest(chosen)))
  }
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

function stage(fn: (d: TicketDraft) => TicketDraft, replaces: boolean) {
  const was = ticket.get()
  // one that was sent is not staged any more: it never comes back to be sent again
  const gone = isNobodys()
  editTicket((d) => withMid(fn(d)))
  const now = ticket.get()
  // an order being sent takes no edit
  if (now !== was) aside.set(gone ? null : setAside(aside.get(), was, now, replaces))
}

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
