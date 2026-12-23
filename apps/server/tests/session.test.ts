import { describe, expect, it } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fillPrice, orderStatusText } from '@tasty-desk/core'
import { IntentStore } from '../src/orders/intents'
import { RUNTIME_FILE } from '../src/paths'
import { rawOrder } from './fakeBroker'
import { cancelOrder, pairClient, startServer, waitFor } from './helpers'

describe('session lifecycle', () => {
  it('a restart during start supersedes it instead of stranding the session (finding #16)', async () => {
    const h = await startServer()
    try {
      // start() is still connecting: restart twice right away
      void h.server.session.restart()
      void h.server.session.restart()
      await waitFor(() => h.server.session.brokerage?.isReady && h.server.session.status.api === 'connected', 10_000, 'brokerage after restarts')
      const gen = h.server.session.brokerageGen
      await new Promise((r) => setTimeout(r, 300))
      expect(h.server.session.brokerage?.isReady).toBe(true)
      expect(h.server.session.brokerageGen).toBe(gen)
    } finally {
      await h.close()
    }
  })

  it('the runtime file records the effective mode for `tdsrv status` (finding #25)', async () => {
    const h = await startServer({ readOnly: false }, { forceReadOnly: true })
    try {
      const rt = JSON.parse(readFileSync(join(h.config.dataDir, RUNTIME_FILE), 'utf8'))
      // configured writable, effectively locked read-only
      expect(rt).toMatchObject({ env: 'mock', readOnly: true, readOnlyLocked: true })
      expect(h.config.readOnly).toBe(false)
    } finally {
      await h.close()
    }
  })

  for (const dated of ['before', 'after'] as const)
    it(`M18: a fill in an answer to the session before new credentials, dated ${dated} the last report, reaches the current one, which publishes it once`, async () => {
      const h = await startServer()
      const { session, engine } = h.server
      const account = '5WT00001'
      try {
        let resynced = () => {}
        const published: string[][] = []
        session.on({ status() {}, account: (s) => s.accountNumber === account && published.push(s.orders.map(orderStatusText)), resynced: (a) => a === account && resynced() })
        const synced = () => new Promise<void>((r) => (resynced = r))
        if (!session.brokerage || session.brokerage.accountUnavailable(account)) await synced()
        const o = rawOrder({ 'account-number': account, status: 'Rejected', editable: false, cancellable: false, 'reject-reason': 'Exchange closed' })
        const legs = (n: number) => [{ ...o.legs[0], quantity: '2', 'remaining-quantity': '0', fills: [100, 102].slice(0, n).map((price) => ({ quantity: '1', 'fill-price': String(price) })) }]
        const partial = { ...o, legs: legs(1) }
        const full = { ...o, status: 'Filled', 'updated-at': o['updated-at'] + (dated === 'before' ? -1 : 1), 'reject-reason': undefined, legs: legs(2) }
        const late = Promise.withResolvers<any>()
        const sim = session.sim!
        const request = sim.request.bind(sim)
        let first = true
        sim.request = (async (m: any, p: string, ...rest: any[]) => {
          if (p !== `/accounts/${account}/orders`) return (request as any)(m, p, ...rest)
          if (!first) return { data: { items: [partial] } }
          first = false
          return late.promise
        }) as typeof sim.request
        const asked = session.brokerage!.todayOrders(account)
        const again = synced()
        await session.restart()
        await again
        const today = async () => orderStatusText((await session.brokerage!.todayOrders(account))[0])
        expect(await today()).toBe('Rejected, 1 of 2 filled')
        await new Promise((r) => setTimeout(r, 100))
        published.length = 0
        late.resolve({ data: { items: [full] } })
        // M20: where the last report is this session's, it lists only the $100 fill, so the price is not known (it was shown as $100, not $101).
        const price = dated === 'before' ? undefined : 101
        expect(fillPrice((await asked)[0])).toBe(price)
        await new Promise((r) => setTimeout(r, 100))
        expect(published).toEqual([['Filled']])
        expect(engine.knownFills(account, String(o.id)).map((f) => f.filled)).toEqual([2])
        expect(await today()).toBe('Filled')
        const shown = session.snapshot(account).orders[0]
        expect(orderStatusText(shown)).toBe('Filled')
        expect([shown.legs[0].fills?.map((f) => f.price), fillPrice(shown)]).toEqual([dated === 'before' ? [100] : [100, 102], price])
      } finally {
        await h.close()
      }
    })

  it('a new simulator run forgets what orders of an earlier one filled, and nothing else', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'tdsrv-sim-'))
    const order = { accountNumber: '5WT00001', operation: 'place' as const, order: { orderType: 'Limit' as const, timeInForce: 'Day' as const, price: 1, priceEffect: 'Debit' as const, legs: [{ instrumentType: 'Equity' as const, symbol: 'AAPL', quantity: 2, action: 'Buy to Open' as const }] } }
    const run = async (fn: (h: Awaited<ReturnType<typeof startServer>>, orderId: string, filled: () => number | undefined) => Promise<void>) => {
      const h = await startServer({ dataDir })
      try {
        await waitFor(() => h.server.session.brokerage?.isReady, 10_000, 'the simulator')
        const { client } = await pairClient(h, ['read', 'preview', 'trade', 'modify'])
        const p = await client.call('orders.preview', order)
        const { broker } = await client.submitIntent({ accountNumber: order.accountNumber, intentId: p.id })
        await fn(h, broker!.orderId!, () => new IntentStore(h.store.db).get(p.id)!.broker!.orders[0].filledQuantity)
        client.close()
      } finally {
        await h.close()
      }
    }
    try {
      let first = ''
      await run(async (h, orderId, filled) => {
        first = orderId
        h.server.session.sim!.fillNow(Number(orderId))
        await waitFor(() => filled() === 2, 5000, 'the fill')
        for (const env of ['production', 'sandbox'] as const) new IntentStore(h.store.db).raiseFill({ env, account: 'A1', orderId, leg: 'Buy to Open AAPL', filled: 3 })
      })
      await run(async (h, orderId, filled) => {
        expect(orderId).not.toBe(first)
        expect(filled()).toBeUndefined()
        expect(new IntentStore(h.store.db).fills('mock', order.accountNumber, first)).toEqual([])
        for (const env of ['production', 'sandbox'] as const) expect(new IntentStore(h.store.db).fills(env, 'A1', first)).toMatchObject([{ filled: 3 }])
      })
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  it('order and group numbers never repeat between simulator runs, so a repeated cancel cannot hit an order of the next run', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'tdsrv-sim-'))
    const accountNumber = '5WT00001'
    const limit = (symbol: string) => ({ orderType: 'Limit' as const, timeInForce: 'Day' as const, price: 1, priceEffect: 'Debit' as const, legs: [{ instrumentType: 'Equity' as const, symbol, quantity: 1, action: 'Buy to Open' as const }] })
    const run = async (symbol: string, fn: (h: Awaited<ReturnType<typeof startServer>>, client: Awaited<ReturnType<typeof pairClient>>['client'], id: string) => Promise<void>) => {
      const h = await startServer({ dataDir })
      try {
        await waitFor(() => h.server.session.brokerage?.isReady, 10_000, 'the simulator')
        const { client } = await pairClient(h, ['read', 'preview', 'trade', 'modify'])
        const p = await client.call('orders.preview', { accountNumber, operation: 'place', order: limit(symbol) })
        await fn(h, client, (await client.submitIntent({ accountNumber, intentId: p.id })).broker!.orderId!)
        client.close()
      } finally {
        await h.close()
      }
    }
    const group = async (h: Awaited<ReturnType<typeof startServer>>) => {
      const leg = (action: string) => [{ 'instrument-type': 'Equity', symbol: 'AAPL', quantity: '1', action }]
      const body = { type: 'OTOCO', 'trigger-order': { 'order-type': 'Limit', 'time-in-force': 'Day', price: '1', 'price-effect': 'Debit', legs: leg('Buy to Open') }, orders: [] }
      return String((await h.server.session.sim!.request('POST', `/accounts/${accountNumber}/complex-orders`, { body })).data['complex-order'].id)
    }
    try {
      let cancel = { accountNumber, orderId: '', clientRequestId: 'one' }
      let bracket = ''
      await run('AAPL', async (h, client, orderId) => {
        cancel = { ...cancel, orderId }
        expect((await cancelOrder(client, cancel)).outcome).toBe('accepted')
        bracket = await group(h)
      })
      await run('MSFT', async (h, client, orderId) => {
        // the desktop asks again, with the same request id, after the restart
        await expect(cancelOrder(client, cancel)).rejects.toThrow(/not/i)
        expect(h.server.session.sim!.mutations.filter((m) => m.method === 'DELETE')).toEqual([])
        expect(h.server.session.sim!.allOrders().find((o) => String(o.id) === orderId).status).toBe('Live')
        expect(await group(h)).not.toBe(bracket)
      })
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  }, 30_000)
})
