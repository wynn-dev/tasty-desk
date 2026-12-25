// What became of a bracket's exits. An entry that filled is only protected by
// the exits that still work, so an exit that is gone is a result of its own,
// beside the entry's. The same rule and words in every app.
//
// It says only what is known now: which exits work, and which orders ended.
// Which of those was the stop, and why it ended, is left to who reads it.
import { QTY_EPS, executedOf, isDone, isUnconfirmed, orderStatus, orderStatusText, sameAction, sizeOf, wholeOrder, type OrderVersion } from './orderStatus'
import { orderPrice, plainWords } from './orderWords'
import { isBuyAction } from './pricing'
import { replacements, type Successor } from './replaced'
import { nameOf } from './symbols'
import type { InstrumentType, IntentBrokerOrder, Order, OrderIntent, OrderRequest } from './types'

export type ExitName = 'take profit' | 'stop loss'
const EXITS: ExitName[] = ['take profit', 'stop loss']

/** Of its orders, by id, what was seen at some time and is true for good. Kept, as the account and the actions forget it. */
export interface BracketFacts {
  /** opens the position, or was to */
  entries: string[]
  /** which orders took its place: more than one, when the first was refused */
  replacedBy: Record<string, string[]>
  /** what a cancel from Tasty Desk, on any device, was for, once it is known to be accepted: not what came to the group later */
  cancelled: string[]
  /** which exit an order is, from when the account first listed it: a change makes a new order */
  kinds: Record<string, ExitName>
  /** since when more is about to be heard of it */
  waiting: Record<string, number>
}

/** An exit the bracket asked for, and no order of it is known to work now. */
export interface LostExit {
  exit: ExitName
  /** one of its orders may work, and is in doubt: its reports disagree, or leave out what it is. Not said as a loss, and no part of one */
  unconfirmed?: true
  complexOrderId?: string
  at: number
  /** its orders, or that may have been, of which no cancel from here tells why they are gone: with another one it is a new loss. In an unconfirmed notice each is "1003 unconfirmed", so that the loss that may follow is a new one */
  ended: string[]
  /**
   * "No stop loss is working for bracket #1000 (MSFT, …0001). Ended: #1002 Cancelled, #1003 Rejected: Exchange closed."
   * "It is not confirmed that a stop loss is working for bracket #1000 (MSFT, …0001): tastytrade's last report of #1003 leaves out what it is for."
   */
  text: string
  /** where there is little room: "No stop loss working · #1000", "Stop loss not confirmed · #1000" */
  brief: string
}

export interface BracketExits {
  /** to be said */
  lost: LostExit[]
  /** gone as well, but no news: taken off from here, or no entry filled. One that was said before stays said until it is dismissed. */
  excused: LostExit[]
  /** ms until `lost` is certain: the next report may explain it. Look again then; until then nothing new is said. */
  wait: number
  /** nothing works any more: none can be lost later. Without a fill (`filled`) that is not the last word, as one can be reported late. */
  over: boolean
  filled: boolean
  facts: BracketFacts
}

/** A change's new order, and what a cancel came to, are reported a moment after the old one's end. Never waited for longer. */
const WAIT_MS = 5000

type Json = Record<string, any>
/** What an exit is, by its type now: a stop changed to a limit is a take profit. */
const kindOf = (type?: string): ExitName | undefined => (type === 'Limit' ? 'take profit' : type?.startsWith('Stop') ? 'stop loss' : undefined)
const actionsOf = (o: Json | undefined): string[] => ((o?.legs ?? []) as Json[]).flatMap((l) => l.action || [])
/** Is this the same notice as one that was said? That an exit is lost is news after it was only unconfirmed. */
export const sameNotice = (a: LostExit, b: LostExit) => a.exit === b.exit && !a.unconfirmed === !b.unconfirmed

const UNCONFIRMED = ' unconfirmed'
export type SeenExits = Partial<Record<ExitName, string[]>>
/** Was this said and dismissed before? A loss that was covers a doubt about the same orders, never the other way round. */
export const wasSeen = (seen: SeenExits | undefined, l: LostExit) => !!seen?.[l.exit] && l.ended.every((id) => seen[l.exit]!.includes(id) || seen[l.exit]!.includes(id.replace(UNCONFIRMED, '')))
/** `seen`, and this one too: what was dismissed before stays so. */
export const withSeen = (seen: SeenExits | undefined, l: LostExit): SeenExits => ({ ...seen, [l.exit]: [...new Set([...(seen?.[l.exit] ?? []), ...l.ended])] })

/**
 * The exits a bracket asked for that no order of it is now, by the account's
 * orders (which list every working one) and the actions of every device. None is
 * lost once an exit filled in full. One is excused only when
 * - no part of an entry can have filled, or
 * - every order that was this exit is accounted for: it was Cancelled by an accepted
 *   cancel from Tasty Desk, or another one that is this exit took its place. One of which
 *   it is not known what it was is not accounted for, or
 * - nothing works any more, and all of it was cancelled from here.
 */
export function bracketExits(i: OrderIntent, known: { orders: readonly Order[]; intents: Iterable<OrderIntent> }, before?: BracketFacts, now = Date.now()): BracketExits {
  const entries = new Set(before?.entries)
  const replacedBy = { ...before?.replacedBy }
  const replace = (from: string, to: string) => (replacedBy[from] = [...new Set([...(replacedBy[from] ?? []), to])])
  const cancelled = new Set(before?.cancelled)
  const kinds = { ...before?.kinds }
  const expected = new Set<string>()
  const group = i.broker?.complexOrderId
  if (i.broker?.orderId) entries.add(i.broker.orderId)

  // Its orders: its own record's, its group's, and what took the place of one of them.
  const all = new Map((i.broker?.orders ?? []).map((o) => [o.id, o]))
  const ids = new Set(all.keys())
  const account = known.orders.filter((o) => o.accountNumber === i.accountNumber)
  const actions = [...known.intents].filter((x) => x.accountNumber === i.accountNumber && x.env === i.env)
  for (let size = -1; size !== ids.size; ) {
    size = ids.size
    for (const o of account) if ((!!group && o.complexOrderId === group) || ids.has(o.replacesOrderId ?? '')) ids.add(o.id)
    for (const x of actions) if (x.operation === 'replace' && x.outcome === 'accepted' && x.broker?.orderId && ids.has(x.targetOrderId ?? '')) ids.add(x.broker.orderId)
  }
  const inAccount = account.filter((o) => ids.has(o.id))
  const listed = new Map(
    inAccount.map(wholeOrder).map((o): [string, IntentBrokerOrder] => [o.id, { id: o.id, status: o.status, quantity: sizeOf(o), filledQuantity: executedOf(o), rejectReason: o.rejectReason, updatedAt: o.updatedAt, uncertain: o.uncertain, notFound: o.notFound }])
  )
  /**
   * What is known of an order from two places, of which either can be the first to hear more. A report in doubt
   * counts for nothing once the account reports an end without doubt. Otherwise an end and a fill are never taken
   * back, and the order is in doubt when the account says so, or the place its status is from.
   */
  const add = (o: IntentBrokerOrder) => {
    const row = listed.get(o.id)
    const settled = !!row && isDone(row) && !isUnconfirmed(row)
    const [was, now = was] = [all.get(o.id) ?? o, o].filter((x) => !settled || !isUnconfirmed(x))
    const last = isDone(was!) || !isDone(now!) ? was! : now!
    all.set(o.id, {
      ...last,
      quantity: was!.quantity ?? now!.quantity,
      filledQuantity: Math.max(executedOf(was!), executedOf(now!)),
      rejectReason: last.rejectReason ?? now!.rejectReason,
      uncertain: row?.uncertain ?? last.uncertain,
      notFound: row ? row.notFound : last.notFound
    })
  }
  for (const o of listed.values()) add(o)
  for (const o of inAccount) if (o.replacesOrderId) replace(o.replacesOrderId, o.id)
  const ended = (id: string) => all.has(id) && isDone(all.get(id)!)
  // Only a Cancelled can still turn out to be a change's, or a cancel's from here: a rejection is said at once.
  const unclear = (id: string) => all.get(id)?.status === 'Cancelled' && ended(id)
  for (const x of actions) {
    const open = x.outcome === 'pending' || x.outcome === 'unknown'
    if (x.operation === 'replace' && ids.has(x.targetOrderId ?? '')) {
      if (open && unclear(x.targetOrderId!)) expected.add(x.targetOrderId!)
      const to = x.broker?.orderId
      if (x.outcome !== 'accepted' || !to) continue
      replace(x.targetOrderId!, to)
      const o = x.broker!.orders.find((y) => y.id === to)
      if (o) add(o)
      else if (!all.has(to)) expected.add(to)
    } else if (x.operation === 'cancel')
      for (const o of x.broker?.orders ?? []) {
        if (o.role !== 'target' || !ids.has(o.id)) continue
        if (x.outcome === 'accepted') cancelled.add(o.id)
        else if (open && unclear(o.id)) expected.add(o.id)
      }
  }

  // An exit does the opposite of the entry, whatever group or tag it is listed with.
  const asked = (i.request?.orders ?? []) as Json[]
  const closing = new Set(asked.flatMap(actionsOf))
  const working = new Set<ExitName | undefined>()
  // One that was replaced protects nothing, whatever it still reads. Nor is one relied on of which that is unknown.
  const { successor } = replacements({ orders: account, intents: actions })
  const late = new Map<string, Successor>()
  // One whose reports disagree or leave out what it is is still that exit, or may be one, but nobody can rely on it.
  const inDoubt: Order[] = []
  const closers = new Set<string>()
  const closes = (o: Order) => actionsOf(o).some((a) => [...closing].some((c) => sameAction(a, c)))
  for (const o of inAccount) {
    const whole = wholeOrder(o)
    if (closes(whole)) closers.add(o.id)
    else if (actionsOf(whole).length) {
      entries.add(o.id)
      continue
    }
    const kind = kindOf(o.orderType)
    if (kind && closes(whole)) kinds[o.id] ??= kind
    if (kinds[o.id]) closers.add(o.id)
    if (ended(o.id)) continue
    const by = successor(o)
    if (by) closers.has(o.id) && late.set(o.id, by)
    else if (closes(o) && o.orderType && !isUnconfirmed(o)) working.add(kind)
    else if (!entries.has(o.id)) inDoubt.push(o)
  }

  const rows = [...all.values()]
  // One that reads as filled while it is not confirmed may have filled only in part: it proves nothing, entry or exit.
  const whole = rows.filter((o) => orderStatus(o) === 'Filled' && !isUnconfirmed(o))
  const mayBeWhole = rows.filter((o) => orderStatus(o) === 'Filled' && isUnconfirmed(o) && !entries.has(o.id))
  const filled = rows.some((o) => executedOf(o) > QTY_EPS)
  // An order of which it is not known what it is may be a changed entry.
  const exits = new Set([...closers].filter((id) => !entries.has(id)))
  const mayHaveFilled = filled || rows.some((o) => !exits.has(o.id) && (!isDone(o) || isUnconfirmed(o))) || (rows.length > 0 && !rows.some((o) => entries.has(o.id)))
  // Only one entry can fill in full: of two that did, one is an exit.
  const exitFilled = whole.length > 1 || whole.some((o) => exits.has(o.id))

  for (const o of rows) if (!isDone(o) && !inAccount.some((x) => x.id === o.id)) expected.add(o.id)
  const heard = rows.filter((o) => !entries.has(o.id)).length >= asked.length
  if (!heard) expected.add('exits')
  const waiting = Object.fromEntries([...expected].map((id) => [id, Math.min(before?.waiting[id] ?? now, now)]))

  const gone = rows.filter((o) => isDone(o) && orderStatus(o) !== 'Filled' && !entries.has(o.id))
  // Every order there ever was beside the entries. None filled in full, or nothing is lost.
  const were = [...new Set([...ids, ...Object.keys(kinds), ...Object.values(replacedBy).flat()])].filter((id) => !entries.has(id) && !whole.some((o) => o.id === id))
  /** cancelled from here, or another one (that is `as`) took its place */
  const tookPlace = (id: string, as?: ExitName) => !!replacedBy[id]?.some((to) => all.get(to)?.status !== 'Rejected' && (!as || kinds[to] === as))
  const accounted = (id: string, as?: ExitName) => (cancelled.has(id) && (all.get(id)?.status ?? 'Cancelled') === 'Cancelled') || tookPlace(id, as)
  const allOff = heard && rows.every((o) => isDone(o) || entries.has(o.id) || late.get(o.id)?.accepted) && were.every((id) => accounted(id))
  /** the orders that were this exit, or may have been, and are not accounted for */
  const open = (exit: ExitName) => were.filter((id) => !kinds[id] || (kinds[id] === exit && !accounted(id, exit)))
  const excuses = (exit: ExitName) => !mayHaveFilled || allOff || (were.some((id) => kinds[id] === exit) && !open(exit).length)
  const wanted = new Set(asked.map((o) => kindOf(o['order-type'])))
  /** may `o`, in doubt, be this exit? One without a type may be each that no other order is known to be, or to have been. */
  const maybe = (o: Order, exit: ExitName) => {
    const kind = kinds[o.id] ?? kindOf(o.orderType)
    return kind ? kind === exit : !o.orderType && !Object.keys(kinds).some((id) => kinds[id] === exit && !tookPlace(id))
  }
  const disagree = (o: OrderVersion & { id: string }) => !o.uncertain ? `tastytrade says it has no order #${o.id}` : `tastytrade's reports of #${o.id} disagree: ${plainWords(o.uncertain)}`
  const doubtOf = (o: Order) =>
    !closes(o) ? `tastytrade's last report of #${o.id} leaves out what it is for` : isUnconfirmed(o) ? disagree(o) : `tastytrade's last report of #${o.id} leaves out its order type`
  const missing = exitFilled ? [] : EXITS.filter((x) => wanted.has(x) && !working.has(x))

  const leg = (i.request?.['trigger-order'] as Json | undefined)?.legs?.[0]
  const about = [...(leg ? [nameOf(leg.symbol, leg['instrument-type'] as InstrumentType)] : []), `…${i.accountNumber.slice(-4)}`].join(', ')
  const list = gone.map((o) => `#${o.id} ${orderStatusText(o)}${o.rejectReason ? `: ${plainWords(o.rejectReason).replace(/\.$/, '')}` : ''}`).join(', ')
  const unsure = [...late]
    .map(([id, by]) =>
      by.accepted
        ? ` #${id} was replaced by #${by.id}; its end is not reported yet.`
        : ` It is not known whether #${id} still works: it was changed to #${by.id}, which is ${orderStatusText(all.get(by.id) ?? {})}.`
    )
    .join('')
  const said = (exit: ExitName): LostExit => {
    const ended = open(exit)
    const at = Math.max(0, ...ended.map((id) => all.get(id)?.updatedAt ?? 0)) || i.updatedAt
    const doubt = [...mayBeWhole, ...inDoubt.filter((o) => maybe(o, exit))]
    if (doubt.length)
      return {
        exit,
        unconfirmed: true,
        complexOrderId: group,
        at,
        ended: ended.map((id) => `${id}${UNCONFIRMED}`),
        text: `It is not confirmed that ${mayBeWhole.length ? 'an exit filled in full' : `a ${exit} is working`} for bracket #${group ?? '?'} (${about}): ${[...mayBeWhole.map(disagree), ...inDoubt.filter((o) => maybe(o, exit)).map(doubtOf)].join('; ')}.${list ? ` Ended: ${list}.` : ''}${unsure}`,
        brief: `${exit[0].toUpperCase()}${exit.slice(1)} not confirmed · #${group ?? '?'}`
      }
    return {
      exit,
      complexOrderId: group,
      at,
      ended,
      text: `No ${exit} is working for bracket #${group ?? '?'} (${about})${filled ? '' : ' if its entry filled'}.${list ? ` Ended: ${list}.` : ''}${unsure}`,
      brief: `No ${exit} working · #${group ?? '?'}`
    }
  }
  return {
    lost: missing.filter((x) => !excuses(x)).map(said),
    excused: missing.filter(excuses).map(said),
    wait: Math.max(0, ...Object.values(waiting).map((since) => since + WAIT_MS - now)),
    over: rows.every(isDone) && (exitFilled || !rows.some(isUnconfirmed)) && (rows.length ? heard || exitFilled || !mayHaveFilled : i.outcome === 'rejected'),
    filled,
    facts: { entries: [...entries], replacedBy, cancelled: [...cancelled], kinds, waiting }
  }
}

/** What an exit makes (+) or loses (−) against its entry, before fees. */
export interface ExitResult {
  dollars: number
  /** of the entry price: 0.071 is 7.1% */
  part: number
}

/**
 * A bracket's exit at `exit`, from the price its entry was ordered at (a stop
 * entry's trigger). Undefined when any of it is not known: never a guess.
 * `multiplier`: dollars per point of one share or contract.
 */
export function exitResult(entry: Pick<OrderRequest, 'orderType' | 'price' | 'stopTrigger' | 'legs'>, exit: number | undefined, multiplier: number | undefined): ExitResult | undefined {
  const [leg, ...others] = entry.legs
  const from = entry.orderType === 'Market' ? undefined : orderPrice(entry)
  const known = (v: number | undefined): v is number => v !== undefined && Number.isFinite(v) && v > 0
  if (!leg || others.length || !known(from) || !known(exit) || !known(multiplier) || !known(leg.quantity)) return undefined
  const move = (isBuyAction(leg.action) ? 1 : -1) * (exit - from)
  return { dollars: Number((move * leg.quantity * multiplier).toFixed(8)), part: move / from }
}
