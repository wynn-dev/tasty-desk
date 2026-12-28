// What a Close may be: the whole of one stock position, in whole shares, by one
// limit order the other way, and only while nothing else can fill in it.
//
// It is bound to one server, environment, account, position and signed size, from
// the tap until the trade key has signed. Whatever of that changed refuses it:
// never another size, nor an order that opens. `whyNotClose` is that one rule,
// asked before it is offered, at the review, while the review is on screen, at
// the tap on Send and after Face ID / Touch ID. The server checks what it can of
// the same again when it is sent (`closes`, and tastytrade's strict validation).
// That no other order can fill beside it is the server's to say, which sees them
// all first and claims each send under one lock: `alone`, signed with the rest.
// A server without that rule is never asked for a Close.
//
// It is not covered by any of this, and cannot be from here:
//   - a halt in this one stock, and a day the exchange closes unannounced that
//     tastytrade gives no warning of: the order waits, or is refused, at the
//     price that was reviewed, and the Day limit ends it
//   - an order placed outside this server after the last check: tastytrade's
//     strict validation refuses a close of nothing, not a second close of the same
import { isDone, isUnconfirmed } from '@tasty-desk/core/orderStatus'
import { partsOf } from '@tasty-desk/core/orderWords'
import type { AccountSnapshot, Env, Order, OrderIntent, OrderRequest, Position, Quote } from '@tasty-desk/core/types'
import type { SentAction } from './sent'
import { unanswered } from './intents'
import type { Span } from './serverClock'
import { stepPrice, type Ticked, type TickTable } from './ticks'
import { usSession } from './usSession'

/** What was tapped, as it was then. */
export interface CloseTarget {
  serverId: string
  env: Env
  accountNumber: string
  key: string
  symbol: string
  streamerSymbol: string
  underlying: string
  /** signed: negative for short */
  held: number
}

/** Everything known at one moment that decides about a Close. */
export interface CloseFacts {
  serverId?: string
  env?: Env
  /** the server can be asked for the only order in a symbol (feature `orders.alone`) */
  alone: boolean
  /** the account that is shown, and whether it came on this connection */
  account: AccountSnapshot | null
  live: boolean
  intents: readonly OrderIntent[]
  /** what became of every action so far has arrived */
  listed: boolean
  sends: readonly SentAction[]
  /** the server's time is between these; undefined while it is not known, or not this phone's (lib/serverClock.ts) */
  now?: Span
}

export const SAY = {
  kind: 'Close is only for a stock held in whole shares.',
  server: 'Update the server to use Close here. You can still use the trade ticket.',
  loading: 'Still loading the account from the server. Try again in a moment.',
  other: 'Another server or account is shown now. Nothing was sent.',
  changed: 'The position changed. Nothing was sent.',
  updating: 'An order filled in this position, and what is held now is not known yet.',
  working: 'An order in this symbol is still open. Change or cancel it in Orders.',
  unknown: 'What became of an earlier order is not known yet. Look in Orders first.',
  arriving: 'An order was just sent in this symbol. Wait until Orders lists it.',
  clock: "This phone's time could not be checked with the server, or is more than a minute off.",
  closed: 'The stock market is closed. Close works only in its regular session.',
  noCalendar: 'The market hours of this year are not known to this version. Update the app.',
  quote: 'There is no current price to close at. Try again in a moment.',
  tick: 'The price steps of this stock are not known yet. Try again in a moment.',
  review: 'The server reviewed something else than this Close. Nothing was sent.',
  nextSession: 'tastytrade would only start this order in the next session. It cannot be sent now.'
} as const

/** The position as a target; undefined: not one a Close is for. */
export function closeTarget(p: Position, at: Pick<CloseFacts, 'serverId' | 'env'>): CloseTarget | undefined {
  if (p.instrumentType !== 'Equity' || !Number.isInteger(p.quantity) || p.quantity === 0 || !p.streamerSymbol || !at.serverId || !at.env) return undefined
  return { serverId: at.serverId, env: at.env, accountNumber: p.accountNumber, key: p.key, symbol: p.symbol, streamerSymbol: p.streamerSymbol, underlying: p.underlying, held: p.quantity }
}

/** An order that names it, or that has a leg of its underlying which its report does not name. */
export function touches(o: Pick<Order, 'legs' | 'missingLegs' | 'underlying'>, p: Pick<Position, 'symbol' | 'underlying'>): boolean {
  const legs = [...o.legs, ...(o.missingLegs ?? [])]
  if (legs.some((l) => l.symbol === p.symbol)) return true
  return (!legs.length || legs.some((l) => !l.symbol)) && o.underlying === p.underlying
}

/** Whether an action may be about this symbol: also when what it is about cannot be told. */
export function mayTouch(i: OrderIntent, t: Pick<Position, 'symbol' | 'underlying'>, orders: readonly Order[]): boolean {
  if (i.operation === 'place' || i.operation === 'bracket') {
    // an agent's request can come without what it would send
    if (!i.request) return true
    try {
      const { order, exits = [] } = partsOf(i)
      return !order.legs.length || [order, ...exits].some((o) => o.legs.some((l) => l.symbol === t.symbol))
    } catch {
      return true
    }
  }
  const about = orders.filter((o) => (i.targetOrderId && o.id === i.targetOrderId) || (i.targetComplexOrderId && o.complexOrderId === i.targetComplexOrderId))
  return !about.length || about.some((o) => touches(o, t))
}

/** An order can take this long to be in the account's list after it was accepted. Later, one that is not there has long ended. */
export const ARRIVES_MS = 10 * 60_000

export const arrived = (i: OrderIntent, orders: readonly Order[]) => {
  const { orderId, complexOrderId } = i.broker ?? {}
  return orders.some((o) => (orderId ? o.id === orderId : !!complexOrderId && o.complexOrderId === complexOrderId))
}

/** Why this Close may not be, or not any more. Undefined: nothing known is against it. */
export function whyNotClose(t: CloseTarget, f: CloseFacts): string | undefined {
  if (f.serverId !== t.serverId || f.env !== t.env) return SAY.other
  if (!f.alone) return SAY.server
  const a = f.account
  if (!a || !f.live || !f.listed) return SAY.loading
  if (a.accountNumber !== t.accountNumber) return SAY.other
  const rows = a.positions.filter((p) => p.symbol === t.symbol)
  const [p] = rows
  if (rows.length !== 1 || p.key !== t.key || p.instrumentType !== 'Equity' || p.quantity !== t.held) return SAY.changed
  if (p.stale) return SAY.updating
  // by its own report, also one another order is said to have replaced
  if (a.orders.some((o) => touches(o, t) && (!isDone(o) || isUnconfirmed(o)))) return SAY.working
  const known = f.intents.filter((i) => i.accountNumber === t.accountNumber && i.env === t.env)
  // somebody having seen that it is unknown settles nothing
  if (known.some((i) => (i.outcome === 'unknown' || i.outcome === 'pending') && mayTouch(i, t, a.orders))) return SAY.unknown
  if (unanswered([...f.sends], [...f.intents], f.serverId, f.env).length) return SAY.unknown
  const { now } = f
  if (now === undefined) return SAY.clock
  if (known.some((i) => i.outcome === 'accepted' && i.operation !== 'cancel' && now.from - (i.dispatchedAt ?? i.updatedAt) < ARRIVES_MS && !arrived(i, a.orders) && mayTouch(i, t, a.orders))) return SAY.arriving
  // the simulator trades around the clock, with money of its own
  if (t.env === 'mock') return undefined
  // whatever time of these it is
  const sessions = [usSession(now.from), usSession(now.to)]
  return sessions.includes('closed') ? SAY.closed : sessions.includes('unknown') ? SAY.noCalendar : undefined
}

/**
 * The one order that ends it: all of it, at the bid for what is held and at the
 * ask for what is owed, for today. Only from a live quote with both sides, not
 * crossed, on a price this stock trades at: nothing is rounded.
 */
export function closeOrder(t: CloseTarget, q: Quote | undefined, fresh: boolean, inst: Ticked, table?: TickTable): OrderRequest {
  const { bid, ask } = q ?? {}
  if (!fresh || !bid || !ask || !(bid > 0) || !(ask >= bid) || !Number.isFinite(ask)) throw new Error(SAY.quote)
  const long = t.held > 0
  const price = long ? bid : ask
  const step = stepPrice(inst, price, 0, table)
  if (step === undefined) throw new Error(SAY.tick)
  if (step !== price) throw new Error(SAY.quote)
  return {
    orderType: 'Limit',
    timeInForce: 'Day',
    price,
    priceEffect: long ? 'Credit' : 'Debit',
    legs: [{ instrumentType: 'Equity', symbol: t.symbol, quantity: Math.abs(t.held), action: long ? 'Sell to Close' : 'Buy to Close' }]
  }
}

/**
 * tastytrade's own word that an order would only start in the next session. Its
 * code has a letter too many ("tif_next_valid_sesssion"), which it may put right.
 */
export const NEXT_SESSION = /^tif_next_valid_ses+ion$/
/** Warnings that say that it may not close, or cannot be sent. */
const AGAINST: ReadonlySet<string> = new Set(['closing_with_no_position', 'also_closing', 'uncertain_order', 'not_synchronized', 'authority'])

type Json = Record<string, unknown>
/** What the request of a Close has, and nothing besides. */
const PARTS: ReadonlySet<string> = new Set(['order-type', 'time-in-force', 'price', 'price-effect', 'legs', 'external-identifier', 'advanced-instructions'])

/** Why what the server stored is not this Close, by every field of it. Undefined: it is. One that did not pass its review says so itself. */
export function whyNotReviewed(i: OrderIntent, t: CloseTarget, asked: OrderRequest): string | undefined {
  if (i.outcome !== 'reviewed') return undefined
  const [want] = asked.legs
  const r = i.request ?? {}
  const legs = (Array.isArray(r.legs) ? r.legs : []) as Json[]
  const [leg] = legs
  const effects = i.effects ?? []
  const [e] = effects
  const same =
    i.env === t.env &&
    i.accountNumber === t.accountNumber &&
    i.operation === 'place' &&
    i.alone === true &&
    Object.keys(r).every((k) => PARTS.has(k)) &&
    r['order-type'] === 'Limit' &&
    r['time-in-force'] === 'Day' &&
    Number(r.price) === asked.price &&
    r['price-effect'] === asked.priceEffect &&
    (r['advanced-instructions'] as Json | undefined)?.['strict-position-effect-validation'] === true &&
    legs.length === 1 &&
    leg['instrument-type'] === 'Equity' &&
    leg.symbol === t.symbol &&
    leg.action === want.action &&
    Number(leg.quantity) === want.quantity &&
    effects.length === 1 &&
    e.effect === 'closes' &&
    e.symbol === t.symbol &&
    e.action === want.action &&
    e.quantity === want.quantity &&
    e.position === t.held
  if (!same) return SAY.review
  if (i.warnings.some((w) => NEXT_SESSION.test(w.code))) return SAY.nextSession
  return i.warnings.find((w) => AGAINST.has(w.code))?.message
}
