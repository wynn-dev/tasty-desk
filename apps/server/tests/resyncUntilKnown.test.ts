import { expect, it, spyOn, vi } from 'bun:test'
import { AccountStreamer, ApiError, HttpTransport } from '@tasty-desk/core'
import { loadMasterKey } from '../src/secrets'
import { saveCredentials } from '../src/session'
import { limitBuy, rawOrder } from './fakeBroker'
import { cancelOrder, pairClient, startServer, waitFor } from './helpers'

const accountNumber = '5WT00001'

async function advance(ms: number) {
  vi.advanceTimersByTime(ms)
  await new Promise<void>((resolve) => setImmediate(resolve))
}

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

it('a cancel goes through within seconds once "too many requests" is over', async () => {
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

    const request = sim.request.bind(sim)
    sim.request = async (method, path, opts) => {
      if (method === 'GET') throw new ApiError('Too many requests', 429)
      return request(method, path, opts)
    }
    broker['acctStream']!['ws']!.close()
    await waitFor(() => session.status.accountError?.includes('Too many requests'))
    sim.request = request
    const t0 = Date.now()
    expect((await cancelOrder(client, { accountNumber, orderId, clientRequestId: crypto.randomUUID() })).outcome).toBe('accepted')
    expect(Date.now() - t0).toBeLessThan(5000)
    expect(sim.mutations.map((m) => m.method)).toEqual(['DELETE'])
    client.close()
  } finally {
    await h.close()
  }
})

it('a cancel goes through once the wait tastytrade asked for is over, not a longer one', async () => {
  const h = await startServer()
  try {
    const broker = await waitFor(() => h.server.session.brokerage)
    await waitFor(() => !broker.accountUnavailable(accountNumber))
    const { client } = await pairClient(h, ['read', 'preview', 'trade', 'modify'])
    const sim = h.server.session.sim!
    sim.matching = false
    const orderId = String(sim['createOrder'](accountNumber, rawOrder()).id)
    await waitFor(() => broker.store(accountNumber).order(orderId))

    const request = sim.request.bind(sim)
    const positions = `/accounts/${accountNumber}/positions`
    sim.request = async (method, path, opts) => {
      if (path === positions) throw new ApiError('Too many requests', 429)
      return request(method, path, opts)
    }
    vi.useFakeTimers()
    await broker.store(accountNumber).resync().catch(() => {})
    // From here positions are read over the real transport: 429 for 60 s from the first one, each asking for another 60 s.
    const asked: number[] = []
    const http = new HttpTransport('sandbox', { clientSecret: 'sim', refreshToken: 'sim' }, () => {}, {
      base: 'https://api.test',
      fetch: async (url) => {
        if (url.endsWith('/oauth/token')) return Response.json({ access_token: 'sim', expires_in: 900 })
        asked.push(Date.now())
        if (Date.now() < asked[0] + 60_000) return new Response('{}', { status: 429, headers: { 'Retry-After': '60' } })
        return Response.json(await request('GET', positions))
      }
    })
    Object.defineProperty(broker['transport'], 'retryAt', { get: () => http.retryAt })
    sim.request = (method, path, opts) => (path === positions ? http.request(method, path, opts) : request(method, path, opts))
    const pass = async (ms: number) => {
      for (; ms > 0; ms -= 50) {
        vi.advanceTimersByTime(50)
        for (let i = 0; i < 12; i++) await new Promise<void>((r) => setImmediate(r))
      }
    }
    const review = client.prepareCancel({ accountNumber, orderId, clientRequestId: crypto.randomUUID() })
    await pass(1500)
    const { id } = await review
    const sent = client.submitIntent({ accountNumber, intentId: id }).then((i) => i.outcome, (e) => e.code)
    await pass(63_000)
    expect(await sent).toBe('accepted')
    // The account's one load, and only after it the read of its closed positions.
    expect(asked).toHaveLength(3)
    expect(asked[1]).toBeGreaterThanOrEqual(asked[0] + 60_000)
    expect(sim.mutations.map((m) => m.method)).toEqual(['DELETE'])
    client.close()
  } finally {
    vi.useRealTimers()
    await h.close()
  }
})

it('a token outage during account recovery does not leave the phone seeing a failed login', async () => {
  // No poll for changed credentials: finding the ones saved below, it would restart the session a second time, at a random moment.
  const h = await startServer({ env: 'sandbox' }, { devicePollMs: 3600_000 })
  const { session } = h.server
  // Use the real HTTP transport, with all requests and stream acknowledgements supplied here.
  const stream = spyOn(AccountStreamer.prototype, 'start').mockImplementation(() => {})
  const hub = spyOn(session.hub, 'start').mockImplementation(() => {})
  let failures = 0
  const http = spyOn(globalThis, 'fetch').mockImplementation((async (input) => {
    const path = new URL(String(input)).pathname
    if (path === '/oauth/token') {
      if (failures > 0) {
        failures--
        return Response.json({}, { status: 503 })
      }
      return Response.json({ access_token: 'fake', expires_in: 900 })
    }
    const items = path === '/customers/me/accounts' ? [{ account: { 'account-number': accountNumber } }] : []
    return Response.json({ data: { items } })
  }) as typeof fetch)
  try {
    saveCredentials(h.store, loadMasterKey(h.configDir).box, 'sandbox', { clientSecret: 'fake', refreshToken: 'fake' })
    await session.restart()
    const broker = session.need()
    const socket = broker['acctStream']!
    const flush = () => new Promise<void>((resolve) => setImmediate(resolve))
    const acknowledge = async () => {
      socket['ackedAccounts'] = accountNumber
      socket['onState']('connected')
      socket['onSynced']([accountNumber])
      await flush()
    }
    await acknowledge()
    expect(broker.accountUnavailable(accountNumber)).toBeUndefined()
    socket['onState']('connecting')
    vi.useFakeTimers({ now: Date.now() + 900_000 })
    failures = 4
    await acknowledge()
    for (let i = 0; i < 3; i++) {
      vi.advanceTimersByTime(2000)
      await flush()
    }
    expect(failures).toBe(0)
    expect(broker.accountUnavailable(accountNumber)).toContain('503')
    vi.advanceTimersByTime(2000)
    await flush()
    expect(broker.accountUnavailable(accountNumber)).toBeUndefined()
    expect(session.status.api).toBe('connected')
    expect(session.status.apiError).toBeUndefined()
  } finally {
    vi.useRealTimers()
    await h.close()
    http.mockRestore()
    stream.mockRestore()
    hub.mockRestore()
  }
})

it('a later reload after a position without a quantity retries on the same connection and restores cancel', async () => {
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
    const request = sim.request.bind(sim)
    const position = structuredClone((await request('GET', `/accounts/${accountNumber}/positions`)).data.items[0])
    delete position.quantity
    position['updated-at'] = new Date().toISOString()
    let reads = 0
    sim.request = async (method, path, opts) => {
      if (path === `/accounts/${accountNumber}/balances` && ++reads <= 2) throw Error('HTTP 503')
      return request(method, path, opts)
    }
    vi.useFakeTimers()
    broker.store(accountNumber).apply({ type: 'CurrentPosition', data: position })
    await advance(0)
    expect(broker.accountUnavailable(accountNumber)).toContain('503')
    await advance(2000)
    await advance(4000)
    await advance(75_000) // finish the simulated requests and check for stray retries
    expect(broker.accountUnavailable(accountNumber)).toBeUndefined()
    expect(reads).toBe(3)
    vi.useRealTimers()
    expect((await cancelOrder(client, { accountNumber, orderId, clientRequestId: crypto.randomUUID() })).outcome).toBe('accepted')
    client.close()
  } finally {
    vi.useRealTimers()
    await h.close()
  }
})
