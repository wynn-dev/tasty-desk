// What the shown account holds of the one instrument in the ticket, and whether
// the ticket may offer to close all of it. The offer only fills in the ticket:
// the other side and the whole size, for the same review as any order. It is
// never for more than is held, so nothing may be on its way that closes part of
// it, or could: also when that cannot be told.
import { isDone, isUnconfirmed, quantityText } from '@tasty-desk/core/orderStatus'
import type { AccountSnapshot, Instrument, Order, OrderIntent } from '@tasty-desk/core/types'
import { useSyncExternalStore } from 'react'
import { ARRIVES_MS, arrived, mayTouch, touches } from './closePosition'
import { conn } from './conn'
import { account, accountLive } from './data'
import { intents, intentsListed, unanswered } from './intents'
import { tradable } from './openContract'
import { closeFacts } from './orders'
import { sent } from './sent'
import { settlingOf, SETTLING_WORDS, useSettling } from './settling'
import { stageClose } from './staging'
import { ticket, ui } from './state'
import type { TicketDraft } from './ticket'

export interface Held {
  symbol: string
  /** signed: negative for short */
  quantity: number
  /** "2 short" */
  words: string
  /** "Close 2"; only while that is all of it and nothing else can close any */
  close?: string
  /** in its place: what is in the way, or that the ticket is this order already */
  says?: string
}

export interface HeldFacts {
  account: AccountSnapshot | null
  /** the account came on this connection, and so did what became of every action */
  live: boolean
  intents: readonly OrderIntent[]
  /** a send this phone has no answer to */
  unanswered: boolean
  now: number
}

/** What this order would take off the position; undefined: that cannot be told. 0: it only adds to it. */
function closes(o: Order, symbol: string, held: number): number | undefined {
  if (isUnconfirmed(o) || o.missingLegs?.length || !o.legs.length || o.legs.some((l) => !l.symbol || !l.action)) return undefined
  const against = o.legs.filter((l) => l.symbol === symbol && l.action!.startsWith('Buy') === held < 0)
  return against.reduce((n, l) => n + (l.remainingQuantity || l.quantity), 0)
}

/** What is in the way of closing all of it. */
function inTheWay(symbol: string, held: number, underlying: string, f: HeldFacts): string | undefined {
  const orders = f.account?.orders ?? []
  const p = { symbol, underlying }
  const working = orders.filter((o) => touches(o, p) && (!isDone(o) || isUnconfirmed(o)) && closes(o, symbol, held) !== 0)
  if (working.length > 1) return `${working.length} orders to close it are working`
  if (working.length) {
    const n = closes(working[0], symbol, held)
    return n ? `An order to close ${quantityText(n)} is working` : 'An order in it is not known yet'
  }
  const known = f.intents.filter((i) => i.accountNumber === f.account?.accountNumber && mayTouch(i, p, orders))
  if (f.unanswered || known.some((i) => i.outcome === 'unknown' || i.outcome === 'pending')) return 'An earlier order is not known yet'
  if (known.some((i) => i.outcome === 'accepted' && i.operation !== 'cancel' && f.now - (i.dispatchedAt ?? i.updatedAt) < ARRIVES_MS && !arrived(i, orders))) return 'An order was just sent'
}

/** Undefined: nothing of it is held, or the ticket has several legs, which say so themselves. */
export function heldOf(d: TicketDraft, offered: Instrument | undefined, f: HeldFacts): Held | undefined {
  const symbol = d.legs.length ? d.legs[0].instrument.symbol : offered?.symbol
  if (d.legs.length > 1 || !symbol) return undefined
  const rows = f.account?.positions.filter((p) => p.symbol === symbol) ?? []
  const quantity = rows.reduce((n, p) => n + p.quantity, 0)
  if (!quantity) return undefined
  const size = Math.abs(quantity)
  const held = { symbol, quantity, words: `${quantityText(size)} ${quantity < 0 ? 'short' : 'long'}` }
  const settling = settlingOf(symbol, f.account?.positions)
  if (settling || !f.live) return { ...held, says: SETTLING_WORDS[settling ?? 'updating'] }
  const says = inTheWay(symbol, quantity, rows[0].underlying, f)
  if (says) return { ...held, says }
  // an order is for whole ones
  if (!Number.isInteger(quantity)) return held
  const [leg] = d.legs
  if (leg && leg.side === (quantity < 0 ? 'buy' : 'sell') && d.quantity * leg.ratio === size) return { ...held, says: 'This order closes it' }
  return { ...held, close: `Close ${size}` }
}

const offeredNow = () => {
  const { contract, symbol } = ui.get()
  return contract ? tradable(contract, account.get()?.positions) : symbol
}
function factsNow(): HeldFacts {
  const f = closeFacts()
  return {
    account: f.account,
    live: f.live && f.listed,
    intents: f.intents.filter((i) => i.env === f.env),
    unanswered: unanswered([...f.sends], [...f.intents], f.serverId, f.env).length > 0,
    now: f.now?.from ?? Date.now()
  }
}
const heldNow = () => heldOf(ticket.get(), offeredNow(), factsNow())

const FROM = [ticket, ui, account, accountLive, conn, intents, intentsListed, sent]
const onChange = (changed: () => void) => {
  const offs = FROM.map((s) => s.subscribe(changed))
  return () => offs.forEach((off) => off())
}
// words, so that it is the same until something of it changes
const heldWords = () => JSON.stringify(heldNow() ?? null)

/**
 * For the ticket: it follows the account that is shown, its orders, the draft
 * and what was sent. It is read as a store: the built app keeps what a render
 * works out from other stores' .get(), and the button would stay as it was.
 */
export function useHeld(): Held | undefined {
  const now = (JSON.parse(useSyncExternalStore(onChange, heldWords)) as Held | null) ?? undefined
  useSettling(now?.symbol ?? '') // also when it takes long
  return now
}

/** Fill in the order that closes all that is held at this moment. Nothing is reviewed or sent. */
export function closeHeld() {
  const now = heldNow()
  const instrument = ticket.get().legs[0]?.instrument ?? offeredNow()
  if (now?.close && instrument) stageClose(instrument, now.quantity)
}
