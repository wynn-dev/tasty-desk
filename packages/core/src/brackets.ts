// What became of a bracket's exits. An entry that filled is only protected by
// the exits that still work, so an exit that ended for no good reason is a
// result of its own, beside the entry's. The same rule and words in every app.
import { QTY_EPS, executedOf, isDone, orderStatus, orderStatusText } from './orderStatus'
import { orderRole } from './orders'
import { plainWords } from './orderWords'
import type { IntentBrokerOrder, Order, OrderIntent } from './types'

type ExitName = 'take profit' | 'stop loss'

/**
 * What the bracket's own record does not say of its orders, gathered from the
 * account's orders and from the other actions. It only grows, and is kept: a
 * later look (after a restart) may no longer find what said it.
 */
export interface BracketFacts {
  names: Record<string, ExitName>
  /** the order this one was to take the place of: a change makes a new order, and one that was rejected can be followed by another */
  replaces: Record<string, string>
  /** cancelled from Tasty Desk: by itself or with its group, on any device */
  cancelled: string[]
  /** a change or a cancel of it is on its way (never carried over) */
  changing: string[]
}

const NOTHING: BracketFacts = { names: {}, replaces: {}, cancelled: [], changing: [] }

export function bracketFacts(i: OrderIntent, known: { orders: readonly Order[]; intents: Iterable<OrderIntent> }, before: BracketFacts = NOTHING): BracketFacts {
  const names = { ...before.names }
  const replaces = { ...before.replaces }
  const cancelled = new Set(before.cancelled)
  const changing = new Set<string>()
  const rows = (i.broker?.orders ?? []).map((o) => o.id)
  const mine = new Set([...rows, ...Object.keys(replaces)])
  for (const o of known.orders) {
    const group = !!o.complexOrderId && o.complexOrderId === i.broker?.complexOrderId
    if (o.accountNumber !== i.accountNumber || !(group || mine.has(o.id) || mine.has(o.replacesOrderId ?? ''))) continue
    mine.add(o.id)
    if (o.replacesOrderId) replaces[o.id] = o.replacesOrderId
    const role = orderRole(o)
    if (role === 'take profit' || role === 'stop loss') names[o.id] = role
  }
  for (const x of [...known.intents].sort((a, b) => a.createdAt - b.createdAt)) {
    if (x.accountNumber !== i.accountNumber || x.env !== i.env) continue
    const group = !!x.targetComplexOrderId && x.targetComplexOrderId === i.broker?.complexOrderId
    if (!group && !(x.targetOrderId && mine.has(x.targetOrderId))) continue
    // a cancel of the group is one of what was still open in it, which it lists
    const targets = group ? (x.broker?.orders ?? []).map((o) => o.id) : [x.targetOrderId!]
    if (x.outcome === 'pending') for (const id of targets) changing.add(id)
    else if (x.operation === 'replace' && x.outcome === 'accepted' && x.broker?.orderId) {
      replaces[x.broker.orderId] = x.targetOrderId!
      mine.add(x.broker.orderId)
    } else if (x.operation === 'cancel' && x.outcome === 'unknown') for (const id of targets) changing.add(id)
    else if (x.operation === 'cancel' && (x.outcome === 'accepted' || x.outcome === 'settled')) for (const id of targets) cancelled.add(id)
  }
  return { names, replaces, cancelled: [...cancelled], changing: [...changing] }
}

/** An exit that ended without closing the position, without the other exit doing so, and without anyone here cancelling it. */
export interface LostExit {
  orderId: string
  complexOrderId?: string
  at: number
  /** "Stop loss #1002 Rejected: Exchange closed. The position has no stop loss from this bracket now." */
  text: string
  /** where there is little room: "Stop loss #1002 Rejected" */
  brief: string
}

/**
 * The exits a bracket lost, and whether it can lose none any more (`done`).
 * An entry that ended without a fill made no position: its own result says so.
 * That is not the last word (`filled`): its fill, or the order that took its
 * place, can still be reported.
 * A rejected or expired exit stays lost also once the other one filled.
 */
export function bracketExits(i: OrderIntent, facts: BracketFacts = NOTHING): { lost: LostExit[]; done: boolean; filled: boolean } {
  const rows = new Map((i.broker?.orders ?? []).map((o) => [o.id, o]))
  /** an order and all that took its place, as one */
  const follow = (first: string) => {
    const ids = [first]
    for (const id of ids) for (const [to, from] of Object.entries(facts.replaces)) if (from === id && !ids.includes(to)) ids.push(to)
    const seen = ids.flatMap((id) => rows.get(id) ?? [])
    const last = seen.at(-1)
    const filled = seen.some((o) => orderStatus(o) === 'Filled')
    // one that took its place and is not listed yet is taken to work
    return { ids, last, filled, open: !filled && (!rows.has(ids.at(-1)!) || seen.some((o) => !isDone(o))), executed: seen.some((o) => executedOf(o) > QTY_EPS) }
  }
  const entry = follow(i.broker?.orderId ?? '')
  if (i.operation !== 'bracket' || !entry.last || (!entry.open && !entry.executed)) return { lost: [], done: true, filled: false }

  const replacements = new Set(Object.entries(facts.replaces).flatMap(([to, from]) => (rows.has(from) ? [to] : [])))
  const exits = [...rows.keys()].filter((id) => !entry.ids.includes(id) && !replacements.has(id)).map(follow)
  const asked = ((i.request?.orders ?? []) as Record<string, unknown>[]).map((o): ExitName => (o['order-type'] === 'Limit' ? 'take profit' : 'stop loss'))
  const nameOf = (e: (typeof exits)[number]): ExitName | undefined => {
    const own = e.ids.map((id) => facts.names[id]).find(Boolean)
    if (own || asked.length === 1) return own ?? asked[0]
    // the other one is known: this is what is left
    const others = exits.filter((x) => x !== e).flatMap((x) => x.ids.map((id) => facts.names[id]).find(Boolean) ?? [])
    const left = exits.length === asked.length ? asked.filter((n) => !others.includes(n)) : []
    return left.length === 1 ? left[0] : undefined
  }
  const words = (o: IntentBrokerOrder, e: (typeof exits)[number]): LostExit => {
    const name = nameOf(e)
    const brief = `${name ? name[0].toUpperCase() + name.slice(1) : 'Exit'} #${o.id} ${orderStatusText(o)}`
    const why = o.rejectReason ? `: ${plainWords(o.rejectReason).replace(/\.$/, '')}` : ''
    const other = exits.find((x) => x !== e && x.filled)
    const now = other
      ? `The ${nameOf(other) ?? 'other exit'} filled.`
      : `The position ${entry.executed ? 'has' : 'will have'} no ${name ?? 'such exit'} from this bracket${entry.executed ? ' now' : ''}.`
    return { orderId: o.id, complexOrderId: i.broker?.complexOrderId, at: o.updatedAt ?? i.updatedAt, brief, text: `${brief}${why}. ${now}` }
  }

  const lost: LostExit[] = []
  let done = !entry.open && exits.length >= asked.length
  for (const e of exits) {
    if (e.filled) continue
    const o = e.last!
    const status = orderStatus(o)
    const refused = status === 'Rejected' || status === 'Expired'
    if (e.open || (!refused && facts.changing.includes(o.id))) done = false
    else if (refused || !(facts.cancelled.includes(o.id) || exits.some((x) => x !== e && x.filled))) lost.push(words(o, e))
  }
  return { lost, done, filled: entry.executed }
}
