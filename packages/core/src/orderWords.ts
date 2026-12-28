// Orders in words: what every client shows before something is sent or
// cancelled, and what Touch ID / Face ID says when it is signed. Pure.
import { asSent, bracketAsSent, closingAction, isBuy, orderTerms } from './orders'
import { executedLeg, isDone, namedLeg, unconfirmedText, wholeOrder } from './orderStatus'
import { isOption, nameOf, parseOcc } from './symbols'
import type { BracketRequest, ConnectionStatus, Env, InstrumentType, LegAction, Order, OrderIntent, OrderLeg, OrderRequest, OrderType, PriceEffect, TimeInForce } from './types'

export function orderListNotice(status: Pick<ConnectionStatus, 'staleOrders'> | null | undefined, account?: string): string | undefined {
  if (!account) return
  const at = status?.staleOrders?.[account]
  if (at === undefined) return
  const warning = 'Orders may not be current.'
  if (at === null) return warning
  const date = new Date(at)
  const two = (n: number) => String(n).padStart(2, '0')
  return `${warning} Last checked ${two(date.getHours())}:${two(date.getMinutes())}.`
}

/** What dismissing an unknown order does: once a device that may trade did, the server's check against closing twice leaves it out. */
export const CHECK_FIRST = 'Check it at tastytrade first. Once it is dismissed on a device that may trade, it no longer holds back another order that closes the same position. If both fill, that opens the opposite position.'

export const ORDER_TYPES: { id: OrderType; label: string }[] = [
  { id: 'Limit', label: 'LMT' },
  { id: 'Market', label: 'MKT' },
  { id: 'Stop', label: 'STP' },
  { id: 'Stop Limit', label: 'STP LMT' }
]

export const typeLabel = (t?: OrderType | string) => ORDER_TYPES.find((o) => o.id === t)?.label ?? t?.toUpperCase() ?? 'TYPE UNKNOWN'
export const tifLabel = (t?: TimeInForce | string) => t?.toUpperCase() ?? 'TIF UNKNOWN'

/** `unknown`: the server has not said which tastytrade environment it uses. */
export type ShownEnv = Env | 'unknown' | undefined

export function envLabel(env: ShownEnv): string {
  return env === 'production' ? 'LIVE' : env === 'sandbox' ? 'SANDBOX' : env === 'mock' ? 'SIM' : env === 'unknown' ? 'UNKNOWN' : 'OFFLINE'
}

/** An option contract's code: `SPY   261229C00690000`, or `./ESZ2 E1AZ2 221205P3720`. */
const CONTRACT = /\.\/[A-Z0-9]+\s+[A-Z0-9]+\s+\d{6}[CP]\d+(?:\.\d+)?|\b[A-Z0-9][A-Z0-9.]{0,5}\s*\d{6}[CP]\d{8}\b/g

/**
 * Text that names contracts by code, for a person: "Buy to Open 1 SPY
 * 12/29/26 690C (Equity Option)". The name says everything the code does. The
 * one function that changes the words of a server or of tastytrade, for the
 * callers that use it: the ticket's reviews, order results, and what Touch ID
 * or Face ID says. A line shown without it keeps its codes.
 */
export const plainWords = (text: string) => text.replace(CONTRACT, (code) => nameOf(code, code.startsWith('.') ? 'Future Option' : 'Equity Option'))

/** On the row of an order whose reports disagree: in what. Undefined for any other. */
export const doubtText = (o: Pick<Order, 'uncertain'>) => (o.uncertain ? `Tastytrade's reports of it disagree: ${plainWords(o.uncertain)}` : undefined)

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
export const unitsOf = (quantities: number[]) => (quantities.every((q) => Number.isInteger(q) && q > 0) ? quantities.reduce(gcd) : 1)

export const opensOption = (l: OrderLeg) => !!l.instrumentType && isOption(l.instrumentType) && (l.action === 'Buy to Open' || l.action === 'Sell to Open')

const uniq = (xs: string[]) => [...new Set(xs)]

/**
 * Legs that one short name says in full: "SPY 12/19/26 590/600P", a VERTICAL,
 * sold, 2 of them, to close. Undefined where every leg has to be named.
 */
export function spreadOf(legs: readonly OrderLeg[]): { side: 'buy' | 'sell'; closing: boolean; units: number; contract: string; strategy: string } | undefined {
  if (!legs.length || !legs.every(namedLeg)) return undefined
  const units = unitsOf(legs.map((l) => l.quantity))
  const strategy = strategyOf(legs.map((l) => ({ instrument: { symbol: l.symbol }, side: isBuy(l.action) ? 'buy' : 'sell', ratio: l.quantity / units })))
  const closing = legs.filter((l) => /to Close/.test(l.action)).length
  // a roll opens one leg and closes the other
  if (!strategy || (closing && closing !== legs.length)) return undefined
  const ps = legs.map((l) => parseOcc(l.symbol)!)
  const exps = uniq(ps.map((p) => p.expiration)).sort().map((d) => `${d.slice(5, 7)}/${d.slice(8)}/${d.slice(2, 4)}`).join('-')
  const strikes = uniq(ps.map((p) => p.strike).sort((x, y) => x - y).map(String)).join('/')
  const types = uniq(ps.map((p) => p.type)).join('')
  return { side: strategy.side, closing: closing > 0, units, contract: `${ps[0].root} ${exps} ${strikes}${types}`, strategy: strategy.name }
}

function legsWords(o: Terms, showOptionOpen = false): string {
  const verb = (l: OrderLeg) => {
    if (!l.action) return '?'
    if (showOptionOpen && opensOption(l)) return l.action.toUpperCase()
    return `${isBuy(l.action) ? 'BUY' : 'SELL'}${/to Close/.test(l.action) ? ' TO CLOSE' : ''}`
  }
  if (!o.legs.length) return '(legs unknown)'
  if (!o.legs.every(namedLeg)) return o.legs.map((l) => `${verb(l)} ${l.quantity || '?'} ${contractOf(l)}`).join(' / ')
  const s = spreadOf(o.legs)
  if (!s) return o.legs.map((l) => `${verb(l)} ${l.quantity} ${nameOf(l.symbol, l.instrumentType)}`).join(' / ')
  return `${s.side === 'buy' ? 'BUY' : 'SELL'}${s.closing ? ' TO CLOSE' : showOptionOpen && o.legs.every(opensOption) ? ' TO OPEN' : ''} ${s.units} ${s.contract} ${s.strategy}`
}

type Priced = Pick<Order, 'orderType' | 'price' | 'priceEffect' | 'stopTrigger'>

/** For display only. A replacement has its own order number and can have the opposite effect. */
export function withKnownEffect(o: Order, intents: Iterable<OrderIntent>): Order {
  if (wholeOrder(o).legs.length < 2 || o.priceEffect) return o
  for (const i of intents) {
    if (i.accountNumber !== o.accountNumber || i.broker?.orderId !== o.id || i.outcome !== 'accepted' || i.gone) continue
    if (i.operation !== 'place' && i.operation !== 'replace') continue
    const priceEffect = i.request?.['price-effect']
    if (priceEffect === 'Credit' || priceEffect === 'Debit') return { ...o, priceEffect }
  }
  return o
}

export const spreadEffect = (effect?: PriceEffect) => effect === 'Credit' ? ' CR' : effect === 'Debit' ? ' DB' : ' credit or debit unknown'

/** A price with the decimals of a quote, at least two, and always exactly the number `v`: 498.00, 278.10, 1.23456789. */
export function priceText(v: number): string {
  const text = v.toFixed(8).replace(/0{1,6}$/, '')
  return Number(text) === v ? text : String(v)
}

/** The prices an order of this type has. A type we do not know has whatever it came with. */
function pricesFor(o: Priced): ('stop' | 'limit' | 'price')[] {
  if (/\bMarket$/.test(o.orderType ?? '')) return []
  if (o.orderType === 'Limit') return ['limit']
  if (o.orderType === 'Stop') return ['stop']
  if (o.orderType === 'Stop Limit') return ['stop', 'limit']
  const known = [...(o.stopTrigger !== undefined ? (['stop'] as const) : []), ...(o.price !== undefined ? (['limit'] as const) : [])]
  return known.length ? known : ['price']
}
const priceOf = (o: Priced, which: 'stop' | 'limit' | 'price') => (which === 'stop' ? o.stopTrigger : o.price)

/** The prices of an order that its report does not say: "limit unknown". */
export const unknownPrices = (o: Priced): string[] => pricesFor(o).flatMap((p) => (priceOf(o, p) === undefined ? `${p} unknown` : []))

/**
 * What an order in the account asks for, one text per price: "stop 95.00", "94.50 db".
 * "MKT" is a market order and nothing else: a price its report lacks is said to be unknown.
 */
export function orderPrices(o: Priced & Partial<Pick<Order, 'legs' | 'missingLegs'>>): string[] {
  const spread = !!o.legs && wholeOrder({ ...o, legs: o.legs }).legs.length > 1
  const prices = pricesFor(o).map((p) => {
    const v = priceOf(o, p)
    if (v === undefined) return `${p} unknown`
    if (p === 'stop') return `stop ${priceText(v)}`
    const effect = o.priceEffect || spread ? spreadEffect(o.priceEffect).toLowerCase() : ''
    return `${priceText(v)}${effect}`
  })
  return prices.length ? prices : ['MKT']
}

/** A price as it is sent; "?" where there is none (yet). */
const px = (v: number | undefined) => (v !== undefined && Number.isFinite(v) ? priceText(v) : '?')

/** Every price of an order: a stop limit has two, and a spread's net price is paid (DB) or received (CR). */
export function pricesOf(o: Priced, net: boolean): string {
  const limit = `${px(o.price)}${net ? spreadEffect(o.priceEffect) : ''}`
  if (!o.orderType && o.stopTrigger !== undefined) return `stop ${px(o.stopTrigger)}${o.price === undefined ? '' : `/${limit}`}`
  return o.orderType === 'Market' ? '' : o.orderType === 'Stop' ? px(o.stopTrigger) : o.orderType === 'Stop Limit' ? `${px(o.stopTrigger)}/${limit}` : limit
}

/** "LMT 277.95", "STP LMT 95.00/94.50", "LMT 1.25 CR", "MKT" */
export const priceWords = (o: Priced, net: boolean) => `${typeLabel(o.orderType)} ${pricesOf(o, net)}`.trim()

/** "DAY", "GTC", "GTD 2026-12-24" */
export const tifWords = (o: { timeInForce?: string; gtcDate?: string }) => (o.timeInForce === 'GTD' ? `GTD ${o.gtcDate ?? '?'}` : tifLabel(o.timeInForce))

/** One exit of a bracket, with its own price and time in force. TP and SL mean "close what the entry opens"; an exit that does anything else names its legs. */
function exitWords(x: OrderRequest, entry: OrderRequest, showOptionOpen = false): string {
  const closes = JSON.stringify(x.legs) === JSON.stringify(entry.legs.map((l) => ({ ...l, action: closingAction(l.action) })))
  const name = closes && (x.orderType === 'Limit' ? 'TP' : x.orderType === 'Stop' && 'SL')
  return name ? `${name} ${pricesOf(x, false)} ${tifWords(x)}` : `${legsWords(x, showOptionOpen)} ${priceWords(x, x.legs.length > 1)} ${tifWords(x)}`
}

/**
 * An exact order in words: what the send button says, and what Face ID /
 * Touch ID shows when it is signed. Every part with its own price, type and
 * time in force.
 * "BUY 1 AAPL · LMT 277.95 · DAY · TP 300.00 GTC / SL 260.00 GTC · LIVE"
 * "SELL 2 SPY 12/19/26 590/600P VERTICAL · LMT 1.25 CR · GTC · SIM"
 */
function inWords(o: Terms, env: ShownEnv, exits: string[] = [], showOptionOpen = false): string {
  return [legsWords(o, showOptionOpen), priceWords(o, o.legs.length > 1), tifWords(o), ...(exits.length ? [exits.join(' / ')] : []), envLabel(env)].join(' · ')
}

/** An order or bracket that is still being edited, in words: with the values the server would send, not as typed. */
export function describeRequest(draft: OrderRequest | BracketRequest, env: ShownEnv, showOptionOpen = false): string {
  if (!('entry' in draft)) return inWords(asSent(draft), env, [], showOptionOpen)
  const r = bracketAsSent(draft)
  const exits = [{ name: 'TP', price: r.takeProfit }, { name: 'SL', price: r.stopLoss }]
  const set = exits.filter((x) => x.price !== undefined)
  // a bracket without any exit price is refused: say what is missing, never show a plain order
  return inWords(r.entry, env, (set.length ? set : exits).map((x) => `${x.name} ${px(x.price)} ${tifWords({ timeInForce: r.exitTif })}`), showOptionOpen)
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

/** A stored order, and its bracket's exits. */
export function partsOf(i: OrderIntent): { order: OrderRequest; exits?: OrderRequest[] } {
  if (!i.request) throw new Error('The server did not say what it would send')
  if (i.operation !== 'bracket') return { order: requestOf(i.request) }
  return { order: requestOf(i.request['trigger-order'] as Json), exits: (i.request.orders as Json[]).map(requestOf) }
}

/** A stored order in words, read from the exact request the server will send (never from the draft). */
export function describeIntent(i: OrderIntent, showOptionOpen = false): string {
  const { order, exits } = partsOf(i)
  return inWords(order, i.env, exits?.map((x) => exitWords(x, order, showOptionOpen)), showOptionOpen)
}

/** What a change can move: an order's record has it, and the request of a change (which names no legs). */
export type Terms = Pick<Order, 'orderType' | 'timeInForce' | 'gtcDate' | 'price' | 'priceEffect' | 'stopTrigger' | 'legs' | 'missingLegs'>

/**
 * What a sent order was changed to since: itself, only where it was changed,
 * and every exit its bracket was sent with, as it stands. A change can make a
 * stop a limit: an exit keeps the name it was sent under, and its own terms
 * say what it is now.
 */
export interface Changed {
  order?: Terms
  takeProfit?: Terms
  stopLoss?: Terms
}

/** The replacement's own report, or the terms of the change until that report arrives. */
export function changedTerms(i: OrderIntent, report?: Order): Terms | undefined {
  if (report) return withKnownEffect(report, [i])
  return i.request ? requestOf(i.request) : undefined
}

/** A sent order in the same words, on the terms it has `now`, after a change of it. */
export function describeChanged(i: OrderIntent, now: Changed, showOptionOpen = false): string {
  const { order, exits } = partsOf(i)
  const terms = now.order ?? order
  const exit = (x: OrderRequest) => exitWords({ ...x, ...(x.orderType === 'Limit' ? now.takeProfit : now.stopLoss), legs: x.legs } as OrderRequest, order, showOptionOpen)
  const { legs } = wholeOrder({ ...terms, missingLegs: now.order?.missingLegs })
  // a leg without its name or size is said as it was sent
  return inWords({ ...terms, legs: legs.length && legs.every((l) => l.symbol && l.quantity) ? legs : order.legs }, i.env, exits?.map(exit), showOptionOpen)
}

/**
 * The size a leg of an order goes by, everywhere: what is left of it while the
 * order works, and its original size once the order is done. What is left is
 * what is not known to have filled; a report can come without its remaining quantity.
 */
export const leftOf = (o: Pick<Order, 'status' | 'legs'>, l: OrderLeg): number =>
  isDone(o) ? l.quantity : Number(Math.max(0, l.quantity - executedLeg(o.status, l)).toFixed(8))

/** What a leg is of. Of one that its order's report leaves out even that can be unknown. */
export const contractOf = (l: Pick<OrderLeg, 'symbol' | 'instrumentType'>) => (l.symbol ? nameOf(l.symbol, l.instrumentType) : 'another leg')

/** An order's legs in words, each with the size it goes by (`leftOf`). */
export function orderWords(o: Order): string {
  return wholeOrder(o)
    .legs.map((l) => `${l.action?.replace(' to ', ' ').toUpperCase() ?? '?'} ${l.quantity ? leftOf(o, l) : '?'} ${contractOf(l)}`.trim())
    .join(' / ') || '(legs unknown)'
}

/** The price a change moves: the trigger of a stop, else the limit. */
export const orderPrice = (o: Pick<Order, 'orderType' | 'price' | 'stopTrigger'>) => (o.orderType === 'Stop' ? o.stopTrigger : o.price)

/** The price a reviewed change will send, exactly as stored. */
export const intentPrice = (i: OrderIntent) => (i.request ? orderPrice(requestOf(i.request)) : undefined)

/** A working order in words: "#77 BUY OPEN 4 AAPL · STP LMT 95.00/94.50 · GTC" */
export const workingWords = (o: Order) => `#${o.id} ${orderWords(o)} · ${priceWords(o, wholeOrder(o).legs.length > 1)} · ${tifWords(o)}${unconfirmedText(o)}`

/** What "Cancel bracket" ends: the bracket's number and its other working orders. */
export const bracketWords = (o: Order, mates: Order[]) => `Bracket #${o.complexOrderId}${mates.length ? ` with ${mates.map(workingWords).join(' / ')}` : ''}`

/**
 * A stored cancel or price change in words: every line the server stored of
 * it, contracts by name, never this client's own copy of the order, which can be behind. (The
 * last line of a change already names the environment.)
 */
export const describeSummary = (i: OrderIntent) => plainWords([...i.summary, ...(i.operation === 'replace' ? [] : [envLabel(i.env)])].join(' · '))

/** What the button under a reviewed change says: which order, and what it becomes. Its legs and old price stand right above, in the summary. */
export function changeHeadline(i: OrderIntent): string {
  if (!i.request) throw new Error('The server did not say what it would send')
  return `Change order #${i.targetOrderId} to ${orderTerms(requestOf(i.request))} · ${envLabel(i.env)}`
}

/** What the button under that list says: the server's headline, "Cancel complex order 88: 3 open orders · SIM". The orders themselves stand right above it. */
export function cancelHeadline(i: OrderIntent): string {
  const headline = i.summary.find((l) => l.startsWith('Cancel '))
  return headline ? `${plainWords(headline)} · ${envLabel(i.env)}` : describeSummary(i)
}
