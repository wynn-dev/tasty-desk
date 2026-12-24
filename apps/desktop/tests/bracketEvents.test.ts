import { bracketExits } from '@tasty-desk/core/brackets'
import { describe, expect, it } from 'vitest'
import { followed, type SentAction } from '../src/main/uncertain'

// What is said of a filled bracket's exits, whatever happens to them in whatever order, and
// however much of it this Mac saw. The expectation is made of what was done, by two rules:
// 1. An exit that is gone is said, unless every order known to have been it is accounted for: it
//    was cancelled from Tasty Desk, or an order that is this exit itself took its place. An order
//    of which it is not known what it was is not accounted for. Nor is anything said when nothing
//    works any more and all of it was cancelled from Tasty Desk.
// 2. What was said stays until such an exit works again (none fills or is dismissed here).

type Exit = 'take profit' | 'stop loss'
const S: Exit = 'stop loss'
const T: Exit = 'take profit'
const TYPE = { [T]: 'Limit', [S]: 'Stop' }

/** `made here`: from Tasty Desk, on any device. A change made elsewhere only the account tells of. */
interface Was {
  id: string
  exit: Exit
  end?: 'cancelled here' | 'cancelled elsewhere' | 'rejected' | 'changed'
  from?: string
  madeHere?: boolean
}
interface World {
  orders: Was[]
  intents: any[]
}

/** The take profit is 2, the stop 3; each change makes the next one, from 4. */
const both = (): World => ({ orders: [{ id: '2', exit: T }, { id: '3', exit: S }], intents: [] })
/** 2 was made a stop, 4, and 3 still works */
const twoStops = () => step(both(), '2 to stop')
const STARTS = { 'a take profit and a stop': both, 'two stops': twoStops }

const ACTS = ['cancel', 'cancel elsewhere', 'to stop', 'to stop elsewhere', 'to limit', 'to limit elsewhere', 'change rejected', 'reject'] as const
const base = { accountNumber: 'A1', env: 'mock', outcome: 'accepted' }

/** What can be done next: each of these to each order that works, or a cancel of both at once. */
const nexts = (w: World): string[] => {
  const live = w.orders.filter((o) => !o.end)
  return [...live.flatMap((o) => ACTS.map((act) => `${o.id} ${act}`)), ...(live.length > 1 ? ['cancel both'] : [])]
}
function step(w: World, what: string): World {
  const next: World = structuredClone(w)
  const cancel = (targets: Was[]) => {
    for (const o of targets) o.end = 'cancelled here'
    next.intents.push({ ...base, operation: 'cancel', broker: { orders: targets.map((o) => ({ id: o.id, role: 'target' })) } })
    return next
  }
  if (what === 'cancel both') return cancel(next.orders.filter((o) => !o.end))
  const [, of, act] = /^(\d+) (.*)$/.exec(what)!
  const order = next.orders.find((o) => o.id === of && !o.end)!
  if (act === 'cancel') return cancel([order])
  if (act === 'cancel elsewhere' || act === 'reject') {
    order.end = act === 'reject' ? 'rejected' : 'cancelled elsewhere'
    return next
  }
  const id = String(next.orders.length + 2)
  // a change that is rejected leaves the order as it was
  if (act === 'change rejected') {
    next.orders.push({ id, exit: order.exit, end: 'rejected', from: of })
    return next
  }
  const madeHere = !act.endsWith('elsewhere')
  order.end = 'changed'
  next.orders.push({ id, exit: act.startsWith('to stop') ? S : T, from: of, madeHere })
  if (madeHere) next.intents.push({ ...base, operation: 'replace', targetOrderId: of, broker: { orderId: id, orders: [] } })
  return next
}

const leg = (action: string) => ({ symbol: 'MSFT', action, quantity: 1 })
const ENTRY = { id: '1', status: 'Filled', quantity: 1, filledQuantity: 1 }
/** The Mac looks, and is then quit: only what it stored stays. `dropped`: the account lists only what works by now. */
function look(a: SentAction, w: World, dropped: boolean): SentAction {
  const status = (o: Was) => (!o.end ? 'Live' : o.end === 'rejected' ? 'Rejected' : 'Cancelled')
  const request = { 'trigger-order': { legs: [leg('Buy to Open')] }, orders: ['Limit', 'Stop'].map((type) => ({ 'order-type': type, legs: [leg('Sell to Close')] })) }
  const i = { ...base, id: 'b', operation: 'bracket', updatedAt: 1, request, broker: { orderId: '1', complexOrderId: '50', orders: [ENTRY, ...w.orders.map((o) => ({ id: o.id, status: status(o), quantity: 1 }))] } } as any
  const orders = w.orders.filter((o) => !dropped || !o.end).map((o) => ({ id: o.id, accountNumber: 'A1', status: status(o), orderType: TYPE[o.exit], complexOrderId: '50', replacesOrderId: o.from, legs: [leg('Sell to Close')] })) as any[]
  const known = { orders, intents: w.intents }
  const x = bracketExits(i, known, bracketExits(i, known, a.exits, 0).facts, 1e6)
  return JSON.parse(JSON.stringify(followed(a, x, false, 1e6)))
}

const works = (w: World, exit: Exit) => w.orders.some((o) => !o.end && o.exit === exit)
/** Rule 1. `listed`: the orders the account listed at some look: only then is it known which exit one was, and what it took the place of. */
function gone(w: World, exit: Exit, listed: Set<string>): boolean {
  if (works(w, exit)) return false
  const tookPlace = (o: Was) => w.orders.filter((x) => x.from === o.id && x.end !== 'rejected' && (x.madeHere || listed.has(x.id)))
  if (w.orders.every((o) => o.end === 'cancelled here' || tookPlace(o).length)) return false
  if (w.orders.some((o) => !listed.has(o.id))) return true
  return !w.orders.filter((o) => o.exit === exit).every((o) => o.end === 'cancelled here' || tookPlace(o).some((x) => x.exit === exit))
}

interface Look {
  after: number
  dropped: boolean
}
/** Goes through `steps`, with the Mac open before them and at `looks`: what should be said at each, and what is. */
function run(start: () => World, steps: string[], looks: Look[]) {
  let w = start()
  let a = { id: 'b', sentAt: 1, accountNumber: 'A1', operation: 'bracket', env: 'mock', deviceId: 'me', summary: [''] } as SentAction
  const listed = new Set<string>()
  let expected: Exit[] = []
  const open = (dropped: boolean) => {
    for (const o of w.orders) if (!dropped || !o.end) listed.add(o.id)
    // rule 2
    expected = [S, T].filter((exit) => !works(w, exit) && (expected.includes(exit) || gone(w, exit, listed)))
    a = look(a, w, dropped)
    return { expected, said: a.lost!.map((l) => l.exit).sort() as Exit[] }
  }
  const all = [open(false)]
  steps.forEach((s, n) => {
    w = step(w, s)
    for (const l of looks) if (l.after === n) all.push(open(l.dropped))
  })
  return all
}
const atEnd = (start: () => World, steps: string[], open: boolean) => run(start, steps, steps.map((_, after) => ({ after, dropped: false })).slice(open ? 0 : -1)).at(-1)!.said

/** every way through of so many steps */
const possible = (w: World, length: number): string[][] => (length ? nexts(w).flatMap((s) => possible(step(w, s), length - 1).map((rest) => [s, ...rest])) : [[]])

describe('what is said of the exits, by the order of events', () => {
  // Written out: what is said in the end. The second one: with the Mac closed after the first step.
  const WRITTEN: [keyof typeof STARTS, string, Exit[], Exit[]?][] = [
    ['a take profit and a stop', '2 cancel, 3 cancel', []],
    ['a take profit and a stop', '2 cancel, 3 to limit', [S]],
    ['a take profit and a stop', '2 cancel, 3 to limit elsewhere', [S]],
    ['a take profit and a stop', '2 cancel, 3 to stop', []],
    ['a take profit and a stop', '2 cancel, 3 reject', [S]],
    ['a take profit and a stop', '2 cancel, 3 cancel elsewhere', [S]],
    ['a take profit and a stop', '2 to stop, 3 cancel', [T]],
    ['a take profit and a stop', '2 to stop, 3 to limit', []],
    ['a take profit and a stop', '2 to stop, 4 to limit', []],
    ['a take profit and a stop', '2 to stop, 3 reject', [T]],
    ['a take profit and a stop', '2 to stop, cancel both', [T], []],
    ['a take profit and a stop', '3 cancel, 2 cancel', []],
    ['a take profit and a stop', '3 cancel, 2 to stop', [T]],
    ['a take profit and a stop', '3 to limit, 2 cancel', [S]],
    ['a take profit and a stop', '3 to limit, cancel both', [S], []],
    ['a take profit and a stop', '3 to stop, 4 cancel', []],
    ['a take profit and a stop', '3 to stop, 4 to limit', [S]],
    ['a take profit and a stop', '3 to stop, 4 reject', [S]],
    ['a take profit and a stop', '3 reject, 2 cancel', [S]],
    ['a take profit and a stop', '3 reject, 2 to stop', [T]],
    // the stop is cancelled, the take profit made one, and that a limit again
    ['a take profit and a stop', '3 cancel, 2 to stop, 4 to limit elsewhere', [S]],
    // one of two stops is cancelled, and then the other one lost, whichever is newer
    ['two stops', '3 cancel, 4 to limit elsewhere', [S]],
    ['two stops', '4 cancel, 3 to limit elsewhere', [S]],
    ['two stops', '4 cancel, 3 to limit', [S]],
    ['two stops', '4 cancel, 3 reject', [S, T]],
    ['two stops', '4 cancel, 3 cancel elsewhere', [S, T]],
    ['two stops', '4 cancel, 3 cancel', [T]],
    ['two stops', '3 to stop, 5 cancel, 4 to limit elsewhere', [S]],
    ['two stops', 'cancel both', [T]]
  ]
  for (const [start, steps, open, closed = open] of WRITTEN)
    it(`${start}: ${steps}`, () => {
      expect(atEnd(STARTS[start], steps.split(', '), true)).toEqual(open)
      expect(atEnd(STARTS[start], steps.split(', '), false)).toEqual(closed)
    })

  const check = (start: keyof typeof STARTS, steps: string[], looks: Look[]) => {
    const all = run(STARTS[start], steps, looks)
    if (all.some((x) => x.said.join() !== x.expected.join())) expect({ start, steps, looks, all: all.map((x) => x.said) }).toEqual({ start, steps, looks, all: all.map((x) => x.expected) })
  }
  for (const start of Object.keys(STARTS) as (keyof typeof STARTS)[])
    it(`${start}: every one, two and three steps, by the rules, whenever the Mac was open`, () => {
      for (const steps of [1, 2, 3].flatMap((n) => possible(STARTS[start](), n)))
        for (const dropped of [false, true])
          for (let mask = 0; mask < 1 << (steps.length - 1); mask++) check(start, steps, steps.flatMap((_, after) => (after === steps.length - 1 || mask & (1 << after) ? [{ after, dropped }] : [])))
      // seconds of work: a slow CI machine needs more than the usual 5
    }, 20_000)

  it('thousands of longer ones, picked at random but always the same', () => {
    let seed = 1
    const pick = <X>(xs: readonly X[]): X => xs[Math.floor((seed = (seed * 48271) % 2147483647) / 2147483647 * xs.length)]
    for (let n = 0; n < 5000; n++) {
      const start = pick(Object.keys(STARTS) as (keyof typeof STARTS)[])
      const steps: string[] = []
      for (let w = STARTS[start](), left = pick([4, 5, 6]); left && nexts(w).length; left--) {
        steps.push(pick(nexts(w)))
        w = step(w, steps.at(-1)!)
      }
      check(start, steps, steps.flatMap((_, after) => (after === steps.length - 1 || pick([true, false]) ? [{ after, dropped: pick([true, false]) }] : [])))
    }
  })
})
