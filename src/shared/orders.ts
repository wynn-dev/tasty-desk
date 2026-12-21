import type {
  BracketRequest,
  InstrumentType,
  LegAction,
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

/** Net mid price of a set of legs per unit of the smallest ratio. Positive = debit. */
export function netMid(
  legs: { action: LegAction; quantity: number }[],
  quotes: (Quote | undefined)[]
): number | undefined {
  if (!legs.length) return undefined
  const unit = Math.min(...legs.map((l) => l.quantity))
  let net = 0
  for (let i = 0; i < legs.length; i++) {
    const q = quotes[i]
    const mid = quoteMid(q)
    if (mid === undefined) return undefined
    net += (isBuy(legs[i].action) ? 1 : -1) * mid * (legs[i].quantity / unit)
  }
  return net
}

export function quoteMid(q: Quote | undefined): number | undefined {
  if (!q) return undefined
  const { bid, ask } = q
  if (bid !== undefined && ask !== undefined && bid > 0 && ask > 0) return (bid + ask) / 2
  if (q.last !== undefined && q.last > 0) return q.last
  if (ask !== undefined && ask > 0) return ask
  if (bid !== undefined && bid > 0) return bid
  return undefined
}

export function defaultPriceEffect(legs: { action: LegAction; quantity: number }[], net?: number): PriceEffect {
  if (!legs.length) return 'Debit'
  if (legs.length === 1) return isBuy(legs[0].action) ? 'Debit' : 'Credit'
  if (net !== undefined) return net >= 0 ? 'Debit' : 'Credit'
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

/** Round to the instrument tick (defaults to a cent). */
export function roundToTick(price: number, tick = 0.01): number {
  const r = Math.round(price / tick) * tick
  // Keep every decimal the tick has: 1/32 (0.03125) needs five.
  const decimals = (String(tick).split('.')[1] ?? '').length
  return Number(r.toFixed(Math.min(decimals, 8)))
}

export function validateOrder(o: OrderRequest): string[] {
  const errs: string[] = []
  if (!o.legs.length) errs.push('Order has no legs')
  const symbols = new Set<string>()
  for (const l of o.legs) {
    if (!(l.quantity > 0)) errs.push(`Quantity for ${l.symbol} must be positive`)
    if (symbols.has(l.symbol)) errs.push(`Duplicate leg ${l.symbol}`)
    symbols.add(l.symbol)
  }
  const optionLegs = o.legs.filter((l) => l.instrumentType === 'Equity Option' || l.instrumentType === 'Future Option')
  if (o.legs.length > 4) errs.push('Orders allow at most 4 legs')
  if (o.legs.length > 1 && o.legs.length - optionLegs.length > 1) errs.push('Multi-leg orders allow at most one non-option leg')
  if (o.orderType === 'Limit' || o.orderType === 'Stop Limit') {
    if (!(o.price !== undefined && o.price >= 0)) errs.push('Limit price required')
    if (!o.priceEffect) errs.push('Price effect required')
  }
  if (o.orderType === 'Stop' || o.orderType === 'Stop Limit') {
    if (!(o.stopTrigger !== undefined && o.stopTrigger > 0)) errs.push('Stop trigger required')
  }
  if (o.orderType === 'Market') {
    if (o.legs.length > 1) errs.push('Market orders must be single-leg')
    if (o.timeInForce === 'GTC' || o.timeInForce === 'GTC Ext') errs.push('Market orders cannot be GTC')
  }
  if (o.timeInForce === 'GTD' && !o.gtcDate) errs.push('GTD needs a date')
  return errs
}

const num = (n: number) => String(Number(n.toFixed(8)))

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

function closingAction(a: LegAction): LegAction {
  switch (a) {
    case 'Buy to Open':
    case 'Buy to Close':
      return 'Sell to Close'
    case 'Sell to Open':
    case 'Sell to Close':
      return 'Buy to Close'
    case 'Buy':
      return 'Sell'
    case 'Sell':
      return 'Buy'
  }
}

/** Build an OTOCO bracket: entry, then take-profit limit + stop-loss stop as an OCO pair. */
export function toApiBracket(b: BracketRequest, externalIdentifier: string): Record<string, unknown> {
  const entry = b.entry
  const exitLegs = entry.legs.map((l) => ({ ...l, action: closingAction(l.action) }))
  const exitIsCredit = entry.legs.length === 1 ? !isBuy(exitLegs[0].action) : entry.priceEffect === 'Debit'
  const orders: Record<string, unknown>[] = []
  if (b.takeProfit !== undefined) {
    orders.push(
      toApiOrder({
        orderType: 'Limit',
        timeInForce: b.exitTif,
        price: b.takeProfit,
        priceEffect: exitIsCredit ? 'Credit' : 'Debit',
        legs: exitLegs
      })
    )
  }
  if (b.stopLoss !== undefined) {
    orders.push(toApiOrder({ orderType: 'Stop', timeInForce: b.exitTif, stopTrigger: b.stopLoss, legs: exitLegs }))
  }
  const type = orders.length === 2 ? 'OTOCO' : 'OTO'
  return {
    type,
    'trigger-order': toApiOrder(entry, externalIdentifier),
    orders
  }
}

/** Client-side mirror of the OTOCO price rule so the user sees the problem before dry-run. */
export function validateBracket(b: BracketRequest): string[] {
  const errs = validateOrder(b.entry)
  if (b.takeProfit === undefined && b.stopLoss === undefined) errs.push('Bracket needs a take-profit or stop-loss')
  const ref = b.entry.orderType === 'Stop' ? b.entry.stopTrigger : b.entry.price
  if (ref === undefined) return errs
  const long = b.entry.legs.length === 1 ? isBuy(b.entry.legs[0].action) : b.entry.priceEffect === 'Debit'
  if (b.takeProfit !== undefined && (long ? b.takeProfit <= ref : b.takeProfit >= ref))
    errs.push(`Take-profit must be ${long ? 'above' : 'below'} entry (${ref})`)
  if (b.stopLoss !== undefined && (long ? b.stopLoss >= ref : b.stopLoss <= ref))
    errs.push(`Stop-loss must be ${long ? 'below' : 'above'} entry (${ref})`)
  return errs
}
