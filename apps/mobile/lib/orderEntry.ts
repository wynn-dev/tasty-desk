// How every other screen gets to an order. Each of these opens something to look
// at: the ticket, or the sheet that changes or cancels an order. None reviews a
// new order, signs or sends: that takes the person's own presses there.
//
//   openTrade(NVDA)                          the ticket for it, side not chosen
//   openTrade(NVDA, { side: 'buy', price })  a new order at that price
//   openLegs()                               the ticket with the strikes picked so far
//   openLegs(legs, { price, effect })        a new order of these legs
//   openPosition(p)                          what a position offers: its working orders, or the ticket
//   changePrice(order)                       types a new price
//   changePrice(order, price)                its line was dragged there: the bar has Review
//   cancelOrder(order), cancelBracket(order)
//   useWhyNoClose(p), closePosition(p)       one stock position, with nothing else working on it
//
// An order that was being written is never lost to a new one: it waits behind
// it, for Undo in the ticket (lib/staging.ts).
import { isOption } from '@tasty-desk/core/symbols'
import type { Instrument, Order, Position } from '@tasty-desk/core/types'
import { useSyncExternalStore } from 'react'
import { barTakes } from './barTakes'
import { closeTarget, SAY, touches, whyNotClose } from './closePosition'
import { call, conn } from './conn'
import { account, accountLive } from './data'
import { dragOrder } from './draggedOrder'
import { tradeGate } from './gate'
import { intents, intentsListed } from './intents'
import { openTicket, ticketOpen } from './nav'
import { openContract } from './openContract'
import { closeFacts } from './orders'
import { openCancel, openChange, openClose } from './orderSheet'
import type { NetPrice } from './pricing'
import { clearForNew, priceStaged, stageStrategy, startOrder } from './staging'
import { selectSymbol, showOrder, ui } from './state'
import { sent } from './sent'
import { bothSides } from './startDraft'
import type { TicketLeg } from './ticket'
import { stepPrice } from './ticks'

export type Side = 'buy' | 'sell'

const resolve = (input: string) => call('symbols.resolve', { input })
/** On a step the instrument trades in. One whose step is not known yet stays as given: the review says so when it is none. */
const onStep = (inst: Instrument, price: number | undefined) => (price === undefined || !(price > 0) ? undefined : (stepPrice(inst, price, 0) ?? price))

/**
 * The ticket for one stock, future or option. Without a side it offers both and
 * chooses none. With one it is a new limit order for one of it, at `price` or at mid.
 */
export function openTrade(instrument: Instrument, at?: { side: Side; price?: number }) {
  if (at && instrument.streamerSymbol) startOrder(instrument, at.side, onStep(instrument, at.price))
  else offer(instrument)
  openTicket()
}

/** Everything follows the instrument, and an empty ticket offers exactly it. */
function offer(i: Pick<Instrument, 'symbol' | 'instrumentType' | 'streamerSymbol' | 'multiplier'>) {
  clearForNew()
  bothSides.set(i.symbol)
  const held = { ...i, quantity: 0 } as Position
  if (isOption(i.instrumentType)) return void openContract({ ...held, streamerSymbol: i.streamerSymbol || undefined }, resolve, true)
  if (i.streamerSymbol) return selectSymbol(i)
  // a future's quotes go by a name only the server knows
  const { symbol } = i
  selectSymbol({ ...i, streamerSymbol: symbol })
  ui.set((s) => ({ ...s, contract: i }))
  void resolve(symbol).then(
    (inst) => ui.set((s) => (s.contract === i ? { ...s, symbol: inst, contract: undefined } : s)),
    () => {}
  )
}

/** The ticket with the strikes picked so far, or with these legs instead. A spread's price needs its `effect`: paid or received. */
export function openLegs(legs?: TicketLeg[], price?: NetPrice) {
  if (legs?.length) stageStrategy(legs)
  if (price) priceStaged(price)
  openTicket()
}

/** Something of its own stands where the bar is, or the bar is not there. */
const barTaken = () => ui.get().chartFullscreen || ticketOpen.get() || !!barTakes.get().drawing
/**
 * Ask for a new price of a working order. A `price` its line was dragged to waits
 * in the bar for Review (lib/draggedOrder.ts); with no bar to see, it is reviewed
 * at once, by itself. Nothing is sent either way.
 */
export function changePrice(order: Order, price?: number) {
  if (price === undefined || barTaken()) openChange(order, price)
  else dragOrder(order, price)
}
/** The list of what a cancel of this order ends, for confirming. */
export const cancelOrder = (o: Order) => openCancel({ accountNumber: o.accountNumber, orderId: o.id })
/** The same for all that still works of its bracket. */
export const cancelBracket = (o: Order) => openCancel({ accountNumber: o.accountNumber, complexOrderId: o.complexOrderId })

/**
 * What a position offers.
 */
export type PositionOffer =
  /** an order filled in it, and what is held now is not known yet */
  | { kind: 'updating' }
  /** these work on it already: each has its own change and cancel */
  | { kind: 'orders'; orders: Order[] }
  /** the ordinary ticket, nothing filled in */
  | { kind: 'trade' }

export const ordersOn = (p: Position, working: readonly Order[]) => working.filter((o) => o.accountNumber === p.accountNumber && touches(o, p))

/** `working`: from `useOrders`, which knows of replaced orders too. */
export function positionOffer(p: Position, working: readonly Order[]): PositionOffer {
  const orders = ordersOn(p, working)
  return orders.length ? { kind: 'orders', orders } : p.stale ? { kind: 'updating' } : { kind: 'trade' }
}

/** Do it: show the orders in Portfolio, or the ticket. */
export function openPosition(p: Position, working: readonly Order[]) {
  const offered = positionOffer(p, working)
  if (offered.kind === 'orders') showOrder({ account: p.accountNumber, id: offered.orders[0].id })
  else if (offered.kind === 'trade') openTrade({ symbol: p.symbol, instrumentType: p.instrumentType, streamerSymbol: p.streamerSymbol ?? '', multiplier: p.multiplier })
}

/** Why a position has no Close of its own, or this phone may not send one now. Undefined: offer it. */
export function whyNoClose(p: Position): string | undefined {
  const gate = tradeGate(conn.get())
  if (!gate.canPreview || !gate.canTrade) return gate.previewReason ?? gate.reason ?? 'Trading is off.'
  const facts = closeFacts()
  const target = closeTarget(p, facts)
  return target ? whyNotClose(target, facts) : SAY.kind
}

const DECIDES = [account, accountLive, conn, intents, intentsListed, sent]
/** Whatever decides about a Close changed; its hours pass with nothing to tell it. */
function onDecided(fn: () => void) {
  const stops = DECIDES.map((s) => s.subscribe(fn))
  const timer = setInterval(fn, 1000)
  return () => {
    clearInterval(timer)
    for (const stop of stops) stop()
  }
}
/** The same for the row or detail that has the button. For any reason leave it out: `positionOffer` says what there is instead. */
export const useWhyNoClose = (p: Position): string | undefined => useSyncExternalStore(onDecided, () => whyNoClose(p))

/** Review the one order that ends it, for confirming. Nothing is sent. */
export function closePosition(p: Position) {
  const target = closeTarget(p, closeFacts())
  if (target && !whyNoClose(p)) openClose(target)
}
