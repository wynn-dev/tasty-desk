import { afterEach, describe, expect, it } from 'bun:test'
import type { OrderRequest } from '@tasty-desk/core/types'
import { device, fixture, limitBuy, type Fixture } from './fakeBroker'

// Regression tests for the adversarial re-review of the order-safety
// redesign. Each `describe` names the finding it reproduces.

let f: Fixture
afterEach(() => f?.close())

const place = (acct = 'A1', order: OrderRequest = limitBuy(), clientRequestId?: string) => ({ accountNumber: acct, operation: 'place' as const, order, clientRequestId })

describe('C1: idempotency keys are bound to one operation', () => {
  it('a cancel reusing the request id of an unsubmitted placement on another account is refused, and nothing is sent', async () => {
    f = fixture()
    const me = device()
    const review = await f.engine.preview(me, place('A1', limitBuy('AAPL'), 'req-1'))
    expect(review.outcome).toBe('reviewed')
    const msft = f.broker.hold('B2', { 'underlying-symbol': 'MSFT', legs: [{ 'instrument-type': 'Equity', symbol: 'MSFT', quantity: '1', 'remaining-quantity': '1', action: 'Buy to Open', fills: [] }] })
    await expect(f.engine.cancel(me, { accountNumber: 'B2', orderId: String(msft.id), clientRequestId: 'req-1' })).rejects.toThrow(/already used for a different request/)
    expect(f.broker.transmits).toHaveLength(0)
    expect(f.engine.view(review.id)?.dispatch).toBeUndefined()
  })

  it('prepareCancel on its own also refuses a key bound to another operation', async () => {
    f = fixture()
    const me = device()
    await f.engine.preview(me, place('A1', limitBuy('AAPL'), 'req-2'))
    const held = f.broker.hold('A1')
    await expect(f.engine.prepareCancel(me, { accountNumber: 'A1', orderId: String(held.id), clientRequestId: 'req-2' })).rejects.toThrow(/different request/)
  })

  it('a preview reusing a key with a different payload, account or operation is refused', async () => {
    f = fixture()
    const me = device()
    const a = await f.engine.preview(me, place('A1', limitBuy('AAPL', 1, 1), 'req-3'))
    // the same request again: the same intent
    expect((await f.engine.preview(me, place('A1', limitBuy('AAPL', 1, 1), 'req-3'))).id).toBe(a.id)
    await expect(f.engine.preview(me, place('A1', limitBuy('AAPL', 2, 1), 'req-3'))).rejects.toThrow(/different request/)
    await expect(f.engine.preview(me, place('B2', limitBuy('AAPL', 1, 1), 'req-3'))).rejects.toThrow(/different request/)
    const held = f.broker.hold('A1')
    await expect(
      f.engine.preview(me, { accountNumber: 'A1', operation: 'replace', orderId: String(held.id), changes: { orderType: 'Limit', timeInForce: 'Day', price: 1.1 }, clientRequestId: 'req-3' })
    ).rejects.toThrow(/different request/)
  })

  it('a repeated cancel with the same key returns the same intent and sends one DELETE', async () => {
    f = fixture()
    const me = device()
    const held = f.broker.hold('A1')
    const a = await f.engine.cancel(me, { accountNumber: 'A1', orderId: String(held.id), clientRequestId: 'cx-1' })
    const b = await f.engine.cancel(me, { accountNumber: 'A1', orderId: String(held.id), clientRequestId: 'cx-1' })
    expect(b.id).toBe(a.id)
    expect(f.broker.transmits.filter((t) => t.kind === 'cancel')).toHaveLength(1)
    // ...but the same key for another target is a conflict
    const other = f.broker.hold('A1')
    await expect(f.engine.cancel(me, { accountNumber: 'A1', orderId: String(other.id), clientRequestId: 'cx-1' })).rejects.toThrow(/different request/)
  })

  it('submit with an operation guard refuses an intent of another operation', async () => {
    f = fixture()
    const me = device()
    const i = await f.engine.preview(me, place('A1'))
    await expect(f.engine.submit(me, { intentId: i.id, accountNumber: 'A1', expect: { operation: 'cancel' } })).rejects.toThrow(/not a cancel/)
    expect(f.broker.transmits).toHaveLength(0)
  })
})

describe('M1: concurrent cancels', () => {
  it('two concurrent cancels with the same request id: one intent, one DELETE, no UNIQUE error', async () => {
    f = fixture()
    const me = device()
    const held = f.broker.hold('A1')
    const [a, b] = await Promise.all([
      f.engine.cancel(me, { accountNumber: 'A1', orderId: String(held.id), clientRequestId: 'same' }),
      f.engine.cancel(me, { accountNumber: 'A1', orderId: String(held.id), clientRequestId: 'same' })
    ])
    expect(a.id).toBe(b.id)
    expect(f.broker.transmits.filter((t) => t.kind === 'cancel')).toHaveLength(1)
  })

  it('two cancels of one order with different request ids send one DELETE', async () => {
    f = fixture()
    const me = device()
    const held = f.broker.hold('A1')
    f.broker.script = async (op, b) => {
      await new Promise((r) => setTimeout(r, 30))
      return b.accept(op)
    }
    const [a, b] = await Promise.all([
      f.engine.cancel(me, { accountNumber: 'A1', orderId: String(held.id), clientRequestId: 'one' }),
      f.engine.cancel(me, { accountNumber: 'A1', orderId: String(held.id), clientRequestId: 'two' }).catch((e: Error) => e)
    ])
    expect(f.broker.transmits.filter((t) => t.kind === 'cancel')).toHaveLength(1)
    expect(a.outcome).toBe('accepted')
    // the second either joins the first or is told one is already in flight
    if (b instanceof Error) expect(b.message).toMatch(/already being cancelled|already/)
    else expect(b.id).toBe(a.id)
  })
})
