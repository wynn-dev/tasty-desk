import { afterEach, describe, expect, it, setSystemTime } from 'bun:test'
import { AccountStore, mapOrder } from '@tasty-desk/core'
import { cancelResultText } from '@tasty-desk/core/cancels'
import { bracketExits } from '@tasty-desk/core/brackets'
import { executedOf, filledText, orderStatusText, sizeOf, TERMINAL_STATUSES, wholeOrder } from '@tasty-desk/core/orderStatus'
import type { Order, OrderLeg } from '@tasty-desk/core/types'
import { TOOLS } from '../src/mcp/tools'
import { device, fixture, limitBuy, rawOrder, until, type Fixture } from './fakeBroker'

// What an intent reports about a cancel or a fill is what the broker showed,
// whichever answer came first and however often a write had to be retried.

let f: Fixture
afterEach(() => {
  setSystemTime()
  f?.close()
})

const me = device()
const legs = (quantity: number, remaining: number, filled = 0) => [
  { 'instrument-type': 'Equity', symbol: 'AAPL', quantity: String(quantity), 'remaining-quantity': String(remaining), action: 'Buy to Open', fills: filled ? [{ 'fill-price': '1', quantity: String(filled) }] : [] }
]
/** The broker's order moves on, and the account stream says so. */
const stream = (raw: any, over: Record<string, unknown>) => {
  Object.assign(raw, { 'updated-at': Number(raw['updated-at']) + 5, ...over })
  const o = mapOrder(raw)
  f.broker.store('A1').observeOrder(o)
  f.engine.onOrder('A1', o)
}
/** Lists can't be read: only the stream and direct reads give evidence. */
const noScans = () => (f.broker.scanScript = () => ({ live: { orders: [], complete: false }, history: { orders: [], complete: false } }))
const cancel = (raw: any) => f.engine.cancel(me, { accountNumber: 'A1', orderId: String(raw.id), clientRequestId: 'c' })
const cancelGroup = () => f.engine.cancel(me, { accountNumber: 'A1', complexOrderId: '88', clientRequestId: 'c' })
const member = (kind: 'trigger-order' | 'order', status: string) => f.broker.hold('A1', { 'complex-order-id': 88, 'complex-order-tag': `OTOCO::${kind}`, status })
const view = (id: string) => f.engine.view(id)!
const duplicates = () => f.alarms.filter((a) => /carry the external identifier/.test(a.message))
const place = async (order = limitBuy()) => f.engine.preview(me, { accountNumber: 'A1', operation: 'place', order })
const bracket = () =>
  f.engine.preview(me, { accountNumber: 'A1', operation: 'bracket', bracket: { entry: limitBuy('AAPL', 10, 100), takeProfit: 110, stopLoss: 95, exitTif: 'GTC' } })
const lost = () => ({ kind: 'unknown' as const, reason: 'timeout' })
const submit = (i: { id: string }) => f.engine.submit(me, { intentId: i.id, accountNumber: 'A1' })

describe('S6: a cancel succeeded only when the broker shows it', () => {
  it('answered 200 with the order still Live: unknown until Cancel Requested shows', async () => {
    f = fixture()
    noScans()
    const held = f.broker.hold('A1')
    f.broker.script = () => ({ kind: 'acknowledged', orderId: String(held.id), orders: [mapOrder(held)] })
    const c = await cancel(held)
    expect(c.outcome).toBe('unknown')
    expect(c.error).toMatch(/does not show/)
    expect(f.engine.list({ unresolved: true }).map((i) => i.id)).toContain(c.id)
    stream(held, { status: 'Cancel Requested' })
    expect(view(c.id)).toMatchObject({ outcome: 'accepted', broker: { cancelResult: 'requested' } })
    expect(view(c.id).error).toBeUndefined()
    expect(f.broker.transmits).toHaveLength(1)
  })

  it('such a cancel holds back others past the review time; only a device, after a complete recheck, can send another', async () => {
    f = fixture()
    f.engine.reconciler.stop()
    const held = f.broker.hold('A1')
    f.broker.script = () => ({ kind: 'acknowledged', orderId: String(held.id), orders: [mapOrder(held)] })
    const c = await cancel(held)
    f.broker.script = null
    setSystemTime(c.dispatchedAt! + 121_000) // past the two minutes a review lasts
    const agent = { ...me, ref: { kind: 'agent' as const, id: 'mc' }, owns: () => true }
    const other = await f.engine.cancel(agent, { accountNumber: 'A1', orderId: String(held.id), clientRequestId: 'other' })
    expect(other).toMatchObject({ outcome: 'refused', error: expect.stringMatching(/outcome is unknown.*Recheck it/) })
    expect((await cancel(held)).id).toBe(c.id)
    expect(view(c.id).cancelAgain).toBeUndefined()
    expect((await f.engine.recheck(c.id)).cancelAgain).toBeDefined()
    const again = { accountNumber: 'A1', intentId: c.id, clientRequestId: 'again' }
    await expect(f.engine.prepareCancelAgain(agent, again)).rejects.toThrow(/Only a paired device/)
    expect((await submit(await f.engine.prepareCancelAgain(me, again))).outcome).toBe('accepted')
    expect(f.broker.transmits).toHaveLength(2)
  })

  it('a group answered with only its id is unknown', async () => {
    f = fixture()
    noScans()
    member('order', 'Live')
    f.broker.script = () => ({ kind: 'acknowledged', complexOrderId: '88', orders: [] })
    expect((await cancelGroup()).outcome).toBe('unknown')
  })

  it('a group with one member cancelling and one still Live is unknown', async () => {
    f = fixture()
    noScans()
    const a = member('order', 'Live')
    const b = member('order', 'Live')
    f.broker.script = () => ({ kind: 'acknowledged', complexOrderId: '88', orders: [mapOrder({ ...a, status: 'Cancel Requested' }), mapOrder(b)] })
    const c = await cancelGroup()
    expect(c.outcome).toBe('unknown')
    stream(a, { status: 'Cancelled' })
    expect(view(c.id).outcome).toBe('unknown')
    stream(b, { status: 'Cancelled' })
    expect(view(c.id)).toMatchObject({ outcome: 'accepted', broker: { cancelResult: 'cancelled' } })
  })

  it('a fill during a cancel that is then rejected is reported', async () => {
    f = fixture()
    noScans()
    const held = f.broker.hold('A1')
    f.broker.script = () => {
      stream(held, { status: 'Filled', legs: legs(1, 0, 1) })
      return { kind: 'rejected', status: 422, errors: [], message: 'Order is not cancellable' }
    }
    const c = await cancel(held)
    const want = { outcome: 'rejected', error: 'Order is not cancellable', broker: { status: 'Filled', cancelResult: 'filled' } }
    expect(c).toMatchObject(want)
    expect(view(c.id)).toMatchObject(want)
  })

  it('a rejected cancel looks the order up once, so a fill the stream has not told yet is reported', async () => {
    f = fixture()
    noScans()
    const held = f.broker.hold('A1')
    f.broker.script = () => {
      Object.assign(held, { status: 'Filled', 'updated-at': Number(held['updated-at']) + 5, legs: legs(1, 0, 1) })
      return { kind: 'rejected', status: 422, errors: [], message: 'Order is not cancellable' }
    }
    const c = await cancel(held)
    await until(() => view(c.id).broker?.cancelResult === 'filled', 1000, 'fill')
    expect(view(c.id).outcome).toBe('rejected')
  })

  it('a partial fill known only from the remaining quantity is not lost', async () => {
    f = fixture()
    noScans()
    const held = f.broker.hold('A1', { legs: legs(10, 6) })
    const c = await cancel(held)
    stream(held, { status: 'Cancelled', 'updated-at': Date.now() + 50, legs: legs(10, 0) })
    expect(view(c.id).broker).toMatchObject({ cancelResult: 'partial', orders: [{ status: 'Cancelled', filledQuantity: 4 }] })
  })

  const partial = { outcome: 'accepted', broker: { cancelResult: 'partial', orders: [{ status: 'Cancelled', filledQuantity: 4 }] } }

  it('a partial fill only the older of two scanned versions shows is not lost', async () => {
    f = fixture()
    f.engine.reconciler.stop()
    const held = f.broker.hold('A1', { legs: legs(10, 10) })
    f.broker.script = () => ({ kind: 'unknown', reason: 'timeout' })
    const c = await cancel(held)
    const scan = (status: string, remaining: number, later: number) => ({ complete: true, orders: [mapOrder({ ...held, status, 'updated-at': held['updated-at'] + later, legs: legs(10, remaining) })] })
    f.broker.scanScript = () => ({ live: scan('Live', 6, 1), history: scan('Cancelled', 0, 2) })
    expect(await f.engine.recheck(c.id)).toMatchObject(partial)
  })

  it('a partial fill streamed while the cancel is being sent is not lost', async () => {
    f = fixture()
    noScans()
    const held = f.broker.hold('A1', { legs: legs(10, 10) })
    f.broker.script = () => {
      stream(held, { legs: legs(10, 6) })
      stream(held, { status: 'Cancelled', legs: legs(10, 0) })
      return { kind: 'unknown', reason: 'timeout' }
    }
    expect(await cancel(held)).toMatchObject(partial)
  })

  const half = { outcome: 'accepted', broker: { cancelResult: 'partial', orders: [{ status: 'Cancelled', filledQuantity: 0.5 }] } }

  it('a fill only history shows survives a newer live copy without it, and the cancel after that', async () => {
    f = fixture()
    f.engine.reconciler.stop()
    const held = f.broker.hold('A1')
    f.broker.script = () => ({ kind: 'unknown', reason: 'timeout' })
    const c = await cancel(held)
    const copy = (later: number, filled: number) => ({ complete: true, orders: [mapOrder({ ...held, 'updated-at': held['updated-at'] + later, legs: legs(1, 1, filled) })] })
    f.broker.scanScript = () => ({ live: copy(2, 0), history: copy(1, 0.5) })
    expect((await f.engine.recheck(c.id)).broker!.orders[0]).toMatchObject({ status: 'Live', filledQuantity: 0.5 })
    stream(held, { status: 'Cancelled', legs: legs(1, 0) })
    expect(view(c.id)).toMatchObject(half)
  })

  for (const when of ['before', 'during'] as const)
    it(`a remaining quantity that drops ${when} the cancel, answered with 0 remaining and no fills, is a partial fill`, async () => {
      f = fixture()
      noScans()
      const held = f.broker.hold('A1')
      if (when === 'before') stream(held, { legs: legs(1, 0.5) })
      f.broker.script = () => {
        if (when === 'during') stream(held, { legs: legs(1, 0.5) })
        return { kind: 'acknowledged', orderId: String(held.id), orders: [mapOrder({ ...held, status: 'Cancelled', 'updated-at': held['updated-at'] + 5, legs: legs(1, 0) })] }
      }
      expect(await cancel(held)).toMatchObject(half)
    })

  for (const answer of ['before', 'after'] as const)
    it(`a partial fill only an older scanned version shows is not lost when the cancel is answered ${answer} that scan ends`, async () => {
      f = fixture()
      f.engine.reconciler.stop()
      const store = new AccountStore('A1', null as never, null as never, () => [], () => {})
      store.onOrder = (o) => f.engine.onOrder('A1', o)
      f.broker.stores.set('A1', store as never)
      const other = await f.engine.cancel(me, { accountNumber: 'A1', orderId: String(f.broker.hold('A1').id) })
      const held = f.broker.hold('A1', { legs: legs(10, 10) })
      const scan = (status: string, remaining: number, later: number) => ({ complete: true, orders: [mapOrder({ ...held, status, 'updated-at': held['updated-at'] + later, legs: legs(10, remaining) })] })
      let end!: () => void
      const ended = new Promise<void>((r) => (end = r))
      f.broker.scanOrders = async () => {
        await ended
        return { live: scan('Live', 6, 1), history: scan('Cancelled', 0, 2) }
      }
      let checked!: Promise<unknown>
      f.broker.script = async () => {
        checked = f.engine.recheck(other.id)
        if (answer === 'after') await (end(), checked)
        return { kind: 'unknown', reason: 'timeout' }
      }
      const c = await cancel(held)
      end()
      await checked
      expect(view(c.id)).toMatchObject(partial)
      store.dispose()
    })

  for (const learned of ['before its review', 'after its review'] as const)
    it(`another cancel of the order keeps the fill the first one learned ${learned}`, async () => {
      f = fixture()
      f.engine.reconciler.stop()
      const held = f.broker.hold('A1', { legs: legs(10, 10) })
      f.broker.script = () => ({ kind: 'unknown', reason: 'timeout' })
      const first = await cancel(held)
      const copy = (later: number, remaining: number) => ({ complete: true, orders: [mapOrder({ ...held, 'updated-at': held['updated-at'] + later, legs: legs(10, remaining) })] })
      const check = async (remaining: number) => {
        f.broker.scanScript = () => ({ history: copy(1, remaining), live: copy(2, 10) })
        expect((await f.engine.recheck(first.id)).cancelAgain).toBeDefined()
      }
      await check(learned === 'before its review' ? 6 : 10)
      const again = (clientRequestId: string) => f.engine.prepareCancelAgain(me, { accountNumber: 'A1', intentId: first.id, clientRequestId })
      const second = await again('again')
      if (learned === 'after its review') await check(6)
      f.broker.script = () => {
        stream(held, { status: 'Cancelled', legs: legs(10, 0) })
        return { kind: 'acknowledged', orderId: String(held.id), orders: [mapOrder(held)] }
      }
      expect(await submit(second)).toMatchObject(partial)
      for (const id of [first.id, second.id]) expect(view(id)).toMatchObject(partial)
    })

  it('a fill streamed while a rejected cancel looks the order up beats the older answer', async () => {
    f = fixture()
    noScans()
    const held = f.broker.hold('A1')
    f.broker.script = () => {
      f.broker.getOrder = async () => {
        const older = mapOrder(held)
        stream(held, { status: 'Filled', legs: legs(1, 0, 1) })
        return older
      }
      return { kind: 'rejected', status: 422, errors: [], message: 'Order is not cancellable' }
    }
    const c = await cancel(held)
    await until(() => view(c.id).broker?.cancelResult === 'filled', 1000, 'fill')
    expect(view(c.id)).toMatchObject({ outcome: 'rejected', broker: { status: 'Filled' } })
  })

  it('a bracket member done before the cancel is no result of it', async () => {
    f = fixture()
    const trigger = member('trigger-order', 'Filled')
    const exits = [member('order', 'Live'), member('order', 'Live')]
    f.broker.script = () => ({ kind: 'unknown', reason: 'timeout' })
    const c = await cancelGroup()
    expect(c.outcome).toBe('unknown')
    for (const e of exits) Object.assign(e, { status: 'Cancelled', 'updated-at': Date.now() + 5 })
    await until(() => view(c.id).outcome !== 'unknown', 3000, 'resolved')
    expect(view(c.id)).toMatchObject({ outcome: 'accepted', broker: { cancelResult: 'cancelled' } })
    expect(view(c.id).broker!.orders.map((o) => o.id)).not.toContain(String(trigger.id))
  })

  it('an exit that fills during the cancel is still reported', async () => {
    f = fixture()
    noScans()
    member('trigger-order', 'Filled')
    const exits = [member('order', 'Live'), member('order', 'Live')]
    f.broker.script = () => ({ kind: 'acknowledged', complexOrderId: '88', orders: exits.map((e) => mapOrder({ ...e, status: 'Cancel Requested' })) })
    const c = await cancelGroup()
    expect(c).toMatchObject({ outcome: 'accepted', broker: { cancelResult: 'requested' } })
    stream(exits[0], { status: 'Filled' })
    stream(exits[1], { status: 'Cancelled' })
    expect(view(c.id)).toMatchObject({ outcome: 'accepted', broker: { cancelResult: 'mixed' } })
  })
})

describe('one record of what executed, whoever was watching when it was seen', () => {
  /** The real account store behind the fake broker: it passes on only the versions that win. */
  const realStore = () => {
    const store = new AccountStore('A1', null as never, null as never, () => [], () => {})
    store.fills = f.engine.orderBook('A1')
    store.onOrder = (o) => f.engine.onOrder('A1', o)
    f.broker.stores.set('A1', store as never)
    f.engine.reconciler.stop()
    return store
  }
  const both = { cancelResult: 'partial', orders: [{ status: 'Cancelled', filledQuantity: 4 }] }
  /** An unknown cancel, rechecked, and a second one prepared after it. */
  const twoCancels = async (held: any) => {
    f.broker.script = lost
    const a = await cancel(held)
    await f.engine.recheck(a.id)
    return [a, await f.engine.prepareCancelAgain(me, { accountNumber: 'A1', intentId: a.id, clientRequestId: 'two' })]
  }

  /** 6 of 10 are known to have filled. Then this is reported, and after it what is so. */
  const DOUBTFUL: Record<string, { said: object; so: object; filled: number; meanwhile?: number }> = {
    'Cancelled, without the action': { said: { status: 'Cancelled', legs: [{ ...legs(10, 4)[0], action: undefined }] }, so: { status: 'Cancelled', legs: legs(10, 4) }, filled: 6 },
    'Cancelled, without the symbol': { said: { status: 'Cancelled', legs: [{ ...legs(10, 4)[0], symbol: undefined }] }, so: { status: 'Cancelled', legs: legs(10, 4) }, filled: 6 },
    'Cancelled, without either': { said: { status: 'Cancelled', legs: [{ ...legs(10, 4)[0], symbol: undefined, action: undefined }] }, so: { status: 'Cancelled', legs: legs(10, 4) }, filled: 6 },
    'Cancelled after 2 more, without the action': { said: { status: 'Cancelled', legs: [{ ...legs(10, 2)[0], action: undefined }] }, so: { status: 'Cancelled', legs: legs(10, 2) }, filled: 8 },
    'Filled, for 6 only': { said: { status: 'Filled', legs: legs(6, 0) }, so: { status: 'Cancelled', legs: legs(10, 4) }, filled: 6 },
    'Filled, for 6 only and without the action': { said: { status: 'Filled', legs: [{ ...legs(6, 0)[0], action: undefined }] }, so: { status: 'Cancelled', legs: legs(10, 4) }, filled: 6 },
    'Filled, without its legs': { said: { status: 'Filled', legs: undefined }, so: { status: 'Filled', legs: legs(10, 0) }, filled: 10, meanwhile: 6 },
    'all of it, without the status or the action': { said: { status: undefined, legs: [{ ...legs(10, 0, 10)[0], action: undefined }] }, so: { status: 'Filled', legs: legs(10, 0) }, filled: 10 }
  }
  for (const [what, { said, so, filled, meanwhile = filled }] of Object.entries(DOUBTFUL))
    for (const refused of [false, true])
      it(`a report in doubt (${what}) is never published without its doubt, and each fill counts once${refused ? '; the database refuses writes for a moment' : ''}`, async () => {
        f = fixture()
        const store = realStore()
        const held = f.broker.hold('A1', { legs: legs(10, 10) })
        f.broker.script = lost
        const { id } = await cancel(held)
        const at = (later: number, over: object) => mapOrder({ ...held, 'updated-at': held['updated-at'] + later, ...over })
        store.observeOrder(at(1, { legs: legs(10, 4) }))
        const row = () => view(id).broker!.orders[0]
        expect(row()).toMatchObject({ filledQuantity: 6, quantity: 10 })
        const seen: object[] = []
        const push = f.published.push.bind(f.published)
        f.published.push = (...vs) => {
          for (const v of vs) if (store.shown(at(0, {})).uncertain) seen.push({ filled: v.broker!.orders[0].filledQuantity, inDoubt: !!v.broker!.orders[0].uncertain })
          return push(...vs)
        }
        if (refused) for (const table of ['order_fills', 'intents']) for (const op of ['INSERT', 'UPDATE']) f.store.db.exec(`CREATE TRIGGER full_${table}_${op} BEFORE ${op} ON ${table} BEGIN SELECT RAISE(ABORT, 'disk full'); END`)
        const news = at(2, said)
        store.observeOrder(news)
        expect(store.shown(news).uncertain).toBeString()
        if (refused) {
          for (const table of ['order_fills', 'intents']) for (const op of ['INSERT', 'UPDATE']) f.store.db.exec(`DROP TRIGGER full_${table}_${op}`)
          ;(f.engine.reconciler as unknown as { tick(): void }).tick()
        }
        for (const v of seen) expect(v).toEqual({ filled: meanwhile, inDoubt: true })
        // Nothing new filled: then only the end of it is news, which the next check has.
        if (!refused || meanwhile > 6) expect(seen.length).toBe(1)
        store.observeOrder(at(3, so), store.readMark)
        expect(store.shown(news).uncertain).toBeUndefined()
        expect(row()).toMatchObject({ status: (so as any).status, filledQuantity: filled })
        expect(row().uncertain).toBeUndefined()
        store.dispose()
      })

  /** the legs of an order as get_orders tells an agent of them, and what executed of each by that */
  const told = async (o: Order) => {
    const session = { accounts: () => [{ accountNumber: 'A1' }], todayOrders: async () => [o], snapshot: () => ({ orders: [o] }) }
    const ctx = { settings: () => ({ accounts: ['A1'] }), engine: () => ({ list: () => [] }), session: () => session }
    const [{ legs }] = (await TOOLS.find((t) => t.name === 'get_orders')!.run(ctx as never, { accountNumber: 'A1', status: 'today' } as never)) as { legs: (OrderLeg & { fillsNote?: string })[] }[]
    return { legs, executed: legs.map((l) => l.filled ?? l.quantity - l.remainingQuantity!) }
  }
  // An order's legs never change: a leg that a report leaves without a name is the one known leg of the order that it can be.
  const CALL = 'AAPL  270115C00150000'
  const PUT = 'AAPL  270115P00150000'
  /** the known legs, of which the reports name all but the last */
  const KNOWN = {
    'one leg': [{ 'instrument-type': 'Equity', symbol: 'AAPL', quantity: 10, action: 'Sell to Close' }],
    'two legs': [{ 'instrument-type': 'Equity Option', symbol: CALL, quantity: 10, action: 'Sell to Close' }, { 'instrument-type': 'Equity Option', symbol: PUT, quantity: 20, action: 'Sell to Close' }]
  }
  const UNNAMED = { 'its instrument type': { 'instrument-type': undefined }, 'its symbol': { symbol: undefined }, 'its action': { action: undefined }, both: { symbol: undefined, action: undefined } }
  /** the part of each leg that executed, and how the order reads */
  const ENDS = { 'a partial fill': ['Cancel Requested', 0.6], Filled: ['Filled', 1], Cancelled: ['Cancelled', 0.6] } as const
  for (const [size, known] of Object.entries(KNOWN))
    for (const [lacking, without] of Object.entries(UNNAMED))
      for (const [end, [status, part]] of Object.entries(ENDS))
        it(`${size}, ${end}, a report that leaves out ${lacking}: every execution counts once, under its leg's name`, async () => {
          f = fixture()
          const store = realStore()
          const raw = (legs: object[], later = 0, over: object = {}) => ({ ...held, 'updated-at': held['updated-at'] + later, legs, ...over })
          const at = (done: number) => known.map((l) => ({ ...l, quantity: String(l.quantity), 'remaining-quantity': String(l.quantity * (1 - done)), fills: [] }))
          const held = f.broker.hold('A1', { 'order-type': 'Stop', 'stop-trigger': '90', legs: at(0) })
          store.observeOrder(mapOrder(raw(at(0)) as never))
          f.broker.script = lost
          const { id } = await cancel(held)
          const total = known.reduce((a, l) => a + l.quantity, 0)
          const filled = total * part
          /** every place that records or shows what executed */
          const check = async (doubt: string) => {
            // A leg that the report names isn't missing: for how much it is in all is then in doubt, too, and not said.
            const size = doubt && 'instrument-type' in without ? undefined : total
            const count = `${filled}${size ? ` of ${size}` : ''} filled`
            const o = store.shown(mapOrder(raw(at(0)) as never))
            expect(o.legs.map((l) => `${l.action} ${l.symbol}`)).toEqual(known.map((l) => `${l.action} ${l.symbol}`))
            if (!('symbol' in without) && !('action' in without)) expect(o.legs.map((l) => String(l.instrumentType))).toEqual(known.map((l) => l['instrument-type']))
            expect(store.uncertainIn(known.at(-1)!.symbol).length).toBe(doubt ? 1 : 0)
            expect((await told(o)).executed).toEqual(known.map((l) => l.quantity * part))
            expect(f.engine.knownFills('A1', o.id)).toEqual(known.map((l) => ({ leg: `${l.action} ${l.symbol}`, filled: l.quantity * part })))
            for (const l of known) expect(f.engine.reconciler.executed('A1', l.symbol)).toBe(l.quantity * part)
            expect(view(id).broker!.orders[0].filledQuantity).toBe(filled)
            expect([executedOf(wholeOrder(o)), sizeOf(wholeOrder(o)), filledText(o)]).toEqual([filled, size, count])
            const words = `${status}${status === 'Cancelled' ? `, ${count}` : ''}${doubt}`
            expect(orderStatusText(o)).toBe(words)
            const bracket = { id: 'b', operation: 'bracket', outcome: 'accepted', accountNumber: 'A1', request: { 'trigger-order': { legs: [{ ...known[0], action: 'Buy to Open' }] }, orders: [{ 'order-type': 'Stop', legs: known }] }, broker: { orderId: '1', complexOrderId: '77', orders: [{ id: '1', status: 'Filled', quantity: 10 }] } }
            const { lost: gone } = bracketExits(bracket as never, { orders: [{ ...o, complexOrderId: '77', complexOrderTag: 'OTOCO::loss-order' }], intents: [] }, undefined, 1e15)
            if (status === 'Cancelled') expect(gone[0].text).toEndWith(`Ended: #${o.id} ${words}.`)
            else expect(gone.length).toBe(doubt ? 1 : 0)
          }
          store.observeOrder(mapOrder(raw([...at(part).slice(0, -1), { ...at(part).at(-1)!, ...without }], 1, { status }) as never))
          await check(', unconfirmed')
          store.observeOrder(mapOrder(raw(at(part), 2, { status }) as never), store.readMark)
          await check('')
          store.dispose()
        })

  it('an unnamed leg of an order nobody knows: an agent is not told that it filled, but that this is not known', async () => {
    f = fixture()
    const store = realStore()
    const held = f.broker.hold('A1', { legs: [{ 'instrument-type': 'Equity', symbol: 'AAPL', quantity: '10', 'remaining-quantity': '4', fills: [{ quantity: '6', 'fill-price': '1' }] }] })
    store.observeOrder(mapOrder(held))
    expect(filledText(store.shown(mapOrder(held)))).toBe('')
    const [leg] = (await told(store.shown(mapOrder(held)))).legs
    expect(leg).toMatchObject({ symbol: 'AAPL', quantity: 10, fillsNote: expect.stringContaining('are not known') })
    expect([leg!.fills, leg!.remainingQuantity]).toEqual([undefined, undefined])
    store.dispose()
  })

  /** how the order reads with 2 of the call on record: a report that is the record now says the size, too */
  it.each([['Live', '2 filled'], ['Filled', '2 of 20 filled'], ['Cancelled', '2 of 20 filled']])('two legs without a symbol that may each be the other, %s: they count nowhere until the full answer, and what was known before stays', async (status, count) => {
    f = fixture()
    const store = realStore()
    const names = [CALL, PUT].map((symbol) => ({ 'instrument-type': 'Equity Option', symbol, action: 'Buy to Open', quantity: '10' }))
    const held = f.broker.hold('A1', { legs: names.map((l) => ({ ...l, 'remaining-quantity': '10' })) })
    const see = (later: number, legs: object[], mark?: never, status = 'Live') => store.observeOrder(mapOrder({ ...held, status, 'updated-at': held['updated-at'] + later, legs } as never), mark)
    see(1, names.map((l, i) => ({ ...l, 'remaining-quantity': i ? '10' : '8' })))
    see(2, names.map((l) => ({ ...l, symbol: undefined, 'remaining-quantity': status === 'Filled' ? '0' : '4' })), undefined, status)
    const o = () => store.shown(mapOrder(held))
    expect(o().uncertain).toBeString()
    expect(f.engine.knownFills('A1', o().id).filter((x) => x.filled)).toEqual([{ leg: `Buy to Open ${CALL}`, filled: 2 }])
    expect(filledText(o())).toBe(count)
    expect((await told(o())).executed).toEqual([2, 0])
    see(3, names.map((l) => ({ ...l, 'remaining-quantity': '4' })), store.readMark as never, status === 'Filled' ? 'Cancelled' : status)
    expect(o().uncertain).toBeUndefined()
    expect(filledText(o())).toBe('12 of 20 filled')
    store.dispose()
  })

  it('a first report without the instrument type still says which leg it is: what filled counts and is shown, unconfirmed, and holds back sends', async () => {
    f = fixture()
    const store = realStore()
    const [held, sent] = [f.broker.hold('A1', { legs: [{ ...legs(10, 4, 6)[0], 'instrument-type': undefined }] }), await place()]
    store.observeOrder(mapOrder(held))
    const o = store.shown(mapOrder(held))
    expect([filledText(o), orderStatusText(o)]).toEqual(['6 filled', 'Live, unconfirmed'])
    expect(f.engine.knownFills('A1', o.id)).toEqual([{ leg: 'Buy to Open AAPL', filled: 6 }])
    expect((await told(o)).legs[0]).toMatchObject({ remainingQuantity: 4, fills: [{ price: 1, quantity: 6 }] })
    expect(await submit(sent)).toMatchObject({ outcome: 'refused', error: expect.stringContaining(`reports of order #${o.id} disagree: one can't be read (instrument-type)`) })
    expect(f.broker.transmits).toEqual([])
    store.dispose()
  })

  /** What a report can lack or say wrongly, in the order or in the leg it names. */
  const UNREADABLE: Record<string, { order?: object; leg?: object }> = {
    'instrument type': { leg: { 'instrument-type': undefined } },
    action: { leg: { action: undefined } },
    symbol: { leg: { symbol: undefined } },
    'remaining quantity': { leg: { 'remaining-quantity': 'x' } },
    fills: { leg: { fills: 'x' } },
    price: { order: { price: undefined } },
    'order type': { order: { 'order-type': undefined } },
    'time in force': { order: { 'time-in-force': undefined } },
    'cancellable flag': { order: { cancellable: 'x' } }
  }
  it.each(['nothing', ...Object.keys(UNREADABLE)])('4 of 10 filled on each of two legs, then Filled with one leg only, whose %s cannot be read: the other leg filled too only if all of the report could be read', (field) => {
    f = fixture()
    const store = realStore()
    const both = (left: string) => [CALL, PUT].map((symbol) => ({ 'instrument-type': 'Equity Option', symbol, action: 'Buy to Open', quantity: '10', 'remaining-quantity': left }))
    const held = f.broker.hold('A1', { legs: both('6') })
    const see = (later: number, over: object, mark?: number) => store.observeOrder(mapOrder({ ...held, 'updated-at': held['updated-at'] + later, ...over }), mark)
    const o = () => store.shown(mapOrder(held))
    /** what is on record of the call and the put, and what is shown of both */
    const filled = () => [...[CALL, PUT].map((s) => f.engine.reconciler.executed('A1', s)), executedOf(wholeOrder(o()))]
    see(0, {})
    expect(filled()).toEqual([4, 4, 8])
    const { order, leg } = UNREADABLE[field] ?? {}
    // Without its symbol the leg can be either of the two, so not even what it says itself counts.
    see(1, { status: 'Filled', legs: [{ ...both('0')[0], ...leg }], ...order })
    expect(filled()).toEqual(field === 'nothing' ? [10, 10, 20] : field === 'symbol' ? [4, 4, 8] : [10, 4, 14])
    expect(orderStatusText(o())).toBe('Filled, unconfirmed')
    see(2, { status: 'Filled', legs: both('0') }, store.readMark)
    expect(filled()).toEqual([10, 10, 20])
    expect(orderStatusText(o())).toBe('Filled')
    store.dispose()
  })

  it('a leg that was identified still holds back sends in every symbol, as its report does not say which one it is in', () => {
    f = fixture()
    const store = realStore()
    const held = f.broker.hold('A1', { legs: legs(10, 10) })
    store.observeOrder(mapOrder(held))
    store.observeOrder(mapOrder({ ...held, 'updated-at': held['updated-at'] + 1, status: 'Cancelled', legs: [{ ...legs(10, 4)[0], symbol: undefined }] }))
    expect(orderStatusText(store.shown(mapOrder(held)))).toBe('Cancelled, 6 of 10 filled, unconfirmed')
    expect(store.uncertainIn('MSFT').length).toBe(1)
    store.dispose()
  })

  it('fills an earlier version saved without a leg\'s full name are not counted beside those of that leg', () => {
    f = fixture()
    const store = realStore()
    const held = f.broker.hold('A1', { legs: legs(10, 4) })
    store.observeOrder(mapOrder(held))
    for (const leg of ['Buy to Open undefined', 'undefined AAPL']) f.store.db.run('INSERT INTO order_fills SELECT env, account, order_id, ?, filled FROM order_fills LIMIT 1', [leg])
    expect(f.engine.knownFills('A1', String(held.id))).toEqual([{ leg: 'Buy to Open AAPL', filled: 6 }])
    store.dispose()
  })

  it("an exit whose first report is Filled without the action is as much in doubt in the bracket's record as in the account", async () => {
    f = fixture()
    const store = realStore()
    const { id } = await submit(await bracket())
    const exit = rawOrder({ 'complex-order-id': 77, 'complex-order-tag': 'OTOCO::order', status: 'Filled', legs: [{ ...legs(10, 0)[0], action: undefined }] })
    store.observeOrder(mapOrder(exit))
    const doubt = store.shown(mapOrder(exit)).uncertain
    expect(doubt).toBeString()
    expect(f.published.filter((v) => v.id === id).at(-1)!.broker!.orders.find((o) => o.id === String(exit.id))).toMatchObject({ status: 'Filled', uncertain: doubt })
    store.dispose()
  })

  it('a scan that returns after the cancel settled still tells both cancels of the fill', async () => {
    f = fixture()
    const store = realStore()
    const held = f.broker.hold('A1', { legs: legs(10, 10) })
    const [a, b] = await twoCancels(held)
    const version = (status: string, remaining: number, later: number) => mapOrder({ ...held, status, 'updated-at': held['updated-at'] + later, legs: legs(10, remaining) })
    const end = version('Cancelled', 0, 3)
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    f.broker.scanOrders = async () => {
      await gate
      return { live: { complete: true, orders: [version('Live', 6, 1)] }, history: { complete: true, orders: [end] } }
    }
    let checked: Promise<unknown> | undefined
    f.broker.script = () => {
      checked = f.engine.recheck(a.id)
      store.observeOrder(end)
      return { kind: 'acknowledged', orderId: String(held.id), orders: [end] }
    }
    await submit(b)
    release()
    await checked
    for (const id of [a.id, b.id]) {
      expect(view(id).broker).toMatchObject(both)
      expect(f.published.filter((v) => v.id === id).at(-1)!.broker).toMatchObject(both)
    }
    store.dispose()
  })

  it('a fill only the last read before sending shows is kept, though a newer version without it wins', async () => {
    f = fixture()
    const store = realStore()
    const held = f.broker.hold('A1', { legs: legs(10, 10) })
    const [a, b] = await twoCancels(held)
    const at = (later: number, over: object) => mapOrder({ ...held, 'updated-at': held['updated-at'] + later, ...over })
    f.broker.getOrder = async () => {
      store.observeOrder(at(2, { legs: [{ ...legs(10, 0)[0], 'remaining-quantity': undefined }] }))
      return at(1, { legs: legs(10, 6, 4) })
    }
    const end = at(3, { status: 'Cancelled', legs: legs(10, 0) })
    f.broker.script = () => {
      store.observeOrder(end)
      return { kind: 'acknowledged', orderId: String(held.id), orders: [end] }
    }
    await submit(b)
    for (const id of [a.id, b.id]) expect(view(id).broker).toMatchObject(both)
    store.dispose()
  })

  it('an order seen filling before any cancel existed, and one that ended Cancelled though all of it filled', async () => {
    f = fixture()
    noScans()
    const held = f.broker.hold('A1', { legs: legs(10, 10) })
    f.engine.onOrders('A1', [mapOrder({ ...held, legs: legs(10, 6, 4) })])
    const c = await cancel(held)
    f.engine.onOrders('A1', [mapOrder({ ...held, legs: legs(10, 0, 10) })])
    await expect(f.engine.prepareCancel(me, { accountNumber: 'A1', orderId: String(held.id) })).rejects.toThrow(/is already Filled/)
    stream(held, { status: 'Cancelled', 'updated-at': Date.now() + 50, legs: legs(10, 0) })
    expect(view(c.id).broker).toMatchObject({ cancelResult: 'filled', orders: [{ filledQuantity: 10 }] })
  })

  it('a fill seen while the database refuses writes is recorded once it accepts them', async () => {
    f = fixture()
    noScans()
    const held = f.broker.hold('A1', { legs: legs(10, 10) })
    const c = await cancel(held)
    f.store.db.exec("CREATE TRIGGER full BEFORE INSERT ON order_fills BEGIN SELECT RAISE(ABORT, 'disk full'); END")
    f.engine.onOrders('A1', [mapOrder({ ...held, legs: legs(10, 6) })])
    f.store.db.exec('DROP TRIGGER full')
    await until(() => view(c.id).broker?.orders[0].filledQuantity === 4, 2000, 'the fill')
  })

  it('a fill that cannot be recorded during a DELETE is in its result, in the earlier cancel, and still there after a restart', async () => {
    f = fixture()
    const store = realStore()
    const two = (a: number, b: number) => [legs(10, a)[0], { ...legs(10, b)[0], symbol: 'MSFT' }]
    const held = f.broker.hold('A1', { legs: two(10, 10) })
    const at = (later: number, status: string, a: number, b: number) => mapOrder({ ...held, status, 'updated-at': held['updated-at'] + later, legs: two(a, b) })
    const partial = (filledQuantity: number) => ({ cancelResult: 'partial', orders: [{ status: 'Cancelled', filledQuantity }] })
    // one share is recorded, and more of that leg and the other one can't be
    store.observeOrder(at(1, 'Live', 9, 10))
    const [a, b] = await twoCancels(held)
    const end = at(4, 'Cancelled', 0, 0)
    f.broker.script = () => {
      f.store.db.exec("CREATE TRIGGER full BEFORE INSERT ON order_fills BEGIN SELECT RAISE(ABORT, 'disk full'); END")
      store.observeOrder(at(2, 'Live', 6, 10))
      store.observeOrder(at(3, 'Live', 10, 7))
      store.observeOrder(end)
      return { kind: 'acknowledged', orderId: String(held.id), orders: [end] }
    }
    expect((await submit(b)).broker).toMatchObject(partial(7))
    for (const id of [a.id, b.id]) expect(f.published.filter((v) => v.id === id).at(-1)!.broker).toMatchObject(partial(7))
    expect(f.engine.reconciler.isTracked(b.id)).toBe(true)
    f.engine.stop()
    f.store.db.exec('DROP TRIGGER full')
    const next = f.restart()
    next.onOrder('A1', end)
    for (const id of [a.id, b.id]) expect(next.view(id)!.broker).toMatchObject(partial(7))
    store.dispose()
  })

  it('a quantity only the intent still holds after a restart is not lowered by an end that shows less of it', async () => {
    f = fixture()
    noScans()
    const held = f.broker.hold('A1', { legs: legs(10, 10) })
    const c = await cancel(held)
    f.store.db.exec("CREATE TRIGGER full BEFORE INSERT ON order_fills BEGIN SELECT RAISE(ABORT, 'disk full'); END")
    stream(held, { legs: legs(10, 6) })
    expect(view(c.id).broker!.orders[0].filledQuantity).toBe(4)
    f.engine.stop()
    f.store.db.exec('DROP TRIGGER full')
    const next = f.restart()
    next.onOrder('A1', mapOrder({ ...held, status: 'Cancelled', 'updated-at': held['updated-at'] + 5, legs: legs(10, 0, 2) }))
    expect(next.view(c.id)!.broker).toMatchObject({ cancelResult: 'partial', orders: [{ status: 'Cancelled', filledQuantity: 4 }] })
  })

  for (const more of [false, true])
    it(`after a restart, another cancel of the order knows the fill that could not be recorded${more ? ', and adds what another leg fills later' : ''}`, async () => {
      f = fixture()
      const two = (a: number | undefined, b: number) => [{ ...legs(10, 10)[0], 'remaining-quantity': a }, { ...legs(10, b)[0], symbol: 'MSFT' }]
      const held = f.broker.hold('A1', { legs: two(10, 10) })
      const at = (later: number, status: string, a: number | undefined, b: number) => mapOrder({ ...held, status, 'updated-at': held['updated-at'] + later, legs: two(a, b) })
      const first = at(1, 'Live', 6, 10)
      f.broker.script = () => {
        f.store.db.exec("CREATE TRIGGER full BEFORE INSERT ON order_fills BEGIN SELECT RAISE(ABORT, 'disk full'); END")
        f.engine.onOrder('A1', first)
        return lost()
      }
      const a = await cancel(held)
      expect(f.alarms.filter((x) => x.level === 'critical' && /Could not save what filled/.test(x.message))).toHaveLength(1)
      f.engine.stop()
      // a second restart, with the database still refusing, changes nothing
      f.restart().stop()
      f.store.db.exec('DROP TRIGGER full')
      const next = f.restart()
      next.reconciler.stop()
      const store = new AccountStore('A1', null as never, null as never, () => [], () => {})
      store.fills = next.orderBook('A1')
      store.onOrder = (o) => next.onOrder('A1', o)
      f.broker.stores.set('A1', store as never)
      const end = at(3, 'Cancelled', 0, 0)
      Object.assign(held, { 'updated-at': held['updated-at'] + 2, legs: two(undefined, more ? 7 : 10) })
      expect((await next.recheck(a.id)).cancelAgain).toBeDefined()
      const b = await next.prepareCancelAgain(me, { accountNumber: 'A1', intentId: a.id, clientRequestId: 'b' })
      f.broker.script = () => {
        store.observeOrder(end)
        return { kind: 'acknowledged', orderId: end.id, orders: [end] }
      }
      const partial = { cancelResult: 'partial', orders: [{ filledQuantity: more ? 7 : 4 }] }
      expect((await next.submit(me, { intentId: b.id, accountNumber: 'A1' })).broker).toMatchObject(partial)
      for (const id of [a.id, b.id]) {
        expect(next.view(id)!.broker).toMatchObject(partial)
        expect(next.view(id)!.broker!.orders[0].unsavedFills).toBeUndefined()
      }
      expect(next.intents.fills('mock', 'A1', end.id).reduce((n, l) => n + l.filled, 0)).toBe(more ? 7 : 4)
      store.dispose()
    })

  // The same answers in any order, through any call, with cancels being
  // prepared, sent, refused and settled around them.
  for (let seed = 1; seed <= 60; seed++)
    it(`any order of the same answers ends at the same quantity for every intent (seed ${seed})`, async () => {
      let x = seed * 2654435761
      const rnd = (n: number) => {
        x = (Math.imul(x ^ (x >>> 15), 2246822519) + 0x9e3779b9) >>> 0
        return x % n
      }
      f = fixture()
      const store = realStore()
      const answer = (o: Order) => ({ kind: 'acknowledged' as const, orderId: o.id, orders: [o] })
      let raw: any
      f.broker.script = (op) => answer(mapOrder((raw = rawOrder({ 'external-identifier': (op as any).body['external-identifier'] }))))
      const pair = (a: object, b: object) => [{ ...legs(10, 10)[0], ...a }, { ...legs(10, 10)[0], symbol: 'MSFT', ...b }]
      const left = (n: number | undefined) => ({ 'remaining-quantity': n })
      const fill = (n: number) => ({ fills: [{ 'fill-price': '1', quantity: String(n) }] })
      await submit(await place())
      const version = (later: number, status: string, legs: unknown) => mapOrder({ ...raw, status, 'updated-at': raw['updated-at'] + later, legs })
      const base = version(0, 'Live', pair({}, {}))
      // 4 of the first leg and 3 of the second are only ever shown apart, by versions that lose to later ones.
      const pending = [
        version(1, 'Live', pair(left(6), {})),
        version(2, 'Live', pair({}, left(7))),
        version(3, 'Live', pair(left(undefined), { ...left(undefined), ...fill(2) })),
        version(4, 'Cancel Requested', pair({}, {})),
        version(5, 'Cancelled', pair(left(0), left(0)))
      ]
      store.observeOrder(base)
      f.broker.getOrder = async () => base
      let n = 0
      const prepare = () => f.engine.prepareCancel(me, { accountNumber: 'A1', orderId: base.id, clientRequestId: `r${n++}` }).catch(() => undefined)
      await prepare() // later ones are refused once the end is known
      const scans: Promise<void>[] = []
      const releases: (() => void)[] = []
      while (pending.length) {
        const o = pending.splice(rnd(pending.length), 1)[0]
        let delivered = false
        const now = () => ((delivered = true), o)
        const how = rnd(4)
        if (rnd(3) === 0) await prepare()
        if (how === 0) {
          f.broker.getOrder = async () => now()
          await prepare()
          f.broker.getOrder = async () => base
        } else if (how === 1) {
          // answered now, or only after what comes next
          const gate = rnd(2) ? new Promise<void>((r) => releases.push(r)) : undefined
          f.broker.scanOrders = async () => {
            delivered = true
            await gate
            return { live: { complete: true, orders: [o] }, history: { complete: true, orders: [] } }
          }
          const scan = f.engine.reconciler.scan('A1')
          scans.push(scan)
          if (!gate && !releases.length) await scan
        } else if (how === 2) {
          const c = await prepare()
          f.broker.script = () => (rnd(3) ? answer(now()) : lost())
          if (c) await submit(c)
        }
        if (!delivered) {
          f.engine.onOrders('A1', [o])
          store.observeOrder(o)
        }
        if (rnd(3) === 0) for (const r of releases.splice(0)) r()
      }
      for (const r of releases) r()
      await Promise.all(scans)
      await prepare()
      const all = f.engine.list({ limit: 100 })
      expect(all.length).toBeGreaterThan(1)
      for (const i of all) {
        expect([i.operation, i.outcome, i.broker?.orders.find((b) => b.id === base.id)?.filledQuantity]).toEqual([i.operation, i.outcome, 7])
        const last = f.published.filter((v) => v.id === i.id).at(-1)
        if (last) expect(last.broker?.orders.find((b) => b.id === base.id)?.filledQuantity).toBe(7)
      }
      store.dispose()
    })
})

describe("a cancel's targets are the orders its review listed", () => {
  const refused = () => ({ kind: 'rejected' as const, status: 422, errors: [], message: 'Not cancellable' })
  const answers = { rejected: refused, accepted: () => ({ kind: 'acknowledged' as const, complexOrderId: '88', orders: [] }), unknown: lost }
  const entries = { filled: { status: 'Filled' }, 'partly filled': { status: 'Cancelled', legs: legs(10, 0, 4) } }

  for (const [entry, over] of Object.entries(entries))
    for (const [answer, script] of Object.entries(answers))
      for (const how of ['a read of the group', 'a scan', 'the stream', 'a restart'])
        it(`both exits expired, the entry had ${entry} before: a cancel answered ${answer} learns it from ${how}`, async () => {
          f = fixture()
          f.engine.reconciler.stop()
          const trigger = member('trigger-order', 'Filled')
          Object.assign(trigger, over)
          const exits = [member('order', 'Live'), member('order', 'Live')]
          const read = f.broker.getComplexOrder.bind(f.broker)
          const expire = () => exits.forEach((e) => Object.assign(e, { status: 'Expired', 'updated-at': e['updated-at'] + 5 }))
          f.broker.script = () => {
            f.broker.getComplexOrder = async () => Promise.reject(new Error('timeout'))
            return script()
          }
          const c = await cancelGroup()
          expect(c.summary[0]).not.toContain(String(trigger.id))
          let engine = f.engine
          if (how === 'a restart') {
            engine.stop()
            engine = f.restart()
            engine.reconciler.stop()
          }
          expire()
          if (how === 'the stream') for (const o of [trigger, ...exits]) engine.onOrder('A1', mapOrder({ ...o, 'updated-at': o['updated-at'] + 1 }))
          else if (how === 'a read of the group') {
            f.broker.getComplexOrder = read
            await engine.reconciler.readTargets(engine.intents.get(c.id)!)
          } else await engine.recheck(c.id)
          // and whatever is heard of the entry later
          engine.onOrder('A1', mapOrder({ ...trigger, 'updated-at': trigger['updated-at'] + 100 }))
          const now = engine.view(c.id)!
          expect(now.broker).toMatchObject({ cancelResult: 'other', orders: exits.map((e) => ({ id: String(e.id), status: 'Expired' })) })
          expect(now.broker!.orders.some((o) => o.filledQuantity)).toBe(false)
          expect(now.outcome).toBe(answer === 'unknown' ? 'settled' : (answer as 'rejected' | 'accepted'))
        })

  it('an entry an earlier version had added to the result is taken out again', async () => {
    f = fixture()
    f.engine.reconciler.stop()
    const trigger = member('trigger-order', 'Filled')
    const exits = [member('order', 'Live'), member('order', 'Live')]
    f.broker.script = lost
    const c = await cancelGroup()
    f.engine.stop()
    f.store.db.query("UPDATE intents SET broker = json_insert(broker, '$.orders[#]', json(?)) WHERE id = ?").run(JSON.stringify({ id: String(trigger.id), status: 'Filled', role: 'target' }), c.id)
    for (const e of exits) Object.assign(e, { status: 'Expired', 'updated-at': e['updated-at'] + 5 })
    const next = f.restart()
    next.reconciler.stop()
    expect((await next.recheck(c.id)).broker).toMatchObject({ cancelResult: 'other', orders: [{ status: 'Expired' }, { status: 'Expired' }] })
  })

  it('an entry partly filled and still open at the review is a target, with its fill', async () => {
    f = fixture()
    noScans()
    const trigger = member('trigger-order', 'Live')
    Object.assign(trigger, { legs: legs(10, 6, 4) })
    const all = [trigger, member('order', 'Contingent'), member('order', 'Contingent')]
    f.broker.script = () => ({ kind: 'acknowledged', complexOrderId: '88', orders: [] })
    const c = await cancelGroup()
    for (const o of all) stream(o, { status: 'Cancelled' })
    expect(view(c.id).broker).toMatchObject({ cancelResult: 'mixed', orders: [{ id: String(trigger.id), filledQuantity: 4 }, {}, {}] })
  })

  it('an order the group got later does not end the offer of another cancel, whose review lists it; one more after that and nothing is sent', async () => {
    f = fixture()
    f.engine.reconciler.stop()
    member('trigger-order', 'Filled')
    const exits = [member('order', 'Live'), member('order', 'Live')]
    f.broker.script = lost
    const c = await cancelGroup()
    const added = member('order', 'Live')
    expect((await f.engine.recheck(c.id)).cancelAgain).toBeDefined()
    expect(view(c.id).broker!.orders.map((o) => o.role)).toEqual(['target', 'target', 'member'])
    const again = await f.engine.prepareCancelAgain(me, { accountNumber: 'A1', intentId: c.id, clientRequestId: 'again' })
    for (const o of [...exits, added]) expect(again.summary.join()).toContain(`#${o.id}`)
    member('order', 'Live')
    expect((await submit(again)).outcome).toBe('refused')
    expect(f.broker.transmits).toHaveLength(1)
  })

  it('an exit changed after the review: while the order that replaced it works, the group is not cancelled', async () => {
    f = fixture()
    noScans()
    const exits = [member('order', 'Live'), member('order', 'Live')]
    f.broker.script = lost
    const c = await cancelGroup()
    stream(exits[0], { status: 'Cancelled' })
    const replacement = member('order', 'Live')
    stream(replacement, {})
    expect(view(c.id)).toMatchObject({ outcome: 'unknown' })
    stream(exits[1], { status: 'Cancelled' })
    expect(view(c.id)).toMatchObject({ outcome: 'unknown', error: expect.stringContaining(`#${replacement.id}`) })
    expect(view(c.id).broker!.cancelResult).toBeUndefined()
    expect(view(c.id).broker!.orders.filter((o) => o.role === 'target').map((o) => o.id)).toEqual(exits.map((e) => String(e.id)))
    stream(replacement, { status: 'Cancelled' })
    expect(view(c.id)).toMatchObject({ outcome: 'accepted', broker: { cancelResult: 'cancelled' } })
  })
})

describe('in words, a cancel claims only what the final status of each order says', () => {
  const REST = { Cancelled: 'cancelled', Expired: 'expired', Rejected: 'rejected', Removed: 'removed', 'Partially Removed': 'partially removed', Filled: '' }
  it('every status an order can end with is covered', () => expect(Object.keys(REST).sort()).toEqual([...TERMINAL_STATUSES].sort()))

  for (const [status, rest] of Object.entries(REST))
    for (const filled of [0, 4, 10]) {
      const whole = filled === 10 || status === 'Filled'
      const ended = (o: any) => `#${o.id} ${whole ? 'filled 10 of 10 (Filled)' : filled ? `filled ${filled} of 10 (${status})` : status}`
      const end = (o: any) => stream(o, { status, legs: legs(10, 0, filled) })

      for (const answer of ['lost', 'taken'])
        it(`one order, ${filled} of 10 filled, then ${status}; the answer to its cancel was ${answer}`, async () => {
          f = fixture()
          f.engine.reconciler.stop()
          noScans()
          const o = f.broker.hold('A1', { legs: legs(10, 10) })
          if (answer === 'lost') f.broker.script = lost
          const c = await cancel(o)
          end(o)
          const words = whole ? 'FILLED before the cancel took effect' : filled ? `partly filled, rest ${rest}` : status === 'Cancelled' ? 'cancelled' : 'ended without a confirmed cancel'
          expect(cancelResultText(view(c.id))).toBe(`${words} · ${ended(o)}`)
        })

      it(`a group: one ${status} with ${filled} of 10 filled, the other cancelled`, async () => {
        f = fixture()
        f.engine.reconciler.stop()
        noScans()
        const [a, b] = [member('order', 'Live'), member('order', 'Live')]
        for (const o of [a, b]) Object.assign(o, { legs: legs(10, 10) })
        f.broker.script = lost
        const c = await cancelGroup()
        end(a)
        stream(b, { status: 'Cancelled', legs: legs(10, 0) })
        const words = status === 'Cancelled' && !filled ? 'cancelled' : 'the orders ended differently'
        expect(cancelResultText(view(c.id))).toBe(`${words} · ${ended(a)} · #${b.id} Cancelled${whole || filled ? ' · check positions' : ''}`)
      })
    }

  for (const status of ['Expired', 'Rejected', 'Removed', 'Partially Removed'])
    it(`a group that ended ${status} is not called cancelled`, async () => {
      f = fixture()
      f.engine.reconciler.stop()
      noScans()
      const both = [member('order', 'Live'), member('order', 'Live')]
      f.broker.script = lost
      const c = await cancelGroup()
      for (const o of both) stream(o, { status })
      expect(cancelResultText(view(c.id))).toBe(`ended without a confirmed cancel · ${both.map((o) => `#${o.id} ${status}`).join(' · ')}`)
    })
})

describe('S8: a late write never undoes newer evidence', () => {
  it('a fill that arrives while the bracket group is fetched stays', async () => {
    f = fixture()
    const i = await bracket()
    const trigger = rawOrder({ 'external-identifier': i.externalIdentifier, 'complex-order-id': 88, 'complex-order-tag': 'OTOCO::trigger-order' })
    const stale = [mapOrder(trigger), mapOrder(rawOrder({ 'complex-order-id': 88, 'complex-order-tag': 'OTOCO::order', status: 'Contingent' }))]
    f.broker.script = () => ({ kind: 'unknown', reason: 'timeout' })
    let answer: (() => void) | undefined
    f.broker.getComplexOrder = (_a, id) => new Promise((r) => (answer = () => r({ id, orders: stale })))
    f.broker.held.get('A1')!.push(trigger)
    await submit(i)
    await until(() => answer, 3000, 'group fetch')
    stream(trigger, { status: 'Filled', legs: legs(1, 0, 1) })
    answer!()
    await until(() => view(i.id).broker?.orders.some((o) => o.role === 'exit'), 1000, 'exits')
    expect(view(i.id).broker!.orders.find((o) => o.role === 'trigger')).toMatchObject({ status: 'Filled', filledQuantity: 1 })
  })

  const failFirstFinish = () => {
    const finish = f.engine.intents.finish
    f.engine.intents.finish = () => {
      f.engine.intents.finish = finish
      throw new Error('disk I/O error')
    }
  }
  const saved = (id: string) => until(() => /saved on retry/.test(view(id).alarm ?? ''), 3000, 'the retry')

  it('a fill between a failed save of a cancel and its retry stays', async () => {
    f = fixture()
    noScans()
    const held = f.broker.hold('A1')
    f.broker.script = () => ({ kind: 'unknown', reason: 'timeout' })
    failFirstFinish()
    const c = await cancel(held)
    stream(held, { status: 'Filled', legs: legs(1, 0, 1) })
    expect(view(c.id).broker?.cancelResult).toBe('filled')
    await saved(c.id)
    expect(view(c.id)).toMatchObject({ outcome: 'settled', broker: { status: 'Filled', cancelResult: 'filled' } })
    expect(view(c.id).error).toMatch(/filled before/)
  })

  it('a fill between a failed save of a placement and its retry stays', async () => {
    f = fixture()
    noScans()
    failFirstFinish()
    const r = await submit(await place())
    stream(f.broker.held.get('A1')![0], { status: 'Filled', legs: legs(1, 0, 1) })
    await saved(r.id)
    expect(view(r.id)).toMatchObject({ outcome: 'accepted', broker: { orderId: r.broker!.orderId, status: 'Filled', orders: [{ filledQuantity: 1 }] } })
  })
})

describe('S9: two orders with one identifier raise the alarm', () => {
  const filled = (ext: string | undefined) => rawOrder({ 'external-identifier': ext, status: 'Filled', legs: legs(1, 0, 1) })

  it('both already known when the answer is lost', async () => {
    f = fixture()
    noScans()
    const i = await place()
    f.broker.script = () => {
      for (let n = 0; n < 2; n++) f.broker.store('A1').observeOrder(mapOrder(filled(i.externalIdentifier)))
      return { kind: 'unknown', reason: 'timeout' }
    }
    const r = await submit(i)
    expect(duplicates()).toHaveLength(1)
    expect(r.alarm).toMatch(/2 orders carry/)
    expect(view(i.id).alarm).toMatch(/2 orders carry/)
  })

  for (const answer of ['lost', 'accepted'] as const)
    it(`one by one, after the first is done (answer ${answer})`, async () => {
      f = fixture()
      noScans()
      const i = await place()
      if (answer === 'lost') f.broker.script = () => ({ kind: 'unknown', reason: 'timeout' })
      await submit(i)
      stream(f.broker.held.get('A1')![0] ?? filled(i.externalIdentifier), { status: 'Filled' })
      expect(view(i.id).outcome).toBe('accepted')
      expect(f.engine.reconciler.isTracked(i.id)).toBe(false)
      expect(duplicates()).toHaveLength(0)
      const second = filled(i.externalIdentifier)
      stream(second, { status: 'Live' })
      expect(duplicates()).toHaveLength(1)
      expect(view(i.id).alarm).toContain(String(second.id))
      // it is followed like any order of ours, and not reported again
      stream(second, { status: 'Filled' })
      expect(view(i.id).broker!.orders.map((o) => o.status)).toEqual(['Filled', 'Filled'])
      expect(duplicates()).toHaveLength(1)
    })

  it('the exits of our own bracket raise none, tagged or not', async () => {
    f = fixture()
    noScans()
    const i = await bracket()
    const r = await submit(i)
    expect(r.outcome).toBe('accepted')
    for (const tag of ['OTOCO::order', undefined]) stream(rawOrder({ 'external-identifier': i.externalIdentifier, 'complex-order-id': 77, 'complex-order-tag': tag }), { status: 'Contingent' })
    expect(view(i.id).broker!.orders.map((o) => o.role)).toEqual(['trigger', 'exit', 'exit'])
    expect(duplicates()).toHaveLength(0)
    // a second bracket with our identifier does
    stream(rawOrder({ 'external-identifier': i.externalIdentifier, 'complex-order-id': 78, 'complex-order-tag': 'OTOCO::trigger-order' }), { status: 'Live' })
    expect(duplicates()).toHaveLength(1)
  })
})
