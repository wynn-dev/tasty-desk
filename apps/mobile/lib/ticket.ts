// The order ticket model: what the user staged -> the exact OrderRequest the
// server receives, and the words the send button shows. Pure; unit tested.
import { closingAction, isBuy, resolveAction, validateBracket, validateOrder } from '@tasty-desk/core/orders'
import { executedOf, fillPrice } from '@tasty-desk/core/orderStatus'
import { isOption, optionLabel, parseOcc } from '@tasty-desk/core/symbols'
import type { AgentApproval, BracketRequest, Env, Instrument, InstrumentType, LegAction, Order, OrderIntent, OrderRequest, OrderType, PriceEffect, TimeInForce } from '@tasty-desk/core/types'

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

/** `unknown`: the server has not said which tastytrade environment it uses. */
export type ShownEnv = Env | 'unknown' | undefined

export function envLabel(env: ShownEnv): string {
  return env === 'production' ? 'LIVE' : env === 'sandbox' ? 'SANDBOX' : env === 'mock' ? 'SIM' : env === 'unknown' ? 'UNKNOWN' : 'OFFLINE'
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
    // an exit has no date of its own, so a dated entry's exits are GTC too
    exitTif: d.tif === 'Day' || d.tif === 'Ext' || d.tif === 'GTD' ? 'GTC' : d.tif
  }
}

/** Client-side checks before the dry run (the server validates again). */
export function validateDraft(d: TicketDraft, position: PositionLookup): string[] {
  if (!d.legs.length) return ['Pick a symbol, or tap a bid or ask in the chain']
  const errs: string[] = []
  if (!(d.quantity > 0) || !Number.isInteger(d.quantity)) errs.push('Quantity must be a whole number above 0')
  if (needsLimit(d.orderType) && !(d.limit !== undefined && d.limit >= 0)) errs.push('Enter a limit price')
  if (needsStop(d.orderType) && !(d.stop !== undefined && d.stop > 0)) errs.push('Enter a stop price')
  if (d.bracket && d.orderType !== 'Market' && d.bracket.takeProfit === undefined && d.bracket.stopLoss === undefined)
    errs.push('Enter a take-profit or a stop-loss, or turn the bracket off')
  if (errs.length) return errs
  const bracket = buildBracket(d, position)
  return bracket ? validateBracket(bracket) : validateOrder(buildOrder(d, position))
}

/** The exact contract. The year is always said: the same month and day exist in several years. */
function nameOf(symbol: string, type: string): string {
  if (!isOption(type as InstrumentType)) return symbol
  const [, yy, mm, dd] = /(\d\d)(\d\d)(\d\d)[CP][\d.]+$/.exec(symbol) ?? []
  return yy ? optionLabel(symbol).replace(`${mm}/${dd}`, `${mm}/${dd}/${yy}`) : symbol
}

/**
 * The name of an option strategy, and whether it is bought or sold. Only when
 * the legs prove it: one option root, and the strikes, expirations, sides and
 * ratios of that strategy. Then side, name and strikes say every leg. Null for
 * anything else: its legs are listed.
 */
export function strategyOf(legs: readonly { instrument: { symbol: string }; side: 'buy' | 'sell'; ratio: number }[]): { name: string; side: 'buy' | 'sell' } | null {
  const ps = legs.flatMap((l) => {
    const p = parseOcc(l.instrument.symbol)
    return p ? [{ ...p, side: l.side, ratio: l.ratio }] : []
  })
  if (ps.length < 2 || ps.length !== legs.length || ps.some((p) => p.root !== ps[0].root)) return null
  const by = (type: 'C' | 'P') => ps.filter((p) => p.type === type).sort((x, y) => x.strike - y.strike)
  const [calls, puts] = [by('C'), by('P')]
  const even = ps.every((p) => p.ratio === 1)
  if (ps.some((p) => p.expiration !== ps[0].expiration)) {
    const [near, far] = [...ps].sort((x, y) => x.expiration.localeCompare(y.expiration))
    return ps.length === 2 && even && near.type === far.type && near.strike === far.strike && near.side !== far.side ? { name: 'CALENDAR', side: far.side } : null
  }
  if (ps.length === 2 && even) {
    const [lo, hi] = calls.length ? calls : puts
    // a debit when the leg worth more is bought: the lower call, the higher put
    if (hi) return lo.strike < hi.strike && lo.side !== hi.side ? { name: 'VERTICAL', side: calls.length ? lo.side : hi.side } : null
    const [c, p] = [calls[0], puts[0]]
    return c.side === p.side && p.strike <= c.strike ? { name: p.strike === c.strike ? 'STRADDLE' : 'STRANGLE', side: c.side } : null
  }
  if (ps.length === 3 && (calls.length === 3 || puts.length === 3)) {
    const [lo, mid, hi] = calls.length ? calls : puts
    const wings = lo.ratio === 1 && mid.ratio === 2 && hi.ratio === 1 && lo.side === hi.side && lo.side !== mid.side
    return wings && lo.strike < mid.strike && Math.abs(mid.strike - lo.strike - (hi.strike - mid.strike)) < 1e-6 ? { name: 'BUTTERFLY', side: lo.side } : null
  }
  if (calls.length === 2 && puts.length === 2 && even) {
    const [[p1, p2], [c1, c2]] = [puts, calls]
    const inOrder = p1.strike < p2.strike && p2.strike <= c1.strike && c1.strike < c2.strike
    return inOrder && p2.side === c1.side && p1.side === c2.side && p1.side !== p2.side ? { name: p2.strike === c1.strike ? 'IRON FLY' : 'IRON CONDOR', side: p2.side } : null
  }
  return null
}

const gcd = (a: number, b: number): number => (b ? gcd(b, a % b) : a)
/** Units of an order: the greatest common divisor of its leg quantities. */
const unitsOf = (quantities: number[]) => (quantities.every((q) => Number.isInteger(q) && q > 0) ? quantities.reduce(gcd) : 1)

const verb = (a: LegAction) => `${isBuy(a) ? 'BUY' : 'SELL'}${/to Close/.test(a) ? ' TO CLOSE' : ''}`

const uniq = (xs: string[]) => [...new Set(xs)]

function legsWords(o: OrderRequest): string {
  if (!o.legs.length) return ''
  const units = unitsOf(o.legs.map((l) => l.quantity))
  const strategy = strategyOf(o.legs.map((l) => ({ instrument: { symbol: l.symbol }, side: isBuy(l.action) ? 'buy' : 'sell', ratio: l.quantity / units })))
  const closing = o.legs.filter((l) => /to Close/.test(l.action)).length
  // No short name says it all (a roll opens one leg and closes the other): name every leg.
  if (!strategy || (closing && closing !== o.legs.length)) return o.legs.map((l) => `${verb(l.action)} ${l.quantity} ${nameOf(l.symbol, l.instrumentType)}`).join(' / ')
  const ps = o.legs.map((l) => parseOcc(l.symbol)!)
  const exps = uniq(ps.map((p) => p.expiration)).sort().map((d) => `${d.slice(5, 7)}/${d.slice(8)}/${d.slice(2, 4)}`).join('-')
  const strikes = uniq(ps.map((p) => p.strike).sort((x, y) => x - y).map(String)).join('/')
  const types = uniq(ps.map((p) => p.type)).join('')
  return `${strategy.side === 'buy' ? 'BUY' : 'SELL'}${closing ? ' TO CLOSE' : ''} ${units} ${ps[0].root} ${exps} ${strikes}${types} ${strategy.name}`
}

type Priced = Pick<Order, 'orderType' | 'price' | 'priceEffect' | 'stopTrigger'>

/** Every price of an order: a stop limit has two, and a spread's net price is paid (DB) or received (CR). */
function pricesOf(o: Priced, net: boolean): string {
  const limit = `${o.price ?? '?'}${net ? (o.priceEffect === 'Credit' ? ' CR' : ' DB') : ''}`
  return o.orderType === 'Market' ? '' : o.orderType === 'Stop' ? `${o.stopTrigger ?? '?'}` : o.orderType === 'Stop Limit' ? `${o.stopTrigger ?? '?'}/${limit}` : limit
}

/** "LMT 277.95", "STP LMT 95/94.5", "LMT 1.25 CR", "MKT" */
const priceWords = (o: Priced, net: boolean) => `${typeLabel(o.orderType)} ${pricesOf(o, net)}`.trim()

/** "DAY", "GTC", "GTD 2026-12-24" */
export const tifWords = (o: { timeInForce: string; gtcDate?: string }) => (o.timeInForce === 'GTD' ? `GTD ${o.gtcDate ?? '?'}` : tifLabel(o.timeInForce))

/** One exit of a bracket, with its own price and time in force. TP and SL mean "close what the entry opens"; an exit that does anything else names its legs. */
function exitWords(x: OrderRequest, entry: OrderRequest): string {
  const closes = JSON.stringify(x.legs) === JSON.stringify(entry.legs.map((l) => ({ ...l, action: closingAction(l.action) })))
  const name = closes && (x.orderType === 'Limit' ? 'TP' : x.orderType === 'Stop' && 'SL')
  return name ? `${name} ${pricesOf(x, false)} ${tifWords(x)}` : `${legsWords(x)} ${priceWords(x, x.legs.length > 1)} ${tifWords(x)}`
}

/**
 * An exact order in words: what the send button says, and what Face ID /
 * Touch ID shows when it is signed. Every part with its own price, type and
 * time in force.
 * "BUY 1 AAPL · LMT 277.95 · DAY · TP 300 GTC / SL 260 GTC · LIVE"
 * "SELL 2 SPY 12/19/26 590/600P VERTICAL · LMT 1.25 CR · GTC · SIM"
 */
function describeRequest(o: OrderRequest, env: ShownEnv, exits: string[] = []): string {
  return [legsWords(o), priceWords(o, o.legs.length > 1), tifWords(o), ...(exits.length ? [exits.join(' / ')] : []), envLabel(env)].join(' · ')
}

/** The draft in words, while it is being edited. */
export function describeOrder(d: TicketDraft, env: ShownEnv, position: PositionLookup): string {
  if (!d.legs.length) return 'NO ORDER'
  const b = buildBracket(d, position)
  const exits = b ? [{ name: 'TP', price: b.takeProfit }, { name: 'SL', price: b.stopLoss }].filter((x) => x.price !== undefined) : []
  return describeRequest(buildOrder(d, position), env, exits.map((x) => `${x.name} ${x.price} ${tifWords({ timeInForce: b!.exitTif })}`))
}

type Json = Record<string, unknown>
const n = (v: unknown) => (v === undefined || v === null || v === '' ? undefined : Number(v))

function requestOf(body: Json): OrderRequest {
  return {
    orderType: body['order-type'] as OrderType,
    timeInForce: body['time-in-force'] as TimeInForce,
    gtcDate: body['gtc-date'] as string | undefined,
    price: n(body.price),
    priceEffect: body['price-effect'] as PriceEffect | undefined,
    stopTrigger: n(body['stop-trigger']),
    legs: ((body.legs as Json[] | undefined) ?? []).map((l) => ({
      instrumentType: l['instrument-type'] as InstrumentType,
      symbol: String(l.symbol),
      quantity: Number(l.quantity),
      action: l.action as LegAction
    }))
  }
}

/** A stored order in words, read from the exact request the server will send (never from the draft). */
export function describeIntent(i: OrderIntent): string {
  if (!i.request) throw new Error('The server did not say what it would send')
  if (i.operation !== 'bracket') return describeRequest(requestOf(i.request), i.env)
  const entry = requestOf(i.request['trigger-order'] as Json)
  return describeRequest(entry, i.env, (i.request.orders as Json[]).map((x) => exitWords(requestOf(x), entry)))
}

/** A working order's legs in words, with what is left to fill. */
export function orderWords(o: Order): string {
  return o.legs.map((l) => `${l.action.replace(' to ', ' ').toUpperCase()} ${l.remainingQuantity ?? l.quantity} ${nameOf(l.symbol, l.instrumentType)}`).join(' / ')
}

/** The price a change moves: the trigger of a stop, else the limit. */
export const orderPrice = (o: Pick<Order, 'orderType' | 'price' | 'stopTrigger'>) => (o.orderType === 'Stop' ? o.stopTrigger : o.price)

/** The price of a finished order: its average fill (undefined when its listed fills do not cover all that filled), or its limit if nothing did. */
export const donePrice = (o: Order) => (executedOf(o) > 0 ? fillPrice(o) : o.price)

/** The price a reviewed change will send, exactly as stored. */
export const intentPrice = (i: OrderIntent) => (i.request ? orderPrice(requestOf(i.request)) : undefined)

/** A working order in words: "#77 BUY OPEN 4 AAPL · STP LMT 95/94.5 · GTC" */
export const workingWords = (o: Order) => `#${o.id} ${orderWords(o)} · ${priceWords(o, o.legs.length > 1)} · ${tifWords(o)}`

/** Under a working order's legs: its number first, which alone tells two equal orders apart. "#77 · LIMIT · DAY · Live" */
export const rowWords = (o: Order) => [`#${o.id}`, o.orderType.toUpperCase(), tifWords(o), o.status, ...(o.complexOrderTag ? [o.complexOrderTag] : [])].join(' · ')

/** What "Cancel bracket" ends: the bracket's number and its other working orders. */
export const bracketWords = (o: Order, mates: Order[]) => `Bracket #${o.complexOrderId}${mates.length ? ` with ${mates.map(workingWords).join(' / ')}` : ''}`

/** A stored price change in words: the order it changes, and every price it has and will have. */
export function describeChange(i: OrderIntent, o: Order): string {
  if (!i.request) throw new Error('The server did not say what it would send')
  const r = requestOf(i.request)
  const net = o.legs.length > 1
  return `CHANGE #${o.id} ${orderWords(o)} · ${typeLabel(r.orderType)} ${pricesOf(o, net)} → ${pricesOf(r, net)} · ${tifWords(r)} · ${envLabel(i.env)}`
}

/** A cancel in words: every working order it ends. */
export const describeCancel = (orders: Order[], env: ShownEnv, bracket?: string) => `CANCEL ${bracket ? `BRACKET #${bracket}: ` : ''}${orders.map(workingWords).join(' / ')} · ${envLabel(env)}`

/** An agent's request in words: every line the server wrote about the exact intent. */
export const describeApproval = (a: AgentApproval) => `APPROVE on ${a.env}: ${[a.title, ...a.lines].join(' · ')}`

/** Keep the ratios in lowest terms: prices are per unit, so 1 × (2:4) must be 2 × (1:2). */
function lowest(d: TicketDraft): TicketDraft {
  const g = d.legs.length ? unitsOf(d.legs.map((l) => l.ratio)) : 1
  return g === 1 ? d : { ...d, quantity: d.quantity * g, legs: d.legs.map((l) => ({ ...l, ratio: l.ratio / g })) }
}

/** Prices and exits belong to exactly these legs: other legs start without any, as a plain limit order. */
const withLegs = (d: TicketDraft, legs: TicketLeg[]): TicketDraft => ({ ...d, legs, orderType: 'Limit', limit: undefined, stop: undefined, priceEffect: undefined, bracket: undefined })

/** A new order for these legs: nothing of the one before (size, prices, exits, time in force) carries over. */
export const draftOf = (legs: TicketLeg[]): TicketDraft => ({ ...emptyDraft(), legs })

export function flipLeg(d: TicketDraft, index: number, side: 'buy' | 'sell'): TicketDraft {
  return d.legs[index].side === side ? d : withLegs(d, d.legs.map((l, i) => (i === index ? { ...l, side } : l)))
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
