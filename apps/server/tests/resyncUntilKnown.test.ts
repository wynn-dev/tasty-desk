import { expect, it, vi } from 'bun:test'
import { limitBuy, rawOrder } from './fakeBroker'
import { cancelOrder, pairClient, startServer, waitFor } from './helpers'

const accountNumber = '5WT00001'

for (const part of ['positions', 'orders/live', 'balances']) {
  it(`a long ${part} outage after a stream drop holds cancels and sends only until the account recovers`, async () => {
    const h = await startServer()
    try {
      const { session } = h.server
      const broker = await waitFor(() => session.brokerage)
      await waitFor(() => !broker.accountUnavailable(accountNumber))
      const { client } = await pairClient(h, ['read', 'preview', 'trade', 'modify'])
      const sim = session.sim!
      sim.matching = false
      const orderId = String(sim['createOrder'](accountNumber, rawOrder()).id)
      await waitFor(() => broker.store(accountNumber).order(orderId))
      const cancel = await client.prepareCancel({ accountNumber, orderId, clientRequestId: crypto.randomUUID() })
      const buy = await client.preview({ accountNumber, order: limitBuy() })

      const request = sim.request.bind(sim)
      const reconnected = Promise.withResolvers<void>()
      let down = true
      sim.request = async (method, path, opts) => {
        if (down && method === 'GET' && path === `/accounts/${accountNumber}/${part}`) {
          reconnected.resolve()
          throw Error('HTTP 503')
        }
        return request(method, path, opts)
      }
      broker['acctStream']!['ws']!.close()
      await reconnected.promise
      // The socket has reconnected. Run only the REST retry delays on the fake clock.
      vi.useFakeTimers()
      const advance = async (ms: number) => {
        vi.advanceTimersByTime(ms)
        await new Promise<void>((resolve) => setImmediate(resolve))
      }
      await advance(0)
      for (const ms of [2000, 4000, 8000, 16000, 60_000]) await advance(ms)
      expect(session.status.accountError).toContain('503')
      for (const intent of [cancel, buy]) {
        await expect(client.call('orders.submit', { accountNumber, intentId: intent.id })).rejects.toMatchObject({ code: 'not_connected' })
      }
      expect(sim.mutations).toHaveLength(0)
      down = false
      await advance(65_000)
      vi.useRealTimers()

      expect(broker.accountUnavailable(accountNumber)).toBeUndefined()
      expect((await client.call('status')).accountError).toBeUndefined()
      expect((await cancelOrder(client, { accountNumber, orderId, clientRequestId: crypto.randomUUID() })).outcome).toBe('accepted')
      const next = await client.preview({ accountNumber, order: limitBuy() })
      expect((await client.submitIntent({ accountNumber, intentId: next.id })).outcome).toBe('accepted')
      expect(sim.mutations.map((m) => m.method)).toEqual(['DELETE', 'POST'])
      client.close()
    } finally {
      vi.useRealTimers()
      await h.close()
    }
  })
}
