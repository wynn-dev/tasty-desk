// What became of a bracket's exits. An entry that filled is only protected by
// the exits that still work, so an exit that is gone is a result of its own,
// beside the entry's. The same rule and words in every app.
import { QTY_EPS, executedOf, isDone, orderStatus, orderStatusText } from './orderStatus'
import { isEntry, orderRole } from './orders'
import { plainWords } from './orderWords'
import type { IntentBrokerOrder, Order, OrderIntent } from './types'

export type ExitName = 'take profit' | 'stop loss'

/**
 * What the bracket's own record does not say of its orders, gathered from the
 * account's orders and from the other actions. The first three only grow, and
 * are kept: a later look (after a restart) may no longer find what said it.
 */
export interface BracketFacts {
  names: Record<string, 'entry' | ExitName>
  /** the order this one was to take the place of: a change makes a new order, and one that was rejected can be followed by another */
  replaces: Record<string, string>
  /** cancelled from Tasty Desk, on any device: exactly these orders, not what came to their group later */
  cancelled: string[]
  /** more is about to be heard of it: a change or a cancel is on its way, or the account does not list it yet */
  changing: string[]
  /** orders of it that its own record does not list (yet) */
  more: IntentBrokerOrder[]
}

const NOTHING: BracketFacts = { names: {}, replaces: {}, cancelled: [], changing: [], more: [] }

export function bracketFacts(i: OrderIntent, known: { orders: readonly Order[]; intents: Iterable<OrderIntent> }, before: BracketFacts = NOTHING): BracketFacts {
  const names = { ...before.names }
  const replaces = { ...before.replaces }
  const cancelled = new Set(before.cancelled)
  const changing = new Set<string>()
  const rows = i.broker?.orders ?? []
  const more = new Map<string, IntentBrokerOrder>()
  const mine = new Set([...rows.map((o) => o.id), ...Object.keys(replaces)])
  const inAccount = new Set<string>()
  for (const o of known.orders) {
    const group = !!o.complexOrderId && o.complexOrderId === i.broker?.complexOrderId
    if (o.accountNumber !== i.accountNumber || !(group || mine.has(o.id) || mine.has(o.replacesOrderId ?? ''))) continue
    mine.add(o.id)
    inAccount.add(o.id)
    more.set(o.id, { id: o.id, status: orderStatus(o), quantity: o.legs.reduce((sum, l) => sum + l.quantity, 0), filledQuantity: executedOf(o), rejectReason: o.rejectReason, updatedAt: o.updatedAt })
    if (o.replacesOrderId) replaces[o.id] = o.replacesOrderId
    const role = isEntry(o) ? 'entry' : orderRole(o)
    if (role === 'entry' || role === 'take profit' || role === 'stop loss') names[o.id] = role
  }
  for (const x of [...known.intents].sort((a, b) => a.createdAt - b.createdAt)) {
    if (x.accountNumber !== i.accountNumber || x.env !== i.env) continue
    if (x.operation === 'replace' && mine.has(x.targetOrderId ?? '')) {
      const to = x.broker?.orderId
      if (x.outcome === 'pending') changing.add(x.targetOrderId!)
      else if (x.outcome === 'accepted' && to) {
        replaces[to] = x.targetOrderId!
        mine.add(to)
        const o = x.broker!.orders.find((y) => y.id === to)
        if (o && !more.has(to)) more.set(to, o)
      }
    } else if (x.operation === 'cancel')
      for (const o of x.broker?.orders ?? []) {
        if (o.role !== 'target' || !mine.has(o.id)) continue
        if (x.outcome === 'pending' || x.outcome === 'unknown') changing.add(o.id)
        else if (x.outcome === 'accepted' || x.outcome === 'settled') cancelled.add(o.id)
      }
  }
  for (const o of rows) {
    more.delete(o.id)
    if (!isDone(o) && !inAccount.has(o.id) && !names[o.id] && !replaces[o.id] && o.id !== i.broker?.orderId) changing.add(o.id)
  }
  return { names, replaces, cancelled: [...cancelled], changing: [...changing], more: [...more.values()] }
}

/** An exit the bracket asked for that is gone, though nothing certain says that the position does not need it. */
export interface LostExit {
  exit: ExitName
  complexOrderId?: string
  at: number
  /** "Stop loss #1002 Rejected: Exchange closed. The position has no stop loss from this bracket now." */
  text: string
  /** where there is little room: "Stop loss #1002 Rejected" */
  brief: string
}

/**
 * The exits a bracket lost. Each one it asked for is, once the entry may have
 * filled in any part, unless one of these is known for certain:
 * - an order of that kind still works (or is about to be heard of);
 * - an exit filled;
 * - the orders of that kind were cancelled from Tasty Desk, exactly those.
 * What cannot be explained counts towards the loss, and is then said as unsure.
 *
 * `done`: as far as is known none can be lost any more. Without a fill
 * (`filled`) that is not the last word: one can still be reported.
 */
export function bracketExits(i: OrderIntent, facts: BracketFacts = NOTHING): { lost: LostExit[]; done: boolean; filled: boolean } {
  const rows = [...(i.broker?.orders ?? []), ...facts.more]
  if (i.operation !== 'bracket' || !rows.length) return { lost: [], done: i.operation !== 'bracket', filled: false }
  /** an order that took the place of another is of its kind */
  const kindOf = (id: string): 'entry' | ExitName | undefined => {
    const chain = [id]
    for (let from = facts.replaces[id]; from && !chain.includes(from); from = facts.replaces[from]) chain.push(from)
    return chain.includes(i.broker?.orderId ?? '') ? 'entry' : chain.reverse().map((x) => facts.names[x]).find(Boolean)
  }
  const of = (kind: 'entry' | ExitName | undefined) => rows.filter((o) => kindOf(o.id) === kind)
  const works = (o: IntentBrokerOrder) => !isDone(o)
  const whole = (o: IntentBrokerOrder) => orderStatus(o) === 'Filled'
  const executed = (o: IntentBrokerOrder) => executedOf(o) > QTY_EPS
  const entries = of('entry')
  const unplaced = of(undefined)

  const filled = entries.some(executed)
  const mayHaveFilled = filled || unplaced.some(executed)
  const entryWorks = !entries.length || entries.some(works)
  // Only one entry order can fill completely: a second one that did is an exit.
  const exitFilled = [...of('take profit'), ...of('stop loss')].some(whole) || [...entries, ...unplaced].filter(whole).length > 1
  // Its exits end with an entry that is being cancelled: a loss only if it filled.
  const ending = !mayHaveFilled && entries.some((o) => works(o) && (o.status === 'Cancel Requested' || facts.changing.includes(o.id) || facts.cancelled.includes(o.id)))
  const waits = ending || unplaced.some((o) => works(o) && facts.changing.includes(o.id))
  const replaced = new Set(Object.values(facts.replaces))

  const lost: LostExit[] = []
  let done = !entryWorks && !waits
  for (const exit of new Set(((i.request?.orders ?? []) as Record<string, unknown>[]).map((o): ExitName => (o['order-type'] === 'Limit' ? 'take profit' : 'stop loss')))) {
    const own = of(exit)
    if (exitFilled || waits || !(mayHaveFilled || entryWorks)) continue
    if (own.some(works)) {
      done = false
      continue
    }
    /** which may have been the last of this kind */
    const last = [...own, ...unplaced].filter((o) => !whole(o) && !replaced.has(o.id))
    if (last.length && last.every((o) => facts.changing.includes(o.id) || facts.cancelled.includes(o.id))) {
      if (last.some((o) => facts.changing.includes(o.id))) done = false
      continue
    }
    const sure = last.filter((o) => own.includes(o)).at(-1)
    const o = sure ?? (last.length === 1 ? last[0] : undefined)
    const name = `${exit[0].toUpperCase()}${exit.slice(1)}${o ? ` #${o.id}` : ''}`
    const said = { exit, complexOrderId: i.broker?.complexOrderId, at: o?.updatedAt ?? i.updatedAt }
    if (sure && (filled || !mayHaveFilled)) {
      const brief = `${name} ${orderStatusText(sure)}`
      const why = sure.rejectReason ? `: ${plainWords(sure.rejectReason).replace(/\.$/, '')}` : ''
      lost.push({ ...said, brief, text: `${brief}${why}. The position ${filled ? 'has' : 'will have'} no ${exit} from this bracket${filled ? ' now' : ''}.` })
    } else if (mayHaveFilled) lost.push({ ...said, brief: `${name} no longer working`, text: `${name} is no longer working. Check that this position is protected.` })
  }
  return { lost, done, filled: mayHaveFilled }
}
