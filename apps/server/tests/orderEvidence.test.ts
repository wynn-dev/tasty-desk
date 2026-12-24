import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Brokerage, isTerminal, mapOrder } from '@tasty-desk/core'
import type { CancelResult, IntentDispatch, IntentOutcome, Order } from '@tasty-desk/core/types'
import { outcomeOf, type IntentRow } from '../src/orders/intents'
import { device, fixture, limitBuy, rawOrder, type Fixture } from './fakeBroker'
import { cancelOrder, pairClient, startServer } from './helpers'

// The rules behind what a cancel reports, over their combinations:
// 1. a group cancel is settled only when the group is;
// 2. all broker evidence comes in one way;
// 3. an order is its newest version plus the most ever seen filled;
// 4. one test says which intents are unresolved;
// 5. an unresolved cancel holds back every other cancel of the same orders,
//    and only the owner, on a device, has a reviewed way past it.

let f: Fixture
beforeEach(() => {
  f = fixture()
  f.engine.reconciler.stop() // every check is the test's own
})
afterEach(() => f.close())

const me = device()
const agent = { ...device(), ref: { kind: 'agent' as const, id: 'mc' }, owns: () => true }
const accountNumber = 'A1'
const lost = () => ({ kind: 'unknown' as const, reason: 'timeout' })
const ids = (os: { id: unknown }[]) => os.map((o) => String(o.id)).sort()
const member = (kind: 'trigger-order' | 'order', status = 'Live', over: Record<string, unknown> = {}) => f.broker.hold('A1', { 'complex-order-id': 88, 'complex-order-tag': `OTOCO::${kind}`, status, ...over })
const change = (raw: any, over: Record<string, unknown>) => Object.assign(raw, { 'updated-at': raw['updated-at'] + 5, ...over })
const heard = (...raws: any[]) => f.engine.onOrders('A1', raws.map(mapOrder))
const cancel = (target: { orderId?: string; complexOrderId?: string }, who = me, key = crypto.randomUUID()) => f.engine.cancel(who, { accountNumber, clientRequestId: key, ...target })
const cancelGroup = (who = me) => cancel({ complexOrderId: '88' }, who)
const again = (intentId: string, orderId?: string, who = me) => f.engine.prepareCancelAgain(who, { accountNumber, intentId, orderId, clientRequestId: crypto.randomUUID() })
const submit = (i: { id: string }, who = me) => f.engine.submit(who, { accountNumber, intentId: i.id })
const view = (id: string) => f.engine.view(id)!
const targets = (id: string) => view(id).broker!.orders.filter((o) => o.role === 'target')
const deletes = () => f.broker.transmits.filter((t) => t.kind === 'cancel' || t.kind === 'cancelComplex')
/** Another order takes the place of `raw`, in its group, and works. */
const replace = (raw: any, over: Record<string, unknown> = {}) => {
  change(raw, { status: 'Cancelled' })
  return f.broker.hold('A1', { 'complex-order-id': raw['complex-order-id'], 'complex-order-tag': raw['complex-order-tag'], 'replaces-order-id': raw.id, ...over })
}

describe('1. a group cancel is settled only when the group is', () => {
  /** What else there is in the group once both reviewed exits are Cancelled. */
  const OTHER = {
    none: 'cancelled',
    Received: undefined,
    Contingent: undefined,
    Live: undefined,
    'Cancel Requested': undefined,
    Filled: 'mixed',
    Cancelled: 'cancelled',
    Rejected: 'cancelled'
  } as const
  for (const [status, result] of Object.entries(OTHER))
    for (const answer of ['no answer', 'acknowledged'] as const)
      for (const seen of ['first', 'last', 'together'] as const)
        it(`${answer}; another order ${status}, seen ${seen}: ${result ?? 'still unknown'}`, async () => {
          const exits = [member('order'), member('order')]
          f.broker.script = () => (answer === 'no answer' ? lost() : { kind: 'acknowledged', complexOrderId: '88', orders: [] })
          const c = await cancelGroup()
          for (const e of exits) change(e, { status: 'Cancelled' })
          const other = status === 'none' ? [] : [member('order', status)]
          if (seen === 'together') await f.engine.recheck(c.id)
          else for (const batch of seen === 'first' ? [other, exits] : [exits, other]) heard(...batch)
          const v = view(c.id)
          expect(v.broker!.cancelResult).toBe(result!)
          expect(v.outcome).toBe(!result ? 'unknown' : result === 'mixed' ? 'settled' : 'accepted')
          expect(targets(c.id).map((o) => o.id).sort()).toEqual(ids(exits))
          if (!result) expect(v.error).toContain(`#${other[0].id}`)
          if (result === 'mixed') expect(v.error).toContain(`#${other[0].id}`)
          // and it settles once that order is done
          if (!result) {
            change(other[0], { status: 'Cancelled' })
            heard(other[0])
            expect(view(c.id)).toMatchObject({ outcome: 'accepted', broker: { cancelResult: 'cancelled' } })
            expect(view(c.id).error).toBeUndefined()
          }
        })

  it('both old exits Cancelled and the replacement Live in the answer to the DELETE itself', async () => {
    const exits = [member('order'), member('order')]
    f.broker.script = () => {
      change(exits[1], { status: 'Cancelled' })
      const next = replace(exits[0])
      return { kind: 'acknowledged', complexOrderId: '88', orders: [...exits, next].map(mapOrder) }
    }
    expect(await cancelGroup()).toMatchObject({ outcome: 'unknown', dispatch: 'acknowledged' })
  })

  it('an order that replaced a target counts even when it left the group, as on the simulator', async () => {
    const exit = member('order')
    f.broker.script = lost
    const c = await cancelGroup()
    const next = replace(exit, { 'complex-order-id': undefined })
    const v = await f.engine.recheck(c.id)
    expect(v).toMatchObject({ outcome: 'unknown' })
    expect(v.error).toContain(`#${next.id}`)
    // the group's DELETE cannot reach it, so it is not held back
    expect(v.cancelAgain).toBeUndefined()
    f.broker.script = null
    expect((await cancel({ orderId: String(next.id) })).outcome).toBe('accepted')
  })

  const CHANGES: Record<string, (entry: any, exits: any[]) => unknown> = {
    'an exit replaced': (_e, [x]) => replace(x),
    'the entry replaced, outside the group': (e) => replace(e, { 'complex-order-id': undefined }),
    'the entry filled': (e) => change(e, { status: 'Filled' }),
    'an exit gone': (_e, [x]) => change(x, { status: 'Cancelled' }),
    'an exit added': () => member('order'),
    'a waiting exit started to work': (_e, [x]) => change(x, { status: 'Live' })
  }
  for (const [what, happen] of Object.entries(CHANGES))
    for (const who of [me, agent])
      it(`nothing is sent before a new review once the group changed: ${what} (${who.ref.kind})`, async () => {
        const [entry, ...exits] = [member('trigger-order'), member('order', 'Contingent'), member('order', 'Contingent')]
        const reviewed = await f.engine.prepareCancel(who, { accountNumber, complexOrderId: '88' })
        happen(entry, exits)
        const out = await submit(reviewed, who)
        expect(out.outcome).toBe('refused')
        expect(out.error).toMatch(/changed since the review.*review it again/i)
        expect(deletes()).toHaveLength(0)
        // a new review lists what there is now
        expect((await cancelGroup(who)).outcome).not.toBe('refused')
        expect(deletes()).toHaveLength(1)
      })

  it('an unchanged group, its orders on their way to the exchange, is sent', async () => {
    const orders = [member('order', 'Received'), member('order', 'Contingent')]
    const reviewed = await f.engine.prepareCancel(me, { accountNumber, complexOrderId: '88' })
    change(orders[0], { status: 'Live' })
    expect((await submit(reviewed)).outcome).not.toBe('refused')
    expect(deletes()).toHaveLength(1)
  })
})

describe('2. one way in for broker evidence', () => {
  /** What the server's own history read (`account.todayOrders`, the agents' get_orders) goes through. */
  const today = async (...raws: any[]) => {
    const b = new Brokerage({ env: 'mock', transport: { request: async () => ({ data: { items: raws } }), accessToken: async () => '', close() {} }, streamerUrl: '', onStatus() {}, onAccount() {}, onOrders: (a: string, os: Order[]) => f.engine.onOrders(a, os) } as any)
    Object.assign(b, { ready: true, store: () => f.broker.store('A1') })
    return b.todayOrders('A1')
  }

  it('a history read that shows the order filled takes back the offer of another cancel', async () => {
    const o = f.broker.hold('A1')
    f.broker.script = lost
    const c = await cancel({ orderId: String(o.id) })
    expect((await f.engine.recheck(c.id)).cancelAgain).toBeDefined()
    const review = await again(c.id)
    await today({ ...o, status: 'Filled', 'updated-at': Date.now() + 1000 })
    expect(view(c.id)).toMatchObject({ outcome: 'settled', broker: { cancelResult: 'filled' } })
    expect(view(c.id).cancelAgain).toBeUndefined()
    expect((await submit(review)).outcome).toBe('refused')
    expect(deletes()).toHaveLength(1)
  })

  for (const how of ['together', 'one by one'])
    it(`two filled orders with one identifier in the history of a finished order raise the alarm, ${how}`, async () => {
      const i = await submit(await f.engine.preview(me, { accountNumber, order: limitBuy() }))
      const a = { ...f.broker.held.get('A1')![0], status: 'Filled', 'updated-at': Date.now() + 5 }
      heard(a)
      const b = rawOrder({ 'external-identifier': i.externalIdentifier, status: 'Filled' })
      if (how === 'together') await today(a, b)
      else for (const o of [a, b]) await today(o)
      expect(view(i.id).alarm).toMatch(/2 orders carry/)
      expect(f.alarms.filter((x) => /2 orders carry/.test(x.message))).toHaveLength(1)
    })

  it('orders nested in a complex order belong to it, also when they do not name it', async () => {
    const seen: any[] = []
    const x = rawOrder()
    const b = new Brokerage({ env: 'mock', transport: { request: async () => ({ data: { id: 88, 'trigger-order': rawOrder(), orders: [x] } }), accessToken: async () => '', close() {} }, streamerUrl: '', onStatus() {}, onAccount() {}, onOrders: (_a: string, os: Order[]) => seen.push(...os) } as any)
    Object.assign(b, { ready: true, store: () => f.broker.store('A1') })
    await b.getComplexOrder('A1', '88')
    expect(seen.map((o) => o.complexOrderId)).toEqual(['88', '88'])
  })
})

describe('3. a change is checked against the newest version plus the most ever seen filled', () => {
  for (const [plain, close] of [[1, 3], [3, 1]])
    it(`the most filled across Buy (${plain}) and Buy to Close (${close}) counts once, separately from other legs and orders`, () => {
      const { intents, reconciler } = f.engine
      const save = (orderId: string, leg: string, filled: number) => intents.raiseFill({ env: 'mock', account: accountNumber, orderId, leg, filled })
      save('1', 'Buy /ESZ6', plain)
      save('1', 'Buy to Close /ESZ6', close)
      save('1', 'Sell /ESZ6', 2)
      save('1', 'Buy /ESH7', 4)
      save('2', 'Buy /ESZ6', 1)
      expect(reconciler.known(accountNumber, { id: '1', status: 'Live' }).filledQuantity).toBe(9)
      expect(reconciler.executed(accountNumber, '/ESZ6')).toBe(6)
    })

  const changes = { orderType: 'Limit' as const, timeInForce: 'Day' as const, price: 1.1 }
  const held = () => f.broker.hold('A1', { legs: [{ 'instrument-type': 'Equity', symbol: 'AAPL', quantity: '10', 'remaining-quantity': '10', action: 'Buy to Open', fills: [] }] })
  const partial = (x: any) => heard({ ...x, 'updated-at': x['updated-at'] - 1, legs: [{ ...x.legs[0], 'remaining-quantity': '6' }] })
  const preview = (x: any) => f.engine.preview(me, { accountNumber, operation: 'replace', orderId: String(x.id), changes })

  it('a fill recorded since the review: nothing is sent', async () => {
    const x = held()
    const i = await preview(x)
    partial(x)
    expect(await submit(i)).toMatchObject({ outcome: 'refused', error: expect.stringMatching(/filled \(partly\)/) })
    expect(f.broker.transmits).toHaveLength(0)
  })

  it('a fill recorded before the review: it is not reviewed', async () => {
    const x = held()
    partial(x)
    await expect(preview(x)).rejects.toThrow(/partially filled/)
  })

  it('the record of fills cannot be read: nothing is sent', async () => {
    const x = held()
    const i = await preview(x)
    f.engine.intents.fills = () => {
      throw new Error('disk I/O error')
    }
    expect(await submit(i)).toMatchObject({ outcome: 'refused' })
    await expect(preview(x)).rejects.toThrow()
    expect(f.broker.transmits).toHaveLength(0)
  })

  it('without one it is sent', async () => {
    expect((await submit(await preview(held()))).outcome).toBe('accepted')
  })
})

describe('4. one test says what is unresolved', () => {
  const DISPATCH: (IntentDispatch | undefined)[] = [undefined, 'dispatching', 'acknowledged', 'rejected', 'refused', 'unknown']
  const RESULTS = [undefined, 'requested', 'cancelled', 'filled', 'partial', 'mixed', 'other'] as const
  const OLD = Date.now() - 200 * 86400_000
  const row = (dispatch: IntentDispatch | undefined, result: (typeof RESULTS)[number], operation: 'place' | 'cancel' = 'cancel'): IntentRow => ({
    id: crypto.randomUUID(), env: 'mock', account: 'A1', operation, principal: { kind: 'agent', id: 'mc' }, view: { summary: [], warnings: [] },
    ...(operation === 'cancel' && { targetOrderId: '4000', context: { components: ['4000'], done: [] } }), context: operation === 'cancel' ? { components: ['4000'], done: [] } : {},
    broker: { orderId: '4000', status: 'Live', orders: [{ id: '4000', status: result && result !== 'requested' ? 'Cancelled' : 'Live', role: operation === 'cancel' ? 'target' : 'order' }], cancelResult: result },
    brokerageGen: 1, review: 'reviewed', dispatch, createdAt: OLD, expiresAt: OLD, updatedAt: OLD, checks: 0
  })
  for (const dispatch of DISPATCH)
    for (const result of RESULTS)
      it(`a cancel ${dispatch ?? 'not sent'}, result ${result ?? 'none'}: listed, recovered at startup, kept and holding back others, or none of it`, async () => {
        const store = f.engine.intents
        const r = row(dispatch, result)
        store.insert(r)
        f.store.db.query('UPDATE intents SET dispatched_at = ? WHERE id = ?').run(OLD, r.id)
        for (let n = 0; n < 3; n++) store.insert({ ...row('acknowledged', undefined, 'place'), createdAt: Date.now() })
        const unresolved = ['pending', 'unknown'].includes(outcomeOf(r))
        const has = (rows: IntentRow[]) => rows.some((x) => x.id === r.id)
        expect(has(store.list('mock', { unresolved: true }))).toBe(unresolved)
        expect(has(store.open('mock', { limit: 1 }))).toBe(unresolved)
        const other: IntentRow = { ...row(undefined, undefined), createdAt: Date.now() }
        store.insert(other)
        // one under way holds back others as well
        expect(store.sentCancels(other, Date.now()).some((x) => x.id === r.id)).toBe(unresolved || (dispatch === 'acknowledged' && result === 'requested'))
        store.prune()
        if (unresolved) expect(store.get(r.id)).toBeDefined()
        else if (dispatch !== 'unknown') expect(store.get(r.id)).toBeUndefined()
      })
})

describe('5. an unresolved cancel holds back every cancel of the same orders', () => {
  const group = () => [member('trigger-order'), member('order', 'Contingent')].map((o) => String(o.id))
  /** each names what is cancelled first or second: the group, one of its orders, the other one, an order outside */
  const name = (what: string, [a, b]: string[], other: string) => (what === 'group' ? { complexOrderId: '88' } : { orderId: what === 'a' ? a : what === 'b' ? b : other })
  const overlap = (x: string, y: string) => x === y || (x === 'group' && y !== 'other') || (y === 'group' && x !== 'other')
  for (const first of ['group', 'a', 'other'])
    for (const second of ['group', 'a', 'b', 'other'])
      for (const answer of ['no answer', 'answered without evidence'])
        for (const who of [me, agent])
          it(`${first}, ${answer}, then ${second} (${who.ref.kind}): ${overlap(first, second) ? 'held back' : 'sent'}`, async () => {
            const g = group()
            const other = String(f.broker.hold('A1').id)
            f.broker.script = (op) => (answer === 'no answer' ? lost() : { kind: 'acknowledged', orderId: op.kind === 'cancel' ? op.orderId : undefined, complexOrderId: op.kind === 'cancelComplex' ? '88' : undefined, orders: [] })
            // reviewed before the first is sent: it is held back at the claim too
            const early = await f.engine.prepareCancel(who, { accountNumber, ...name(second, g, other) })
            expect((await cancel(name(first, g, other), who)).outcome).toBe('unknown')
            f.broker.script = null
            const out = [await submit(early, who), await cancel(name(second, g, other), who)]
            if (overlap(first, second)) for (const o of out) expect(o).toMatchObject({ outcome: 'refused', error: expect.stringMatching(/already being cancelled/) })
            expect(deletes()).toHaveLength(overlap(first, second) ? 1 : 2)
          })

  it('an order that came to the group later is held back too: the first cancel may still reach it', async () => {
    const [a, b] = group()
    const raw = (id: string) => f.broker.held.get('A1')!.find((o) => String(o.id) === id)
    f.broker.script = lost
    const c = await cancelGroup()
    const next = replace(raw(a))
    change(raw(b), { status: 'Cancel Requested' })
    f.broker.script = null
    expect((await cancel({ orderId: String(next.id) }, agent)).outcome).toBe('refused')
    expect((await f.engine.recheck(c.id)).cancelAgain).toEqual([{ orderId: String(next.id), orders: [String(next.id)] }])
    const review = await again(c.id, String(next.id))
    expect((await submit(review)).outcome).toBe('accepted')
    expect(deletes().at(-1)).toMatchObject({ kind: 'cancel', orderId: String(next.id) })
  })

  it('only an order of that group can be named', async () => {
    group()
    const other = f.broker.hold('A1')
    f.broker.script = lost
    const c = await cancelGroup()
    await f.engine.recheck(c.id)
    await expect(again(c.id, String(other.id))).rejects.toThrow(/Nothing was sent/)
  })

  it('one order after the other: each unknown cancel is followed on its own, and each order needs a recheck of its own', async () => {
    const [a, b] = group()
    member('order', 'Cancel Requested')
    f.broker.script = lost
    const c = await cancelGroup()
    await f.engine.recheck(c.id)
    const one = await submit(await again(c.id, a))
    expect(one.outcome).toBe('unknown')
    // that recheck is used up for a, not for b
    await expect(again(c.id, a)).rejects.toThrow(`can be cancelled again: order #${b}.`)
    await again(c.id, b)
    await f.engine.recheck(c.id)
    await f.engine.recheck(one.id)
    // a's newest cancel is `one`, b's is still the first
    expect([view(c.id).cancelAgain, view(one.id).cancelAgain]).toEqual([[{ orderId: b, orders: [b] }], [{ orders: [a] }]])
    expect((await submit(await again(c.id, b))).outcome).toBe('unknown')
    expect(deletes()).toHaveLength(3)
    await expect(again(c.id, b)).rejects.toThrow(/Recheck/)
    await expect(again(c.id)).rejects.toThrow(/Recheck/)
  })

  // Entry and exits in every state after a group cancel that never arrived.
  const STATES = ['Live', 'Contingent', 'Filled', 'Cancelled', 'replaced']
  for (const e of STATES)
    for (const x of STATES)
      for (const y of STATES)
        it(`never arrived; entry ${e}, exits ${x} and ${y}: the owner has a way, an agent has none, and what is reported is true`, async () => {
          const prepare = async () => {
            const orders = [member('trigger-order'), member('order', 'Contingent'), member('order', 'Contingent')]
            f.broker.script = lost
            const c = await cancelGroup()
            expect(c.outcome).toBe('unknown')
            f.broker.script = null
            ;[e, x, y].forEach((state, n) => (state === 'replaced' ? replace(orders[n]) : change(orders[n], { status: state })))
            const open = ids(f.broker.held.get('A1')!.filter((o) => !isTerminal(o.status)))
            return { c, open }
          }
          const { c, open } = await prepare()
          const v = await f.engine.recheck(c.id)
          expect(v.cancelAgain).toEqual(open.length ? [{ orders: expect.any(Array) }] : undefined)
          expect([...(v.cancelAgain?.[0].orders ?? [])].sort()).toEqual(open)
          if (!open.length) {
            const all = new Set([e, x, y])
            expect(v.outcome).toBe(all.has('Filled') ? 'settled' : 'accepted')
            expect(v.broker!.cancelResult).toBe(!all.has('Filled') ? 'cancelled' : all.size === 1 ? 'filled' : 'mixed')
            return
          }
          expect(v).toMatchObject({ outcome: 'unknown' })
          expect(v.broker!.cancelResult).toBeUndefined()
          // agent, and any cancel not asked for as another one: group or member
          for (const who of [agent, me]) for (const t of [{ complexOrderId: '88' }, ...open.map((orderId) => ({ orderId }))]) expect((await cancel(t, who)).outcome).toBe('refused')
          await expect(again(c.id, undefined, agent)).rejects.toThrow(/Only a paired device/)
          await expect(again(c.id, open[0], agent)).rejects.toThrow(/Only a paired device/)
          expect(deletes()).toHaveLength(1)
          // one order by itself is not offered while the whole group can go
          for (const id of open) await expect(again(c.id, id)).rejects.toThrow(/can be cancelled again: complex order 88\./)
          // device, the whole group: exactly what is still open
          const whole = await again(c.id)
          expect(ids(view(whole.id).broker!.orders)).toEqual(open)
          await expect(submit(whole, { ...agent, owns: (r) => r.principal.kind === 'agent' })).rejects.toThrow()
          expect((await submit(whole)).outcome).not.toBe('refused')
          expect(deletes().map((t) => t.kind)).toEqual(['cancelComplex', 'cancelComplex'])
        }, 20_000)

  // Which of two open orders a complete recheck showed working, and what is heard of the first one after it.
  const told = (raw: any) => {
    f.broker.store('A1').observeOrder(mapOrder(raw))
    heard(raw)
  }
  const LATER: Record<string, (raw: any) => void> = {
    nothing: () => {},
    'Cancel Requested': (raw) => told(change(raw, { status: 'Cancel Requested' })),
    'Cancel Requested, then Live': (raw) => ['Cancel Requested', 'Live'].forEach((status) => told(change(raw, { status }))),
    Filled: (raw) => told(change(raw, { status: 'Filled' })),
    'Filled, while single reads still say Live': (raw) => told({ ...raw, status: 'Filled', 'updated-at': raw['updated-at'] + 5 }),
    Cancelled: (raw) => told(change(raw, { status: 'Cancelled' }))
  }
  const SHOWN = { both: [0, 1], 'only the first': [0], 'only the second': [1], neither: [] }
  for (const [shown, idx] of Object.entries(SHOWN))
    for (const later of Object.keys(LATER))
      for (const when of ['before the review', 'after it'])
        for (const named of ['group', 'first', 'second'])
          it(`the recheck showed ${shown}; then the first is heard: ${later}, ${when}; another cancel of the ${named} is sent only if it is a choice by then`, async () => {
            const orders = [member('order'), member('order')]
            const [a, b] = orders.map((o) => String(o.id))
            f.broker.script = lost
            const c = await cancelGroup()
            f.broker.script = null
            f.broker.scanScript = () => ({ live: { orders: idx.map((n) => mapOrder(orders[n])), complete: true }, history: { orders: [], complete: true } })
            await f.engine.recheck(c.id)
            const id = named === 'group' ? undefined : named === 'first' ? a : b
            const ask = () => again(c.id, id).catch((e: Error) => e)
            /** What may go, for which orders, by the rule itself. */
            const choice = (shownIds: string[], open: string[]) => {
              const whole = !!open.length && open.every((x) => shownIds.includes(x))
              return id === undefined ? whole && open.join() : !whole && open.includes(id) && shownIds.includes(id) && id
            }
            const shownIds = idx.map((n) => [a, b][n])
            const early = when === 'after it' ? await ask() : undefined
            LATER[later](orders[0])
            const review = early ?? (await ask())
            const out = review instanceof Error ? review.message : await submit(review)
            const ended = later === 'Cancelled' || later.startsWith('Filled')
            const now = choice(later === 'nothing' ? shownIds : shownIds.filter((x) => x !== a), ended ? [b] : [a, b])
            const allowed = !!now && (!early || now === choice(shownIds, [a, b]))
            if (typeof out === 'string') expect(out).toMatch(/Nothing was sent|already (Filled|Cancelled)/)
            else expect(out.outcome === 'refused').toBe(!allowed)
            expect(deletes()).toHaveLength(allowed ? 2 : 1)
            expect(typeof out === 'string' && allowed).toBe(false)
            // whatever dropped out, a new complete recheck of the real state puts back
            if (!allowed && later !== 'Filled, while single reads still say Live') {
              f.broker.scanScript = null
              const [first] = (await f.engine.recheck(c.id)).cancelAgain!
              expect((await submit(await again(c.id, first.orderId))).outcome).not.toBe('refused')
              expect(deletes()).toHaveLength(2)
            }
          })

  // One rule says what may be cancelled again. Every group of one to three
  // orders, in every state, after every kind of recheck, with another cancel
  // already sent or not: what is offered is accepted, covers what the recheck
  // showed working and nothing else, and goes out once.
  const STATUS = ['Live', 'not cancellable', 'Cancel Requested', 'partly filled', 'Filled', 'Cancelled']
  const RECHECK = ['complete', 'incomplete', 'complete, then incomplete', 'without the first order'] as const
  const EARLIER = ['no other cancel', 'another of the group, unknown', 'another of the group, on its way', 'another of the first, unknown', 'another of the first, on its way'] as const
  const groups = (n: number): string[][] => (n ? groups(n - 1).flatMap((g) => STATUS.map((x) => [...g, x])) : [[]])
  const legs = (left: number) => [{ 'instrument-type': 'Equity', symbol: 'AAPL', quantity: '10', 'remaining-quantity': String(left), action: 'Buy to Open', fills: [] }]
  const move = (raw: any, status: string) => change(raw, { status: ['partly filled', 'not cancellable'].includes(status) ? 'Live' : status, cancellable: ['Live', 'partly filled'].includes(status), legs: legs(status === 'Filled' ? 0 : status === 'partly filled' ? 6 : 10) })
  const choices = (id: string) => view(id).cancelAgain ?? []
  const table = async (states: string[], recheck: (typeof RECHECK)[number], earlier: (typeof EARLIER)[number]) => {
    const raws = states.map(() => member('order', 'Live', { legs: legs(10) }))
    const all = raws.map((o) => String(o.id))
    f.broker.script = lost
    const cancels = [(await cancelGroup()).id]
    let answer = () => {}
    let sending: Promise<unknown> | undefined
    if (earlier !== 'no other cancel') {
      // only the first is offered by itself while the others are being cancelled
      const one = earlier.includes('the first') && all.length > 1
      if (one) for (const o of raws.slice(1)) move(o, 'Cancel Requested')
      const [choice] = (await f.engine.recheck(cancels[0])).cancelAgain!
      expect(choice).toEqual(one ? { orderId: all[0], orders: [all[0]] } : { orders: all })
      const other = await again(cancels[0], choice.orderId)
      cancels.push(other.id)
      if (earlier.endsWith('unknown')) expect((await submit(other)).outcome).toBe('unknown')
      else {
        f.broker.script = () => new Promise<void>((r) => (answer = r)).then(lost)
        sending = submit(other)
        while (deletes().length < 2) await Bun.sleep(0)
      }
    }
    f.broker.script = lost
    const before = deletes().length
    raws.forEach((o, n) => move(o, states[n]))
    const scan = (complete: boolean, from = 0) => {
      const orders = f.broker.held.get('A1')!.slice(from).map(mapOrder)
      f.broker.scanScript = () => ({ live: { orders, complete }, history: { orders, complete: true } })
    }
    for (const how of recheck.split(', then ')) {
      scan(how !== 'incomplete', how === 'without the first order' ? 1 : 0)
      for (const id of cancels) await f.engine.recheck(id)
    }
    // A recheck that could not finish confirms nothing, and takes nothing back.
    const shown = recheck === 'incomplete' ? [] : all.filter((_, n) => ['Live', 'partly filled'].includes(states[n]) && (n || recheck !== 'without the first order'))
    const open = all.filter((_, n) => !['Filled', 'Cancelled'].includes(states[n]))
    const busy = !sending ? [] : earlier.includes('the first') ? [all[0]] : all
    const expected = shown.filter((id) => !busy.includes(id)).sort()
    const reached = (t: any) => (t.kind === 'cancelComplex' ? open : [t.orderId])
    const now = () => deletes().slice(before).flatMap(reached).sort()

    // 2. everything it showed working can be cancelled, one on its way aside; 3. nothing else can
    expect([...new Set(cancels.flatMap(choices).flatMap((c) => c.orders))].sort()).toEqual(expected)
    for (let round = 0; cancels.some((id) => choices(id).length); round++) {
      expect(round).toBeLessThan(all.length)
      // 1. each is accepted, twice over; 4. never for an agent
      const reviews: { id: string }[] = []
      for (const id of cancels)
        for (const c of choices(id)) {
          await expect(again(id, c.orderId, agent)).rejects.toThrow(/Only a paired device/)
          for (let n = 0; n < 2; n++) {
            const review = await again(id, c.orderId).catch((e) => {
              // It loads the group, which can show that the order no recheck showed is done: the whole group is offered then.
              expect(recheck).toBe('without the first order')
              expect(choices(id)).toEqual([{ orders: open }])
              expect(c.orderId).toBeDefined()
              expect(e.message).toMatch(/Nothing was sent\. What can be cancelled again: complex order 88\./)
            })
            if (!review) continue
            expect(ids(view(review.id).broker!.orders)).toEqual([...c.orders].sort())
            reviews.push(review)
          }
        }
      const sent = deletes().length
      for (const r of reviews) await submit(r)
      if (reviews.length) expect(deletes().length).toBeGreaterThan(sent)
    }
    // 3. each went out once, and nothing is left for the same evidence, asked for in any way
    expect(now()).toEqual(expected)
    for (const id of cancels) for (const one of [undefined, ...all]) await expect(again(id, one)).rejects.toThrow()
    for (const who of [me, agent])
      for (const t of [{ complexOrderId: '88' }, ...all.map((orderId) => ({ orderId }))]) {
        const out = await cancel(t, who).catch(() => undefined)
        if (out) expect(out.outcome).toBe('refused')
      }
    expect(now()).toEqual(expected)
    answer()
    await sending
  }
  for (const states of [1, 2, 3].flatMap(groups))
    it(`orders ${states.join(' + ')}: after every recheck, what is offered again is accepted, complete and sent once`, async () => {
      const failed: string[] = []
      f.store.db.run('PRAGMA synchronous = OFF')
      for (const recheck of RECHECK)
        for (const earlier of EARLIER) {
          // a fresh start on the same database: opening one for each takes most of the time
          f.engine.reconciler.stop()
          for (const t of ['intents', 'order_fills', 'order_legs', 'order_records']) f.store.db.run(`DELETE FROM ${t}`)
          f.broker.held.set('A1', [])
          f.broker.store('A1').orders.clear()
          Object.assign(f.broker, { transmits: [], script: null, scanScript: null })
          await table(states, recheck, earlier).catch((e: Error) => failed.push(`recheck ${recheck}; ${earlier}: ${e.message}`))
        }
      expect(failed).toEqual([])
    }, 30_000)

  // What is stored is needed, but never enough: the broker's own answer, read
  // for the review and again for the sending, must show each named order working.
  const ANSWER = ['Received', 'Routed', 'In Flight', 'Live', 'Contingent', 'Replace Requested', 'Cancel Requested', 'Filled', 'Cancelled', 'Expired', 'Rejected', 'Removed', 'Partially Removed', 'Live, but all filled', 'missing', 'a failed read']
  const WORKS = ANSWER.slice(0, 6)
  const ENDED = ANSWER.slice(7, 14)
  const SAVE = ['is saved', 'cannot be saved', 'is as old as another status already stored'] as const
  for (const at of ['review', 'sending'])
    for (const what of ['a single order', 'a group', 'one order of a group'])
      for (const save of SAVE)
        for (const answer of ANSWER)
          it(`${what}: read for the ${at}, the order is ${answer}, which ${save}: another cancel is sent only for working orders`, async () => {
            const single = what === 'a single order'
            const first = single ? f.broker.hold('A1') : member('order')
            const sibling = single ? undefined : member('order')
            const id = String(first.id)
            f.broker.script = lost
            const c = await cancel(single ? { orderId: id } : { complexOrderId: '88' })
            if (what === 'one order of a group') change(sibling, { status: 'Cancel Requested' })
            const asOld = save === SAVE[2]
            if (asOld) change(first, { status: 'Replace Requested' })
            const named = what === 'one order of a group' ? id : undefined
            expect((await f.engine.recheck(c.id)).cancelAgain).toEqual([{ orderId: named, orders: what === 'a group' ? [id, String(sibling!.id)] : [id] }])
            const early = at === 'sending' ? await again(c.id, named) : undefined

            if (answer === 'missing') f.broker.held.set('A1', f.broker.held.get('A1')!.filter((o) => o !== first))
            else if (answer === 'a failed read') Object.assign(f.broker, { getOrder: () => Promise.reject(new Error('502')), getComplexOrder: () => Promise.reject(new Error('502')) })
            else {
              const filled = answer === 'Live, but all filled'
              Object.assign(first, { status: filled ? 'Live' : answer, 'updated-at': first['updated-at'] + (asOld ? 0 : 5) })
              if (filled) first.legs = [{ ...first.legs[0], 'remaining-quantity': '0' }]
            }
            const intents = f.engine.intents
            const update = intents.updateBroker
            if (save === 'cannot be saved')
              intents.updateBroker = function (...args) {
                if (deletes().length === 1) throw new Error('disk I/O error')
                return update.apply(this, args)
              }
            const review = early ?? (await again(c.id, named).catch((e: Error) => e))
            const out = review instanceof Error ? undefined : await submit(review)

            // reviewed after the first ended (or left), the group is the other order alone, once that is stored
            const rest = what === 'a group' && at === 'review' && [...ENDED, 'Live, but all filled'].includes(answer) && save !== 'cannot be saved'
            // the review said that it works: one that waits, or is being replaced, since then is reviewed again
            const works = WORKS.slice(0, at === 'review' || asOld ? 6 : 4).includes(answer)
            expect(deletes()).toHaveLength(works || rest ? 2 : 1)
            if (rest) expect(ids(out!.broker!.orders)).toEqual([String(sibling!.id)])
            if (deletes().length === 1 && out) expect(out.outcome).toBe('refused')
          })

  it('an answer that lags behind what was already heard does not send another cancel either', async () => {
    const raw = f.broker.hold('A1')
    f.broker.script = lost
    const c = await cancel({ orderId: String(raw.id) })
    await f.engine.recheck(c.id)
    const review = await again(c.id)
    // the account's own state has the newer one; the intent could not save it
    f.broker.store('A1').observeOrder(mapOrder({ ...raw, status: 'Cancel Requested', 'updated-at': raw['updated-at'] + 5 }))
    await expect(again(c.id)).rejects.toThrow(/is Cancel Requested\. Nothing was sent/)
    expect((await submit(review)).outcome).toBe('refused')
    expect(deletes()).toHaveLength(1)
  })

  it('it is checked again right before sending: what ended since is not sent', async () => {
    const [a, b] = group()
    const raw = (id: string) => f.broker.held.get('A1')!.find((o) => String(o.id) === id)
    f.broker.script = lost
    const c = await cancelGroup()
    await f.engine.recheck(c.id)
    const review = await again(c.id)
    change(raw(b), { status: 'Filled' })
    expect((await submit(review)).outcome).toBe('refused')
    expect(deletes()).toHaveLength(1)
    // a is still open: a recheck later, it can be cancelled
    expect((await f.engine.recheck(c.id)).cancelAgain).toEqual([{ orders: [a] }])
    f.broker.script = null
    expect((await submit(await again(c.id))).outcome).not.toBe('refused')
    expect(deletes()).toHaveLength(2)
  })
})

describe('a mixed result says what each order did', () => {
  it('Cancelled and Expired without a fill is not called filled', async () => {
    const exits = [member('order'), member('order')]
    f.broker.script = lost
    const c = await cancelGroup()
    change(exits[0], { status: 'Cancelled' })
    change(exits[1], { status: 'Expired' })
    const v = await f.engine.recheck(c.id)
    expect(v).toMatchObject({ outcome: 'settled', broker: { cancelResult: 'mixed' } })
    expect(v.error).not.toMatch(/fill/i)
    expect(v.error).toContain(`#${exits[0].id} Cancelled`)
    expect(v.error).toContain(`#${exits[1].id} Expired`)
  })

  it('with a fill it says so', async () => {
    const exits = [member('order'), member('order')]
    f.broker.script = lost
    const c = await cancelGroup()
    change(exits[0], { status: 'Cancelled' })
    change(exits[1], { status: 'Filled' })
    expect((await f.engine.recheck(c.id)).error).toMatch(/#\d+ filled 1 of 1.*positions/)
  })
})

it('a new simulator run starts without the intents and fills of an earlier one; those of real accounts stay', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tdsrv-runs-'))
  const account = '5WT00001'
  const run = async (fn: (s: Awaited<ReturnType<typeof startServer>>, client: any) => Promise<void>) => {
    const h = await startServer({ dataDir })
    try {
      await new Promise<void>((r) => h.server.session.on({ status() {}, account() {}, resynced: (a) => a === account && r() }))
      const { client } = await pairClient(h, ['read', 'preview', 'trade', 'modify'])
      await fn(h, client)
      client.close()
    } finally {
      await h.close()
    }
  }
  const place = (client: any, qty: number) => client.call('orders.preview', { accountNumber: account, operation: 'place', order: limitBuy('AAPL', qty) })
  const real = (h: Awaited<ReturnType<typeof startServer>>) => h.store.db.query("SELECT * FROM intents WHERE env != 'mock' ORDER BY id").all()
  const fills = (h: Awaited<ReturnType<typeof startServer>>) => h.store.db.query("SELECT env, order_id, filled FROM order_fills ORDER BY env").all()
  try {
    const old: string[] = []
    let number = ''
    let before: unknown[] = []
    await run(async (h, client) => {
      const sent = await place(client, 1)
      number = (await client.submitIntent({ accountNumber: account, intentId: sent.id })).broker!.orderId!
      h.server.session.sim!.faults.push({ on: 'cancel', kind: 'fail-before' } as any)
      const unknown = await cancelOrder(client, { accountNumber: account, orderId: number, clientRequestId: 'one' })
      expect(unknown.outcome).toBe('unknown')
      const unsent = await place(client, 1)
      const { intents } = h.server.engine
      intents.raiseFill({ env: 'mock', account, orderId: number, leg: 'x', filled: 1 })
      for (const env of ['production', 'sandbox'] as const) {
        for (const id of [sent.id, unknown.id, unsent.id]) intents.insert({ ...intents.get(id)!, id: `${env}-${id}`, env, clientRequestId: undefined, externalId: `td-${env}-${id}` })
        intents.raiseFill({ env, account, orderId: number, leg: 'x', filled: 1 })
      }
      old.push(sent.id, unknown.id, unsent.id)
      before = real(h)
      expect(before).toHaveLength(6)
    })
    await run(async (h, client) => {
      const e = h.server.engine
      expect(old.map((id) => e.view(id))).toEqual([undefined, undefined, undefined])
      expect(await client.call('intents.list', { unresolved: true })).toEqual([])
      expect(real(h)).toEqual(before)
      expect(fills(h)).toEqual(['production', 'sandbox'].map((env) => ({ env, order_id: number, filled: 1 })))
      // a review of the earlier run cannot be sent
      await expect(client.submitIntent({ accountNumber: account, intentId: old[2] }).catch((x: Error) => x.message)).resolves.toMatch(/No such order intent/)
      expect(h.server.session.brokerage!.snapshot(account).orders).toEqual([])
      // and what this run sends is followed
      const { broker } = await client.submitIntent({ accountNumber: account, intentId: (await place(client, 3)).id })
      const next = broker!.orderId!
      expect(next).not.toBe(number)
      h.server.session.sim!.fillNow(Number(next), 0.5)
      await h.server.session.brokerage!.getOrder(account, next)
      expect(e.list({}).find((i) => i.broker?.orderId === next)!.broker!.orders[0].filledQuantity).toBeGreaterThan(0)
      expect((await cancelOrder(client, { accountNumber: account, orderId: next, clientRequestId: 'one' })).outcome).toBe('accepted')
    })
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
}, 30_000)

describe('6. a group cancel goes to exactly the working orders its review listed', () => {
  /**
   * What becomes known of the group [x, y] after the review, and why nothing is
   * sent then: for a cancel in one call, for one somebody reviewed (its `error`
   * has the lines that changed), and for another one after an unknown one.
   */
  const NEWS: Record<string, { tell: (x: any, y: any) => any[]; why?: RegExp; listed?: RegExp; repeat?: RegExp }> = {
    nothing: { tell: () => [] },
    'the same orders again, newer': { tell: (x, y) => [change(x, {}), change(y, {})] },
    'a finished order of the group': { tell: () => [member('order', 'Cancelled')] },
    'an order of another group': { tell: () => [f.broker.hold('A1', { 'complex-order-id': 89, 'complex-order-tag': 'OTOCO::order' })] },
    'one more working order': { tell: () => [member('order', 'Live', { 'order-type': 'Stop', 'stop-trigger': '95' })], why: /changed since the review \(#\d+ Live was not there\)/, listed: /^Changed since the review: #\d+ [^;]*trigger \$95\.00, Day · Live\. Nothing was sent/ },
    'one more, contingent': { tell: () => [member('order', 'Contingent')], why: /#\d+ Contingent was not there/, listed: /^Changed since the review: #\d+ [^;]* · Contingent\. Nothing was sent/ },
    'one of them is replaced': { tell: (_x, y) => [y, replace(y)].reverse(), why: /#\d+ Live took the place of #\d+, #\d+ Cancelled/, listed: /^Changed since the review: #\d+ [^;]* · Live; #\d+ is Cancelled\. Nothing was sent/ },
    'one of them is replaced, only the new one is heard of': { tell: (_x, y) => [replace(y)], why: /#\d+ Live took the place of #\d+/, listed: /^Changed since the review: #\d+ [^;]* · Live(; #\d+ is Cancelled)?\. Nothing was sent/ },
    // a reviewed one goes out for what is left of its list
    'one of them is done': { tell: (x) => [change(x, { status: 'Filled' })], why: /#\d+ Filled/, repeat: /Now #\d+ is Filled, #\d+ is Live\. Nothing was sent/ }
  }
  for (const [what, told] of Object.entries(NEWS))
    for (const who of [me, agent])
      for (const kind of who === agent ? (['a cancel in one call', 'the first cancel'] as const) : (['a cancel in one call', 'the first cancel', 'another cancel'] as const)) {
        const { tell } = told
        const why = kind === 'a cancel in one call' ? told.why : kind === 'the first cancel' ? told.listed : (told.repeat ?? told.listed)
        for (const moment of ['before its read', "after its read's answer"] as const)
          it(`${who.ref.kind}, ${kind}; ${what}, heard ${moment}: ${why ? 'refused' : 'sent'}`, async () => {
            const [x, y] = [member('order'), member('order')]
            let earlier = 0
            let review: { id: string } | undefined
            if (kind === 'another cancel') {
              f.broker.script = lost
              const c = await cancelGroup(who)
              await f.engine.recheck(c.id)
              review = await again(c.id)
              earlier = 1
            } else if (kind === 'the first cancel') review = await f.engine.prepareCancel(who, { accountNumber, complexOrderId: '88' })
            f.broker.script = null
            const news = () => {
              for (const raw of tell(x, y)) {
                f.broker.store(accountNumber).observeOrder(mapOrder(raw))
                heard(raw)
              }
            }
            const get = f.broker.getComplexOrder.bind(f.broker)
            // A cancel in one call reads the group for its review first.
            let reads = review ? 1 : 0
            f.broker.getComplexOrder = async (...args) => {
              const last = ++reads === 2
              if (last && moment === 'before its read') news()
              const answer = await get(...args)
              if (last && moment !== 'before its read') news()
              return answer
            }
            const r = review ? await submit(review, who) : await cancelGroup(who)
            expect(reads).toBe(2)
            if (why) expect(r).toMatchObject({ outcome: 'refused', error: expect.stringMatching(why) })
            expect(deletes()).toHaveLength(earlier + (why ? 0 : 1))
          })
      }

  it('an order the review listed that is missing from the answer refuses it', async () => {
    const [, y] = [member('order'), member('order')]
    const review = await f.engine.prepareCancel(me, { accountNumber, complexOrderId: '88' })
    f.broker.held.set('A1', f.broker.held.get('A1')!.filter((o) => o !== y))
    expect(await submit(review)).toMatchObject({ outcome: 'refused', error: expect.stringMatching(new RegExp(`^Changed since the review: #${y.id} not found at tastytrade`)) })
    expect(deletes()).toHaveLength(0)
  })

  it('an agent cancels no order of a group that got another member, or a type, its review did not show', async () => {
    const future = { legs: [{ 'instrument-type': 'Future', symbol: '/ESZ6', quantity: '1', 'remaining-quantity': '1', action: 'Sell', fills: [] }] }
    for (const over of [undefined, {}, future]) {
      const x = member('order')
      const review = await f.engine.prepareCancel(agent, { accountNumber, orderId: String(x.id) })
      const sent = deletes().length
      if (over) member('order', 'Live', over)
      const r = await submit(review, agent)
      if (over) expect(r).toMatchObject({ outcome: 'refused', error: expect.stringMatching(over === future ? /one of type Future/ : /The group of order \d+ changed since the review \(#\d+ Live was not there\)/) })
      expect(deletes()).toHaveLength(sent + (over ? 0 : 1))
    }
  })
})

it('a futures order sent as a plain Buy, which tastytrade names Buy to Open, has one leg', async () => {
  const order = { ...limitBuy(), price: 6000, legs: [{ instrumentType: 'Future' as const, symbol: '/ES', quantity: 1, action: 'Buy' as const }] }
  const i = await f.engine.preview(me, { accountNumber, operation: 'place', order })
  f.broker.script = lost
  await submit(i)
  const { externalId } = f.engine.intents.get(i.id)!
  const id = '900'
  const named = (filled: number) => ({ 'instrument-type': 'Future', symbol: '/ESZ6', quantity: '1', 'remaining-quantity': String(1 - filled), action: 'Buy to Open', fills: filled ? [{ quantity: '1', 'fill-price': '6000' }] : [] })
  for (const [status, filled] of [['Live', 0], ['Filled', 1]] as const) {
    heard(rawOrder({ id: Number(id), status, 'external-identifier': externalId, legs: [named(filled)], 'updated-at': Date.now() + 10 + filled }))
    expect(view(i.id).broker!.orders).toEqual([expect.objectContaining({ id, status, quantity: 1 })])
  }
  expect(f.engine.reconciler.executed(accountNumber, '/ESZ6')).toBe(1)
})

describe('7. a send ends only with the answer to its own request, or with a restart', () => {
  /** What the stream says of the order while the request is out, one after the other. */
  const SEEN = [[], ['Cancel Requested'], ['Live'], ['Cancel Requested', 'Live'], ['Cancelled'], ['Cancel Requested', 'Cancelled'], ['Filled'], ['Cancel Requested', 'Live', 'Filled'], ['Rejected'], ['Live', 'Expired']]
  /** What the last of it makes of a cancel once that ended: its result, its outcome without an answer, and with one if that differs. */
  const COUNTS: Record<string, [CancelResult | undefined, IntentOutcome, IntentOutcome?]> = {
    Live: [undefined, 'unknown'],
    'Cancel Requested': ['requested', 'accepted'],
    Cancelled: ['cancelled', 'accepted'],
    Filled: ['filled', 'settled', 'accepted'],
    Rejected: ['other', 'settled', 'rejected'],
    Expired: ['other', 'settled', 'accepted']
  }
  const ENDS = ['no answer', 'acknowledged', 'refused by tastytrade', 'a restart'] as const
  /** Hold the next request until `end`. */
  const hold = () => {
    const started = Promise.withResolvers<void>()
    const answer = Promise.withResolvers<any>()
    f.broker.script = () => {
      if (f.broker.transmits.length > 1) return lost()
      started.resolve()
      return answer.promise
    }
    return { started: started.promise, end: answer.resolve }
  }
  /** While it is out: pending, whatever was seen, and no other cancel. */
  const pending = async (id: string, cancelled?: { orderId?: string; complexOrderId?: string }) => {
    for (const recheck of [false, true]) {
      if (recheck) await f.engine.recheck(id)
      const v = view(id)
      expect({ dispatch: v.dispatch, outcome: v.outcome, again: v.cancelAgain ?? [] }).toEqual({ dispatch: 'dispatching', outcome: 'pending', again: [] })
    }
    if (!cancelled) return
    const second = device('dev_b')
    await expect(again(id, undefined, second)).rejects.toThrow()
    const r = await cancel(cancelled, second).catch((e) => ({ outcome: 'refused', error: (e as Error).message }))
    expect(r.outcome).toBe('refused')
    expect(f.broker.transmits).toHaveLength(1)
  }

  for (const target of ['an order', 'a group'] as const)
    for (const seen of SEEN)
      for (const end of ENDS)
        it(`a cancel of ${target}; seen ${seen.join(', ') || 'nothing'}; then ${end}`, async () => {
          const raws = target === 'an order' ? [f.broker.hold('A1')] : [member('order'), member('order')]
          const what = target === 'an order' ? { orderId: String(raws[0].id) } : { complexOrderId: '88' }
          const call = hold()
          const sending = cancel(what)
          await call.started
          const id = f.engine.list()[0].id
          await pending(id, what)
          for (const status of seen) {
            for (const raw of raws) {
              change(raw, { status, cancellable: status === 'Live', editable: status === 'Live', ...(status === 'Filled' ? { legs: [{ ...raw.legs[0], 'remaining-quantity': '0', fills: [{ quantity: '1', 'fill-price': '1' }] }] } : {}) })
              f.broker.store(accountNumber).observeOrder(mapOrder(raw))
              heard(raw)
            }
            await pending(id, what)
          }
          // Recorded, all of it.
          const last = seen.at(-1) ?? 'Live'
          expect(targets(id).map((o) => o.status)).toEqual(raws.map(() => last))
          expect(targets(id).map((o) => o.filledQuantity)).toEqual(raws.map(() => (last === 'Filled' ? 1 : undefined)))

          // From here on it counts.
          let engine = f.engine
          if (end === 'a restart') engine = f.restart()
          else {
            call.end(end === 'no answer' ? lost() : end === 'acknowledged' ? { kind: 'acknowledged', ...what, orders: [] } : { kind: 'rejected', status: 422, errors: [], message: 'Order is not cancellable' })
            await sending
          }
          const v = engine.view(id)!
          const [result, outcome, acknowledged = outcome] = COUNTS[last]
          if (result) expect(v.broker!.cancelResult).toBe(result)
          expect(v.outcome).toBe(end === 'refused by tastytrade' ? 'rejected' : end === 'acknowledged' ? acknowledged : outcome)
          if (end === 'a restart') {
            call.end(lost())
            await sending
          }
          expect(f.broker.transmits).toHaveLength(1)
        })

  for (const seen of [['Received'], ['Live'], ['Live', 'Filled'], ['Rejected']])
    for (const end of ['no answer', 'a restart'] as const)
      it(`a new order; seen ${seen.join(', ')}; then ${end}`, async () => {
        const call = hold()
        const i = await f.engine.preview(me, { accountNumber, operation: 'place', order: limitBuy() })
        const sending = submit(i)
        await call.started
        const raw = rawOrder({ 'external-identifier': f.engine.row(i.id)!.externalId })
        for (const status of seen) {
          heard(change(raw, { status }))
          await pending(i.id)
        }
        expect(view(i.id).broker).toMatchObject({ orders: [{ id: String(raw.id), status: seen.at(-1) }] })
        let engine = f.engine
        if (end === 'a restart') engine = f.restart()
        call.end(lost())
        await sending
        expect(engine.view(i.id)).toMatchObject({ outcome: seen.includes('Rejected') ? 'rejected' : 'accepted', broker: { orderId: String(raw.id) } })
      })

  for (const seen of [true, false])
    it(`a new order ${seen ? 'seen before its answer is not looked up' : 'without an answer is looked up'} right after it`, async () => {
      f.close()
      f = fixture({ fastMs: 30, slowMs: 60_000, fastForMs: 5000 })
      let checks = 0
      f.broker.scanScript = () => {
        checks++
        return { live: { orders: [], complete: false }, history: { orders: [], complete: false } }
      }
      const call = hold()
      const i = await f.engine.preview(me, { accountNumber, operation: 'place', order: limitBuy() })
      const sending = submit(i)
      await call.started
      const raw = rawOrder({ 'external-identifier': f.engine.row(i.id)!.externalId })
      if (seen) heard(raw)
      call.end(seen ? { kind: 'acknowledged', orderId: String(raw.id), orders: [] } : lost())
      expect(await sending).toMatchObject({ outcome: seen ? 'accepted' : 'unknown' })
      await Bun.sleep(300)
      expect(checks > 0).toBe(!seen)
    })
})
