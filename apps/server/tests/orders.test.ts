import { afterEach, describe, expect, it, setSystemTime } from 'bun:test'
import { mapOrder } from '@tasty-desk/core'
import type { LegAction, OrderRequest, Position } from '@tasty-desk/core/types'
import { OrderError } from '../src/orders/engine'
import { device, fixture, limitBuy, rawOrder, until, type Fixture } from './fakeBroker'

// Release-gate fault injection for the order engine: at-most-once dispatch,
// crash recovery, persistence failures, reconciliation, account binding.

let f: Fixture
afterEach(() => {
  setSystemTime()
  f?.close()
})

const place = (acct = 'A1', order: OrderRequest = limitBuy()) => ({ accountNumber: acct, operation: 'place' as const, order })

describe('at-most-once dispatch', () => {
  it('simultaneous duplicate sends of one intent transmit once (finding #2)', async () => {
    f = fixture()
    const me = device()
    f.broker.script = async (op, b) => {
      await new Promise((r) => setTimeout(r, 50))
      return b.accept(op)
    }
    const i = await f.engine.preview(me, place())
    const results = await Promise.all(Array.from({ length: 5 }, () => f.engine.submit(me, { intentId: i.id, accountNumber: 'A1' })))
    expect(f.broker.transmits).toHaveLength(1)
    expect(results.filter((r) => r.outcome === 'accepted')).toHaveLength(1)
    expect(results.every((r) => r.outcome === 'accepted' || r.outcome === 'pending')).toBe(true)
  })

  it('a retry after a dropped reply returns the stored outcome without resending', async () => {
    f = fixture()
    const me = device()
    const i = await f.engine.preview(me, place())
    const first = await f.engine.submit(me, { intentId: i.id, accountNumber: 'A1' })
    const again = await f.engine.submit(me, { intentId: i.id, accountNumber: 'A1' })
    expect(first.outcome).toBe('accepted')
    expect(again.outcome).toBe('accepted')
    expect(again.broker?.orderId).toBe(first.broker?.orderId)
    expect(f.broker.transmits).toHaveLength(1)
  })

  it('checks the stored outcome before the rate limit', async () => {
    f = fixture()
    let budget = 1
    const me = device('dev_a', { take: () => budget-- > 0 })
    const i = await f.engine.preview(me, place())
    await f.engine.submit(me, { intentId: i.id, accountNumber: 'A1' })
    // no budget left, but the retry is answered from the store
    expect((await f.engine.submit(me, { intentId: i.id, accountNumber: 'A1' })).outcome).toBe('accepted')
    const j = await f.engine.preview(me, place())
    await expect(f.engine.submit(me, { intentId: j.id, accountNumber: 'A1' })).rejects.toMatchObject({ code: 'rate_limited' })
  })

  it('sends exactly the frozen request; a different payload is refused', async () => {
    f = fixture()
    const me = device()
    const i = await f.engine.preview(me, place('A1', { ...limitBuy(), legs: [{ instrumentType: 'Future', symbol: '/ES', quantity: 1, action: 'Buy' }] }))
    // the alias was resolved and frozen
    expect((i.request as any).legs[0].symbol).toBe('/ESZ6')
    expect(i.externalIdentifier).toBe(`td-${i.id}`)
    await expect(f.engine.submit(me, { intentId: i.id, accountNumber: 'A1', request: { ...i.request, price: '2' } })).rejects.toThrow(/differs from the reviewed/)
    await f.engine.submit(me, { intentId: i.id, accountNumber: 'A1', request: i.request })
    expect(f.broker.transmits).toEqual([{ kind: 'place', account: 'A1', body: i.request! }])
  })

  it('an expired review is never sent', async () => {
    f = fixture()
    const me = device()
    const i = await f.engine.preview(me, place())
    setSystemTime(i.expiresAt)
    expect((await f.engine.submit(me, { intentId: i.id, accountNumber: 'A1' })).outcome).toBe('expired')
    expect(f.broker.transmits).toHaveLength(0)
  })

  it('reports an unsent review as expired once it can no longer go out, and never a sent one', async () => {
    f = fixture()
    const me = device()
    const lost = await f.engine.preview(me, place())
    const sent = await f.engine.preview(me, place())
    await f.engine.submit(me, { intentId: sent.id, accountNumber: 'A1' })
    expect(f.engine.get(me, lost.id).outcome).toBe('reviewed')
    setSystemTime(sent.expiresAt) // both reviews are over
    // A client whose submit never arrived asks, and learns that nothing was sent.
    const now = f.engine.get(me, lost.id)
    expect(now.outcome).toBe('expired')
    expect(now.updatedAt).toBeGreaterThan(lost.updatedAt)
    expect(f.published.at(-1)).toMatchObject({ id: lost.id, outcome: 'expired' })
    expect((await f.engine.submit(me, { intentId: lost.id, accountNumber: 'A1' })).outcome).toBe('expired')
    expect(f.engine.get(me, sent.id).outcome).toBe('accepted')
    expect(f.broker.transmits).toHaveLength(1)
  })

  it('a failed dry-run cannot be submitted', async () => {
    f = fixture()
    f.broker.dryRunResult = { ok: false, errors: [{ code: 'x', message: 'insufficient buying power' }], warnings: [] }
    const me = device()
    const i = await f.engine.preview(me, place())
    expect(i.outcome).toBe('denied')
    expect((await f.engine.submit(me, { intentId: i.id, accountNumber: 'A1' })).outcome).toBe('denied')
    expect(f.broker.transmits).toHaveLength(0)
  })
})

describe('account binding (finding #1)', () => {
  it('an intent only ever goes to the account it was reviewed for', async () => {
    f = fixture()
    const x = device('dev_x')
    const y = device('dev_y')
    const i = await f.engine.preview(x, place('A1'))
    // another device works on another account meanwhile
    const j = await f.engine.preview(y, place('B2'))
    await f.engine.submit(y, { intentId: j.id, accountNumber: 'B2' })
    // naming a different account is refused, nothing sent
    await expect(f.engine.submit(x, { intentId: i.id, accountNumber: 'B2' })).rejects.toThrow(/for account A1/)
    // another device cannot submit it at all
    await expect(f.engine.submit(y, { intentId: i.id, accountNumber: 'A1' })).rejects.toMatchObject({ code: 'not_found' })
    await f.engine.submit(x, { intentId: i.id, accountNumber: 'A1' })
    expect(f.broker.transmits.map((t) => t.account)).toEqual(['B2', 'A1'])
  })

  it('refuses accounts not on the login and accounts this login cannot trade', async () => {
    f = fixture()
    const me = device()
    await expect(f.engine.preview(me, place('Z9'))).rejects.toMatchObject({ code: 'forbidden' })
    const i = await f.engine.preview(me, place('R3'))
    expect(i.warnings.map((w) => w.code)).toContain('authority')
    await expect(f.engine.submit(me, { intentId: i.id, accountNumber: 'R3' })).rejects.toThrow(/cannot trade account R3/)
    expect(f.broker.transmits).toHaveLength(0)
  })
})

describe('reauthorization right before dispatch (I)', () => {
  it('a permission revoked between review and submit refuses the send (the review stays)', async () => {
    f = fixture()
    let allowed = true
    const me = device('dev_a', { can: () => allowed })
    const i = await f.engine.preview(me, place())
    allowed = false
    await expect(f.engine.submit(me, { intentId: i.id, accountNumber: 'A1' })).rejects.toMatchObject({ code: 'forbidden' })
    expect(f.broker.transmits).toHaveLength(0)
    expect(f.audits.at(-1)).toMatchObject({ outcome: 'denied', deviceId: 'dev_a' })
    expect(f.engine.view(i.id)?.outcome).toBe('reviewed')
    allowed = true
    expect((await f.engine.submit(me, { intentId: i.id, accountNumber: 'A1' })).outcome).toBe('accepted')
  })

  it('read-only turned on after review blocks the send', async () => {
    f = fixture()
    const me = device()
    const i = await f.engine.preview(me, place())
    f.readOnly.on = true
    await expect(f.engine.submit(me, { intentId: i.id, accountNumber: 'A1' })).rejects.toMatchObject({ code: 'read_only' })
    expect(f.broker.transmits).toHaveLength(0)
  })

  it('a rebuilt tastytrade session invalidates earlier reviews', async () => {
    f = fixture()
    const me = device()
    const i = await f.engine.preview(me, place())
    f.gen.value++
    expect((await f.engine.submit(me, { intentId: i.id, accountNumber: 'A1' })).error).toMatch(/connection changed/)
    expect(f.broker.transmits).toHaveLength(0)
  })
})

describe('crash recovery', () => {
  it('crash before the claim: the intent is still reviewed and sends once after restart', async () => {
    f = fixture()
    const me = device()
    const i = await f.engine.preview(me, place())
    const e2 = f.restart()
    expect(e2.view(i.id)?.outcome).toBe('reviewed')
    await e2.submit(me, { intentId: i.id, accountNumber: 'A1' })
    await e2.submit(me, { intentId: i.id, accountNumber: 'A1' })
    expect(f.broker.transmits).toHaveLength(1)
  })

  it('crash after the claim: unknown on restart, reconciled from the broker, never resent', async () => {
    f = fixture()
    const me = device()
    // the broker takes the order, then the process dies before the answer is saved
    f.broker.script = (op, b) => {
      b.accept(op)
      return new Promise(() => {})
    }
    const i = await f.engine.preview(me, place())
    void f.engine.submit(me, { intentId: i.id, accountNumber: 'A1' })
    await until(() => f.engine.view(i.id)?.dispatch === 'dispatching', 2000, 'claim')
    f.engine.stop()
    f.broker.script = null
    const e2 = f.restart()
    expect(f.alarms.some((a) => a.intentId === i.id)).toBe(true)
    const done = await until(() => (e2.view(i.id)?.outcome === 'accepted' ? e2.view(i.id) : undefined), 4000, 'reconciled')
    expect(done.broker?.orderId).toBeTruthy()
    // a retry by the client returns the stored outcome
    expect((await e2.submit(me, { intentId: i.id, accountNumber: 'A1' })).outcome).toBe('accepted')
    expect(f.broker.transmits).toHaveLength(1)
  })
})

describe('persistence failures', () => {
  it('a DB failure on the claim sends nothing', async () => {
    f = fixture()
    const me = device()
    const i = await f.engine.preview(me, place())
    f.engine.intents.claim = () => {
      throw new Error('disk I/O error')
    }
    const err = await f.engine.submit(me, { intentId: i.id, accountNumber: 'A1' }).catch((e) => e)
    expect(err).toBeInstanceOf(OrderError)
    expect(err.message).toMatch(/nothing was sent/)
    expect(f.broker.transmits).toHaveLength(0)
  })

  it('a DB failure after the broker acknowledged keeps the result, alarms and retries (finding #6, D)', async () => {
    f = fixture()
    const me = device()
    const i = await f.engine.preview(me, place())
    const real = f.engine.intents.finish.bind(f.engine.intents)
    let fails = 1
    f.engine.intents.finish = (...a: Parameters<typeof real>) => {
      if (fails-- > 0) throw new Error('database is locked')
      return real(...a)
    }
    const r = await f.engine.submit(me, { intentId: i.id, accountNumber: 'A1' })
    expect(r.outcome).toBe('accepted')
    expect(r.broker?.orderId).toBeTruthy()
    expect(r.alarm).toMatch(/could not save/)
    expect(f.alarms.some((a) => a.level === 'critical' && a.intentId === i.id)).toBe(true)
    await until(() => f.engine.view(i.id)?.dispatch === 'acknowledged', 3000, 'persist retry')
  })

  it('an audit-log failure after the broker accepted does not turn the result into an error (finding #6)', async () => {
    f = fixture()
    const me = device()
    const i = await f.engine.preview(me, place())
    ;(f.engine as any).opts.audit = () => {
      throw new Error('audit table locked')
    }
    const r = await f.engine.submit(me, { intentId: i.id, accountNumber: 'A1' })
    expect(r.outcome).toBe('accepted')
    expect(f.alarms.some((a) => /audit/.test(a.message))).toBe(true)
  })
})

describe('reconciliation (findings #4, #14, E)', () => {
  const uncertain = (f: Fixture, placeIt: boolean) => {
    f.broker.script = (op, b) => {
      if (placeIt) b.accept(op)
      return { kind: 'unknown', reason: 'socket hang up' }
    }
  }

  it('an unknown outcome found in history while the live list fails is resolved (no Promise.all loss)', async () => {
    f = fixture()
    const me = device()
    uncertain(f, true)
    f.broker.scanScript = (acct) => ({ live: { orders: [], complete: false, error: 'boom' }, history: { orders: f.broker.held.get(acct)!.map(mapOrder), complete: true } })
    const i = await f.engine.preview(me, place())
    const r = await f.engine.submit(me, { intentId: i.id, accountNumber: 'A1' })
    expect(r.outcome).toBe('unknown')
    await until(() => f.engine.view(i.id)?.outcome === 'accepted', 3000, 'resolved')
    expect(f.broker.transmits).toHaveLength(1)
  })

  it('a matching Rejected order means rejected, not success', async () => {
    f = fixture()
    const me = device()
    f.broker.script = (op, b) => {
      b.accept(op)
      const raw = b.held.get('A1')!.at(-1)
      Object.assign(raw, { status: 'Rejected', 'reject-reason': 'Not enough buying power' })
      return { kind: 'unknown', reason: 'timeout' }
    }
    const i = await f.engine.preview(me, place())
    await f.engine.submit(me, { intentId: i.id, accountNumber: 'A1' })
    const v = await until(() => (f.engine.view(i.id)?.outcome !== 'unknown' ? f.engine.view(i.id) : undefined), 3000, 'resolved')
    expect(v.outcome).toBe('rejected')
    expect(v.broker?.rejectReason).toMatch(/buying power/)
  })

  it('incomplete pagination is never treated as "not found": the intent stays unknown', async () => {
    f = fixture()
    const me = device()
    uncertain(f, false)
    f.broker.scanScript = () => ({ live: { orders: [], complete: false, error: 'page 2 failed' }, history: { orders: [], complete: false, error: 'page 2 failed' } })
    const i = await f.engine.preview(me, place())
    await f.engine.submit(me, { intentId: i.id, accountNumber: 'A1' })
    const v = await until(() => ((f.engine.view(i.id)?.checks ?? 0) >= 2 ? f.engine.view(i.id) : undefined), 3000, 'checks')
    expect(v.outcome).toBe('unknown')
    expect(v.lastCheckComplete).toBe(false)
    // even a complete scan without a match is not proof: still unknown, never resent
    f.broker.scanScript = null
    await f.engine.recheck(i.id)
    expect(f.engine.view(i.id)?.outcome).toBe('unknown')
    expect(f.engine.view(i.id)?.lastCheckComplete).toBe(true)
    const acked = f.engine.acknowledge(i.id, 'dev_a')
    expect(acked.acknowledgements?.[0]?.by).toBe('dev_a')
    expect(acked.outcome).toBe('unknown')
    expect(f.broker.transmits).toHaveLength(1)
  })

  it('an account-stream match resolves an unknown at once', async () => {
    f = fixture()
    const me = device()
    uncertain(f, false)
    f.broker.scanScript = () => ({ live: { orders: [], complete: false }, history: { orders: [], complete: false } })
    const i = await f.engine.preview(me, place())
    await f.engine.submit(me, { intentId: i.id, accountNumber: 'A1' })
    f.engine.onOrder('A1', mapOrder(rawOrder({ 'external-identifier': i.externalIdentifier, status: 'Live' })))
    expect(f.engine.view(i.id)?.outcome).toBe('accepted')
  })

  it('several orders with our identifier raise an alarm', async () => {
    f = fixture()
    const me = device()
    uncertain(f, false)
    const i = await f.engine.preview(me, place())
    f.broker.hold('A1', { 'external-identifier': `td-${i.id}` })
    f.broker.hold('A1', { 'external-identifier': `td-${i.id}` })
    await f.engine.submit(me, { intentId: i.id, accountNumber: 'A1' })
    await until(() => f.alarms.some((a) => /carry the external identifier/.test(a.message)), 3000, 'alarm')
  })
})

describe('broker lifecycle', () => {
  it('a late broker rejection turns an accepted intent into rejected', async () => {
    f = fixture()
    const me = device()
    const i = await f.engine.preview(me, place())
    const r = await f.engine.submit(me, { intentId: i.id, accountNumber: 'A1' })
    expect(r.outcome).toBe('accepted')
    f.engine.onOrder('A1', mapOrder(rawOrder({ id: Number(r.broker!.orderId), 'external-identifier': i.externalIdentifier, status: 'Rejected', 'reject-reason': 'Exchange closed', 'updated-at': Date.now() + 10 })))
    expect(f.engine.view(i.id)).toMatchObject({ outcome: 'rejected', broker: { rejectReason: 'Exchange closed' } })
  })

  it('a partial fill during a cancel is tracked per component', async () => {
    f = fixture()
    const me = device()
    const held = f.broker.hold('A1', { legs: [{ 'instrument-type': 'Equity', symbol: 'AAPL', quantity: '10', 'remaining-quantity': '10', action: 'Buy to Open', fills: [] }] })
    const c = await f.engine.prepareCancel(me, { accountNumber: 'A1', orderId: String(held.id), clientRequestId: 'cancel-1' })
    const r = await f.engine.submit(me, { intentId: c.id, accountNumber: 'A1' })
    expect(r.outcome).toBe('accepted')
    expect(r.broker?.status).toBe('Cancel Requested')
    f.engine.onOrder('A1', mapOrder({ ...held, status: 'Cancelled', 'updated-at': Date.now() + 50, legs: [{ 'instrument-type': 'Equity', symbol: 'AAPL', quantity: '10', 'remaining-quantity': '0', action: 'Buy to Open', fills: [{ 'fill-price': '1', quantity: '4' }] }] }))
    expect(f.engine.view(c.id)?.broker?.orders[0]).toMatchObject({ status: 'Cancelled', filledQuantity: 4 })
    // the same request id never cancels twice
    const again = await f.engine.prepareCancel(me, { accountNumber: 'A1', orderId: String(held.id), clientRequestId: 'cancel-1' })
    expect(again.id).toBe(c.id)
    await f.engine.submit(me, { intentId: again.id, accountNumber: 'A1' })
    expect(f.broker.transmits.filter((t) => t.kind === 'cancel')).toHaveLength(1)
  })

  it('an uncertain cancel is reconciled from the target, not lost (finding #10)', async () => {
    f = fixture()
    const me = device()
    const held = f.broker.hold('A1')
    f.broker.script = (op, b) => {
      b.accept(op)
      return { kind: 'unknown', reason: 'timeout' }
    }
    const c = await f.engine.prepareCancel(me, { accountNumber: 'A1', orderId: String(held.id), clientRequestId: 'cx' })
    expect((await f.engine.submit(me, { intentId: c.id, accountNumber: 'A1' })).outcome).toBe('unknown')
    await until(() => f.engine.view(c.id)?.outcome === 'accepted', 3000, 'cancel reconciled')
  })
})

describe('replace (findings #11, G)', () => {
  it('refuses GTD without a date and sends no legs', async () => {
    f = fixture()
    const me = device()
    const held = f.broker.hold('A1')
    await expect(f.engine.preview(me, { accountNumber: 'A1', operation: 'replace', orderId: String(held.id), changes: { orderType: 'Limit', timeInForce: 'GTD', price: 1.1, priceEffect: 'Debit' } })).rejects.toThrow(/GTD needs a date/)
    const i = await f.engine.preview(me, { accountNumber: 'A1', operation: 'replace', orderId: String(held.id), changes: { orderType: 'Limit', timeInForce: 'Day', price: 1.1 } })
    expect(i.request).not.toHaveProperty('legs')
    // the review alone says which order, what it is now, its legs and what it becomes: clients confirm these lines, not their own copy
    expect(i.targetOrderId).toBe(String(held.id))
    expect(i.summary).toEqual([`Change order #${held.id} (Live, Limit $1.00 debit, Day) to:`, 'Buy to Open 1 AAPL (Equity)', 'Limit $1.10 debit, Day', 'Account A1 · SIMULATOR'])
    expect(f.broker.dryRuns.at(-1)?.kind).toBe('replace')
    const r = await f.engine.submit(me, { intentId: i.id, accountNumber: 'A1' })
    expect(r.broker).toMatchObject({ originalOrderId: String(held.id) })
    expect(r.broker?.orderId).not.toBe(String(held.id))
  })

  it('a partial fill between review and submit refuses the replace', async () => {
    f = fixture()
    const me = device()
    const held = f.broker.hold('A1', { legs: [{ 'instrument-type': 'Equity', symbol: 'AAPL', quantity: '10', 'remaining-quantity': '10', action: 'Buy to Open', fills: [] }] })
    const i = await f.engine.preview(me, { accountNumber: 'A1', operation: 'replace', orderId: String(held.id), changes: { orderType: 'Limit', timeInForce: 'Day', price: 1.1 } })
    const leg = (held.legs as any[])[0]
    leg['remaining-quantity'] = '6'
    leg.fills = [{ 'fill-price': '1', quantity: '4' }]
    const r = await f.engine.submit(me, { intentId: i.id, accountNumber: 'A1' })
    expect(r.outcome).toBe('refused')
    expect(r.error).toMatch(/filled/)
    expect(f.broker.transmits).toHaveLength(0)
  })

  it('refuses to review a change of a partially filled order', async () => {
    f = fixture()
    const held = f.broker.hold('A1', { legs: [{ 'instrument-type': 'Equity', symbol: 'AAPL', quantity: '10', 'remaining-quantity': '7', action: 'Buy to Open', fills: [{ 'fill-price': '1', quantity: '3' }] }] })
    await expect(f.engine.preview(device(), { accountNumber: 'A1', operation: 'replace', orderId: String(held.id), changes: { orderType: 'Limit', timeInForce: 'Day', price: 1.1 } })).rejects.toThrow(/partially filled/)
  })
})

describe('a value too small to send', () => {
  const tiny = 0.000000001
  const refused = async (p: Parameters<Fixture['engine']['preview']>[1], why: RegExp) => {
    await expect(f.engine.preview(device(), p)).rejects.toThrow(why)
    expect(f.broker.dryRuns).toHaveLength(0)
    expect(f.broker.transmits).toHaveLength(0)
  }
  it('is refused with the reason for an order, a change and a bracket: never sent as 0', async () => {
    f = fixture()
    await refused({ accountNumber: 'A1', operation: 'place', order: limitBuy('AAPL', tiny, 100) }, /Quantity for AAPL is too small/)
    await refused({ accountNumber: 'A1', operation: 'place', order: limitBuy('AAPL', 1, tiny) }, /Limit price is too small/)
    await refused({ accountNumber: 'A1', operation: 'bracket', bracket: { entry: limitBuy('AAPL', tiny, 100), takeProfit: 110, exitTif: 'GTC' } }, /Quantity for AAPL is too small/)
    await refused({ accountNumber: 'A1', operation: 'bracket', bracket: { entry: limitBuy('AAPL', 1, 100), stopLoss: tiny, exitTif: 'GTC' } }, /Stop-loss is too small/)
    const held = f.broker.hold('A1')
    const change = (c: object) => ({ accountNumber: 'A1', operation: 'replace' as const, orderId: String(held.id), changes: { orderType: 'Limit' as const, timeInForce: 'Day' as const, priceEffect: 'Debit' as const, ...c } })
    await refused(change({ price: tiny }), /Limit price is too small/)
    await refused(change({ orderType: 'Stop', stopTrigger: tiny }), /Stop trigger is too small/)
  })
})

describe('brackets (finding #12, L)', () => {
  const bracket = (action: 'Buy to Open' | 'Sell to Close' = 'Buy to Open') => ({
    accountNumber: 'A1',
    operation: 'bracket' as const,
    bracket: { entry: { ...limitBuy('AAPL', 10, 100), priceEffect: action === 'Buy to Open' ? ('Debit' as const) : ('Credit' as const), legs: [{ instrumentType: 'Equity' as const, symbol: 'AAPL', quantity: 10, action }] }, takeProfit: 110, stopLoss: 95, exitTif: 'GTC' as const }
  })

  it('refuses a closing entry', async () => {
    f = fixture()
    await expect(f.engine.preview(device(), bracket('Sell to Close'))).rejects.toThrow(/must open a position/)
  })

  it('refuses when there is conflicting working exposure in the symbol', async () => {
    f = fixture()
    f.broker.hold('A1')
    await expect(f.engine.preview(device(), bracket())).rejects.toThrow(/working orders in AAPL/)
  })

  it('a fill between review and dispatch (position changed) refuses the bracket', async () => {
    f = fixture()
    const me = device()
    const i = await f.engine.preview(me, bracket())
    f.broker.store('A1').positions.set('AAPL', 10)
    const r = await f.engine.submit(me, { intentId: i.id, accountNumber: 'A1' })
    expect(r.outcome).toBe('refused')
    expect(f.broker.transmits).toHaveLength(0)
  })

  // The entry never closes (part of) a position, whichever source shows it and whatever the action is called.
  const instruments = [
    { instrumentType: 'Equity' as const, symbol: 'AAPL' },
    { instrumentType: 'Equity Option' as const, symbol: 'AAPL  261218C00200000' },
    { instrumentType: 'Future' as const, symbol: '/ESZ6' }
  ]
  for (const inst of instruments)
    for (const action of ['Buy to Open', 'Sell to Open', ...(inst.instrumentType === 'Future' ? ['Buy', 'Sell'] : [])] as LegAction[])
      for (const held of [1, 0, -1]) {
        const buy = action.startsWith('Buy')
        const offsets = buy ? held < 0 : held > 0
        const entry: OrderRequest = { orderType: 'Limit', timeInForce: 'Day', price: 100, priceEffect: buy ? 'Debit' : 'Credit', legs: [{ ...inst, quantity: 1, action }] }
        const params = { accountNumber: 'A1', bracket: { entry, takeProfit: buy ? 110 : 90, exitTif: 'GTC' as const } }
        /** what the account store and GET positions show */
        const show = (store: number, get: number) => {
          f.broker.store('A1').positions.set(inst.symbol, store)
          f.broker.positions = async () => [{ accountNumber: 'A1', symbol: inst.symbol, quantity: get } as Position]
        }
        const what = `${inst.instrumentType}, ${action} with ${held}`

        it(`${what}: ${offsets ? 'refused' : 'as before'} at the review`, async () => {
          f = fixture()
          show(held, held)
          const review = f.engine.preview(device(), params)
          if (offsets) await expect(review).rejects.toThrow(/must not close a position/)
          else if (held && !action.endsWith('Open')) await expect(review).rejects.toThrow(/must open from flat/)
          else expect((await review).review).toBe('reviewed')
          if (!held) return
          for (const [store, get] of [[held, 0], [0, held]]) {
            show(store, get)
            await expect(f.engine.preview(device(), params)).rejects.toThrow(/catching up/)
          }
        })

        for (const source of ['both', 'the account store', 'GET positions'])
          it(`${what} in ${source}: ${held ? 'refused' : 'as before'} at the send`, async () => {
            f = fixture()
            show(0, 0)
            const i = await f.engine.preview(device(), params)
            show(source === 'GET positions' ? 0 : held, source === 'the account store' ? 0 : held)
            const r = await f.engine.submit(device(), { intentId: i.id, accountNumber: 'A1' })
            if (held) expect(r.error).toMatch(/position changed since review/)
            else expect(r.outcome).toBe('accepted')
            expect(f.broker.transmits).toHaveLength(r.outcome === 'accepted' ? 1 : 0)
          })
      }
})

describe('market valuation (finding #9, K)', () => {
  it('refuses to value a market order without a fresh executable side', async () => {
    f = fixture()
    const me = device()
    const mkt = { orderType: 'Market' as const, timeInForce: 'Day' as const, legs: [{ instrumentType: 'Equity' as const, symbol: 'AAPL', quantity: 10, action: 'Buy to Open' as const }] }
    const i = await f.engine.preview(me, place('A1', mkt))
    expect(i.warnings.map((w) => w.code)).toContain('no_fresh_quote')
    f.quotes.set('AAPL:ask', { reason: 'stale', ageMs: 9000 })
    expect(f.engine.premium(i.id)).toMatchObject({ error: expect.stringMatching(/No fresh ask/) })
    f.quotes.set('AAPL:ask', { price: 101, ageMs: 100 })
    expect(f.engine.premium(i.id)).toMatchObject({ premium: 1010 })
  })
})
