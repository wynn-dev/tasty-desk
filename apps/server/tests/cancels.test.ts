import { afterEach, describe, expect, it } from 'bun:test'
import type { OrderRequest } from '@tasty-desk/core/types'
import { device, fixture, until, type Fixture } from './fakeBroker'
import { pairClient, startServer, waitFor, type Harness } from './helpers'

// Getting out of an order never waits on someone else's unsent request: only
// a cancel that was claimed for sending holds back another one, and the
// broker gets at most one.

let f: Fixture
afterEach(() => f?.close())

const cancels = () => f.broker.transmits.filter((t) => t.kind === 'cancel' || t.kind === 'cancelComplex').length
const cancelOf = (raw: { id: number }, clientRequestId: string) => ({ accountNumber: 'A1', orderId: String(raw.id), clientRequestId })
const change = (raw: { id: number }, price: number) => ({ accountNumber: 'A1', operation: 'replace' as const, orderId: String(raw.id), changes: { orderType: 'Limit' as const, timeInForce: 'Day' as const, price } })
/** The broker answers cancels only once `release` is called. */
function slowBroker() {
  let release!: () => void
  const open = new Promise<void>((r) => (release = r))
  f.broker.script = async (op, b) => {
    await open
    return b.accept(op)
  }
  return () => release()
}

describe('an unsent request blocks nobody', () => {
  it("another device's prepared cancel does not hold up the owner's", async () => {
    f = fixture()
    const o = f.broker.hold('A1')
    const other = await f.engine.prepareCancel(device('first'), cancelOf(o, 'one'))
    const mine = await f.engine.cancel(device('owner'), cancelOf(o, 'two'))
    expect(mine.outcome).toBe('accepted')
    expect(cancels()).toBe(1)
    // the prepared one is now too late: told so, not sent
    const late = await f.engine.submit(device('first'), { intentId: other.id, accountNumber: 'A1' })
    expect(late.id).toBe(other.id)
    expect(late.outcome).toBe('refused')
    expect(late.error).toContain('accepted by tastytrade')
    expect(late.error).toContain(mine.id)
    expect(cancels()).toBe(1)
  })

  it('the same for a complex order', async () => {
    f = fixture()
    f.broker.hold('A1', { 'complex-order-id': 88 })
    await f.engine.prepareCancel(device('first'), { accountNumber: 'A1', complexOrderId: '88', clientRequestId: 'one' })
    await f.engine.cancel(device('owner'), { accountNumber: 'A1', complexOrderId: '88', clientRequestId: 'two' })
    expect(cancels()).toBe(1)
  })

  it('a prepared change blocks neither a cancel nor another change', async () => {
    f = fixture()
    const o = f.broker.hold('A1')
    await f.engine.preview(device('first'), change(o, 1.1))
    expect((await f.engine.cancel(device('owner'), cancelOf(o, 'two'))).outcome).toBe('accepted')
    const p = f.broker.hold('A1')
    await f.engine.preview(device('first'), change(p, 1.1))
    const mine = await f.engine.preview(device('owner'), change(p, 1.2))
    expect((await f.engine.submit(device('owner'), { intentId: mine.id, accountNumber: 'A1' })).outcome).toBe('accepted')
    expect(f.broker.transmits.map((t) => t.kind)).toEqual(['cancel', 'replace'])
  })
})

describe('one cancel reaches the broker', () => {
  it('two principals racing at the claim: the first sends, the other is told', async () => {
    f = fixture()
    const o = f.broker.hold('A1')
    const release = slowBroker()
    // both are past every check and wait for their token, then claim in turn
    let waiting = 0
    let go!: () => void
    const gate = new Promise<void>((r) => (go = r))
    f.broker.prepare = async () => {
      waiting++
      await gate
    }
    const a = f.engine.cancel(device('first'), cancelOf(o, 'one'))
    const b = f.engine.cancel(device('second'), cancelOf(o, 'two'))
    // on a failure of either, let the assertion below report it
    await until(() => waiting === 2, 1000, 'both cancels at the boundary').catch(() => {})
    go()
    await until(() => cancels() > 0)
    release()
    const [ra, rb] = await Promise.allSettled([a, b])
    expect([ra.status, rb.status]).toEqual(['fulfilled', 'fulfilled'])
    const out = [ra, rb].map((r) => (r as PromiseFulfilledResult<Awaited<typeof a>>).value)
    expect(out.map((i) => i.outcome).sort()).toEqual(['accepted', 'refused'])
    const won = out.find((i) => i.outcome === 'accepted')!
    const lost = out.find((i) => i.outcome === 'refused')!
    expect(lost.error).toContain('being sent')
    expect(lost.error).toContain(won.id)
    expect(cancels()).toBe(1)
  })

  it('a cancel with an unknown outcome still blocks, and says so', async () => {
    f = fixture()
    const o = f.broker.hold('A1')
    f.broker.script = () => ({ kind: 'unknown', reason: 'HTTP 503' })
    const first = await f.engine.cancel(device('first'), cancelOf(o, 'one'))
    expect(first.outcome).toBe('unknown')
    const mine = await f.engine.cancel(device('owner'), cancelOf(o, 'two'))
    expect(mine.outcome).toBe('refused')
    expect(mine.error).toContain('outcome is unknown')
    expect(cancels()).toBe(1)
  })

  it('an unknown outcome never ages out, not even over a restart', async () => {
    f = fixture({ ttlMs: 50 })
    const o = f.broker.hold('A1')
    f.broker.script = () => ({ kind: 'unknown', reason: 'HTTP 503' })
    const first = await f.engine.cancel(device('owner'), cancelOf(o, 'one'))
    await Bun.sleep(100)
    expect((await f.engine.cancel(device('owner'), cancelOf(o, 'two'))).outcome).toBe('refused')
    f.engine.stop()
    const late = await f.restart().cancel(device('owner'), cancelOf(o, 'three'))
    expect(late.outcome).toBe('refused')
    expect(late.error).toContain(first.id)
    expect(cancels()).toBe(1)
  })

  it('a cancel the broker rejected does not block the next one', async () => {
    f = fixture()
    const o = f.broker.hold('A1')
    f.broker.script = () => ({ kind: 'rejected', status: 422, errors: [], message: 'not cancellable' })
    expect((await f.engine.cancel(device('first'), cancelOf(o, 'one'))).outcome).toBe('rejected')
    f.broker.script = null
    expect((await f.engine.cancel(device('owner'), cancelOf(o, 'two'))).outcome).toBe('accepted')
    expect(cancels()).toBe(2)
  })

  for (const who of ['first', 'owner'])
    it(`a cancel sent late in its review still holds back ${who === 'first' ? 'its own' : "another device's"} next one`, async () => {
      f = fixture({ ttlMs: 400 })
      const o = f.broker.hold('A1')
      const release = slowBroker()
      const i = await f.engine.prepareCancel(device('first'), cancelOf(o, 'one'))
      await Bun.sleep(300)
      const sending = f.engine.submit(device('first'), { intentId: i.id, accountNumber: 'A1' })
      await until(() => cancels() === 1)
      await Bun.sleep(150) // the review is over; the DELETE is still on its way
      const next = f.engine.cancel(device(who), cancelOf(o, 'two'))
      await Bun.sleep(20)
      release()
      const r = await next
      expect(r.outcome).toBe('refused')
      expect(r.id).not.toBe(i.id)
      expect((await sending).outcome).toBe('accepted')
      expect(cancels()).toBe(1)
    })
})

describe('the request id of a second cancel', () => {
  it('stays bound to that order: it can never cancel another one', async () => {
    f = fixture()
    const me = device('owner')
    const a = f.broker.hold('A1')
    const b = f.broker.hold('A1')
    const c = f.broker.hold('B2')
    f.broker.script = () => ({ kind: 'unknown', reason: 'HTTP 503' })
    await f.engine.cancel(me, cancelOf(a, 'x'))
    const second = await f.engine.cancel(me, cancelOf(a, 'y'))
    await expect(f.engine.cancel(me, cancelOf(b, 'y'))).rejects.toThrow(/different request/)
    await expect(f.engine.cancel(me, { ...cancelOf(c, 'y'), accountNumber: 'B2' })).rejects.toThrow(/different request/)
    // the same request again: the same answer
    expect((await f.engine.cancel(me, cancelOf(a, 'y'))).id).toBe(second.id)
    expect(cancels()).toBe(1)
  })
})

describe('on the simulator, over two live connections', () => {
  let h: Harness
  afterEach(async () => h?.close())

  it('both devices cancel at once: one DELETE, one accepted, one clear answer', async () => {
    h = await startServer()
    await waitFor(() => h.server.session.status.api === 'connected', 10_000, 'simulator brokerage')
    const all = ['read', 'preview', 'trade', 'modify'] as const
    const a = await pairClient(h, [...all])
    const b = await pairClient(h, [...all])
    const accountNumber = '5WT00001'
    const order: OrderRequest = { orderType: 'Limit', timeInForce: 'Day', price: 1, priceEffect: 'Debit', legs: [{ instrumentType: 'Equity', symbol: 'AAPL', quantity: 1, action: 'Buy to Open' }] }
    const review = await a.client.call('orders.preview', { accountNumber, operation: 'place', order, clientRequestId: crypto.randomUUID() })
    const placed = await a.client.submitIntent({ intentId: review.id, accountNumber })
    const orderId = placed.broker!.orderId!
    const out = await Promise.all([a, b].map((c) => c.client.cancelOrder({ accountNumber, orderId, clientRequestId: crypto.randomUUID() })))
    expect(h.server.session.sim!.mutations.filter((m) => m.method === 'DELETE')).toHaveLength(1)
    expect(out.map((i) => i.outcome).sort()).toEqual(['accepted', 'refused'])
    expect(out.find((i) => i.outcome === 'refused')!.error).toMatch(/already being cancelled.*This request was not sent/)
  }, 20_000)
})
