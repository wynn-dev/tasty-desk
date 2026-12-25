import { executedLeg, leftOut, namedLeg, orderStatusText, wholeOrder } from './orderStatus'
import { midNet, toSigned } from './pricing'
import { nameOf } from './symbols'
import type {
  BracketRequest,
  InstrumentType,
  LegAction,
  Order,
  OrderRequest,
  PriceEffect,
  Quote,
  TickSize
} from './types'

/**
 * Pick the leg action for a buy/sell given the current signed position.
 * Futures outrights use plain Buy/Sell; everything else needs open/close intent.
 */
export function resolveAction(
  side: 'buy' | 'sell',
  instrumentType: InstrumentType,
  currentPosition: number,
  singleLeg = true
): LegAction {
  if (instrumentType === 'Future' && singleLeg) return side === 'buy' ? 'Buy' : 'Sell'
  if (side === 'buy') return currentPosition < 0 ? 'Buy to Close' : 'Buy to Open'
  return currentPosition > 0 ? 'Sell to Close' : 'Sell to Open'
}

export function isBuy(action: LegAction): boolean {
  return action.startsWith('Buy')
}

/**
 * Signed net mid per spread unit (gcd of the leg quantities). Positive = debit.
 * Uses the shared pricing model in ./pricing; no last-trade fallback.
 */
export function netMid(
  legs: { action: LegAction; quantity: number }[],
  quotes: (Quote | undefined)[]
): number | undefined {
  if (!legs.length) return undefined
  return midNet(legs, quotes)?.net
}

/**
 * Display mark: two-sided mid, else last, else one side. For showing prices
 * only (positions, chains). Never use it to value or price an order; use
 * `strictMid` / `naturalNet` from ./pricing, which refuse one-sided books.
 */
export function quoteMid(q: Quote | undefined): number | undefined {
  if (!q) return undefined
  const { bid, ask } = q
  if (bid !== undefined && ask !== undefined && bid > 0 && ask > 0) return (bid + ask) / 2
  if (q.last !== undefined && q.last > 0) return q.last
  if (ask !== undefined && ask > 0) return ask
  if (bid !== undefined && bid > 0) return bid
  return undefined
}

/** Price effect implied by the legs and (for spreads) the signed net. */
export function defaultPriceEffect(legs: { action: LegAction; quantity: number }[], net?: number): PriceEffect {
  if (!legs.length) return 'Debit'
  if (legs.length === 1) return isBuy(legs[0].action) ? 'Debit' : 'Credit'
  if (net !== undefined) return toSigned(net).effect
  return isBuy(legs[0].action) ? 'Debit' : 'Credit'
}

/** Parse a tastytrade `tick-sizes` array. */
export function parseTickSizes(raw: unknown): TickSize[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: TickSize[] = []
  for (const t of raw) {
    const value = Number(t?.value)
    if (!(value > 0)) continue
    const th = t?.threshold === undefined || t?.threshold === null ? undefined : Number(t.threshold)
    out.push(th !== undefined && Number.isFinite(th) ? { threshold: th, value } : { value })
  }
  out.sort((a, b) => (a.threshold ?? Infinity) - (b.threshold ?? Infinity))
  return out.length ? out : undefined
}

/**
 * Minimum price increment at `price`. Uses the instrument's tick table when
 * known, else its flat tick, else a cent (sub-dollar stocks: 0.0001).
 */
export function tickFor(inst: { tickSizes?: TickSize[]; tickSize?: number; instrumentType?: string } | undefined, price: number): number {
  const p = Math.abs(price)
  const table = inst?.tickSizes
  if (table?.length) {
    for (const t of table) if (t.threshold === undefined || p < t.threshold) return t.value
    return table[table.length - 1].value
  }
  if (inst?.tickSize) return inst.tickSize
  return 0.01
}

/** How many decimals a number has, at most the 8 that can be sent. Never from its text: that of 0.0000005 is "5e-7". */
export function decimalsIn(x: number): number {
  const whole = Number(x.toFixed(8))
  let d = 0
  while (d < 8 && Number(x.toFixed(d)) !== whole) d++
  return d
}

/** Round to the instrument tick (defaults to a cent). */
export function roundToTick(price: number, tick = 0.01): number {
  // Keep every decimal the tick has: 1/32 (0.03125) needs five.
  return Number((Math.round(price / tick) * tick).toFixed(decimalsIn(tick)))
}

/**
 * A price moved by whole ticks, never below zero. `tickAt` is the tick at a
 * price: tables have tiers (0.05 below $3, 0.10 above), so every step looks
 * its own up, a step down in the tier below.
 */
export function stepPrice(price: number, steps: number, tickAt: (price: number) => number): number {
  for (let i = Math.abs(steps); i > 0; i--) {
    const tick = tickAt(price)
    const by = steps > 0 ? tick : tickAt(Math.max(0, price - tick / 2) - 1e-9)
    price = Math.max(0, roundToTick(price + Math.sign(steps) * by, by))
  }
  return price
}

const OPTION_TYPES = new Set<InstrumentType>(['Equity Option', 'Future Option'])
const WHOLE_TYPES = new Set<InstrumentType>(['Equity Option', 'Future Option', 'Future'])
/** Contracts trade whole; shares and coins also in parts. */
export const needsWhole = (t: InstrumentType) => WHOLE_TYPES.has(t)
const finite = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x)

/** Today's date in US/Eastern as YYYY-MM-DD (tastytrade's trading calendar). */
export function easternDate(at = Date.now(), offsetDays = 0): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(at + offsetDays * 86400_000)
}

export function isOpening(a: LegAction) {
  return a === 'Buy to Open' || a === 'Sell to Open'
}

/** Values that would be sent as 0 because they are too small to send, one message each. */
export function tooSmall(o: OrderRequest | BracketRequest): string[] {
  const entry = 'entry' in o ? o.entry : o
  const legs = Array.isArray(entry.legs) ? entry.legs : []
  const values: [string, number | undefined][] = [
    ...legs.map((l): [string, number] => [`Quantity for ${l.symbol}`, l.quantity]),
    ['Limit price', /Limit$/.test(entry.orderType) ? entry.price : undefined],
    ['Stop trigger', /^Stop/.test(entry.orderType) ? entry.stopTrigger : undefined],
    ...('entry' in o ? ([['Take-profit', o.takeProfit], ['Stop-loss', o.stopLoss]] as [string, number | undefined][]) : [])
  ]
  return values.filter(([, v]) => finite(v) && v !== 0 && num8(v) === 0).map(([name]) => `${name} is too small: the smallest is 0.00000001`)
}

/** Checks the values that are sent, not the ones that were typed: rounding can make one 0, or two the same. */
export function validateOrder(typed: OrderRequest, today = easternDate()): string[] {
  const errs = tooSmall(typed)
  if (errs.length) return errs
  if (!Array.isArray(typed.legs) || !typed.legs.length) errs.push('Order has no legs')
  const o = asSent({ ...typed, legs: Array.isArray(typed.legs) ? typed.legs : [] })
  const legs = o.legs
  const symbols = new Set<string>()
  for (const l of legs) {
    if (!(finite(l.quantity) && l.quantity > 0)) errs.push(`Quantity for ${l.symbol} must be positive`)
    else if ((WHOLE_TYPES.has(l.instrumentType) || legs.length > 1) && !Number.isInteger(l.quantity))
      errs.push(`Quantity for ${l.symbol} must be a whole number`)
    if (symbols.has(l.symbol)) errs.push(`Duplicate leg ${l.symbol}`)
    symbols.add(l.symbol)
    if ((l.action === 'Buy' || l.action === 'Sell') && l.instrumentType !== 'Future') errs.push(`${l.action} without open/close is for futures only`)
  }
  const optionLegs = legs.filter((l) => OPTION_TYPES.has(l.instrumentType))
  if (legs.length > 4) errs.push('Orders allow at most 4 legs')
  if (legs.length > 1 && legs.length - optionLegs.length > 1) errs.push('Multi-leg orders allow at most one non-option leg')
  if (o.orderType === 'Limit' || o.orderType === 'Stop Limit') {
    if (!(finite(o.price) && o.price >= 0)) errs.push('Limit price required')
    if (o.priceEffect !== 'Debit' && o.priceEffect !== 'Credit') errs.push('Price effect required')
    else if (legs.length === 1 && o.priceEffect !== (isBuy(legs[0].action) ? 'Debit' : 'Credit'))
      errs.push(`A ${isBuy(legs[0].action) ? 'buy' : 'sell'} must be a ${isBuy(legs[0].action) ? 'debit' : 'credit'}`)
  }
  if (o.orderType === 'Stop' || o.orderType === 'Stop Limit') {
    if (!(finite(o.stopTrigger) && o.stopTrigger > 0)) errs.push('Stop trigger required')
  }
  if (o.orderType === 'Market') {
    if (legs.length > 1) errs.push('Market orders must be single-leg')
    if (o.timeInForce.startsWith('GTC')) errs.push('Market orders cannot be GTC')
  }
  if (o.timeInForce === 'GTD') {
    if (!o.gtcDate) errs.push('GTD needs a date')
    else if (!/^\d{4}-\d{2}-\d{2}$/.test(o.gtcDate) || Number.isNaN(Date.parse(o.gtcDate))) errs.push('GTD date must be YYYY-MM-DD')
    else if (o.gtcDate < today) errs.push('GTD date is in the past')
  }
  return errs
}

/** A price or quantity as it is sent: at most 8 decimals. */
const num8 = <T extends number | undefined>(n: T): T => (typeof n === 'number' ? Number(n.toFixed(8)) : n) as T
const num = (n: number) => String(num8(n))

/**
 * An order with exactly the values that are sent: rounded, and only the
 * prices and date its type has. The server stores this, and the words for a
 * draft are written from it, so both always say the same.
 */
export function asSent(o: OrderRequest): OrderRequest {
  const limit = o.orderType === 'Limit' || o.orderType === 'Stop Limit'
  const stop = o.orderType === 'Stop' || o.orderType === 'Stop Limit'
  return {
    orderType: o.orderType,
    timeInForce: o.timeInForce,
    gtcDate: o.timeInForce === 'GTD' ? o.gtcDate : undefined,
    price: limit ? num8(o.price) : undefined,
    priceEffect: limit ? o.priceEffect : undefined,
    stopTrigger: stop ? num8(o.stopTrigger) : undefined,
    legs: o.legs.map((l) => ({ instrumentType: l.instrumentType, symbol: l.symbol, quantity: num8(l.quantity), action: l.action }))
  }
}

/** The same for a bracket: its entry and both exits. */
export const bracketAsSent = (b: BracketRequest): BracketRequest => ({ ...b, entry: asSent(b.entry), takeProfit: num8(b.takeProfit), stopLoss: num8(b.stopLoss) })

/** Convert to the dasherized JSON body tastytrade expects. */
export function toApiOrder(o: OrderRequest, externalIdentifier?: string): Record<string, unknown> {
  const body: Record<string, unknown> = {
    'order-type': o.orderType,
    'time-in-force': o.timeInForce,
    legs: o.legs.map((l) => ({
      'instrument-type': l.instrumentType,
      symbol: l.symbol,
      quantity: num(l.quantity),
      action: l.action
    }))
  }
  if (o.orderType === 'Limit' || o.orderType === 'Stop Limit') {
    body.price = num(o.price!)
    body['price-effect'] = o.priceEffect
  }
  if (o.orderType === 'Stop' || o.orderType === 'Stop Limit') body['stop-trigger'] = num(o.stopTrigger!)
  if (o.timeInForce === 'GTD' && o.gtcDate) body['gtc-date'] = o.gtcDate
  if (externalIdentifier) body['external-identifier'] = externalIdentifier
  return body
}

/** Does an order placed by itself ask tastytrade to refuse a close of nothing? See `toApiSingle`. */
export const closesStrictly = (legs: Pick<OrderRequest['legs'][number], 'action' | 'instrumentType'>[]) => legs.some((l) => l.action.endsWith('to Close') && l.instrumentType !== 'Future')

/**
 * The body of an order that is placed by itself. tastytrade turns a "to Close"
 * leg with no position to close into "to Open", and sends it, unless the order
 * asks it to refuse instead. What that does to a bracket's exits, a price
 * change and an outright future is not documented: see PROTOCOL.md.
 */
export function toApiSingle(o: OrderRequest, externalIdentifier?: string): Record<string, unknown> {
  return { ...toApiOrder(o, externalIdentifier), ...(closesStrictly(o.legs) && { 'advanced-instructions': { 'strict-position-effect-validation': true } }) }
}

/**
 * A price exactly as frozen in the request (at least 2 decimals, up to the
 * 8 the request keeps): what a trader authorizes must never be rounded (H14).
 */
export const exactPrice = (x: number) => `${x < 0 ? '-' : ''}$${Math.abs(x).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 8 })}`

// The broker can mark a report editable while leaving out terms a change needs.
export const canChangeOrder = (o: Order) => o.editable && !!o.status && !!o.orderType && !!o.timeInForce && o.legs.length > 0 && o.legs.every(namedLeg)

/** Type, prices and time in force: "Stop Limit $12.32 debit, trigger $12.34, GTD until 2027-01-15". A missing price says so. */
export function orderTerms(o: Pick<Order, 'orderType' | 'price' | 'priceEffect' | 'stopTrigger' | 'timeInForce' | 'gtcDate'>): string {
  const price = (x: number | undefined) => (x === undefined ? '(price unknown)' : exactPrice(x))
  // A type we do not know shows whatever prices it has.
  const other = !['Limit', 'Market', 'Stop', 'Stop Limit'].includes(o.orderType ?? '')
  const limit = o.orderType === 'Limit' || o.orderType === 'Stop Limit' || (other && o.price !== undefined)
  const stop = o.orderType === 'Stop' || o.orderType === 'Stop Limit' || (other && o.stopTrigger !== undefined)
  const type = [o.orderType ?? '(type unknown)', ...(limit ? [price(o.price), o.priceEffect?.toLowerCase()] : [])].filter(Boolean).join(' ')
  const until = o.gtcDate ? ` until ${o.gtcDate}` : o.timeInForce === 'GTD' ? ' (date unknown)' : ''
  return [type, ...(stop ? [`trigger ${price(o.stopTrigger)}`] : []), `${o.timeInForce ?? '(time in force unknown)'}${until}`].join(', ')
}

/** The order of a group whose fill makes the position the others are for: by its tag, or by its legs when it has none. */
export function isEntry(o: { complexOrderTag?: string | null; legs: readonly { action?: LegAction }[] }): boolean {
  const part = o.complexOrderTag?.split('::')[1]
  return part ? part === 'trigger-order' : o.legs.some((l) => l.action && isOpening(l.action))
}

/** What an order does in its group, as far as its tag and legs show it. */
export function orderRole(o: Order): 'entry' | 'take profit' | 'stop loss' | 'exit' | 'part' {
  const [type, part] = o.complexOrderTag?.split('::') ?? []
  const { legs } = wholeOrder(o)
  const closing = legs.length > 0 && legs.every((l) => (l.action?.endsWith(' to Close') ? true : !!l.action && !isOpening(l.action) && !!type?.startsWith('OTO')))
  return part === 'trigger-order' ? 'entry' : !closing ? 'part' : o.orderType === 'Limit' ? 'take profit' : o.orderType?.startsWith('Stop') ? 'stop loss' : 'exit'
}

/** "stop loss of OTOCO 88" */
const groupRole = (o: Order) => `${orderRole(o)} of ${o.complexOrderTag?.split('::')[0] || 'complex order'} ${o.complexOrderId}`

/**
 * An open order in full, the same words wherever someone allows its cancel
 * (review, Touch ID, an agent's approval): id, role in its group, every leg
 * with what is left of it, terms and status.
 * "#5002 stop loss of OTOCO 88: Sell to Close 4 of 10 AAPL remaining · Stop, trigger $95.00, GTC · Live"
 */
export function describeOpenOrder(o: Order): string {
  const legs = o.legs.map((l) => {
    const left = Number(Math.max(0, l.quantity - executedLeg(o.status, l)).toFixed(8))
    const name = l.symbol ? nameOf(l.symbol, l.instrumentType) : 'another leg'
    const action = l.action || (l.unrecognizedAction ? `(unrecognized action: ${l.unrecognizedAction})` : '(action unknown)')
    return `${action} ${left === l.quantity ? `${left} ${name}` : `${left} of ${l.quantity} ${name} remaining`}`
  })
  for (const l of leftOut(o)) legs.push(`${l.symbol ? `${l.action} ${nameOf(l.symbol, l.instrumentType)}` : 'another leg'} (missing from tastytrade's last report)`)
  return `#${o.id} ${o.complexOrderId ? `${groupRole(o)}: ` : ''}${[legs.join(' / ') || '(legs unknown)', orderTerms(o), orderStatusText(o)].join(' · ')}`
}

/** The exit action for an opening entry action. */
export function closingAction(a: LegAction): LegAction {
  switch (a) {
    case 'Buy to Open':
      return 'Sell to Close'
    case 'Sell to Open':
      return 'Buy to Close'
    case 'Buy':
      return 'Sell'
    case 'Sell':
      return 'Buy'
    default:
      throw new Error(`A bracket entry must open a position (got ${a})`)
  }
}

/**
 * Build an OTO/OTOCO bracket: a single-leg opening entry, then a take-profit
 * limit and/or a stop-loss stop that close exactly the entry quantity.
 * Call validateBracket first; this throws on a closing entry.
 */
export function toApiBracket(b: BracketRequest, externalIdentifier: string): Record<string, unknown> {
  const entry = b.entry
  const leg = entry.legs[0]
  const exitLeg = { ...leg, action: closingAction(leg.action) }
  const long = isBuy(leg.action)
  const orders: Record<string, unknown>[] = []
  if (b.takeProfit !== undefined) {
    orders.push(
      toApiOrder({
        orderType: 'Limit',
        timeInForce: b.exitTif,
        price: b.takeProfit,
        // closing a long sells (credit); closing a short buys (debit)
        priceEffect: long ? 'Credit' : 'Debit',
        legs: [exitLeg]
      })
    )
  }
  if (b.stopLoss !== undefined) {
    orders.push(toApiOrder({ orderType: 'Stop', timeInForce: b.exitTif, stopTrigger: b.stopLoss, legs: [exitLeg] }))
  }
  const type = orders.length === 2 ? 'OTOCO' : 'OTO'
  return {
    type,
    'trigger-order': toApiOrder(entry, externalIdentifier),
    orders
  }
}

/**
 * Brackets v1: a single-leg entry that opens a position (Buy/Sell to Open, or
 * a futures Buy/Sell that the server checks opens from flat), limit or stop
 * entry, and exits on the correct side of the entry price.
 */
export function validateBracket(typed: BracketRequest, today = easternDate()): string[] {
  const small = tooSmall(typed)
  if (small.length) return small
  const errs = validateOrder(typed.entry, today)
  const legs = typed.entry.legs ?? []
  const b = bracketAsSent({ ...typed, entry: { ...typed.entry, legs } })
  if (legs.length !== 1) errs.push('Brackets support a single-leg entry only')
  const leg = legs[0]
  if (leg && !(isOpening(leg.action) || (leg.instrumentType === 'Future' && (leg.action === 'Buy' || leg.action === 'Sell'))))
    errs.push(`A bracket entry must open a position (got ${leg.action})`)
  if (b.entry.orderType === 'Market') errs.push('Bracket entries must be limit or stop orders')
  if (b.exitTif === 'IOC') errs.push('Bracket exits cannot be IOC')
  if (b.exitTif === 'GTD') errs.push('Bracket exits cannot be GTD: they have no date. Use GTC')
  if (b.takeProfit === undefined && b.stopLoss === undefined) errs.push('Bracket needs a take-profit or stop-loss')
  if (b.takeProfit !== undefined && !(finite(b.takeProfit) && b.takeProfit > 0)) errs.push('Take-profit must be a positive price')
  if (b.stopLoss !== undefined && !(finite(b.stopLoss) && b.stopLoss > 0)) errs.push('Stop-loss must be a positive price')
  const ref = b.entry.orderType === 'Stop' ? b.entry.stopTrigger : b.entry.price
  if (ref === undefined || !leg) return errs
  const long = isBuy(leg.action)
  if (b.takeProfit !== undefined && (long ? b.takeProfit <= ref : b.takeProfit >= ref))
    errs.push(`Take-profit must be ${long ? 'above' : 'below'} entry (${ref})`)
  if (b.stopLoss !== undefined && (long ? b.stopLoss >= ref : b.stopLoss <= ref))
    errs.push(`Stop-loss must be ${long ? 'below' : 'above'} entry (${ref})`)
  return errs
}
