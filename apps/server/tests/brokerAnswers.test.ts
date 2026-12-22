import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { Brokerage, type Transport } from '@tasty-desk/core'
import { device, fixture, limitBuy, rawOrder, type Fixture } from './fakeBroker'

// The engine and reconciler on the real API layer: a broker answer about
// another account or order never reaches a review or settles an intent (S7),
// and a dry-run of something else never passes one (S10).

let f: Fixture
let real: Brokerage
/** what tastytrade answers, by `METHOD path` */
let answers: Record<string, unknown>
const me = device()

beforeEach(async () => {
  f = fixture()
  answers = {
    'GET /customers/me/accounts': { items: ['A1', 'B2'].map((a) => ({ account: { 'account-number': a }, 'authority-level': 'owner' })) }
  }
  const transport = {
    request: async (method: string, path: string) => ({ data: answers[`${method} ${path}`] ?? { items: [] } }),
    accessToken: async () => 't',
    close() {}
  } as unknown as Transport
  real = new Brokerage({ env: 'mock', transport, streamerUrl: 'ws://127.0.0.1:1/none', onStatus: () => {}, onAccount: () => {} })
  await real.start()
  f.broker.getOrder = (a, id) => real.getOrder(a, id)
  f.broker.getComplexOrder = (a, id) => real.getComplexOrder(a, id)
  f.broker.scanOrders = (a, since?: string) => real.scanOrders(a, since ?? '2026-12-22')
  f.broker.dryRun = (...a: Parameters<Brokerage['dryRun']>) => real.dryRun(...a)
})
afterEach(() => {
  real.stop()
  f.close()
})

const change = { orderType: 'Limit' as const, timeInForce: 'Day' as const, price: 2, priceEffect: 'Debit' as const }
const bpe = { 'change-in-buying-power': '1', 'change-in-buying-power-effect': 'Debit' }

describe('S7: answers about another order', () => {
  it('a cancel or change is not reviewed from another order than the one it targets', async () => {
    answers['GET /accounts/A1/orders/5005'] = rawOrder({ id: 5006, 'account-number': 'B2' })
    await expect(f.engine.prepareCancel(me, { accountNumber: 'A1', orderId: '5005' })).rejects.toThrow(/Could not load order 5005/)
    await expect(f.engine.preview(me, { accountNumber: 'A1', orderId: '5005', changes: change })).rejects.toThrow(/Could not load order 5005/)
    answers['GET /accounts/A1/complex-orders/77'] = { id: 77, type: 'OCO', orders: [rawOrder({ 'account-number': 'B2', 'complex-order-id': 77 })] }
    await expect(f.engine.prepareCancel(me, { accountNumber: 'A1', complexOrderId: '77' })).rejects.toThrow(/Could not load complex order 77/)
  })

  it("another account's order with the same id never settles an unknown cancel", async () => {
    answers['GET /accounts/A1/orders/5005'] = rawOrder({ id: 5005 })
    f.broker.script = () => ({ kind: 'unknown', reason: 'timeout' })
    const sent = await f.engine.cancel(me, { accountNumber: 'A1', orderId: '5005' })
    expect(sent.dispatch).toBe('unknown')

    const cancelled = { id: 5005, status: 'Cancelled', 'updated-at': Date.now() + 1000 }
    answers['GET /accounts/A1/orders/live'] = { items: [rawOrder({ ...cancelled, 'account-number': 'B2' })] }
    const v = await f.engine.recheck(sent.id)
    expect(v).toMatchObject({ dispatch: 'unknown', lastCheckComplete: false })
    expect(v.broker?.cancelResult).toBeUndefined()

    // our own order, cancelled, does settle it
    answers['GET /accounts/A1/orders/live'] = { items: [rawOrder(cancelled)] }
    expect(await f.engine.recheck(sent.id)).toMatchObject({ dispatch: 'acknowledged', broker: { cancelResult: 'cancelled' } })
  })
})

describe('S7: the members of a verified group', () => {
  it('an unknown bracket gets its exits even when they do not repeat the group id', async () => {
    f.broker.script = () => ({ kind: 'unknown', reason: 'timeout' })
    const order = rawOrder({ id: 1, status: 'Filled', 'complex-order-id': 77 })
    f.broker.dryRun = async () => ({ ok: true, errors: [], warnings: [] }) as never
    const i = await f.engine.preview(me, { accountNumber: 'A1', bracket: { entry: limitBuy(), takeProfit: 2, stopLoss: 0.5, exitTif: 'GTC' } })
    expect((await f.engine.submit(me, { intentId: i.id, accountNumber: 'A1' })).dispatch).toBe('unknown')
    const trigger = { ...order, 'external-identifier': i.externalIdentifier }
    answers['GET /accounts/A1/orders/live'] = { items: [trigger] }
    answers['GET /accounts/A1/complex-orders/77'] = {
      id: 77,
      type: 'OTOCO',
      'trigger-order': trigger,
      orders: [rawOrder({ id: 2, status: 'Filled' }), rawOrder({ id: 3, status: 'Cancelled' })]
    }
    const v = await f.engine.recheck(i.id)
    expect(v.broker?.orders.map((o) => [o.id, o.role])).toEqual([['1', 'trigger'], ['2', 'exit'], ['3', 'exit']])
    expect(f.engine.reconciler.isTracked(i.id)).toBe(false)
  })
})

describe('S10: dry-runs of something else', () => {
  it('an order whose dry-run describes another one is denied and cannot be sent', async () => {
    answers['POST /accounts/A1/orders/dry-run'] = { order: rawOrder({ price: '9.0' }), 'buying-power-effect': bpe }
    const i = await f.engine.preview(me, { accountNumber: 'A1', order: limitBuy() })
    expect(i).toMatchObject({ outcome: 'denied', dryRun: { ok: false } })
    await f.engine.submit(me, { intentId: i.id, accountNumber: 'A1' })
    expect(f.broker.transmits).toHaveLength(0)
  })

  it('a change is checked against the legs of its original order', async () => {
    answers['GET /accounts/A1/orders/5005'] = rawOrder({ id: 5005 })
    const run = async (qty: string) => {
      const legs = [{ 'instrument-type': 'Equity', symbol: 'AAPL', quantity: qty, action: 'Buy to Open' }]
      answers['POST /accounts/A1/orders/5005/dry-run'] = { order: rawOrder({ price: '2', legs }), 'buying-power-effect': bpe }
      return f.engine.preview(me, { accountNumber: 'A1', orderId: '5005', changes: change })
    }
    expect(await run('1')).toMatchObject({ outcome: 'reviewed', dryRun: { ok: true } })
    expect(await run('5')).toMatchObject({ outcome: 'denied', dryRun: { ok: false } })
  })
})
