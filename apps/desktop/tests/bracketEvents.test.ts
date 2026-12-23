import { bracketExits } from '@tasty-desk/core/brackets'
import { describe, expect, it } from 'vitest'
import { followed, type SentAction } from '../src/main/uncertain'

// What is said of a filled bracket's exits, whatever happens to them in whatever order, and
// however much of it this Mac saw. The expectation is made of what was done, by two rules:
// 1. An exit that is gone is said, unless nothing ended by itself and it was the newest such order
//    which was cancelled from Tasty Desk, or everything was.
// 2. What was said stays until such an exit works again (none fills or is dismissed here).

type Step = 'cancel take profit' | 'take profit to stop' | 'cancel stop' | 'stop to limit' | 'move stop' | 'reject stop' | 'cancel group'
const STEPS: Step[] = ['cancel take profit', 'take profit to stop', 'cancel stop', 'stop to limit', 'move stop', 'reject stop', 'cancel group']
type Exit = 'take profit' | 'stop loss'
const typeOf = { 'take profit': 'Limit', 'stop loss': 'Stop' } as const

interface World {
  exits: { id: string; type: 'Limit' | 'Stop'; status: string; from?: string }[]
  intents: any[]
  /** which exits were cancelled from here, by what they were then */
  cancelledHere: { id: string; exit: Exit }[]
  rejected: boolean
}
const start = (): World => ({ exits: [{ id: '2', type: 'Limit', status: 'Live' }, { id: '3', type: 'Stop', status: 'Live' }], intents: [], cancelledHere: [], rejected: false })

const base = { accountNumber: 'A1', env: 'mock', outcome: 'accepted' }
/** The next state, or undefined where the step is not possible. `elsewhere`: a change was made on another site, which only the account tells of. */
function step(w: World, what: Step, elsewhere = false): World | undefined {
  const next: World = structuredClone(w)
  const works = (type?: string, id?: string) => next.exits.filter((o) => o.status === 'Live' && (!type || o.type === type) && (!id || o.id === id))
  const cancel = (targets: World['exits']) => {
    if (!targets.length) return undefined
    for (const o of targets) {
      o.status = 'Cancelled'
      next.cancelledHere.push({ id: o.id, exit: o.type === 'Limit' ? 'take profit' : 'stop loss' })
    }
    next.intents.push({ ...base, operation: 'cancel', broker: { orders: targets.map((o) => ({ id: o.id, role: 'target' })) } })
    return next
  }
  if (what === 'cancel take profit') return cancel(works('Limit', '2'))
  if (what === 'cancel group') return cancel(works())
  const [order] = what === 'take profit to stop' ? works('Limit', '2') : works('Stop')
  if (!order) return undefined
  if (what === 'cancel stop') return cancel([order])
  if (what === 'reject stop') {
    order.status = 'Rejected'
    next.rejected = true
    return next
  }
  order.status = 'Cancelled'
  const id = String(next.exits.length + 2)
  next.exits.push({ id, type: what === 'stop to limit' ? 'Limit' : 'Stop', status: 'Live', from: order.id })
  if (!elsewhere) next.intents.push({ ...base, operation: 'replace', targetOrderId: order.id, broker: { orderId: id, orders: [] } })
  return next
}

const leg = (action: string) => ({ symbol: 'MSFT', action, quantity: 1 })
const ENTRY = { id: '1', status: 'Filled', quantity: 1, filledQuantity: 1 }
/** The Mac looks, and is then quit: only what it stored stays. `dropped`: the account lists only what works by now. */
function look(a: SentAction, w: World, dropped: boolean): SentAction {
  const request = { 'trigger-order': { legs: [leg('Buy to Open')] }, orders: ['Limit', 'Stop'].map((type) => ({ 'order-type': type, legs: [leg('Sell to Close')] })) }
  const i = { ...base, id: 'b', operation: 'bracket', updatedAt: 1, request, broker: { orderId: '1', complexOrderId: '50', orders: [ENTRY, ...w.exits.map((o) => ({ id: o.id, status: o.status, quantity: 1 }))] } } as any
  const orders = w.exits.filter((o) => !dropped || o.status === 'Live').map((o) => ({ id: o.id, accountNumber: 'A1', status: o.status, orderType: o.type, complexOrderId: '50', replacesOrderId: o.from, legs: [leg('Sell to Close')] })) as any[]
  const known = { orders, intents: w.intents }
  const x = bracketExits(i, known, bracketExits(i, known, a.exits, 0).facts, 1e6)
  return JSON.parse(JSON.stringify(followed(a, x, false, 1e6)))
}

const works = (w: World, exit: Exit) => w.exits.some((o) => o.status === 'Live' && o.type === typeOf[exit])
/** Rule 1. `known`: the orders the account listed at some look, so that it is known which exit they were. */
function gone(w: World, exit: Exit, known: Set<string>): boolean {
  if (works(w, exit)) return false
  if (w.rejected) return true
  const everything = w.cancelledHere.length > 0 && !w.exits.some((o) => o.status === 'Live')
  // one that was never listed may have been one too
  const newest = w.exits.findLast((o) => !known.has(o.id) || o.type === typeOf[exit])!.id
  return !everything && !(known.has(newest) && w.cancelledHere.some((c) => c.id === newest))
}

const possible = (length: number, w = start()): Step[][] => (length ? STEPS.flatMap((s) => { const next = step(w, s); return next ? possible(length - 1, next).map((rest) => [s, ...rest]) : [] }) : [[]])

/** Goes through `steps`; `seen`: after which of them the Mac was open. It is before the first and after the last. `elsewhere`: the last one, if a change, was made there. */
function run(steps: Step[], seen: (n: number) => boolean, dropped: boolean, elsewhere = false) {
  const sent = { id: 'b', sentAt: 1, accountNumber: 'A1', operation: 'bracket', env: 'mock', deviceId: 'me', summary: [''] } as SentAction
  let w = start()
  let a = look(sent, w, dropped)
  const known = new Set(['2', '3'])
  let expected: Exit[] = []
  const said: { expected: Exit[]; got: string[] }[] = []
  steps.forEach((s, n) => {
    w = step(w, s, elsewhere && n === steps.length - 1)!
    if (!seen(n) && n < steps.length - 1) return
    for (const o of w.exits) if (!dropped || o.status === 'Live') known.add(o.id)
    // rule 2
    expected = (['stop loss', 'take profit'] as const).filter((exit) => !works(w, exit) && (expected.includes(exit) || gone(w, exit, known)))
    a = look(a, w, dropped)
    said.push({ expected, got: a.lost!.map((l) => l.exit).sort() })
  })
  return said
}

describe('what is said of the exits, by the order of events', () => {
  // Every two steps there are, written out: what is said in the end. The second one: with the Mac closed after the first.
  const S = 'stop loss'
  const T = 'take profit'
  const PAIRS: [Step, Step, string[], string[]?][] = [
    ['cancel take profit', 'cancel stop', []],
    ['cancel take profit', 'stop to limit', [S]],
    ['cancel take profit', 'move stop', []],
    ['cancel take profit', 'reject stop', [S, T]],
    ['cancel take profit', 'cancel group', []],
    ['take profit to stop', 'cancel stop', [T]],
    ['take profit to stop', 'stop to limit', []],
    ['take profit to stop', 'move stop', [T]],
    ['take profit to stop', 'reject stop', [T]],
    ['take profit to stop', 'cancel group', [T], []],
    ['cancel stop', 'cancel take profit', []],
    ['cancel stop', 'take profit to stop', [T]],
    ['cancel stop', 'cancel group', []],
    ['stop to limit', 'cancel take profit', [S]],
    ['stop to limit', 'take profit to stop', []],
    ['stop to limit', 'cancel group', [S], []],
    ['move stop', 'cancel take profit', []],
    ['move stop', 'take profit to stop', [T]],
    ['move stop', 'cancel stop', []],
    ['move stop', 'stop to limit', [S]],
    ['move stop', 'move stop', []],
    ['move stop', 'reject stop', [S]],
    ['move stop', 'cancel group', []],
    ['reject stop', 'cancel take profit', [S, T]],
    ['reject stop', 'take profit to stop', [T]],
    ['reject stop', 'cancel group', [S, T]]
  ]
  it('the list has every two steps that are possible', () => {
    expect(PAIRS.map(([one, two]) => `${one}, ${two}`).sort()).toEqual(possible(2).map((s) => s.join(', ')).sort())
  })
  for (const [one, two, open, closed = open] of PAIRS)
    it(`${one}, ${two}`, () => {
      expect(run([one, two], () => true, false).at(-1)!.got).toEqual(open)
      expect(run([one, two], () => false, false).at(-1)!.got).toEqual(closed)
    })

  it('a stop that was cancelled says nothing of a newer one, changed to a limit elsewhere', () => {
    for (const open of [true, false]) for (const dropped of [true, false]) expect(run(['cancel stop', 'take profit to stop', 'stop to limit'], () => open, dropped, true).at(-1)!.got).toEqual([S])
  })

  for (const steps of [...possible(2), ...possible(3)])
    it(`${steps.join(', ')}: by the rules, whenever the Mac was open`, () => {
      for (const elsewhere of [false, true])
        for (const dropped of [false, true])
          for (let mask = 0; mask < 1 << (steps.length - 1); mask++)
            for (const { expected, got } of run(steps, (n) => !!(mask & (1 << n)), dropped, elsewhere)) expect({ elsewhere, dropped, mask, said: got }).toEqual({ elsewhere, dropped, mask, said: expected })
    })
})
