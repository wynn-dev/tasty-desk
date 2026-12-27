// A reviewed order laid out for reading: what it does as a title, its terms, and
// each exit in a row. Made from the exact request the server stored, and only
// where the server's own lines say the same: those lines are then left out, and
// every other line it wrote is kept as a note. Undefined where they do not match
// one by one: then the server's lines themselves are shown.
import { closingAction, exactPrice, isBuy, orderTerms } from '@tasty-desk/core/orders'
import { nameOf } from '@tasty-desk/core/symbols'
import type { LegAction, OrderIntent, OrderLeg, OrderRequest } from '@tasty-desk/core/types'
import { tail } from './orderFlow'
import { partsOf, plainWords, priceText, spreadOf } from './ticket'

export interface ReviewRow {
  label: string
  value: string
  tone?: 'up' | 'down'
}
export interface ReviewWords {
  /** "Buy 100 NVDA" */
  title: string
  /** "Limit 185.90, good for the day" */
  terms: string
  rows: ReviewRow[]
  /** what else the server says of it: which position it opens or closes */
  notes: string[]
  /** "…0001, simulator" */
  account: string
}

const SPREADS: Record<string, string> = { STRADDLE: 'straddle', STRANGLE: 'strangle', CALENDAR: 'calendar', BUTTERFLY: 'butterfly', 'IRON FLY': 'iron fly', 'IRON CONDOR': 'iron condor' }
/** "call spread" */
export const spreadName = (strategy: string, contract: string) => (strategy === 'VERTICAL' ? `${/P$/.test(contract) ? 'put' : 'call'} spread` : SPREADS[strategy])

/** A plain buy opens or adds: every other action says what it does, as the server does. */
const verb = (a: LegAction) => (a === 'Buy to Open' ? 'Buy' : a.charAt(0) + a.slice(1).toLowerCase())

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
/** "Jan 15, 2027" of 2027-01-15 */
export const dayWords = (day: string) => {
  const [y, m, d] = day.split('-').map(Number)
  return MONTHS[m - 1] && d ? `${MONTHS[m - 1]} ${d}, ${y}` : day
}

/** How long an order stands: as the duration menu names it, and as it goes on after the price. */
export function durationWords(tif: string | undefined, date?: string): string {
  switch (tif) {
    case 'Day':
      return 'good for the day'
    case 'GTC':
      return 'until cancelled'
    case 'Ext':
      return 'good for the day, extended hours'
    case 'GTC Ext':
      return 'until cancelled, extended hours'
    case 'GTD':
      return date ? `until ${dayWords(date)}` : 'until a date'
    default:
      return tif ?? 'duration unknown'
  }
}

/** "Limit 185.90", "Stop limit 94.50, starts at 95.00", "Limit 1.25 credit" */
export function priceTerms(o: Pick<OrderRequest, 'orderType' | 'price' | 'priceEffect' | 'stopTrigger'>, natural?: 'Debit' | 'Credit'): string {
  const effect = o.priceEffect && o.priceEffect !== natural ? ` ${o.priceEffect.toLowerCase()}` : ''
  const [limit, stop] = [o.price, o.stopTrigger].map((v) => (v === undefined ? '?' : priceText(v)))
  if (o.orderType === 'Limit') return `Limit ${limit}${effect}`
  if (o.orderType === 'Stop') return `Stop ${stop}`
  if (o.orderType === 'Stop Limit') return `Stop limit ${limit}${effect}, starts at ${stop}`
  return o.orderType
}

const legLine = (l: OrderLeg) => `${l.action} ${l.quantity} ${l.symbol} (${l.instrumentType})`

/** An exit that closes exactly what the entry opens, and by which name. */
function exitName(x: OrderRequest, entry: OrderRequest): 'takeProfit' | 'stopLoss' | undefined {
  const closes = JSON.stringify(x.legs) === JSON.stringify(entry.legs.map((l) => ({ ...l, action: closingAction(l.action) })))
  return !closes ? undefined : x.orderType === 'Limit' ? 'takeProfit' : x.orderType === 'Stop' ? 'stopLoss' : undefined
}

function exitRows(exits: OrderRequest[], entry: OrderRequest): { rows: ReviewRow[]; line: string } | undefined {
  const by: Partial<Record<'takeProfit' | 'stopLoss', OrderRequest>> = {}
  for (const x of exits) {
    const name = exitName(x, entry)
    if (!name || by[name]) return undefined
    by[name] = x
  }
  const { takeProfit: tp, stopLoss: sl } = by
  const [first] = exits
  if (!first || exits.some((x) => x.timeInForce !== first.timeInForce || x.gtcDate !== first.gtcDate)) return undefined
  if ((tp && tp.price === undefined) || (sl && sl.stopTrigger === undefined)) return undefined
  const how = durationWords(first.timeInForce, first.gtcDate)
  const [leg] = entry.legs
  return {
    rows: [
      ...(tp ? [{ label: `Take profit, ${how}`, value: priceText(tp.price!), tone: 'up' as const }] : []),
      ...(sl ? [{ label: `Stop loss, ${how}`, value: priceText(sl.stopTrigger!), tone: 'down' as const }] : [])
    ],
    line: `Exits (${first.timeInForce}): ${[tp && `take profit ${exactPrice(tp.price!)}`, sl && `stop loss ${exactPrice(sl.stopTrigger!)}`].filter(Boolean).join(', ')} → ${closingAction(leg.action)} ${leg.quantity}`
  }
}

function titleOf(legs: OrderRequest['legs']): string {
  if (legs.length === 1) return `${verb(legs[0].action)} ${legs[0].quantity} ${nameOf(legs[0].symbol, legs[0].instrumentType)}`
  const s = spreadOf(legs)
  const root = nameOf(legs[0].symbol, legs[0].instrumentType).split(' ')[0]
  return s ? `${s.side === 'buy' ? 'Buy' : 'Sell'}${s.closing ? ' to close' : ''} ${s.units} ${root} ${spreadName(s.strategy, s.contract)}` : `${root}, ${legs.length} legs`
}

const termsOf = (o: OrderRequest) =>
  `${priceTerms(o, o.legs.length === 1 ? (isBuy(o.legs[0].action) ? 'Debit' : 'Credit') : undefined)}, ${durationWords(o.timeInForce, o.gtcDate)}`

/** "…0001 (Roth), simulator" */
const accountWords = (i: OrderIntent, line: string) => {
  const [who, where] = line.slice('Account '.length).split(' · ')
  return `${tail(i.accountNumber)}${who.slice(i.accountNumber.length)}, ${where.toLowerCase()}`
}

export function reviewWords(i: OrderIntent): ReviewWords | undefined {
  if ((i.operation !== 'place' && i.operation !== 'bracket') || !i.request) return undefined
  const { order, exits } = partsOf(i)
  if (!order.legs.length || !order.orderType) return undefined
  const out = exits && exitRows(exits, order)
  if (exits && !out) return undefined
  const lines = [...i.summary]
  const account = lines.pop()
  if (!account?.startsWith(`Account ${i.accountNumber}`) || account.split(' · ').length !== 2) return undefined
  for (const said of [...order.legs.map(legLine), orderTerms(order), ...(out ? [out.line] : [])]) {
    const at = lines.indexOf(said)
    if (at < 0) return undefined
    lines.splice(at, 1)
  }
  const single = order.legs.length === 1
  return {
    title: titleOf(order.legs),
    terms: termsOf(order),
    rows: [...(single ? [] : order.legs.map((l) => ({ label: `${l.action.charAt(0)}${l.action.slice(1).toLowerCase()} ${l.quantity}`, value: nameOf(l.symbol, l.instrumentType) }))), ...(out?.rows ?? [])],
    notes: lines.map((l) => plainWords(l)),
    account: accountWords(i, account)
  }
}

/** The order being reviewed, as its review will call it: the same words, so that nothing moves when that comes. */
export function askedWords(o: OrderRequest): Pick<ReviewWords, 'title' | 'terms'> {
  return { title: titleOf(o.legs), terms: termsOf(o) }
}
