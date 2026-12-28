// The order ticket model: what the user staged -> the exact OrderRequest the
// server receives, and the words the send button shows. Pure; unit tested.
import { isBuy, isEntry, orderRole, resolveAction, validateBracket, validateOrder } from '@tasty-desk/core/orders'
import { filledNothing, fillPrice, orderStatusText, quantityText, wholeOrder } from '@tasty-desk/core/orderStatus'
import { orderNow } from '@tasty-desk/core/changed'
import { cancelHeadline, changeHeadline, describeChanged as changedWords, describeIntent as intentWords, describeRequest, describeSummary, doubtText, tifWords, unitsOf, type ShownEnv } from '@tasty-desk/core/orderWords'
import type { AgentApproval, BracketRequest, Instrument, Order, OrderIntent, OrderRequest, OrderType, PriceEffect, TimeInForce } from '@tasty-desk/core/types'
import type { Changed } from '@tasty-desk/core/orderWords'
import { asWorking } from './format'
import { fieldText } from './priceText'

export * from '@tasty-desk/core/orderWords'

/** On the phone, Send and the biometric prompt spell out opening options too. */
export const describeIntent = (i: OrderIntent) => intentWords(i, true)
export const describeChanged = (i: OrderIntent, now: Changed) => changedWords(i, now, true)

/** What was sent, as short as the button that sent it said it: the outcome under it stays in view. */
export function askedWords(i: OrderIntent): string {
  if (i.operation === 'cancel') return cancelHeadline(i)
  if (!i.request) return describeSummary(i)
  return i.operation === 'replace' ? changeHeadline(i) : describeIntent(i)
}

/** The words of an order that was sent, on the terms it has now if it was changed since: what works is said, not what was sent first. */
export function wordsNow(i: OrderIntent, sent: string, seen: Parameters<typeof orderNow>[1]): string {
  const now = i.operation === 'place' || i.operation === 'bracket' ? orderNow(i, seen) : undefined
  return now ? describeChanged(i, now) : sent
}

export interface TicketLeg {
  instrument: Instrument
  side: 'buy' | 'sell'
  /** contracts (or shares) per 1 unit of the order */
  ratio: number
}

export interface TicketDraft {
  legs: TicketLeg[]
  /** number of units (spreads) or shares/contracts (single leg) */
  quantity: number
  orderType: OrderType
  tif: TimeInForce
  /** limit price: per share/contract, or the spread's net price (always >= 0) */
  limit?: number
  /** nobody has set a price yet: `limit` is what the ticket offers, and follows the mid (lib/followSymbol.ts). It never reaches the server */
  offered?: true
  /** filled in to close what was held then (`closingAll`): it may never open anything (`whyNotClosing`). It never reaches the server */
  closes?: true
  stop?: number
  /** multi-leg limit orders: whether the net price is paid or received */
  priceEffect?: PriceEffect
  gtdDate?: string
  bracket?: { takeProfit?: number; stopLoss?: number }
  /** what was typed for each price that is NaN, because it was refused */
  refused?: Partial<Record<PriceField, string>>
}

export type PriceField = 'limit' | 'stop' | 'takeProfit' | 'stopLoss'

/** A price of the draft, and what its box says: a refused one the text that was typed for it. */
export function priceIn(d: TicketDraft, field: PriceField): { value?: number; text: string } {
  const value = field === 'limit' || field === 'stop' ? d[field] : d.bracket?.[field]
  return { value, text: Number.isNaN(value) ? (d.refused?.[field] ?? '') : fieldText(value) }
}

/** The price stands where it is from here on, whatever the market does. */
export const standStill = (d: TicketDraft): TicketDraft => (d.offered ? { ...d, offered: undefined } : d)

/** `text` typed as this price, and what it was read as. Somebody set a price: none of the order's follows the market any more. */
export function typePrice(d: TicketDraft, field: PriceField, text: string, value: number | undefined): TicketDraft {
  const refused = { ...d.refused, [field]: Number.isNaN(value) ? text : undefined }
  return {
    ...standStill(d),
    ...(field === 'limit' || field === 'stop' ? { [field]: value } : { bracket: { ...d.bracket, [field]: value } }),
    refused: Object.values(refused).some((t) => t !== undefined) ? refused : undefined
  }
}

/** `typePrice` for an exit. One field alone turns the bracket on; with neither price left it is a plain order again. */
export function typeExit(d: TicketDraft, exit: 'takeProfit' | 'stopLoss', text: string, value: number | undefined): TicketDraft {
  const next = typePrice(d, exit, text, value)
  return next.bracket?.takeProfit === undefined && next.bracket?.stopLoss === undefined ? { ...next, bracket: undefined } : next
}

export const TIFS: { id: TimeInForce; label: string }[] = [
  { id: 'Day', label: 'DAY' },
  { id: 'GTC', label: 'GTC' },
  { id: 'Ext', label: 'EXT' },
  { id: 'GTC Ext', label: 'GTC EXT' },
  { id: 'GTD', label: 'GTD' }
]

export function emptyDraft(): TicketDraft {
  return { legs: [], quantity: 1, orderType: 'Limit', tif: 'Day' }
}

/** Signed position in `symbol` (0 when flat). Used to pick open/close actions. */
export type PositionLookup = (symbol: string) => number

const needsLimit = (t: OrderType) => t === 'Limit' || t === 'Stop Limit'
const needsStop = (t: OrderType) => t === 'Stop' || t === 'Stop Limit'

/** Net effect of a spread given its legs (a long single leg is a debit). */
export function naturalEffect(legs: TicketLeg[]): PriceEffect {
  if (legs.length === 1) return legs[0].side === 'buy' ? 'Debit' : 'Credit'
  return legs[0]?.side === 'buy' ? 'Debit' : 'Credit'
}

export function buildOrder(d: TicketDraft, position: PositionLookup): OrderRequest {
  const single = d.legs.length === 1
  const legs = d.legs.map((l) => ({
    instrumentType: l.instrument.instrumentType,
    symbol: l.instrument.symbol,
    quantity: Math.abs(d.quantity * l.ratio),
    action: resolveAction(l.side, l.instrument.instrumentType, position(l.instrument.symbol), single)
  }))
  const o: OrderRequest = { orderType: d.orderType, timeInForce: d.tif, legs }
  if (needsLimit(d.orderType)) {
    o.price = d.limit
    o.priceEffect = single ? (isBuy(legs[0].action) ? 'Debit' : 'Credit') : (d.priceEffect ?? naturalEffect(d.legs))
  }
  if (needsStop(d.orderType)) o.stopTrigger = d.stop
  if (d.tif === 'GTD') o.gtcDate = d.gtdDate
  return o
}

export function buildBracket(d: TicketDraft, position: PositionLookup): BracketRequest | null {
  if (!d.bracket || (d.bracket.takeProfit === undefined && d.bracket.stopLoss === undefined)) return null
  return {
    entry: buildOrder(d, position),
    takeProfit: d.bracket.takeProfit,
    stopLoss: d.bracket.stopLoss,
    // an exit has no date of its own, so a dated entry's exits are GTC too
    exitTif: d.tif === 'Day' || d.tif === 'Ext' || d.tif === 'GTD' ? 'GTC' : d.tif
  }
}

/**
 * A single future that only brings its position down is a close, and the
 * server sends it only as one: its plain "Sell" does not say so by itself.
 */
export function closesFuture(o: OrderRequest, position: PositionLookup): true | undefined {
  const [l] = o.legs
  if (o.legs.length !== 1 || (l.action !== 'Buy' && l.action !== 'Sell')) return undefined
  const held = l.action === 'Sell' ? position(l.symbol) : -position(l.symbol)
  return held >= l.quantity || undefined
}

/** Client-side checks before the dry run (the server validates again). */
export function validateDraft(d: TicketDraft, position: PositionLookup): string[] {
  if (!d.legs.length) return ['Pick a symbol, or tap a bid or ask in the chain']
  const errs: string[] = []
  if (!(d.quantity > 0) || !Number.isInteger(d.quantity)) errs.push('Quantity must be a whole number above 0')
  // only what a spread comes to can be nothing: one instrument at 0.00 is a price nobody gave
  if (needsLimit(d.orderType) && !(d.limit !== undefined && (d.legs.length > 1 ? d.limit >= 0 : d.limit > 0))) errs.push('Enter a limit price')
  if (needsStop(d.orderType) && !(d.stop !== undefined && d.stop > 0)) errs.push('Enter a stop price')
  if (d.bracket && d.orderType !== 'Market' && d.bracket.takeProfit === undefined && d.bracket.stopLoss === undefined)
    errs.push('Enter a take-profit or a stop-loss, or turn the bracket off')
  if (errs.length) return errs
  const bracket = buildBracket(d, position)
  return bracket ? validateBracket(bracket) : validateOrder(buildOrder(d, position))
}

/**
 * Why an order that was filled in as a close is none any more, by what is held
 * now. Whether an order opens or closes is only said at its review: without this
 * one, the close of what is gone by then would open the same size the other way.
 */
export function whyNotClosing(d: TicketDraft, position: PositionLookup): string | undefined {
  if (!d.closes) return undefined
  const [{ instrument, side, ratio }] = d.legs
  const held = position(instrument.symbol)
  if (!held) return 'You no longer hold this'
  const words = `You now hold ${quantityText(Math.abs(held))}`
  if (held > 0 !== (side === 'sell')) return `${words} ${held < 0 ? 'short' : 'long'}`
  const size = d.quantity * ratio
  return Math.abs(held) < size ? `${words}, not ${quantityText(size)}` : undefined
}

/** The draft in words, while it is being edited. */
export function describeOrder(d: TicketDraft, env: ShownEnv, position: PositionLookup): string {
  if (!d.legs.length) return 'NO ORDER'
  return describeRequest(buildBracket(d, position) ?? buildOrder(d, position), env, true)
}

/** The price of a finished order: its fill price (undefined when its listed fills do not cover all that filled), or its limit if nothing did. */
export const donePrice = (o: Order) => (filledNothing(o) ? o.price : fillPrice(o))

/** What an order is for in its bracket, when its broker tag and legs say so. */
function roleWords(o: Order): string[] {
  if (!o.complexOrderId && !o.complexOrderTag) return []
  const role = orderRole(o)
  if (role === 'take profit') return ['Take profit']
  if (role === 'stop loss') return ['Stop loss']
  return role === 'entry' || (role === 'part' && o.complexOrderTag?.startsWith('OTO') && isEntry(wholeOrder(o))) ? ['Entry'] : []
}

export const stateText = (o: Order) => asWorking(orderStatusText(o))

/** Under a working order's legs: its number first, which alone tells two equal orders apart. "#77 · Stop loss · STOP · GTC · Working". Then what its reports disagree in. */
export const rowWords = (o: Order, state: string = stateText(o)) => [`#${o.id}`, ...roleWords(o), o.orderType?.toUpperCase() ?? 'TYPE UNKNOWN', tifWords(o), state, doubtText(o)].filter(Boolean).join(' · ')

/** An agent's request in words: every line the server wrote about the exact intent. */
export const describeApproval = (a: AgentApproval) => `APPROVE on ${a.env}: ${[a.title, ...a.lines].join(' · ')}`

/** Keep the ratios in lowest terms: prices are per unit, so 1 × (2:4) must be 2 × (1:2). */
function lowest(d: TicketDraft): TicketDraft {
  const g = d.legs.length ? unitsOf(d.legs.map((l) => l.ratio)) : 1
  return g === 1 ? d : { ...d, quantity: d.quantity * g, legs: d.legs.map((l) => ({ ...l, ratio: l.ratio / g })) }
}

/** Prices and exits belong to exactly these legs: other legs start without any, as a plain limit order at what is offered. */
const withLegs = (d: TicketDraft, legs: TicketLeg[]): TicketDraft => ({ ...d, legs, orderType: 'Limit', limit: undefined, offered: true, closes: undefined, stop: undefined, priceEffect: undefined, bracket: undefined, refused: undefined })

/**
 * The order the other way for all of `held` (signed: negative for short) of this
 * instrument. It only brings a position down, so it has no exits, and is never
 * reviewed as anything else (`whyNotClosing`). One that is on that side already
 * keeps its price and how long it stands.
 */
export function closingAll(d: TicketDraft, instrument: Instrument, held: number): TicketDraft {
  const side = held < 0 ? 'buy' : 'sell'
  // legs of its own, as it is written for the account that is shown now (lib/draftAccount.ts)
  const legs: TicketLeg[] = [{ instrument, side, ratio: 1 }]
  const [leg] = d.legs
  const same = d.legs.length === 1 && leg.instrument.symbol === instrument.symbol && leg.side === side
  const { limit, stop } = d.refused ?? {}
  const left = same ? { ...d, legs, bracket: undefined, refused: limit === undefined && stop === undefined ? undefined : { limit, stop } } : withLegs(d, legs)
  return { ...left, quantity: Math.abs(held), closes: true }
}

/** The ticket of an order that was sent, with the terms that order has since a change of it. */
export function asChanged(d: TicketDraft, { order, takeProfit, stopLoss }: Changed): TicketDraft {
  // each field has the exit that is of its type now: a stop changed to a limit is no stop loss any more
  const exits =
    takeProfit || stopLoss
      ? { takeProfit: [takeProfit, stopLoss].find((x) => x?.orderType === 'Limit')?.price, stopLoss: [stopLoss, takeProfit].find((x) => x?.orderType?.startsWith('Stop'))?.stopTrigger }
      : d.bracket
  const next: TicketDraft = {
    ...d,
    ...(order && {
      quantity: order.legs.length && order.legs.every((l) => l.quantity > 0) ? unitsOf(order.legs.map((l) => l.quantity)) : d.quantity,
      orderType: (order.orderType ?? d.orderType) as OrderType,
      tif: (order.timeInForce ?? d.tif) as TimeInForce,
      gtdDate: order.gtcDate,
      limit: order.price,
      stop: order.stopTrigger,
      priceEffect: d.legs.length > 1 ? order.priceEffect : d.priceEffect
    }),
    bracket: d.bracket && (exits?.takeProfit !== d.bracket.takeProfit || exits?.stopLoss !== d.bracket.stopLoss) ? exits : d.bracket
  }
  return (Object.keys(next) as (keyof TicketDraft)[]).every((k) => next[k] === d[k]) ? d : next
}

/** A new order for these legs: nothing of the one before (size, prices, exits, time in force) carries over. Its price is offered until somebody sets one. */
export const draftOf = (legs: TicketLeg[]): TicketDraft => ({ ...emptyDraft(), legs, offered: true })

export function flipLeg(d: TicketDraft, index: number, side: 'buy' | 'sell'): TicketDraft {
  return d.legs[index].side === side ? d : withLegs(d, d.legs.map((l, i) => (i === index ? { ...l, side } : l)))
}

/** This many contracts of one leg to each of the others. What the order can be said with in fewer comes out as more spreads: 2 to 2 is two of 1 to 1. */
export function ratioLeg(d: TicketDraft, index: number, ratio: number): TicketDraft {
  return d.legs[index].ratio === ratio ? d : lowest(withLegs(d, d.legs.map((l, i) => (i === index ? { ...l, ratio } : l))))
}

export function dropLeg(d: TicketDraft, index: number): TicketDraft {
  const legs = d.legs.filter((_, i) => i !== index)
  return legs.length ? lowest(withLegs(d, legs)) : emptyDraft()
}

/** Add or flip a leg staged from the chain (tap bid = sell, tap ask = buy). */
export function stageLeg(d: TicketDraft, instrument: Instrument, side: 'buy' | 'sell', append: boolean): TicketDraft {
  if (!append) return draftOf([{ instrument, side, ratio: 1 }])
  const i = d.legs.findIndex((l) => l.instrument.symbol === instrument.symbol)
  if (i >= 0) return d.legs[i].side === side ? dropLeg(d, i) : flipLeg(d, i, side)
  return d.legs.length >= 4 ? d : withLegs(d, [...d.legs, { instrument, side, ratio: 1 }])
}

/** Another order type. A market order has no GTC and cannot carry exits: what the ticket stops showing leaves the order. */
export function withOrderType(d: TicketDraft, orderType: OrderType): TicketDraft {
  if (orderType !== 'Market') return { ...d, orderType }
  return { ...d, orderType, tif: d.tif.startsWith('GTC') ? 'Day' : d.tif, bracket: undefined }
}
