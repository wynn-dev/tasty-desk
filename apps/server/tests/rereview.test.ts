import { afterEach, describe, expect, it } from 'bun:test'
import { mapOrder } from '@tasty-desk/core'
import type { OrderRequest } from '@tasty-desk/core/types'
import { device, fixture, limitBuy, until, type Fixture } from './fakeBroker'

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

describe('H8: cancellation evidence', () => {
  const unknownCancel = (f: Fixture) => {
    f.broker.script = (op, b) => {
      if (op.kind === 'cancel' || op.kind === 'cancelComplex') return { kind: 'unknown', reason: 'HTTP 503' }
      return b.accept(op)
    }
  }

  it('a 503 and then a Filled target is not an accepted cancel: filled before cancel, never "accepted"', async () => {
    f = fixture()
    const me = device()
    const held = f.broker.hold('A1')
    unknownCancel(f)
    const c = await f.engine.cancel(me, { accountNumber: 'A1', orderId: String(held.id), clientRequestId: 'c503' })
    expect(c.outcome).toBe('unknown')
    Object.assign(held, { status: 'Filled', 'updated-at': Date.now() + 5, legs: [{ ...(held.legs as any[])[0], 'remaining-quantity': '0', fills: [{ 'fill-price': '1', quantity: '1' }] }] })
    const v = await until(() => (f.engine.view(c.id)?.broker?.cancelResult ? f.engine.view(c.id) : undefined), 3000, 'settled')
    expect(v.dispatch).toBe('unknown')
    expect(v.outcome).toBe('settled')
    expect(v.broker?.cancelResult).toBe('filled')
    expect(v.error).toMatch(/filled before/i)
    expect(v.error).not.toMatch(/Checking with tastytrade/)
    expect(f.engine.reconciler.isTracked(c.id)).toBe(false)
  })

  it('an uncertain cancel becomes acknowledged only on Cancel Requested / Cancelled of that order, and the warning clears', async () => {
    f = fixture()
    const me = device()
    const held = f.broker.hold('A1')
    unknownCancel(f)
    const c = await f.engine.cancel(me, { accountNumber: 'A1', orderId: String(held.id), clientRequestId: 'c-ok' })
    Object.assign(held, { status: 'Cancelled', 'updated-at': Date.now() + 5 })
    const v = await until(() => (f.engine.view(c.id)?.outcome === 'accepted' ? f.engine.view(c.id) : undefined), 3000, 'acknowledged')
    expect(v.broker?.cancelResult).toBe('cancelled')
    expect(v.error).toBeUndefined()
  })

  it('a complex cancel needs every component cancelled; mixed fills are surfaced, not "accepted"', async () => {
    f = fixture()
    const me = device()
    const trig = f.broker.hold('A1', { 'complex-order-id': 88, 'complex-order-tag': 'OTOCO::trigger-order', status: 'Filled' })
    const tp = f.broker.hold('A1', { 'complex-order-id': 88, 'complex-order-tag': 'OTOCO::order', status: 'Live' })
    const sl = f.broker.hold('A1', { 'complex-order-id': 88, 'complex-order-tag': 'OTOCO::order', status: 'Live' })
    unknownCancel(f)
    const c = await f.engine.cancel(me, { accountNumber: 'A1', complexOrderId: '88', clientRequestId: 'cx-mixed' })
    expect(c.outcome).toBe('unknown')
    // the take-profit fills, the OCO sibling is cancelled by the exchange: not our cancel's evidence
    Object.assign(tp, { status: 'Filled', 'updated-at': Date.now() + 5 })
    Object.assign(sl, { status: 'Cancelled', 'updated-at': Date.now() + 5 })
    const v = await until(() => (f.engine.view(c.id)?.broker?.cancelResult ? f.engine.view(c.id) : undefined), 3000, 'settled')
    expect(v.dispatch).toBe('unknown')
    expect(v.outcome).toBe('settled')
    expect(v.broker?.cancelResult).toBe('mixed')
    expect(trig.status).toBe('Filled')
  })

  it('an acknowledged cancel whose order then fills reports "filled before cancel"', async () => {
    f = fixture()
    const me = device()
    const held = f.broker.hold('A1')
    const c = await f.engine.cancel(me, { accountNumber: 'A1', orderId: String(held.id), clientRequestId: 'c-late-fill' })
    expect(c.outcome).toBe('accepted')
    f.engine.onOrder('A1', mapOrder({ ...held, status: 'Filled', 'updated-at': Date.now() + 50 }))
    expect(f.engine.view(c.id)?.broker?.cancelResult).toBe('filled')
  })
})

describe('H9: monotonic merge of broker evidence', () => {
  it('a streamed Rejected that arrives before an older HTTP ack wins', async () => {
    f = fixture()
    const me = device()
    f.broker.script = (op, b) => {
      const res = b.accept(op)
      if (res.kind !== 'acknowledged') return res
      const raw = b.held.get('A1')!.at(-1)
      const rejected = mapOrder({ ...raw, status: 'Rejected', 'reject-reason': 'Exchange closed', 'updated-at': Number(raw['updated-at']) + 10 })
      b.store('A1').observeOrder(rejected)
      f.engine.onOrder('A1', rejected)
      return res
    }
    const i = await f.engine.preview(me, place('A1'))
    const r = await f.engine.submit(me, { intentId: i.id, accountNumber: 'A1' })
    expect(r.outcome).toBe('rejected')
    expect(f.engine.view(i.id)).toMatchObject({ outcome: 'rejected', broker: { status: 'Rejected', rejectReason: 'Exchange closed' } })
  })

  it('history Rejected and live Live with equal timestamps: Rejected (terminal) wins', async () => {
    f = fixture()
    const me = device()
    f.broker.script = () => ({ kind: 'unknown', reason: 'timeout' })
    const i = await f.engine.preview(me, place('A1'))
    const ts = Date.now()
    const raw = { id: 777, 'account-number': 'A1', status: 'Rejected', 'external-identifier': `td-${i.id}`, 'order-type': 'Limit', 'time-in-force': 'Day', 'updated-at': ts, legs: [] }
    f.broker.scanScript = () => ({ live: { orders: [mapOrder({ ...raw, status: 'Live' })], complete: true }, history: { orders: [mapOrder(raw)], complete: true } })
    await f.engine.submit(me, { intentId: i.id, accountNumber: 'A1' })
    const v = await until(() => (f.engine.view(i.id)?.dispatch !== 'unknown' ? f.engine.view(i.id) : undefined), 3000, 'resolved')
    expect(v.outcome).toBe('rejected')
  })

  it('an unknown bracket found via a Filled trigger stays watched until its group is known', async () => {
    f = fixture()
    const me = device()
    const bracketReq = {
      accountNumber: 'A1',
      operation: 'bracket' as const,
      bracket: { entry: limitBuy('AAPL', 10, 100), takeProfit: 110, stopLoss: 95, exitTif: 'GTC' as const }
    }
    const i = await f.engine.preview(me, bracketReq)
    f.broker.script = (_op, b) => {
      b.held.get('A1')!.push({ ...rawOrderFor(i.externalIdentifier!), status: 'Filled', 'complex-order-id': 91, 'complex-order-tag': 'OTOCO::trigger-order' })
      return { kind: 'unknown', reason: 'timeout' }
    }
    const realGroup = f.broker.getComplexOrder.bind(f.broker)
    f.broker.getComplexOrder = async () => {
      throw new Error('not found')
    }
    await f.engine.submit(me, { intentId: i.id, accountNumber: 'A1' })
    await until(() => f.engine.view(i.id)?.dispatch === 'acknowledged', 3000, 'trigger found')
    await new Promise((r) => setTimeout(r, 100))
    expect(f.engine.reconciler.isTracked(i.id)).toBe(true)
    // the exits appear and the group can be fetched
    f.broker.hold('A1', { 'complex-order-id': 91, 'complex-order-tag': 'OTOCO::order', status: 'Live' })
    f.broker.hold('A1', { 'complex-order-id': 91, 'complex-order-tag': 'OTOCO::order', status: 'Live' })
    f.broker.getComplexOrder = realGroup
    const v = await until(() => ((f.engine.view(i.id)?.broker?.orders.filter((o) => o.role === 'exit').length ?? 0) >= 2 ? f.engine.view(i.id) : undefined), 3000, 'group')
    expect(v.broker?.complexOrderId).toBe('91')
    expect(f.engine.reconciler.isTracked(i.id)).toBe(true)
  })
})

function rawOrderFor(ext: string) {
  return { id: Math.floor(Math.random() * 1e6) + 10_000, 'account-number': 'A1', status: 'Live', 'order-type': 'Limit', 'time-in-force': 'Day', price: '100', 'price-effect': 'Debit', 'external-identifier': ext, 'updated-at': Date.now(), legs: [{ 'instrument-type': 'Equity', symbol: 'AAPL', quantity: '10', 'remaining-quantity': '0', action: 'Buy to Open', fills: [] }] }
}

describe('H10: unresolved intents never disappear', () => {
  const unknownPlace = async (f: Fixture, me = device()) => {
    f.broker.script = () => ({ kind: 'unknown', reason: 'timeout' })
    f.broker.scanScript = () => ({ live: { orders: [], complete: true }, history: { orders: [], complete: true } })
    const i = await f.engine.preview(me, place('A1'))
    await f.engine.submit(me, { intentId: i.id, accountNumber: 'A1' })
    f.broker.script = null
    return i
  }

  it('an 8-day-old unknown is recovered at startup', async () => {
    f = fixture()
    const i = await unknownPlace(f)
    f.store.db.query('UPDATE intents SET created_at = ?, dispatched_at = ? WHERE id = ?').run(Date.now() - 8 * 86400_000, Date.now() - 8 * 86400_000, i.id)
    expect(f.engine.intents.open('mock').map((r) => r.id)).toContain(i.id)
    f.engine.stop()
    const e2 = f.restart()
    expect(e2.reconciler.isTracked(i.id)).toBe(true)
  })

  it('an unknown behind 101 newer reviews is still listed as unresolved', async () => {
    f = fixture()
    const me = device()
    const i = await unknownPlace(f, me)
    for (let n = 0; n < 101; n++) await f.engine.preview(me, place('A1'))
    expect(f.engine.list({ limit: 100 }).some((v) => v.id === i.id)).toBe(false)
    expect(f.engine.list({ unresolved: true }).map((v) => v.id)).toContain(i.id)
  })

  it('the reconciler always admits unknowns, even with 1,000 acknowledged intents tracked', async () => {
    f = fixture()
    const rec = f.engine.reconciler
    for (let n = 0; n < 1000; n++)
      rec.track({ id: `ack-${n}`, account: 'A1', dispatch: 'acknowledged', createdAt: Date.now(), broker: { orders: [{ id: String(n), status: 'Live' }] }, operation: 'place', context: {} } as never)
    expect(rec.size).toBe(1000)
    const i = await unknownPlace(f)
    expect(rec.isTracked(i.id)).toBe(true)
    expect(f.alarms.some((a) => /need watching/.test(a.message))).toBe(true)
  })

  it('acknowledging is per device and never changes the outcome', async () => {
    f = fixture()
    const i = await unknownPlace(f)
    const a = f.engine.acknowledge(i.id, 'dev_a')
    expect(a.outcome).toBe('unknown')
    expect(a.acknowledgements?.map((x) => x.by)).toEqual(['dev_a'])
    const b = f.engine.acknowledge(i.id, 'dev_b')
    expect(b.acknowledgements?.map((x) => x.by).sort()).toEqual(['dev_a', 'dev_b'])
    // the server keeps the warning: still unresolved and listed
    expect(f.engine.list({ unresolved: true }).map((v) => v.id)).toContain(i.id)
  })
})

describe('H5: every final check at the dispatch boundary; nothing async between claim and send', () => {
  const mkt = { orderType: 'Market' as const, timeInForce: 'Day' as const, legs: [{ instrumentType: 'Equity' as const, symbol: 'AAPL', quantity: 10, action: 'Buy to Open' as const }] }

  it('token preparation and broker lookups run first; the final check sees the state after them', async () => {
    f = fixture()
    const me = device()
    f.quotes.set('AAPL:ask', { price: 100, ageMs: 10 })
    const i = await f.engine.preview(me, place('A1', mkt))
    // the token refresh takes a while; meanwhile the quote goes stale
    f.broker.prepare = async () => {
      await new Promise((r) => setTimeout(r, 20))
      f.quotes.set('AAPL:ask', { reason: 'stale', ageMs: 9000 })
    }
    const order: string[] = []
    const r = await f.engine.submit(me, { intentId: i.id, accountNumber: 'A1' }, {
      finalCheck: (row) => {
        order.push('final')
        const v = f.engine.premium(row.id)
        if ('error' in v) throw new Error(v.error)
      }
    })
    expect(order).toEqual(['final'])
    expect(r.outcome).toBe('refused')
    expect(r.error).toMatch(/No fresh ask/)
    expect(f.broker.transmits).toHaveLength(0)
  })

  it('the claim is followed by the send in the same turn (no await in between)', async () => {
    f = fixture()
    const me = device()
    const i = await f.engine.preview(me, place('A1'))
    let turnEnded = false
    const claim = f.engine.intents.claim.bind(f.engine.intents)
    f.engine.intents.claim = (id, now) => {
      const ok = claim(id, now)
      queueMicrotask(() => (turnEnded = true))
      return ok
    }
    let sawTurnEnd: boolean | undefined
    f.broker.script = (op, b) => {
      sawTurnEnd = turnEnded
      return b.accept(op)
    }
    await f.engine.submit(me, { intentId: i.id, accountNumber: 'A1' })
    expect(sawTurnEnd).toBe(false)
  })

  it('a token that is not ready at send time is "not sent", never an unknown that waits on OAuth', async () => {
    f = fixture()
    const me = device()
    const i = await f.engine.preview(me, place('A1'))
    f.broker.script = () => ({ kind: 'not_sent', reason: 'The access token was not ready; nothing was sent' })
    const r = await f.engine.submit(me, { intentId: i.id, accountNumber: 'A1' })
    expect(r.outcome).toBe('refused')
    expect(r.dispatch).toBe('refused')
  })
})

describe('H7: brackets and replacements re-checked at dispatch', () => {
  const bracket = () => ({
    accountNumber: 'A1',
    operation: 'bracket' as const,
    bracket: { entry: limitBuy('SPY', 10, 100), takeProfit: 110, stopLoss: 95, exitTif: 'GTC' as const }
  })

  it('a new resting order in the symbol after review refuses the bracket', async () => {
    f = fixture()
    const me = device()
    const i = await f.engine.preview(me, bracket())
    f.broker.hold('A1', { 'underlying-symbol': 'SPY', legs: [{ 'instrument-type': 'Equity', symbol: 'SPY', quantity: '1', 'remaining-quantity': '1', action: 'Buy to Open', fills: [] }] })
    const r = await f.engine.submit(me, { intentId: i.id, accountNumber: 'A1' })
    expect(r.outcome).toBe('refused')
    expect(r.error).toMatch(/working orders in SPY/)
    expect(f.broker.transmits).toHaveLength(0)
  })

  it('an order in the symbol still being sent (pending intent) refuses the bracket', async () => {
    f = fixture()
    const me = device()
    const b = await f.engine.preview(me, bracket())
    const p = await f.engine.preview(me, place('A1', limitBuy('SPY', 1, 1)))
    f.broker.script = (op, br) => (op.kind === 'place' ? new Promise(() => {}) : br.accept(op))
    void f.engine.submit(me, { intentId: p.id, accountNumber: 'A1' })
    await until(() => f.engine.view(p.id)?.dispatch === 'dispatching', 2000, 'claim')
    f.broker.script = null
    const r = await f.engine.submit(me, { intentId: b.id, accountNumber: 'A1' })
    expect(r.outcome).toBe('refused')
    expect(r.error).toMatch(/being sent|pending/)
    expect(f.broker.transmits.filter((t) => t.kind === 'bracket')).toHaveLength(0)
  })

  it('an account that is not synchronized refuses dispatch (the review stays)', async () => {
    f = fixture()
    const me = device()
    const i = await f.engine.preview(me, place('A1'))
    f.broker.unsynced.add('A1')
    await expect(f.engine.submit(me, { intentId: i.id, accountNumber: 'A1' })).rejects.toMatchObject({ code: 'not_connected' })
    expect(f.broker.transmits).toHaveLength(0)
    f.broker.unsynced.clear()
    expect((await f.engine.submit(me, { intentId: i.id, accountNumber: 'A1' })).outcome).toBe('accepted')
  })

  it('a replacement whose original went to Cancel Requested after review is refused', async () => {
    f = fixture()
    const me = device()
    const held = f.broker.hold('A1')
    const i = await f.engine.preview(me, { accountNumber: 'A1', operation: 'replace', orderId: String(held.id), changes: { orderType: 'Limit', timeInForce: 'Day', price: 1.1 } })
    Object.assign(held, { status: 'Cancel Requested', 'updated-at': Date.now() + 5 })
    const r = await f.engine.submit(me, { intentId: i.id, accountNumber: 'A1' })
    expect(r.outcome).toBe('refused')
    expect(r.error).toMatch(/Cancel Requested/)
    expect(f.broker.transmits).toHaveLength(0)
  })

  it('a replacement whose original changed materially (price) after review is refused', async () => {
    f = fixture()
    const me = device()
    const held = f.broker.hold('A1')
    const i = await f.engine.preview(me, { accountNumber: 'A1', operation: 'replace', orderId: String(held.id), changes: { orderType: 'Limit', timeInForce: 'Day', price: 1.1 } })
    Object.assign(held, { price: '0.9', 'updated-at': Date.now() + 5 })
    const r = await f.engine.submit(me, { intentId: i.id, accountNumber: 'A1' })
    expect(r.outcome).toBe('refused')
    expect(r.error).toMatch(/changed since/)
  })
})

describe('H14: frozen summaries keep the exact price', () => {
  it('a limit of 1.23456789 is shown as such (agent approval and Touch ID use this summary)', async () => {
    f = fixture()
    const i = await f.engine.preview(device(), place('A1', limitBuy('AAPL', 1, 1.23456789)))
    expect(i.summary.join(' ')).toContain('$1.23456789')
    expect(i.summary.join(' ')).not.toMatch(/\$1\.23 /)
    const b = await f.engine.preview(device(), { accountNumber: 'A1', operation: 'bracket', bracket: { entry: limitBuy('MSFT', 1, 100.125), takeProfit: 110.0625, stopLoss: 95.5, exitTif: 'GTC' } })
    expect(b.summary.join(' ')).toContain('$100.125')
    expect(b.summary.join(' ')).toContain('take profit $110.0625')
    expect(b.summary.join(' ')).toContain('stop loss $95.50')
  })
})

describe('M2: bookkeeping after the broker acknowledged never turns into an error', () => {
  it('a full database outage after the ack still returns the broker answer, with an alarm', async () => {
    f = fixture()
    const me = device()
    const i = await f.engine.preview(me, place('A1'))
    const store = f.engine.intents as any
    const down = () => {
      throw new Error('database is offline')
    }
    f.broker.script = (op, b) => {
      // the DB dies while the order is on its way
      for (const k of ['get', 'finish', 'setAlarm', 'updateBroker', 'markChecked', 'list', 'open', 'inFlight']) store[k] = down
      ;(f.engine as any).opts.audit = down
      return b.accept(op)
    }
    const r = await f.engine.submit(me, { intentId: i.id, accountNumber: 'A1' })
    expect(r.outcome).toBe('accepted')
    expect(r.broker?.orderId).toBeTruthy()
    expect(r.alarm).toMatch(/could not save/)
    expect(f.alarms.some((a) => a.level === 'critical' && a.intentId === i.id)).toBe(true)
  })
})
