// The order ticket model: what the user staged -> the exact OrderRequest the
// server receives, and the words the send button shows. Pure; unit tested.
import { isBuy, resolveAction, roundToTick, tickFor, validateBracket, validateOrder } from '@tasty-desk/core/orders'
import { isOption, optionLabel, parseOcc } from '@tasty-desk/core/symbols'
import type { BracketRequest, Env, Instrument, OrderRequest, OrderType, PriceEffect, TimeInForce } from '@tasty-desk/core/types'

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
  stop?: number
  /** multi-leg limit orders: whether the net price is paid or received */
  priceEffect?: PriceEffect
  gtdDate?: string
  bracket?: { takeProfit?: number; stopLoss?: number }
}

export const ORDER_TYPES: { id: OrderType; label: string }[] = [
  { id: 'Limit', label: 'LMT' },
  { id: 'Market', label: 'MKT' },
  { id: 'Stop', label: 'STP' },
  { id: 'Stop Limit', label: 'STP LMT' }
]

export const TIFS: { id: TimeInForce; label: string }[] = [
  { id: 'Day', label: 'DAY' },
  { id: 'GTC', label: 'GTC' },
  { id: 'Ext', label: 'EXT' },
  { id: 'GTC Ext', label: 'GTC EXT' },
  { id: 'GTD', label: 'GTD' }
]

export const typeLabel = (t: OrderType | string) => ORDER_TYPES.find((o) => o.id === t)?.label ?? String(t).toUpperCase()
export const tifLabel = (t: TimeInForce | string) => TIFS.find((o) => o.id === t)?.label ?? String(t).toUpperCase()

export function envLabel(env: Env | undefined): string {
  return env === 'production' ? 'LIVE' : env === 'sandbox' ? 'SANDBOX' : env === 'mock' ? 'SIM' : 'OFFLINE'
}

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
    exitTif: d.tif === 'Day' || d.tif === 'Ext' ? 'GTC' : d.tif
  }
}

/** Client-side checks before the dry run (the server validates again). */
export function validateDraft(d: TicketDraft, position: PositionLookup): string[] {
  if (!d.legs.length) return ['Pick a symbol, or tap a bid or ask in the chain']
  const errs: string[] = []
  if (!(d.quantity > 0) || !Number.isInteger(d.quantity)) errs.push('Quantity must be a whole number above 0')
  if (needsLimit(d.orderType) && !(d.limit !== undefined && d.limit >= 0)) errs.push('Enter a limit price')
  if (needsStop(d.orderType) && !(d.stop !== undefined && d.stop > 0)) errs.push('Enter a stop price')
  if (errs.length) return errs
  const bracket = buildBracket(d, position)
  return bracket ? validateBracket(bracket) : validateOrder(buildOrder(d, position))
}

/** Round a typed price to the instrument's tick. */
export function snapPrice(d: TicketDraft, price: number): number {
  const inst = d.legs[0]?.instrument
  return roundToTick(price, tickFor(inst, price))
}

function legName(l: TicketLeg): string {
  return isOption(l.instrument.instrumentType) ? optionLabel(l.instrument.symbol) : l.instrument.symbol
}

/** VERTICAL, STRADDLE, STRANGLE, IRON CONDOR, ... from the legs' shapes. */
export function strategyName(legs: TicketLeg[]): string {
  const opts = legs.map((l) => ({ l, p: parseOcc(l.instrument.symbol) }))
  if (!opts.every((o) => o.p)) return legs.length === 1 ? '' : 'CUSTOM'
  const ps = opts.map((o) => o.p!)
  const sameExp = ps.every((p) => p.expiration === ps[0].expiration)
  const calls = ps.filter((p) => p.type === 'C').length
  const puts = ps.length - calls
  if (legs.length === 2 && sameExp) {
    if (calls === 2 || puts === 2) return legs[0].side !== legs[1].side ? 'VERTICAL' : 'CUSTOM'
    if (legs[0].side === legs[1].side) return ps[0].strike === ps[1].strike ? 'STRADDLE' : 'STRANGLE'
    return ps[0].strike === ps[1].strike ? 'SYNTHETIC' : 'RISK REVERSAL'
  }
  if (legs.length === 2 && !sameExp && ps[0].strike === ps[1].strike && ps[0].type === ps[1].type) return 'CALENDAR'
  if (legs.length === 4 && sameExp && calls === 2 && puts === 2) {
    const shortStrikes = opts.filter((o) => o.l.side === 'sell').map((o) => o.p!.strike)
    return shortStrikes.length === 2 && shortStrikes[0] === shortStrikes[1] ? 'IRON FLY' : 'IRON CONDOR'
  }
  if (legs.length === 3 && sameExp && (calls === 3 || puts === 3)) return 'BUTTERFLY'
  return 'CUSTOM'
}

/**
 * The words on the send button: exactly what goes to the server.
 * "BUY 1 AAPL · LMT 277.95 · DAY · LIVE"
 * "SELL 2 SPY 12/19 590/600P VERTICAL · LMT 1.25 CR · GTC · SIM"
 */
export function describeOrder(d: TicketDraft, env: Env | undefined, position: PositionLookup): string {
  if (!d.legs.length) return 'NO ORDER'
  const o = buildOrder(d, position)
  const parts: string[] = []
  if (d.legs.length === 1) {
    const l = d.legs[0]
    const verb = isBuy(o.legs[0].action) ? 'BUY' : 'SELL'
    const intent = /to Close/.test(o.legs[0].action) ? ' TO CLOSE' : ''
    parts.push(`${verb}${intent} ${d.quantity} ${legName(l)}`)
  } else {
    const effect = o.priceEffect ?? naturalEffect(d.legs)
    const und = d.legs[0].instrument.underlying ?? parseOcc(d.legs[0].instrument.symbol)?.root ?? ''
    const ps = d.legs.map((l) => parseOcc(l.instrument.symbol)).filter((p) => !!p)
    const exp = ps[0] ? `${ps[0].expiration.slice(5, 7)}/${ps[0].expiration.slice(8)} ` : ''
    const strikes = [...new Set(ps.map((p) => `${p.strike}`))].join('/')
    const types = [...new Set(ps.map((p) => p.type))].join('')
    parts.push(`${effect === 'Debit' ? 'BUY' : 'SELL'} ${d.quantity} ${und} ${exp}${strikes}${types} ${strategyName(d.legs)}`.replace(/\s+/g, ' ').trim())
  }
  const t = typeLabel(d.orderType)
  if (d.orderType === 'Market') parts.push(t)
  else if (d.orderType === 'Stop') parts.push(`${t} ${d.stop ?? '?'}`)
  else if (d.orderType === 'Stop Limit') parts.push(`${t} ${d.stop ?? '?'}/${d.limit ?? '?'}`)
  else parts.push(`${t} ${d.limit ?? '?'}${d.legs.length > 1 ? (o.priceEffect === 'Credit' ? ' CR' : ' DB') : ''}`)
  if (d.bracket && (d.bracket.takeProfit !== undefined || d.bracket.stopLoss !== undefined))
    parts.push(`TP ${d.bracket.takeProfit ?? '—'} / SL ${d.bracket.stopLoss ?? '—'}`)
  parts.push(d.tif === 'GTD' ? `GTD ${d.gtdDate ?? '?'}` : tifLabel(d.tif))
  parts.push(envLabel(env))
  return parts.join(' · ')
}

/** Add or flip a leg staged from the chain (tap bid = sell, tap ask = buy). */
export function stageLeg(d: TicketDraft, instrument: Instrument, side: 'buy' | 'sell', append: boolean): TicketDraft {
  if (!append) return { ...d, legs: [{ instrument, side, ratio: 1 }], limit: undefined, priceEffect: undefined, bracket: undefined }
  const i = d.legs.findIndex((l) => l.instrument.symbol === instrument.symbol)
  if (i >= 0) {
    const legs = d.legs.slice()
    if (legs[i].side === side) legs.splice(i, 1)
    else legs[i] = { ...legs[i], side }
    return { ...d, legs, limit: undefined, priceEffect: undefined }
  }
  if (d.legs.length >= 4) return d
  return { ...d, legs: [...d.legs, { instrument, side, ratio: 1 }], limit: undefined, priceEffect: undefined, bracket: undefined }
}
