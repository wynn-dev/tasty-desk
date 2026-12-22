import { describe, expect, it } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { IntentStore } from '../src/orders/intents'
import { RUNTIME_FILE } from '../src/paths'
import { pairClient, startServer, waitFor } from './helpers'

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
    const h = await startServer({ env: 'production', readOnly: false }, { forceReadOnly: true, env: 'mock' })
    try {
      const rt = JSON.parse(readFileSync(join(h.config.dataDir, RUNTIME_FILE), 'utf8'))
      // configured production, effectively the simulator and locked read-only
      expect(rt).toMatchObject({ env: 'mock', readOnly: true, readOnlyLocked: true })
      expect(h.config.env).toBe('production')
    } finally {
      await h.close()
    }
  })

  it('a new simulator run, whose order numbers start over, forgets what orders of an earlier one filled, and nothing else', async () => {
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
        expect(orderId).toBe(first)
        expect(filled()).toBeUndefined()
        expect(new IntentStore(h.store.db).fills('mock', order.accountNumber, orderId)).toEqual([])
        for (const env of ['production', 'sandbox'] as const) expect(new IntentStore(h.store.db).fills(env, 'A1', orderId)).toMatchObject([{ filled: 3 }])
      })
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })
})
