// What the ticket starts with, so that it never opens empty: one order for the
// symbol on the chart, to buy at mid, as large as the last one sent for it from
// this phone, and with exits as far away as that one had. followSymbol.ts says
// when it is put there. Nothing here reviews or sends.
import type { Instrument } from '@tasty-desk/core/types'
import { entryOf } from './draftLines'
import { conn } from './conn'
import { positionQty } from './data'
import { isClosing } from './draftWords'
import { wasSent } from './orders'
import { readJson, writeJson } from './persist'
import { withMid } from './pricing'
import { ticket } from './state'
import { createStore } from './store'
import { draftOf, type TicketDraft } from './ticket'
import { stepPrice } from './ticks'

/** The draft put there by itself, for as long as it is the ticket's as it was. */
export const startedDraft = createStore<TicketDraft | null>(null)
/** The instrument a ticket was opened for without a side: both are offered, and none is chosen. */
export const bothSides = createStore<string | null>(null)

/** Of the last order sent for a symbol. Exits as a share of the entry's price. */
interface Last {
  quantity: number
  target?: number
  stop?: number
}
const KEY = 'td.lastOrders'
const MOST = 200
const keyOf = (symbol: string) => `${conn.get().status?.env ?? ''} ${symbol}`
const lastOf = (symbol: string): Last | undefined => {
  const l = readJson<Record<string, Last>>(KEY)?.[keyOf(symbol)]
  return l && Number.isInteger(l.quantity) && l.quantity > 0 ? l : undefined
}

/** How far this price is from the entry. */
const share = (price: number | undefined, entry: number | undefined) => (price && entry ? Math.abs(price - entry) / entry : undefined)
/** The price this far from the entry, on the side where this exit belongs, on a valid step. */
export function exitAt(d: TicketDraft, exit: 'takeProfit' | 'stopLoss', far: number): number | undefined {
  const entry = entryOf(d)
  if (entry === undefined) return undefined
  const up = (d.legs[0].side === 'buy') === (exit === 'takeProfit')
  const to = stepPrice(d.legs[0].instrument, entry * (1 + (up ? far : -far)), 0)
  // a step can bring it back to the entry, where it is no exit
  return to && (up ? to > entry : to < entry) ? to : undefined
}
/** The exits the last order for it had, else none. */
export function lastExit(d: TicketDraft, exit: 'takeProfit' | 'stopLoss'): number | undefined {
  const l = d.legs[0] && lastOf(d.legs[0].instrument.symbol)
  const far = exit === 'takeProfit' ? l?.target : l?.stop
  return far ? exitAt(d, exit, far) : undefined
}

export function remember(d: TicketDraft) {
  if (d.legs.length !== 1 || !(d.quantity > 0)) return
  const entry = entryOf(d)
  const { [keyOf(d.legs[0].instrument.symbol)]: _, ...others } = readJson<Record<string, Last>>(KEY) ?? {}
  const last = { quantity: d.quantity, target: share(d.bracket?.takeProfit, entry), stop: share(d.bracket?.stopLoss, entry) }
  writeJson(KEY, Object.fromEntries([...Object.entries(others).slice(1 - MOST), [keyOf(d.legs[0].instrument.symbol), last]]))
}

/** To buy it, as the last one was. Its price and exits come with the first live quote. */
export function firstDraft(instrument: Instrument): TicketDraft {
  const d = draftOf([{ instrument, side: 'buy', ratio: 1 }])
  return priced({ ...d, quantity: lastOf(instrument.symbol)?.quantity ?? 1 })
}
/** At mid, once there is one, with the exits of the last order for it. */
export function priced(d: TicketDraft): TicketDraft {
  const p = withMid(d)
  return p.limit === undefined ? d : withLastExits(p)
}
/** None for an order that only brings a position down: the server refuses exits there. */
export function withLastExits(p: TicketDraft): TicketDraft {
  if (isClosing(p, positionQty)) return withoutExits(p)
  const [takeProfit, stopLoss] = [lastExit(p, 'takeProfit'), lastExit(p, 'stopLoss')]
  return takeProfit || stopLoss ? { ...p, bracket: { takeProfit, stopLoss } } : p
}

export const withoutExits = (d: TicketDraft): TicketDraft => (d.bracket ? { ...d, bracket: undefined } : d)

/** What is in the ticket is what was put there by itself. */
export const untouched = () => ticket.get() === startedDraft.get()
/** Nobody has written what is in the ticket, or it went out already: a new order takes its place, and it never waits behind one. */
export const isNobodys = () => wasSent() || untouched()
