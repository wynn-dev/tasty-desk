// What to say when an order fills, is rejected or ends, or a price alert is
// reached: which reports are news, once each, and their words. Pure, except for the book it writes in.
import { QTY_EPS, executedLeg, executedOf, fillPrice, filledNothing, isDone, isUnconfirmed, namedLeg, orderStatus, quantityText, wholeOrder } from '@tasty-desk/core/orderStatus'
import { contractOf, orderPrices, plainWords, priceText, spreadEffect, spreadOf, withKnownEffect } from '@tasty-desk/core/orderWords'
import { isBuy, isOpening, orderRole } from '@tasty-desk/core/orders'
import { replacements } from '@tasty-desk/core/replaced'
import { alertName } from './alerts'
import { fmtAsOf } from './time'
import type { AccountSnapshot, Order, OrderIntent, PriceAlert } from './types'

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

/** What has been said of an order, or was the case when its account was first seen. */
interface Told {
  filled: number
  price?: number
  /** the status it ended with */
  end?: string
  /** when the broker said so, or the last time it gave: not every report has one */
  endAt?: number
  receivedAt?: string
  /** what to call it if its end, or a fill reported after that, comes when it is no longer listed */
  order?: Pick<Order, 'orderType' | 'price' | 'priceEffect' | 'stopTrigger' | 'complexOrderId' | 'complexOrderTag' | 'underlying'> & { legs: Pick<Order['legs'][number], 'action' | 'symbol' | 'instrumentType' | 'quantity'>[] }
  /** since when it is no longer listed */
  gone?: number
}

/** Kept on disk: nothing is said twice, also not after a restart. Of one server. */
export interface NewsBook {
  serverId?: string
  /** per account: since when it is followed. What its first report had is not news. */
  since: Record<string, number>
  orders: Record<string, Told>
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

/** `filledQuantity`: of all legs together, when how much of each filled is not known. */
type Known = Order & { filledQuantity?: number }
const executed = (o: Known) => o.filledQuantity ?? executedOf(wholeOrder(o))

const keyOf = (o: Pick<Order, 'accountNumber' | 'id'>) => `${o.accountNumber}:${o.id}`

/** Did several fills at different prices make the average? */
const averaged = (o: Order) => o.legs.some((l) => l.fills?.some((f) => f.price !== l.fills![0].price))
/** As Orders shows it. */
function paid(o: Order): number | undefined {
  const p = fillPrice(o)
  return p === undefined ? undefined : Number(p.toFixed(averaged(o) ? 4 : 8))
}
const paidText = (o: Order, p: number) => `${priceText(p)}${wholeOrder(o).legs.length > 1 && o.priceEffect ? spreadEffect(o.priceEffect) : ''}${averaged(o) ? ' avg' : ''}`

/** "Sold 40 of 100 MSFT", or "Sell 100 MSFT" of one that filled nothing. Undefined when a leg of it has no name or size. */
function legsText(o: Order, filled: boolean): string | undefined {
  const { legs } = wholeOrder(o)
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

function wordsOf(o: Known, replaced: boolean): Pick<NewsItem, 'kind' | 'words' | 'price' | 'rest' | 'why'> {
  const status = orderStatus(o) ?? 'Status unknown'
  const why = status === 'Rejected' && o.rejectReason ? ` · ${plainWords(o.rejectReason)}` : undefined
  if (status !== 'Filled' && executed(o) <= QTY_EPS) {
    const asked = legsText(o, false)
    // paid or received is said of a spread; one leg says it by itself
    const net = (p: string) => (wholeOrder(o).legs.length > 1 ? p.replace(/ (cr|db)$/, (x) => x.toUpperCase()) : p.replace(/ (cr|db)$/, ''))
    const prices = orderPrices(o).map((p) => (p === 'MKT' ? 'market' : net(o.orderType?.endsWith('Limit') && !/^(stop|limit) /.test(p) ? `limit ${p}` : p)))
    return { kind: status === 'Rejected' ? 'rejected' : 'ended', words: `${status}: ${asked ?? `order #${o.id}`}`, price: asked && ` · ${prices.join(' / ')}`, why }
  }
  const p = paid(o)
  const ended = isDone(o) && status !== 'Filled' && !replaced ? ` · rest ${status.toLowerCase()}` : ''
  return {
    kind: 'fill',
    words: (o.filledQuantity === undefined ? legsText(o, true) : undefined) ?? `Order #${o.id} ${status === 'Filled' ? 'filled' : 'partly filled'}`,
    price: p === undefined ? undefined : ` at ${paidText(o, p)}`,
    rest: role(o) + ended || undefined,
    why
  }
}

function happenedAt(o: Order, now: number): number {
  const fills = o.legs.flatMap((l) => (l.fills ?? []).map((f) => Date.parse(f.time ?? ''))).filter(Number.isFinite)
  const end = Date.parse(o.terminalAt ?? '')
  const filled = orderStatus(o) === 'Filled' || !isDone(o)
  return (filled && fills.length ? Math.max(...fills) : Number.isFinite(end) ? end : o.updatedAt) || now
}

const nameOnly = ({ orderType, price, priceEffect, stopTrigger, complexOrderId, complexOrderTag, underlying, legs }: Order): Told['order'] => ({
  orderType, price, priceEffect, stopTrigger, complexOrderId, complexOrderTag, underlying,
  legs: legs.map(({ action, symbol, instrumentType, quantity }) => ({ action, symbol, instrumentType, quantity }))
})

/**
 * An order that is no longer listed, as the action that sent it knows it:
 * tastytrade's lists drop an order a day after it ended. Its fill price is then
 * not known here.
 */
function afterwards(id: string, accountNumber: string, { order: was, filled: known, end }: Told, intents: readonly OrderIntent[]): Known | undefined {
  const ended = intents.flatMap((i) => (i.accountNumber === accountNumber && !i.gone && i.broker?.orders?.filter((x) => x.id === id && isDone(x) && !isUnconfirmed(x))) || [])
  // Several actions can have it, each as it last saw it: the one that got furthest counts, most filled and then newest.
  const got = (x: (typeof ended)[number]) => (orderStatus(x) === 'Filled' ? Infinity : (x.filledQuantity ?? 0))
  const [last] = ended.sort((a, b) => (got(a) === got(b) ? (b.updatedAt ?? 0) - (a.updatedAt ?? 0) : got(b) > got(a) ? 1 : -1))
  if (!last || !was) return undefined
  const filled = Math.max(last.filledQuantity ?? 0, known)
  const status = orderStatus(last) as Order['status']
  // of several legs, how much of each filled is not on record: then only that more did, or a corrected end, is told
  const unsplit = status !== 'Filled' && filled > QTY_EPS && was.legs.length > 1
  if (unsplit && !end && filled <= known + QTY_EPS) return undefined
  return { ...was, id, accountNumber, status, rejectReason: last.rejectReason, updatedAt: last.updatedAt, cancellable: false, editable: false, ...(unsplit ? { filledQuantity: filled, legs: was.legs } : { legs: was.legs.map((l) => ({ ...l, filled: status === 'Filled' ? l.quantity : filled })) }) }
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

const toldOf = (o: Known, was?: Told, gone?: number): Told => ({
  filled: executed(o), price: paid(o), end: isDone(o) ? orderStatus(o) : undefined, endAt: isDone(o) ? (o.updatedAt ?? was?.endAt) : undefined, receivedAt: o.receivedAt ?? was?.receivedAt, order: nameOnly(o), gone
})

/**
 * Follow an account from its first complete report on: what that has is how things
 * were, and all that comes later is news. No clock says so, as ours and the
 * broker's differ. True when the account is new to the book.
 */
export function follow(book: NewsBook, { accountNumber, orders }: AccountSnapshot, now: number): boolean {
  if (!accountNumber || book.since[accountNumber] !== undefined) return false
  book.since[accountNumber] = now
  for (const o of orders) book.orders[keyOf(o)] = toldOf(o)
  return true
}

/**
 * What the accounts' orders say that `book` does not have yet. Only confirmed
 * reports count. `accounts`: complete ones only. `held`: since when a cancel nobody
 * explained yet is known (for this run only).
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

    const look = (reported: Known, gone?: number) => {
      if (isUnconfirmed(reported)) return
      const o: Known = withKnownEffect(reported, intents)
      const id = keyOf(o)
      let was: Told | undefined = book.orders[id]
      // a restarted simulator gives its order numbers out again
      if (was?.receivedAt && o.receivedAt && Math.abs(Date.parse(o.receivedAt) - Date.parse(was.receivedAt)) > 60_000) was = undefined
      const is = toldOf(o, was, gone)
      // one whose legs nobody can name is Filled without a quantity
      const allFilled = was?.end === 'Filled'
      const more = (is.end === 'Filled' && !allFilled) || (is.filled > (was?.filled ?? 0) + QTY_EPS && (!allFilled || is.end === 'Filled'))
      // An older report, or one with fewer of its fills, takes nothing back. A newer one corrects how it ended, except that it filled.
      if (was) {
        const fewer = is.filled < was.filled - QTY_EPS
        if (was.end && is.end !== 'Filled' && (allFilled || fewer || (o.updatedAt !== undefined && was.endAt !== undefined && o.updatedAt < was.endAt))) Object.assign(is, { end: was.end, endAt: was.endAt })
        if (!more) {
          if (is.price === undefined || fewer) is.price = was.price
          is.filled = was.filled
        }
      }
      const { end } = is
      const say = (note = ''): NewsItem => {
        const w = wordsOf(o, !!end && replaced(o))
        return { id, accountNumber, orderId: o.id, ...w, rest: (w.rest ?? '') + note || undefined, at: happenedAt(o, now), told: now }
      }
      const tell = (item: NewsItem, call: boolean) => {
        book.line = [item, ...book.line.filter((x) => x.id !== id)].slice(0, LINE_MAX)
        if (call) calls.push(item)
      }
      const quiet = () => cancelledByOwner(o, intents) || replaced(o) || endedWithBracket(o, orders, replaced)
      if (more && !allFilled && (end || !was?.filled)) tell(say(), true)
      else if (!more && end && end !== was?.end && (end === 'Rejected' || !quiet())) {
        if (end !== 'Rejected' && end !== 'Expired') {
          const from = held.get(id) ?? now
          held.set(id, from)
          const left = from + EXPLAIN_MS - now
          if (left > 0) {
            wait = Math.min(wait || left, left)
            return
          }
        }
        tell(say(), end !== 'Expired')
      } else if (!more && is.price !== undefined && was?.price !== undefined && is.price !== was.price) tell(say(` · price corrected, was ${priceText(was.price)}`), false)
      else if (more || end !== was?.end || is.price !== was?.price) {
        book.line = book.line.map((x) => (x.id === id ? { ...say(), told: x.told } : x))
      }
      held.delete(id)
      if (JSON.stringify(is) === JSON.stringify(book.orders[id])) return
      book.orders[id] = is
      changed = true
    }

    for (const o of orders) look(o)
    const listed = new Set(orders.map(keyOf))
    for (const [id, was] of Object.entries(book.orders)) {
      if (!id.startsWith(`${accountNumber}:`) || listed.has(id)) continue
      const gone = was.gone ?? now
      if (was.gone === undefined) {
        book.orders[id] = { ...was, gone }
        changed = true
      }
      const last = afterwards(id.slice(accountNumber.length + 1), accountNumber, was, intents)
      if (last) look(last, gone)
      if (now - gone > FORGET_MS) {
        delete book.orders[id]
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
