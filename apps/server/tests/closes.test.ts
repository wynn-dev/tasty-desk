import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mapOrder } from '@tasty-desk/core'
import { intentContent } from '@tasty-desk/protocol'
import type { LegAction, OrderIntent, OrderRequest, Position } from '@tasty-desk/core/types'
import { device, fixture, type Fixture } from './fakeBroker'
import { pairClient, startServer, type Harness } from './helpers'

// A review states what the order does to the position. An order that takes from
// it is sent only while that is still true, so a close never opens the opposite.

let f!: Fixture
let h: Harness | undefined
afterEach(async () => {
  f?.close()
  await h?.close()
  h = undefined
})

const ES = '/ESZ6'
const me = device()
const order = (action: LegAction, quantity = 1, symbol = '/ES', price = 6000): OrderRequest => ({
  orderType: 'Limit',
  timeInForce: 'Day',
  price,
  priceEffect: action.startsWith('Buy') ? 'Debit' : 'Credit',
  legs: [{ instrumentType: symbol.startsWith('/') ? 'Future' : 'Equity', symbol, quantity, action }]
})
const hold = (qty: number, symbol = ES) => f.broker.store('A1').positions.set(symbol, qty)
const close = (o: OrderRequest = order('Sell')) => f.engine.preview(me, { accountNumber: 'A1', order: o, closes: true })
const send = (i: OrderIntent, p = me) => f.engine.submit(p, { intentId: i.id, accountNumber: 'A1' })
/** a working order at tastytrade, as an order of `order()` would be there */
const working = (over: Record<string, unknown> = {}, action: LegAction = 'Sell', quantity = 1, remaining = quantity) =>
  f.broker.hold('A1', { price: '6100.0', 'price-effect': 'Credit', legs: [{ 'instrument-type': 'Future', symbol: ES, quantity: String(quantity), 'remaining-quantity': String(remaining), action, fills: [] }], ...over })
const change = (id: unknown) => f.engine.preview(me, { accountNumber: 'A1', orderId: String(id), changes: { orderType: 'Limit', timeInForce: 'Day', price: 6050, priceEffect: 'Credit' } })

it('a close of a long future another device flattened meanwhile never opens a short (simulator)', async () => {
  h = await startServer()
  const { session } = h.server
  const accountNumber = '5WT00002'
  await new Promise<void>((r) => session.on({ status() {}, account() {}, resynced: (a: string) => a === accountNumber && r() } as never))
  const { client: desktop } = await pairClient(h, ['read', 'preview', 'trade'])
  const { client: phone } = await pairClient(h, ['read', 'preview', 'trade'])
  const sim = session.sim!
  const held = async () => (await session.brokerage!.positions(accountNumber)).find((p) => p.symbol.startsWith('/ES'))?.quantity ?? 0
  const market = (action: LegAction): OrderRequest => ({ orderType: 'Market', timeInForce: 'Day', legs: [{ instrumentType: 'Future', symbol: '/ES', quantity: 1, action }] })
  const sendFrom = async (c: typeof phone, o: OrderRequest, closes?: boolean) => {
    const i = await c.preview({ accountNumber, order: o, closes })
    const r = await c.submitIntent({ accountNumber, intentId: i.id })
    const id = Number(r.broker!.orderId)
    for (let n = 0; n < 200 && session.brokerage!.store(accountNumber).order(String(id))?.status !== 'Filled'; n++) await new Promise((x) => setTimeout(x, 20))
  }
  await sendFrom(phone, market('Buy'))
  expect(await held()).toBe(1)

  const reviewed = await desktop.preview({ accountNumber, order: market('Sell'), closes: true })
  expect(reviewed.review).toBe('reviewed')
  await sendFrom(phone, market('Sell'), true)
  expect(await held()).toBe(0)
  const sent = sim.mutations.length

  const r = await desktop.submitIntent({ accountNumber, intentId: reviewed.id })
  expect(sim.mutations).toHaveLength(sent)
  expect(r.outcome).toBe('refused')
  expect(r.error).toMatch(/You now hold 0 \/ES\w+, so this would open a short/)
  expect(await held()).toBe(0)
}, 30_000)

describe('the server holds a close to the position it closes', () => {
  beforeEach(() => (f = fixture()))

  it('sends a close of what is held, and records and signs what it does', async () => {
    hold(2)
    const i = await close()
    expect(i.effects).toEqual([{ symbol: ES, action: 'Sell', quantity: 1, position: 2, effect: 'reduces' }])
    expect(i.summary).toContain('Closes 1 of long 2 /ESZ6')
    expect(intentContent(i)).toMatchObject({ summary: i.summary, effects: i.effects })
    expect(intentContent({ ...i, effects: undefined })).not.toEqual(intentContent(i))
    expect((await send(i)).outcome).toBe('accepted')
    expect(f.broker.transmits).toHaveLength(1)
  })

  const effects: [number, LegAction, number, string, string][] = [
    [0, 'Sell', 1, 'opens', 'Opens short 1 /ESZ6'],
    [-1, 'Sell', 1, 'adds', 'Adds 1 to short 1 /ESZ6'],
    [3, 'Sell', 1, 'reduces', 'Closes 1 of long 3 /ESZ6'],
    [-2, 'Buy', 2, 'closes', 'Closes short 2 /ESZ6'],
    [1, 'Sell', 3, 'reverses', 'Closes long 1 /ESZ6 and opens short 2']
  ]
  for (const [held, action, quantity, effect, words] of effects)
    it(`a plain ${action} of ${quantity} over ${held}, not said to be a close: ${effect}`, async () => {
      hold(held)
      const i = await f.engine.preview(me, { accountNumber: 'A1', order: order(action, quantity) })
      expect(i.effects).toEqual([{ symbol: ES, action, quantity, position: held, effect } as never])
      expect(i.summary).toContain(words)
      expect((await send(i)).outcome).toBe('accepted')
    })

  it('"to Open" that just opens needs no words, and is sent whatever the position is by then', async () => {
    const i = await f.engine.preview(me, { accountNumber: 'A1', order: order('Buy to Open', 1, 'AAPL', 100) })
    expect(i.effects?.[0].effect).toBe('opens')
    expect(i.summary.join()).not.toContain('Opens')
    hold(3, 'AAPL')
    expect((await send(i)).outcome).toBe('accepted')
  })

  const cases: [string, number, LegAction, number, number, RegExp][] = [
    ['gone', 1, 'Sell', 1, 0, /You now hold 0 \/ESZ6, so this would open a short/],
    ['on the other side', 1, 'Sell', 1, -1, /You now hold -1 \/ESZ6, so this would add to the short/],
    ['smaller than the order', 3, 'Sell', 3, 2, /You now hold 2 \/ESZ6, so this would open a short/],
    ['smaller but still enough', 3, 'Sell', 1, 2, /The \/ESZ6 position changed since review \(3 → 2\)/],
    ['larger', 1, 'Sell', 1, 4, /The \/ESZ6 position changed since review \(1 → 4\)/],
    ['a short that is gone', -1, 'Buy', 1, 0, /You now hold 0 \/ESZ6, so this would open a long/]
  ]
  for (const [what, before, action, quantity, after, why] of cases)
    for (const seen of ['here', 'by tastytrade only'])
      it(`the position is ${what} when it is sent, seen ${seen}`, async () => {
        hold(before)
        const i = await close(order(action, quantity))
        if (seen === 'here') hold(after)
        else f.broker.positions = async (accountNumber) => [{ accountNumber, symbol: ES, quantity: after }] as Position[]
        const r = await send(i)
        expect(f.broker.transmits).toHaveLength(0)
        expect(r.outcome).toBe('refused')
        expect(r.error).toMatch(why)
        expect(r.error).toMatch(/review it again/)
        // a retry of the same review sends nothing either, also once the position is back
        hold(before)
        f.broker.positions = async () => [{ accountNumber: 'A1', symbol: ES, quantity: before }] as Position[]
        expect((await send(i)).outcome).toBe('refused')
        expect(f.broker.transmits).toHaveLength(0)
      })

  it('a review refuses what is not held, what opens, and what is not loaded', async () => {
    await expect(close()).rejects.toThrow(/You hold 0 \/ESZ6, so this would open a short/)
    hold(1)
    await expect(close(order('Sell', 2))).rejects.toThrow(/You hold 1 \/ESZ6/)
    await expect(close(order('Sell to Open', 1, 'AAPL'))).rejects.toThrow(/opens a position/)
    f.broker.positions = async () => []
    await expect(close()).rejects.toThrow(/position here \(1\) is still catching up with tastytrade's \(0\)/)
    f.broker.positions = async () => {
      throw new Error('timeout')
    }
    await expect(close()).rejects.toThrow(/Could not read the positions of account A1.*timeout/)
    f.broker.unsynced.add('A1')
    await expect(close()).rejects.toThrow(/not synchronized/)
  })

  it('positions that cannot be read right before sending refuse it; a stale account keeps the review', async () => {
    hold(1)
    const i = await close()
    f.broker.unsynced.add('A1')
    await expect(send(i)).rejects.toThrow(/not synchronized/)
    f.broker.unsynced.clear()
    f.broker.positions = async () => {
      throw new Error('timeout')
    }
    expect(await send(i)).toMatchObject({ outcome: 'refused', error: expect.stringMatching(/Could not read the positions/) })
    expect(f.broker.transmits).toHaveLength(0)
  })

  it('"to Close" says it by itself, whoever sends it', async () => {
    hold(5, 'AAPL')
    const i = await f.engine.preview(me, { accountNumber: 'A1', order: order('Sell to Close', 5, 'AAPL', 100) })
    hold(4, 'AAPL')
    expect((await send(i)).error).toMatch(/You now hold 4 AAPL/)
    expect(f.broker.transmits).toHaveLength(0)
  })

  it('other working closes count, a partly filled one with what is left', async () => {
    hold(3)
    const i = await close(order('Sell', 2))
    const other = working({}, 'Sell', 2, 1)
    expect((await send(await close(order('Sell', 2)))).outcome).toBe('accepted')
    expect(f.broker.transmits).toHaveLength(1)
    f.broker.store('A1').orders.delete(f.broker.held.get('A1')!.at(-1).id.toString())
    // now 2 are working next to it, as if entered on another device
    working({}, 'Sell', 1)
    const r = await send(i)
    expect(r.outcome).toBe('refused')
    expect(r.error).toContain(`order #${other.id} may already close 1`)
    expect(f.broker.transmits).toHaveLength(1)
  })

  it('the exits of one group count once, waiting exits and orders the other way not at all', async () => {
    hold(2)
    working({ 'complex-order-id': 9, 'complex-order-tag': 'OCO::order' })
    working({ 'complex-order-id': 9, 'complex-order-tag': 'OCO::order' })
    working({ 'complex-order-id': 10, 'complex-order-tag': 'OTOCO::order', status: 'Contingent' })
    working({}, 'Buy')
    expect((await send(await close())).outcome).toBe('accepted')
  })

  it('two devices closing the same position at once send one close', async () => {
    hold(1)
    const phone = device('dev_b')
    const mine = await close()
    const theirs = await f.engine.preview(phone, { accountNumber: 'A1', order: order('Sell'), closes: true })
    let answer = () => {}
    f.broker.script = async (op, b) => {
      await new Promise<void>((r) => (answer = r))
      return b.accept(op)
    }
    const first = send(theirs, phone)
    while (!f.broker.transmits.length) await new Promise((r) => setTimeout(r, 1))
    const r = await send(mine)
    expect(r.error).toMatch(/an order that is being sent may already close 1, so this could open a short/)
    answer()
    expect((await first).outcome).toBe('accepted')
    // accepted, and not listed yet
    await expect(close()).rejects.toThrow(/order #\d+ may already close 1/)
    expect(f.broker.transmits).toHaveLength(1)
  })

  it('a close with an unknown outcome counts until it is acknowledged', async () => {
    hold(1)
    f.broker.script = () => ({ kind: 'unknown', reason: 'timeout' })
    const lost = await send(await close())
    expect(lost.outcome).toBe('unknown')
    await expect(close()).rejects.toThrow(/an order whose outcome is unknown \(.*acknowledge it\) may already close 1/)
    f.engine.acknowledge(lost.id, 'dev_a', 0)
    f.broker.script = null
    expect((await send(await close())).outcome).toBe('accepted')
  })

  it('a fill the position does not show yet refuses it', async () => {
    hold(2)
    const other = working()
    const i = await close()
    Object.assign(other, { status: 'Filled', 'updated-at': Date.now() + 5 })
    other.legs[0]['remaining-quantity'] = '0'
    f.engine.onOrders('A1', [mapOrder(other)])
    expect((await send(i)).error).toMatch(/An order in \/ESZ6 filled since the review/)
    expect(f.broker.transmits).toHaveLength(0)
  })

  it('a new price for a working close is still a close, and its own order does not count against it', async () => {
    hold(1)
    const placed = await send(await close())
    const id = placed.broker!.orderId!
    const raw = f.broker.held.get('A1')!.find((o) => String(o.id) === id)
    Object.assign(raw, { status: 'Live', 'price-effect': 'Credit', legs: [{ 'instrument-type': 'Future', symbol: ES, quantity: '1', 'remaining-quantity': '1', action: 'Sell', fills: [] }] })
    f.broker.store('A1').orders.set(id, mapOrder(raw))

    const i = await change(id)
    expect(i.effects).toEqual([{ symbol: ES, action: 'Sell', quantity: 1, position: 1, effect: 'closes' }])
    hold(0)
    expect((await send(i)).error).toMatch(/You now hold 0 \/ESZ6, so this would open a short/)
    expect(f.broker.transmits).toHaveLength(1)
    hold(1)
    // nor does another exit: the change closes no more than its order did
    working()
    expect((await send(await change(id))).outcome).toBe('accepted')
  })

  it('the change of an exit that waits for its entry can be reviewed, but is not sent once the entry filled', async () => {
    const exit = working({ status: 'Contingent', 'complex-order-id': 9 })
    const i = await change(exit.id)
    expect(i.effects).toBeUndefined()
    hold(1)
    Object.assign(exit, { status: 'Live', 'updated-at': Date.now() + 5 })
    f.engine.onOrders('A1', [mapOrder(exit)])
    f.broker.store('A1').orders.set(String(exit.id), mapOrder(exit))
    expect((await send(i)).error).toMatch(/not known when it was reviewed/)
    expect(f.broker.transmits).toHaveLength(0)
  })

  it('a plain order over a position other orders close too is warned about, and sent', async () => {
    hold(1)
    working()
    const i = await f.engine.preview(me, { accountNumber: 'A1', order: order('Sell') })
    expect(i.warnings).toContainEqual({ code: 'also_closing', message: expect.stringMatching(/order #\d+ may already close 1, so this could open a short/) })
    expect((await send(i)).outcome).toBe('accepted')
  })

  it('one request id is one answer to "is this a close"', async () => {
    hold(1)
    await f.engine.preview(me, { accountNumber: 'A1', order: order('Sell'), clientRequestId: 'r1' })
    await expect(f.engine.preview(me, { accountNumber: 'A1', order: order('Sell'), closes: true, clientRequestId: 'r1' })).rejects.toThrow(/different request/)
  })
})

// Effect at review × what happened by the send × every way an order goes out.
describe('an order that reduced at review never ends beyond zero', () => {
  beforeEach(() => (f = fixture()))

  const exit = { 'complex-order-id': 9, 'complex-order-tag': 'OTOCO::order' }
  const ways: Record<string, (q: number) => Promise<OrderIntent>> = {
    'a plain sell': (q) => f.engine.preview(me, { accountNumber: 'A1', order: order('Sell', q) }),
    'a close': (q) => close(order('Sell', q)),
    'a change of a working sell': (q) => change(working({}, 'Sell', q).id),
    'a change of a bracket exit': (q) => {
      working(exit, 'Sell', q)
      return change(working(exit, 'Sell', q).id)
    }
  }
  /** `by` contracts leave a position of `before`; `last` of them while the positions are read for the send */
  const events: Record<string, (before: number, by: number) => void> = {
    'shown here and by tastytrade': (before, by) => hold(before - by),
    'shown here only': (before, by) => {
      f.broker.positions = async () => [{ accountNumber: 'A1', symbol: ES, quantity: before }] as Position[]
      hold(before - by)
    },
    'shown by tastytrade only': (before, by) => (f.broker.positions = async () => [{ accountNumber: 'A1', symbol: ES, quantity: before - by }] as Position[]),
    'known from the fill only': (_, by) => filled(by),
    'known from a fill while the positions are read': (before, by) => {
      f.broker.positions = async () => {
        filled(by)
        return [{ accountNumber: 'A1', symbol: ES, quantity: before }] as Position[]
      }
    },
    'the last one known from a fill while the positions are read, the others shown': (before, by) => {
      const shown = before - by + Math.sign(by)
      hold(shown)
      f.broker.positions = async () => {
        filled(Math.sign(by))
        return [{ accountNumber: 'A1', symbol: ES, quantity: shown }] as Position[]
      }
    }
  }
  /** another order for it, heard of only as filled */
  const filled = (by: number) => {
    const o = working({ status: 'Filled' }, by > 0 ? 'Sell' : 'Buy', Math.abs(by), 0)
    f.engine.onOrders('A1', [mapOrder(o)])
  }

  for (const [way, review] of Object.entries(ways))
    for (const [event, happen] of Object.entries(events))
      it(`${way}; a change of the position ${event}`, async () => {
        const before = 2
        for (const quantity of [1, 2])
          for (const by of [0, 1, 2, 3, -1]) {
            f.close()
            f = fixture()
            hold(before)
            const i = await review(quantity)
            expect(i.effects?.[0]).toMatchObject({ position: before, effect: quantity === before ? 'closes' : 'reduces' })
            if (by) happen(before, by)
            const r = await send(i)
            const at = `${quantity} of ${before}, ${by} gone: ${r.outcome} ${r.error}`
            const sent = f.broker.transmits.length
            if (sent) expect(before - by - quantity, at).toBeGreaterThanOrEqual(0)
            expect(sent, at).toBe(by ? 0 : 1)
          }
      })
})

describe('against the simulator', () => {
  const flat = '5WT00002'
  const start = async () => {
    h = await startServer()
    const { session } = h.server
    await new Promise<void>((r) => session.on({ status() {}, account() {}, resynced: (a: string) => a === flat && r() } as never))
    const { client } = await pairClient(h, ['read', 'preview', 'trade', 'modify'])
    const sim = session.sim!
    const broker = session.brokerage!
    sim.matching = false
    const submit = (i: OrderIntent) => client.submitIntent({ accountNumber: i.accountNumber, intentId: i.id })
    return {
      client,
      sim,
      broker,
      submit,
      held: async (acct: string, symbol: string) => (await broker.positions(acct)).find((p) => p.symbol === symbol)?.quantity ?? 0,
      fill: async (acct: string, id: number, fraction?: number) => {
        sim.fillNow(id, fraction)
        await broker.store(acct).resync()
      },
      /** a filled bracket: its two exits work */
      bracket: async (symbol: string, action: LegAction, price: number, takeProfit: number, stopLoss: number) => {
        const entry = order(action, 1, symbol, price)
        const r = await submit(await client.preview({ accountNumber: flat, bracket: { entry, takeProfit, stopLoss, exitTif: 'GTC' } }))
        sim.fillNow(Number(r.broker!.orderId))
        await broker.store(flat).resync()
        const [, tp, sl] = sim.allOrders().filter((o) => o['account-number'] === flat)
        return { tp, sl, symbol: tp.legs[0].symbol as string }
      },
      reprice: (id: unknown, price: number) => client.preview({ accountNumber: flat, orderId: String(id), changes: { orderType: 'Limit', timeInForce: 'GTC', price, priceEffect: 'Credit' } })
    }
  }
  const market = (action: LegAction, quantity: number): OrderRequest => ({ orderType: 'Market', timeInForce: 'Day', legs: [{ instrumentType: 'Future', symbol: '/ES', quantity, action }] })

  it('another close that finishes during the last position read is not missed', async () => {
    const s = await start()
    const acct = '5WT00001'
    const place = async (action: LegAction, n: number) => Number((await s.submit(await s.client.preview({ accountNumber: acct, order: market(action, n) }))).broker!.orderId)
    // the account starts with one long
    await s.fill(acct, await place('Buy', 2))
    const i = await s.client.preview({ accountNumber: acct, order: market('Sell', 1), closes: true })
    const symbol = i.effects![0].symbol
    expect(i.effects![0].position).toBe(3)
    const other = await place('Sell', 3)
    await s.fill(acct, other, 1 / 3)
    const read = s.broker.positions.bind(s.broker)
    s.broker.positions = async (a) => {
      const held = await read(a)
      s.broker.positions = read
      Object.assign(s.sim, { push() {} })
      s.sim.fillNow(other)
      await s.client.call('account.todayOrders', { accountNumber: acct })
      return held
    }
    const sent = s.sim.mutations.length
    expect((await s.submit(i)).outcome).toBe('refused')
    expect(s.sim.mutations).toHaveLength(sent)
    expect(await s.held(acct, symbol)).toBe(0)
  }, 30_000)

  it('a new price for the exit of a futures bracket is not sent once the position is gone', async () => {
    const s = await start()
    const { tp, symbol } = await s.bracket('/ES', 'Buy', 6000, 7000, 5000)
    const i = await s.reprice(tp.id, 1)
    expect(i.effects).toEqual([{ symbol, action: 'Sell', quantity: 1, position: 1, effect: 'closes' }])
    const out = await s.submit(await s.client.preview({ accountNumber: flat, order: market('Sell', 1) }))
    await s.fill(flat, Number(out.broker!.orderId))
    expect(await s.held(flat, symbol)).toBe(0)
    expect((await s.submit(i)).error).toMatch(/You now hold 0 \/ES\w+, so this would open a short/)
    expect(await s.held(flat, symbol)).toBe(0)
  }, 30_000)

  it('two spellings of one option are one leg twice', async () => {
    const s = await start()
    const symbol = (await s.broker.positions('5WT00001')).find((p) => p.symbol.startsWith('NVDA') && p.quantity === -2)!.symbol
    const legs = [symbol, symbol.toLowerCase()].map((x) => ({ symbol: x, instrumentType: 'Equity Option' as const, action: 'Buy to Close' as const, quantity: 2 }))
    await expect(s.client.preview({ accountNumber: '5WT00001', order: { orderType: 'Limit', timeInForce: 'Day', price: 1000, priceEffect: 'Debit', legs } })).rejects.toThrow(/Duplicate leg/)
  }, 30_000)

  for (const moved of ['tp', 'sl'] as const)
    it(`a bracket's ${moved === 'tp' ? 'take-profit' : 'stop'} with a new price still cancels the other exit when it fills, and the other way round`, async () => {
      for (const first of ['the changed one', 'the other']) {
        const s = await start()
        const b = await s.bracket('AAPL', 'Buy to Open', 290, 320, 230)
        const r = await s.submit(await s.reprice(b[moved].id, 310))
        const id = Number(r.broker!.orderId)
        const other = moved === 'tp' ? b.sl : b.tp
        const now = () => s.sim.allOrders().find((o) => o.id === id)!
        expect(now()['complex-order-id']).toBe(other['complex-order-id'])
        const group = await s.client.call('account.todayOrders', { accountNumber: flat })
        expect(group.find((o) => o.id === String(id))?.complexOrderId).toBe(String(other['complex-order-id']))
        s.sim.fillNow(first === 'the changed one' ? id : other.id)
        expect((first === 'the changed one' ? other : now()).status).toBe('Cancelled')
        expect(await s.held(flat, 'AAPL')).toBe(0)
        await h!.close()
        h = undefined
      }
    }, 60_000)
})
