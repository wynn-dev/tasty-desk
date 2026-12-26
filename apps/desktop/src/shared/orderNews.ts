// What to say when an order fills, is rejected or ends, or a price alert is
// reached, once each. What is news of an order, and its words, come only from all
// that is known of it (`combined`). Pure, except for the book it writes in.
import { QTY_EPS, executedLeg, executedOf, fillPrice, filledNothing, isDone, isUnconfirmed, namedLeg, orderStatus, quantityText, wholeOrder } from '@tasty-desk/core/orderStatus'
import { contractOf, orderPrices, plainWords, priceText, spreadEffect, spreadOf, withKnownEffect } from '@tasty-desk/core/orderWords'
import { isBuy, isOpening, orderRole } from '@tasty-desk/core/orders'
import { replacements } from '@tasty-desk/core/replaced'
import { alertName } from './alerts'
import { fmtAsOf } from './time'
import type { AccountSnapshot, IntentBrokerOrder, Order, OrderIntent, PriceAlert } from './types'

/** One order's or alert's news, as the status bar has it until it is clicked. */
export interface NewsItem {
  /** `<account>:<order>`, or `alert:<id>`: later news of an order takes the place of its earlier */
  id: string
  /** both empty for an alert */
  accountNumber: string
  orderId: string
  kind: 'fill' | 'rejected' | 'ended' | 'alert'
  /** "Sold 100 MSFT", " at 492.10", " · stop": what gives way first comes last */
  words: string
  price?: string
  rest?: string
  /** tastytrade's reason, in its words: it can name an account, so no notification has it */
  why?: string
  /** when it happened, and when this app first said so */
  at: number
  told: number
}

/** `at`: when the broker last changed what says so, which not every report has. `by`: who said so, 'list' or an action's id. */
type End = { end: string; at?: number; endedAt?: number; why?: string; by?: string[] }

/** What is known of an order: each report is read as this, and the book has them combined. */
interface Known extends Partial<End> {
  /** of all legs together */
  filled: number
  /** of a report that has all of `filled` */
  price?: number
  averaged?: boolean
  filledAt?: number
  /** the latest of each that was reported, with a time and without; `end` is the one that counts */
  ends?: End[]
  receivedAt?: string
  /** what to call it; `filled` of a leg only as a list said */
  order?: Pick<Order, 'orderType' | 'price' | 'priceEffect' | 'stopTrigger' | 'complexOrderId' | 'complexOrderTag' | 'legs'>
  /** since when it is no longer listed */
  gone?: number
  /** what was told, while there is more that waits to be */
  said?: Pick<Known, 'filled' | 'end' | 'price' | 'why'>
}

/** Kept on disk: nothing is said twice, also not after a restart. Of one server. */
export interface NewsBook {
  serverId?: string
  /** per account: since when it is followed. What its first report had is not news. */
  since: Record<string, number>
  orders: Record<string, Known>
  /** the reached alerts that were told, or were reached when the list was first read; undefined before that */
  alerts?: string[]
  /** what is still to be clicked, newest first */
  line: NewsItem[]
}

export const newBook = (serverId?: string): NewsBook => ({ serverId, since: {}, orders: {}, line: [] })

export function readBook(raw: unknown): NewsBook | undefined {
  const b = raw as NewsBook | undefined
  const map = (v: unknown) => !!v && typeof v === 'object' && !Array.isArray(v)
  return b && map(b) && map(b.since) && map(b.orders) && (b.alerts === undefined || Array.isArray(b.alerts)) && Array.isArray(b.line) && b.line.every((x) => typeof x?.id === 'string' && typeof x.words === 'string') ? b : undefined
}

const LINE_MAX = 100
const FORGET_MS = 7 * 86_400_000
/** What explains a cancel (the change, the other exit's fill, the cancel sent on the iPhone) can come a moment after it. */
export const EXPLAIN_MS = 5000

const keyOf = (o: Pick<Order, 'accountNumber' | 'id'>) => `${o.accountNumber}:${o.id}`

/** An order as an account lists it. */
function listed(o: Order): Known {
  const legs = wholeOrder(o).legs.map((l) => ({ action: l.action, symbol: l.symbol, instrumentType: l.instrumentType, quantity: l.quantity, leftOut: l.leftOut, filled: executedLeg(o.status, l) }))
  const averaged = o.legs.some((l) => l.fills?.some((f) => f.price !== l.fills![0].price))
  const price = fillPrice(o)
  const times = o.legs.flatMap((l) => (l.fills ?? []).map((f) => Date.parse(f.time ?? ''))).filter(Number.isFinite)
  const k = reported(o, 'list', Date.parse(o.terminalAt ?? '') || o.updatedAt)
  const { orderType, price: limit, priceEffect, stopTrigger, complexOrderId, complexOrderTag } = o
  return {
    ...k, filled: legs.reduce((a, l) => a + l.filled, 0), averaged, filledAt: times.length ? Math.max(...times) : k.filledAt, receivedAt: o.receivedAt,
    // as Orders shows it
    price: price === undefined ? undefined : Number(price.toFixed(averaged ? 4 : 8)),
    order: { orderType, price: limit, priceEffect, stopTrigger, complexOrderId, complexOrderTag, legs }
  }
}
/** An order as an action has it: without its price, or how much of each leg filled. */
function reported(o: Order | IntentBrokerOrder, source: string, endedAt = o.updatedAt): Known {
  const end = isDone(o) ? orderStatus(o) : undefined
  return { filled: executedOf(o), filledAt: endedAt, end, at: o.updatedAt, by: [source], ends: end ? [{ end, at: o.updatedAt, endedAt, why: o.rejectReason, by: [source] }] : [] }
}

/** One whose legs nobody can name is Filled without a quantity. */
const got = (k?: Pick<Known, 'filled' | 'end'>) => (k?.end === 'Filled' ? Infinity : (k?.filled ?? 0))
/** The end that counts comes first: a full fill, then the latest. Without a time, or at the same, a rejection: it is to be acted on. (An action's own time is no help: a recheck changes it too.) */
const RANKED = ['Rejected', 'Filled']
const endTime = (k: End) => (k.end === 'Filled' ? Infinity : (k.at ?? (k.end === 'Rejected' ? Infinity : -Infinity)))
const byEnd = (a: End, b: End) => endTime(b) - endTime(a) || RANKED.indexOf(b.end) - RANKED.indexOf(a.end) || a.end.localeCompare(b.end)

/**
 * THE state of an order, from every confirmed report and what the book has (`was`):
 * the most that any shows as filled, at that report's price and time, and the first
 * end (`byEnd`). An end stays, also when it is dated before a report that it works.
 * Who said it takes it back, and the list any by another end, as the server has settled
 * it then: by a report that is not known to be older, and while no other says it still.
 */
function combined(list?: Known, was?: Known, acted: readonly Known[] = []): Known {
  const reports = [list, was, ...acted].filter((k) => k !== undefined)
  const { filled, price, averaged, filledAt, order } = reports.reduce((a, b) => (got(b) > got(a) + QTY_EPS || (got(b) >= got(a) - QTY_EPS && a.price === undefined && b.price !== undefined) ? b : a))
  const had: End[] = was?.ends ?? (was?.end ? [{ end: was.end }] : [])
  const now = [list, ...acted].filter((k) => k !== undefined)
  const said = (k: End, r: Known) => (r === list && !!r.end) || !!k.by?.includes(r.by![0])
  const takesBack = (r: Known, k: End) => said(k, r) && k.end !== 'Filled' && k.end !== r.end && (r.end ? byEnd(r as End, k) > 0 : k.at! < r.at!) && !had.some((x) => said(x, r) && r.at! < x.at!)
  const all = [...had.filter((k) => !now.some((r) => takesBack(r, k))), ...now.flatMap((r) => r.ends!)].sort(byEnd)
  const ends = all.filter((k, i) => i === all.findIndex((x) => x.end === k.end && !x.at === !k.at)).map((k) => {
    const same = all.filter((x) => x.end === k.end)
    return { ...k, why: k.why ?? same.find((x) => x.why)?.why, by: [...new Set(same.flatMap((x) => x.by ?? []))].sort() }
  })
  return { filled, price, averaged, filledAt, ...ends[0], ends, order: order ?? reports.find((k) => k.order)?.order }
}

const asOrder = (id: string, accountNumber: string, { order, filled, end }: Known) =>
  ({ ...order, id, accountNumber, status: end ?? 'Live', legs: order?.legs.length === 1 ? [{ ...order.legs[0], filled }] : (order?.legs ?? []) }) as Order

/** "Sold 40 of 100 MSFT", or "Sell 100 MSFT" of one that filled nothing. Undefined when a leg of it has no name or size. */
function legsText(o: Order, filled: boolean): string | undefined {
  const { legs } = o
  if (!legs.length || !legs.every((l) => namedLeg(l) && l.quantity > 0)) return undefined
  const did = (buy: boolean) => (filled ? (buy ? 'Bought' : 'Sold') : buy ? 'Buy' : 'Sell')
  const size = (done: number, all: number) => (filled && done < all - QTY_EPS ? `${quantityText(done)} of ${quantityText(all)}` : quantityText(all))
  const part = legs.map((l) => executedLeg(o.status, l) / l.quantity)
  const spread = part.every((x) => Math.abs(x - part[0]) < QTY_EPS) ? spreadOf(legs) : undefined
  if (spread) return `${did(spread.side === 'buy')} ${size(spread.units * part[0], spread.units)} ${spread.contract} ${spread.strategy.toLowerCase()}`
  return legs.map((l) => `${did(isBuy(l.action!))} ${size(executedLeg(o.status, l), l.quantity)} ${contractOf(l)}`).join(' / ')
}

/** What it was sent as: only said of a fill, as the price of one that did not fill says it. */
const role = (o: Order) => (o.orderType?.startsWith('Stop') ? ' · stop' : o.complexOrderId && orderRole(o) === 'take profit' ? ' · take profit' : '')

function wordsOf(o: Order, is: Known, replaced: (o: Order) => boolean): Pick<NewsItem, 'kind' | 'words' | 'price' | 'rest' | 'why'> {
  const status = o.status!
  const why = status === 'Rejected' && is.why ? ` · ${plainWords(is.why)}` : undefined
  if (got(is) <= QTY_EPS) {
    const asked = legsText(o, false)
    // paid or received is said of a spread; one leg says it by itself
    const net = (p: string) => (o.legs.length > 1 ? p.replace(/ (cr|db)$/, (x) => x.toUpperCase()) : p.replace(/ (cr|db)$/, ''))
    const prices = orderPrices(o).map((p) => (p === 'MKT' ? 'market' : net(o.orderType?.endsWith('Limit') && !/^(stop|limit) /.test(p) ? `limit ${p}` : p)))
    return { kind: status === 'Rejected' ? 'rejected' : 'ended', words: `${status}: ${asked ?? `order #${o.id}`}`, price: asked && ` · ${prices.join(' / ')}`, why }
  }
  return {
    kind: 'fill',
    // how much of each leg of a spread filled can be unknown
    words: (executedOf(o) >= is.filled - QTY_EPS && legsText(o, true)) || `Order #${o.id} ${status === 'Filled' ? 'filled' : 'partly filled'}`,
    price: is.price === undefined ? undefined : ` at ${priceText(is.price)}${o.legs.length > 1 && o.priceEffect ? spreadEffect(o.priceEffect) : ''}${is.averaged ? ' avg' : ''}`,
    rest: role(o) + (is.end && status !== 'Filled' && !replaced(o) ? ` · rest ${status.toLowerCase()}` : '') || undefined,
    why
  }
}

const SENT = ['pending', 'accepted', 'unknown', 'settled']
/** Did the owner cancel it, on any of their devices? An agent's cancel is news. */
const cancelledByOwner = (o: Order, intents: readonly OrderIntent[]) =>
  intents.some((i) => i.operation === 'cancel' && i.principal.kind === 'device' && i.accountNumber === o.accountNumber && SENT.includes(i.outcome) &&
    (i.targetOrderId === o.id || (!!o.complexOrderId && i.targetComplexOrderId === o.complexOrderId) || !!i.broker?.orders?.some((x) => x.id === o.id)))

/** The order the others of its group wait for: by its tag, or as it opens the position. Of an OCO there is none. */
function isEntry(o: Order): boolean {
  const [type, part] = o.complexOrderTag?.split('::') ?? []
  return part === 'trigger-order' || (type !== 'OCO' && o.legs.some((l) => !!l.action && isOpening(l.action)))
}
/** Do they trade a contract in opposite ways, as an entry and its exit do? */
const opposite = (a: Order, b: Order) => a.legs.some((l) => b.legs.some((m) => l.symbol === m.symbol && !!l.action && !!m.action && isBuy(l.action) !== isBuy(m.action)))

/**
 * Did it end because of another order of its bracket: the other exit filled in
 * full, or the entry never did at all? That order's news says it. In doubt it did
 * not: a position that lost its stop is told.
 */
const endedWithBracket = (o: Order, orders: readonly Order[], replaced: (o: Order) => boolean) =>
  !!o.complexOrderId && !isEntry(o) && orders.some((x) => x.id !== o.id && x.complexOrderId === o.complexOrderId && !isUnconfirmed(x) &&
    (isEntry(x) ? isDone(x) && filledNothing(x) && !replaced(x) : orderStatus(x) === 'Filled' && (!!x.complexOrderTag?.startsWith('OCO') || !opposite(x, o))))

export interface News {
  /** to be heard, and seen outside the app; everything in the line is told, this is the part that calls */
  calls: NewsItem[]
  /** the line or the book changed */
  changed: boolean
  /** ms until to look again, 0: only when something new comes */
  wait: number
}

/**
 * Follow an account from its first complete report on: what that has is how things
 * were, and all that comes later is news. No clock says so, as ours and the
 * broker's differ. True when the account is new to the book.
 */
export function follow(book: NewsBook, { accountNumber, orders }: AccountSnapshot, now: number): boolean {
  if (!accountNumber || book.since[accountNumber] !== undefined) return false
  book.since[accountNumber] = now
  for (const o of orders) book.orders[keyOf(o)] = combined(listed(o))
  return true
}

/**
 * What the accounts' orders say that `book` does not have yet. Only confirmed
 * reports count. `accounts`: complete ones only. `held`: since when something
 * that waits to be told is known (for this run only).
 *
 * News: the first fill, the last one, an end and a corrected price. Fills in
 * between only bring an open line up to date. Not news: a cancel of the
 * owner's own, an order changed for another, an exit whose bracket is done.
 * An expiry and a correction are told, but do not call.
 */
export function lookForNews(book: NewsBook, seen: { accounts: readonly AccountSnapshot[]; intents: readonly OrderIntent[] }, held: Map<string, number>, now: number): News {
  const calls: NewsItem[] = []
  let changed = false
  let wait = 0
  const { intents } = seen
  for (const account of seen.accounts) {
    const { accountNumber, orders } = account
    if (!accountNumber) continue
    if (follow(book, account, now)) changed = true
    let next: ReturnType<typeof replacements> | undefined
    const replaced = (o: Order) => !!(next ??= replacements({ orders, intents })).successor(o)?.accepted

    const look = (id: string, order?: Order) => {
      const key = `${accountNumber}:${id}`
      const before = book.orders[key]
      const receivedAt = order?.receivedAt ?? before?.receivedAt
      // a restarted simulator gives its order numbers out again
      const old = (at: number) => at < Date.parse(receivedAt ?? '') - 60_000
      const was = old(Date.parse(before?.receivedAt ?? '')) ? undefined : before
      const list = order && !isUnconfirmed(order) ? listed(withKnownEffect(order, intents)) : undefined
      const acted = intents.flatMap((i) => (i.gone || i.accountNumber !== accountNumber || old(i.updatedAt) ? [] : (i.broker?.orders ?? []).filter((x) => x.id === id && !isUnconfirmed(x)).map((x) => reported(x, i.id))))
      if (!list && !was && !acted.length) return
      const is: Known = { ...combined(list, was, acted.sort((a, b) => (a.filledAt ?? 0) - (b.filledAt ?? 0))), receivedAt, gone: order ? undefined : (was?.gone ?? now) }
      const { end, price } = is
      const said = was?.said ?? was
      const o = asOrder(id, accountNumber, is)
      const say = (note = ''): NewsItem => {
        const w = wordsOf(o, is, replaced)
        return { id: key, accountNumber, orderId: id, ...w, rest: (w.rest ?? '') + note || undefined, at: (end && end !== 'Filled' ? is.endedAt : is.filledAt) || now, told: now }
      }
      const tell = (call: boolean, note?: string) => {
        const item = say(note)
        book.line = [item, ...book.line.filter((x) => x.id !== key)].slice(0, LINE_MAX)
        if (call) calls.push(item)
      }
      const more = got(is) > got(said) + QTY_EPS
      const refresh = () => (book.line = book.line.map((x) => (x.id === key ? { ...say(), told: x.told } : x)))
      if (more || (end && end !== said?.end && (end === 'Rejected' || !(cancelledByOwner(o, intents) || replaced(o) || endedWithBracket(o, orders, replaced))))) {
        // A cancel can still be explained; of a fill that an action knows first the list has the price a moment later.
        const waits = more ? order && got(is) > got(list) + QTY_EPS : end !== 'Rejected' && end !== 'Expired'
        const from = held.get(key) ?? now
        const left = from + EXPLAIN_MS - now
        if (waits && left > 0) {
          held.set(key, from)
          wait = Math.min(wait || left, left)
          is.said = { filled: said?.filled ?? 0, end: said?.end, price: said?.price, why: said?.why }
        } else if (end || !said?.filled) tell(more || end !== 'Expired')
        else refresh()
      } else if (price !== undefined && said?.price !== undefined && price !== said.price) tell(false, ` · price corrected, was ${priceText(said.price)}`)
      else if (end !== said?.end || price !== said?.price || is.why !== said?.why) refresh()
      if (!is.said) held.delete(key)
      if (JSON.stringify(is) === JSON.stringify(before)) return
      book.orders[key] = is
      changed = true
    }

    for (const o of orders) look(o.id, o)
    const there = new Set(orders.map(keyOf))
    for (const key of Object.keys(book.orders).filter((k) => k.startsWith(`${accountNumber}:`) && !there.has(k))) {
      look(key.slice(accountNumber.length + 1))
      if (now - book.orders[key].gone! > FORGET_MS) {
        delete book.orders[key]
        changed = true
      }
    }
  }
  return { calls, changed, wait }
}

/**
 * The price alerts reached that `book` does not have yet, once each. `alerts`:
 * the server's whole list. An alert taken off it, here or on another computer,
 * leaves the line too.
 */
export function lookForAlerts(book: NewsBook, alerts: readonly PriceAlert[], now: number): Pick<News, 'calls' | 'changed'> {
  const reached = alerts.filter((a) => a.reached)
  const fresh = book.alerts ? reached.filter((a) => !book.alerts!.includes(a.id)) : []
  const calls = fresh.map((a): NewsItem => {
    const { price, at } = a.reached!
    return { id: `alert:${a.id}`, accountNumber: '', orderId: '', kind: 'alert', words: `${alertName(a)} reached ${priceText(a.price)}`, rest: price === a.price ? undefined : ` · last ${priceText(price)}`, at, told: now }
  })
  const there = new Set(reached.map((a) => `alert:${a.id}`))
  const line = book.line.filter((n) => n.kind !== 'alert' || there.has(n.id))
  const told = reached.map((a) => a.id)
  const changed = calls.length > 0 || line.length !== book.line.length || JSON.stringify(told) !== JSON.stringify(book.alerts)
  if (changed) {
    book.alerts = told
    book.line = [...calls, ...line].slice(0, LINE_MAX)
  }
  return { calls, changed }
}

const RANK = { rejected: 0, fill: 1, alert: 2, ended: 3 }
/** What the one line says first: of what was told together, a rejection, then a fill, an alert, then what only ended. */
export const inOrder = (line: readonly NewsItem[]) => [...line].sort((a, b) => b.told - a.told || RANK[a.kind] - RANK[b.kind] || b.at - a.at || b.id.localeCompare(a.id, undefined, { numeric: true }))

/** What a click shows: the first of them, and the others of its account. Alerts have none, so they are shown together, and never with orders. */
export const ofFirst = (items: readonly NewsItem[]) => inOrder(items).filter((n, _, all) => n.accountNumber === all[0].accountNumber)

export const fullText = (n: NewsItem) => [n.words, n.price, n.rest, n.why].join('')

/** It is told late when the app was closed, asleep or offline: then it says when it was. */
export const isLate = (n: NewsItem) => n.told - n.at > 60_000

/** For a screen anyone may see: no account, and not the reason either, as those are not our words. */
export function noticeOf(items: readonly NewsItem[]): { title: string; body: string } {
  const [first, ...more] = inOrder(items).map((n) => ({ title: `${n.words}${n.price ?? ''}`, rest: [n.rest?.replace(/^ · /, ''), n.kind === 'alert' && isLate(n) && fmtAsOf(n.at, n.told)].filter(Boolean).join(' · ') }))
  const lines = more.slice(0, 3).map((n) => [n.title, n.rest].filter(Boolean).join(' · '))
  return { title: first.title, body: [first.rest && first.rest[0].toUpperCase() + first.rest.slice(1), ...lines, more.length > 3 && `and ${more.length - 3} more`].filter(Boolean).join('\n') }
}
