import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { applyQuoteMask } from '@tasty-desk/core/quoteCodec'
import { workingOrders } from '@tasty-desk/core/replaced'
import type { AgentApproval, CandleUpdate, JobUpdate, OrderRequest, Quote, QuoteBatch } from '@tasty-desk/core/types'
import { CLOSE, RpcError, challengePayload, toBase64Url, type UserStateEntry } from '@tasty-desk/protocol'
import { createPairingCode } from '../src/auth'
import { cancelOrder, makeSigner, newClient, pairClient, startServer, waitFor, type Harness, type TestClient } from './helpers'

// The whole stack offline: a simulator server on a random port, real paired
// clients over WebSocket, simulated orders. No tastytrade account involved.

const limitBuy = (symbol: string, qty: number, price: number): OrderRequest => ({
  orderType: 'Limit',
  timeInForce: 'Day',
  price,
  priceEffect: 'Debit',
  legs: [{ instrumentType: 'Equity', symbol, quantity: qty, action: 'Buy to Open' }]
})

/** Client-side decoder: per-connection id table, like the desktop does. */
function quoteBook(c: TestClient) {
  let ids = new Map<number, string>()
  const quotes = new Map<string, Quote>()
  let batches = 0
  c.client.on('quotes', (b: QuoteBatch) => {
    batches++
    if (b.reset) ids = new Map()
    for (const [id, s] of b.defs ?? []) ids.set(id, s)
    let i = 0
    while (i < b.data.length) {
      const id = b.data[i++]
      const mask = b.data[i++]
      const sym = ids.get(id)
      if (sym === undefined) throw new Error(`undefined symbol id ${id}`)
      const q = quotes.get(sym) ?? {}
      i = applyQuoteMask(q, b.data, i, mask, b.ts)
      quotes.set(sym, q)
    }
  })
  return { quotes, batches: () => batches }
}

let h: Harness
beforeAll(async () => {
  h = await startServer({ limits: { authPerMinute: 1000, orderActionsPerMinute: 1000 } })
  await waitFor(() => h.server.session.status.api === 'connected', 10_000, 'simulator brokerage')
})
afterAll(async () => {
  await h?.close()
})

describe('pairing and auth', () => {
  it('pairs with a one-time code and reconnects by signing challenges', async () => {
    const t = await pairClient(h)
    expect(t.client.state).toBe('ready')
    expect(t.client.device?.permissions).toEqual(['read', 'preview'])
    expect(t.client.status?.env).toBe('mock')
    t.client.close()
    // The same key, now as a known device.
    const again = newClient(h.url, t.signer, t.deviceId)
    again.connect()
    await waitFor(() => again.state === 'ready', 5000, 'auth')
    expect(again.device?.id).toBe(t.deviceId)
    again.close()
  })

  it('refuses wrong, reused and expired codes', async () => {
    const code = createPairingCode(h.store, { ttlMs: 60_000 })
    const a = newClient(h.url, await makeSigner())
    await expect(a.pair('AAAAA-AAAAA', 'x')).rejects.toThrow(/Wrong or expired/)
    const b = newClient(h.url, await makeSigner())
    await b.pair(code, 'first')
    b.close()
    const c = newClient(h.url, await makeSigner())
    await expect(c.pair(code, 'second')).rejects.toThrow(/Wrong or expired/)
    const expired = createPairingCode(h.store, { ttlMs: -1 })
    const d = newClient(h.url, await makeSigner())
    await expect(d.pair(expired, 'late')).rejects.toThrow(/Wrong or expired/)
  })

  it('refuses a device whose signature does not match its key', async () => {
    const t = await pairClient(h)
    t.client.close()
    const imposter = newClient(h.url, await makeSigner(), t.deviceId)
    const states: { state: string; closeCode?: number }[] = []
    imposter.on('state', (s) => states.push(s))
    imposter.connect()
    await waitFor(() => imposter.state === 'failed', 5000, 'auth failure')
    expect(states.at(-1)?.closeCode).toBe(CLOSE.authFailed)
  })

  it('refuses a client that reports a different TLS certificate (relay)', async () => {
    // The server has no TLS here, so a reported fingerprint is ignored; check
    // the signature still binds it: a signature over fingerprint A does not
    // verify for a message claiming fingerprint B.
    const signer = await makeSigner()
    const sig = await signer.sign(challengePayload({ purpose: 'auth', serverId: 's', nonce: 'n', subject: 'd', tlsFingerprint: 'aa' }))
    const { verifyDeviceSignature } = await import('@tasty-desk/protocol')
    expect(await verifyDeviceSignature(signer.publicKey, challengePayload({ purpose: 'auth', serverId: 's', nonce: 'n', subject: 'd', tlsFingerprint: 'bb' }), sig)).toBe(false)
    expect(toBase64Url(sig).length).toBeGreaterThan(80)
  })

  it('rate-limits auth attempts per IP', async () => {
    const strict = await startServer({ limits: { authPerMinute: 2, orderActionsPerMinute: 30 } })
    try {
      const codes: number[] = []
      for (let i = 0; i < 3; i++) {
        const c = newClient(strict.url, await makeSigner())
        c.on('state', (s) => s.closeCode && codes.push(s.closeCode))
        await c.pair('AAAAA-AAAAA', 'x').catch(() => {})
      }
      expect(codes).toEqual([CLOSE.authFailed, CLOSE.authFailed, CLOSE.rateLimited])
    } finally {
      await strict.close()
    }
  })
})

describe('market data', () => {
  let t: TestClient
  beforeAll(async () => {
    t = await pairClient(h)
  })
  afterAll(() => t.client.close())

  it('streams packed quote batches with per-connection ids', async () => {
    const book = quoteBook(t)
    t.client.subscribeQuotes(['SPY', 'AAPL'])
    await waitFor(() => (book.quotes.get('SPY')?.bid ?? 0) > 0 && (book.quotes.get('AAPL')?.ask ?? 0) > 0, 8000, 'quotes')
    const before = book.quotes.get('SPY')!.ts
    await waitFor(() => (book.quotes.get('SPY')?.ts ?? 0) > (before ?? 0), 8000, 'quote updates')
    t.client.unsubscribeQuotes(['SPY', 'AAPL'])
  })

  it('streams candle history then live bars', async () => {
    const updates: CandleUpdate[] = []
    t.client.on('candles', (u) => updates.push(u))
    t.client.subscribeCandles('SPY', '5m', Date.now() - 2 * 86400_000, false)
    const snap = await waitFor(() => updates.find((u) => u.snapshot), 8000, 'candle snapshot')
    expect(snap.key).toBe('SPY{=5m}')
    expect(snap.candles.length).toBeGreaterThan(50)
    expect(snap.candles[0].time).toBeLessThan(snap.candles.at(-1)!.time)
    await waitFor(() => updates.some((u) => !u.snapshot), 8000, 'live bar')
    t.client.unsubscribeCandles('SPY', '5m', false)
  })

  it('serves monthly bars (1mo)', async () => {
    const updates: CandleUpdate[] = []
    t.client.on('candles', (u) => updates.push(u))
    t.client.subscribeCandles('SPY', '1mo', Date.now() - 5 * 365 * 86400_000, false)
    const snap = await waitFor(() => updates.find((u) => u.snapshot && u.key === 'SPY{=1mo}'), 8000, 'monthly snapshot')
    expect(snap.candles.length).toBeGreaterThan(24)
    t.client.unsubscribeCandles('SPY', '1mo', false)
  })

  it('answers lookups', async () => {
    const inst = await t.client.call('symbols.resolve', { input: 'AAPL' })
    expect(inst).toMatchObject({ symbol: 'AAPL', instrumentType: 'Equity', streamerSymbol: 'AAPL' })
    const chain = await t.client.call('chain.get', { underlying: inst })
    expect(chain.expirations.length).toBeGreaterThan(3)
    const snap = await t.client.call('account.snapshot')
    expect(snap.accounts[0].accountNumber).toBe('5WT00001')
    expect(snap.accounts.map((a) => a.authorityLevel)).toEqual(['owner', 'owner'])
    expect(snap.positions.length).toBeGreaterThan(0)
  })

  it('replays large subscription sets in acknowledged batches, counted once (finding #20)', async () => {
    const c = await pairClient(h)
    const syms = Array.from({ length: 2500 }, (_, i) => `ZZ${i}`)
    const subsOnServer = () => {
      const conns = (h.server as unknown as { conns: Map<number, { deviceId: string; quoteSubs: Set<string> }> }).conns
      return [...conns.values()].find((x) => x.deviceId === c.deviceId)?.quoteSubs.size ?? 0
    }
    c.client.subscribeQuotes(syms)
    c.client.subscribeQuotes(syms.slice(0, 10)) // refcounted locally: nothing new is sent
    await waitFor(() => subsOnServer() === 2500, 5000, 'first subscription')
    h.server.dropConnections(CLOSE.tooSlow, 'test drop')
    await waitFor(() => c.client.state !== 'ready', 3000, 'drop')
    await waitFor(() => c.client.state === 'ready', 8000, 'reconnect')
    await waitFor(() => subsOnServer() === 2500, 5000, 'replayed subscription')
    c.client.close()
  })

  it('resubscribes after the connection drops', async () => {
    const c = await pairClient(h)
    const book = quoteBook(c)
    c.client.subscribeQuotes(['MSFT'])
    await waitFor(() => (book.quotes.get('MSFT')?.bid ?? 0) > 0, 8000, 'first quotes')
    const n = book.batches()
    h.server.dropConnections(CLOSE.tooSlow, 'test drop')
    await waitFor(() => c.client.state === 'offline' || c.client.state === 'connecting', 3000, 'drop')
    await waitFor(() => c.client.state === 'ready', 8000, 'reconnect')
    book.quotes.delete('MSFT')
    await waitFor(() => (book.quotes.get('MSFT')?.bid ?? 0) > 0 && book.batches() > n, 8000, 'quotes after reconnect')
    c.client.close()
  })
})

const A1 = '5WT00001'
const B2 = '5WT00002'

async function previewed(c: TestClient, order: OrderRequest = limitBuy('AAPL', 1, 1), accountNumber = A1) {
  const i = await c.client.preview({ accountNumber, order })
  expect(i.outcome).toBe('reviewed')
  return i
}

const sim = () => h.server.session.sim!
const posts = () => sim().mutations.filter((m) => m.method === 'POST').length

describe('candle history (M5)', () => {
  it('a longer request on an existing subscription brings older bars through SDK and server', async () => {
    const t = await pairClient(h)
    const snaps: CandleUpdate[] = []
    t.client.on('candles', (u) => u.snapshot && snaps.push(u))
    const now = Date.now()
    t.client.subscribeCandles('AAPL', '1h', now - 2 * 86400_000, false)
    await waitFor(() => snaps.length >= 1, 8000, 'first snapshot')
    const firstOldest = snaps[0].candles[0]?.time ?? Infinity
    t.client.subscribeCandles('AAPL', '1h', now - 20 * 86400_000, false)
    await waitFor(() => snaps.length >= 2, 8000, 'backfilled snapshot')
    expect(snaps.at(-1)!.candles[0].time).toBeLessThan(firstOldest)
    t.client.close()
  })
})

describe('orders, permissions and read-only (protocol v2)', () => {
  let t: TestClient
  beforeAll(async () => {
    t = await pairClient(h)
  })
  afterAll(() => t.client.close())

  it('previews with the default permissions but cannot trade', async () => {
    const i = await previewed(t)
    expect(i.request).toMatchObject({ 'order-type': 'Limit', 'external-identifier': `td-${i.id}` })
    expect(i.dryRun?.ok).toBe(true)
    const err = await t.client.submitIntent({ intentId: i.id, accountNumber: A1 }).catch((e: RpcError) => e)
    expect(err).toBeInstanceOf(RpcError)
    expect((err as RpcError).code).toBe('forbidden')
    expect((err as RpcError).message).toMatch(/tdsrv devices grant .* trade/)
    expect(h.store.recentAudit('device', 5).find((e) => e.tool === 'orders.submit')).toMatchObject({ outcome: 'denied', deviceId: t.deviceId })
    await expect(t.client.call('devices.list')).rejects.toThrow(/admin/)
  })

  it('refuses the v1 account-less order methods', async () => {
    await expect((t.client.call as (m: string, p: unknown) => Promise<unknown>).call(t.client, 'orders.dryRun', { order: limitBuy('AAPL', 1, 1) })).rejects.toThrow(/protocol v2/)
    await expect(t.client.call('orders.submit', { order: limitBuy('AAPL', 1, 1) } as never)).rejects.toThrow(/intentId/)
    await expect(t.client.call('orders.preview', { order: limitBuy('AAPL', 1, 1) } as never)).rejects.toThrow(/accountNumber/)
  })

  it('places and cancels after a grant, on the named account, audited with the device id', async () => {
    const changed = new Promise((r) => t.client.on('device', r))
    h.store.setPermissions(t.deviceId, ['read', 'preview', 'trade', 'modify'])
    await changed
    expect(t.client.device?.permissions).toContain('trade')
    const i = await previewed(t)
    const res = await t.client.submitIntent({ intentId: i.id, accountNumber: A1 })
    expect(res.outcome).toBe('accepted')
    const orderId = res.broker!.orderId!
    const snap = await waitFor(async () => {
      const s = await t.client.call('account.snapshot', { accountNumber: A1 })
      return s.orders.find((o) => o.id === orderId && o.status === 'Live') && s
    })
    expect(snap.accountNumber).toBe(A1)
    expect(snap.orders.find((o) => o.id === orderId)?.externalIdentifier).toBe(`td-${i.id}`)
    const c = await cancelOrder(t.client, { accountNumber: A1, orderId, clientRequestId: crypto.randomUUID() })
    expect(c.outcome).toBe('accepted')
    expect(['Cancel Requested', 'Cancelled']).toContain(c.broker?.status ?? '')
    await waitFor(async () => (await t.client.call('intents.get', { intentId: c.id })).broker?.status === 'Cancelled' || undefined, 5000, 'cancelled')
    const audit = h.store.recentAudit('device', 10)
    expect(audit.find((e) => e.tool === 'orders.submit' && e.outcome === 'ok')).toMatchObject({ deviceId: t.deviceId })
    expect(audit.find((e) => e.tool === 'orders.cancel' && e.outcome === 'ok')).toMatchObject({ deviceId: t.deviceId })
  })

  it('validates order params on the server', async () => {
    const bad = await t.client.preview({ accountNumber: A1, order: { ...limitBuy('AAPL', 1, 1), legs: [] } as OrderRequest }).catch((e: RpcError) => e)
    expect((bad as RpcError).code).toBe('bad_request')
    const gtd = await t.client.preview({ accountNumber: A1, order: { ...limitBuy('AAPL', 1, 1), timeInForce: 'GTD' } }).catch((e: RpcError) => e)
    expect((gtd as RpcError).message).toMatch(/GTD needs a date/)
    const unknown = await t.client.preview({ accountNumber: 'NOPE1', order: limitBuy('AAPL', 1, 1) }).catch((e: RpcError) => e)
    expect((unknown as RpcError).code).toBe('forbidden')
  })

  it('read-only: anyone may turn it on, only admin off, locks hold', async () => {
    const i = await previewed(t)
    let st = await t.client.call('server.setReadOnly', { readOnly: true })
    expect(st.readOnly).toBe(true)
    const blocked = await t.client.submitIntent({ intentId: i.id, accountNumber: A1 }).catch((e: RpcError) => e)
    expect((blocked as RpcError).code).toBe('read_only')
    const cancel = await cancelOrder(t.client, { accountNumber: A1, orderId: '1', clientRequestId: crypto.randomUUID() }).catch((e: RpcError) => e)
    expect((cancel as RpcError).message).toMatch(/read-only|Could not load order/i)
    // Review still works.
    expect((await previewed(t)).dryRun?.ok).toBe(true)
    await expect(t.client.call('server.setReadOnly', { readOnly: false })).rejects.toThrow(/admin/)
    h.store.setPermissions(t.deviceId, ['read', 'preview', 'trade', 'modify', 'admin'])
    await waitFor(() => t.client.device?.permissions.includes('admin'), 3000, 'admin grant')
    st = await t.client.call('server.setReadOnly', { readOnly: false })
    expect(st.readOnly).toBe(false)
    // the review survived the read-only spell and can be sent now
    expect((await t.client.submitIntent({ intentId: i.id, accountNumber: A1 })).outcome).toBe('accepted')
  })

  it('a forced read-only server cannot be switched off remotely', async () => {
    const ro = await startServer({}, { forceReadOnly: true })
    try {
      await waitFor(() => ro.server.session.status.api === 'connected', 10_000, 'brokerage')
      const c = await pairClient(ro, ['read', 'preview', 'trade', 'modify', 'admin'])
      expect(c.client.status).toMatchObject({ readOnly: true, readOnlyLocked: true })
      const i = await previewed(c)
      const err = await c.client.submitIntent({ intentId: i.id, accountNumber: A1 }).catch((e: RpcError) => e)
      expect((err as RpcError).message).toMatch(/TASTY_FORCE_READONLY/)
      await expect(c.client.call('server.setReadOnly', { readOnly: false })).rejects.toThrow(/cannot be switched off/)
      expect(ro.server.session.sim!.mutations).toHaveLength(0)
      c.client.close()
    } finally {
      await ro.close()
    }
  })

  for (const status of ['Rejected', undefined])
    it(`read-only history keeps the original working after a rejected change first reported with ${status ?? 'no status'}`, async () => {
      const ro = await startServer({}, { forceReadOnly: true })
      try {
        const { session } = ro.server
        await new Promise<void>((ready) => session.on({ status() {}, account() {}, resynced: (a) => a === A1 && ready() }))
        const { client } = await pairClient(ro, ['read'])
        const sim = session.sim!
        sim.matching = false
        const leg = { 'instrument-type': 'Equity', symbol: 'AAPL', action: 'Buy to Open', quantity: '10' }
        const body = { 'order-type': 'Limit', 'time-in-force': 'Day', price: '100', 'price-effect': 'Debit', legs: [leg] }
        const original = sim['createOrder'](A1, body)
        const next = sim['createOrder'](A1, { ...body, price: '101' }, {
          'replaces-order-id': original.id, status, editable: false, cancellable: false, legs: [{ ...leg, 'remaining-quantity': '0', fills: [] }]
        })
        next.status = 'Rejected'
        await waitFor(() => session.brokerage!.store(A1).order(String(next.id))?.status === 'Rejected', 5000, 'automatic read of the rejected change')
        const orders = await client.call('account.todayOrders', { accountNumber: A1 })
        expect(workingOrders({ orders, intents: [] }).map((o) => o.id)).toContain(String(original.id))
        expect(orders.find((o) => o.id === String(next.id))?.status).toBe('Rejected')
        expect(sim.mutations).toHaveLength(0)
        client.close()
      } finally {
        await ro.close()
      }
    })

  it('rate-limits placements per device; cancels have their own budget', async () => {
    const strict = await startServer({ limits: { authPerMinute: 100, orderActionsPerMinute: 2, cancelsPerMinute: 5 } })
    try {
      await waitFor(() => strict.server.session.status.api === 'connected', 10_000, 'brokerage')
      const c = await pairClient(strict, ['read', 'preview', 'trade', 'modify'])
      const ids: string[] = []
      for (let n = 0; n < 2; n++) {
        const i = await c.client.preview({ accountNumber: A1, order: limitBuy('AAPL', 1, 1) })
        ids.push((await c.client.submitIntent({ intentId: i.id, accountNumber: A1 })).broker!.orderId!)
      }
      const third = await c.client.preview({ accountNumber: A1, order: limitBuy('AAPL', 1, 1) })
      const r3 = await c.client.submitIntent({ intentId: third.id, accountNumber: A1 }).catch((e: RpcError) => e)
      expect((r3 as RpcError).code).toBe('rate_limited')
      // placements are exhausted; getting out still works
      expect((await cancelOrder(c.client, { accountNumber: A1, orderId: ids[0], clientRequestId: crypto.randomUUID() })).outcome).toBe('accepted')
      c.client.close()
    } finally {
      await strict.close()
    }
  })

  it('a submit held back until the client gives up says why, not that the outcome is unknown', async () => {
    const c = await pairClient(h, ['read', 'preview', 'trade', 'modify'])
    const i = await c.client.preview({ accountNumber: A1, order: limitBuy('AAPL', 1, 1) })
    const port = h.server.session.brokerage!
    const real = port.accountUnavailable
    port.accountUnavailable = () => 'Account A1 is still loading its orders and positions'
    ;(c.client as unknown as { opts: { orderRetryMs: number } }).opts.orderRetryMs = 300
    try {
      const e = (await c.client.submitIntent({ intentId: i.id, accountNumber: A1 }).catch((x: RpcError) => x)) as RpcError
      expect(e.message).toMatch(/still loading its orders and positions; nothing was sent/)
      expect(e.code).toBe('not_connected')
    } finally {
      port.accountUnavailable = real
      c.client.close()
    }
  })

  it('quick send (preview + submit in one action) works in the simulator', async () => {
    const i = await t.client.call('orders.preview', { accountNumber: A1, order: limitBuy('AAPL', 1, 1), submit: true })
    expect(i.outcome).toBe('accepted')
  })
})

describe('release gates over the real stack', () => {
  let x: TestClient
  let y: TestClient
  beforeAll(async () => {
    x = await pairClient(h, ['read', 'preview', 'trade', 'modify'])
    y = await pairClient(h, ['read', 'preview', 'trade', 'modify'])
  })
  afterAll(() => {
    x.client.close()
    y.client.close()
  })

  it('cross-account race: the order lands on the reviewed account whatever another device selects', async () => {
    const i = await previewed(x, limitBuy('AAPL', 1, 1), A1)
    // device Y switches its own view to the other account and trades there
    await y.client.call('account.select', { accountNumber: B2 })
    expect((await y.client.call('account.snapshot')).accountNumber).toBe(B2)
    expect((await x.client.call('account.snapshot')).accountNumber).toBe(A1)
    const j = await previewed(y, limitBuy('MSFT', 1, 1), B2)
    const [rx, ry] = await Promise.all([x.client.submitIntent({ intentId: i.id, accountNumber: A1 }), y.client.submitIntent({ intentId: j.id, accountNumber: B2 })])
    const held = sim().allOrders()
    expect(held.find((o) => String(o.id) === rx.broker!.orderId)?.['account-number']).toBe(A1)
    expect(held.find((o) => String(o.id) === ry.broker!.orderId)?.['account-number']).toBe(B2)
    // naming the other account for X's intent is refused outright
    const k = await previewed(x)
    await expect(x.client.submitIntent({ intentId: k.id, accountNumber: B2 })).rejects.toThrow(/for account 5WT00001/)
  })

  it('C1: a cancel reusing the request id of an unsubmitted review on another account sends nothing', async () => {
    const msft = await previewed(y, limitBuy('MSFT', 1, 1), B2)
    const working = await y.client.submitIntent({ intentId: msft.id, accountNumber: B2 })
    expect(working.outcome).toBe('accepted')
    const reqId = crypto.randomUUID()
    const review = await x.client.preview({ accountNumber: A1, order: limitBuy('AAPL', 1, 1), clientRequestId: reqId })
    expect(review.outcome).toBe('reviewed')
    const before = sim().mutations.length
    const err = await cancelOrder(x.client, { accountNumber: B2, orderId: working.broker!.orderId!, clientRequestId: reqId }).catch((e: RpcError) => e)
    expect(err).toBeInstanceOf(RpcError)
    expect((err as RpcError).message).toMatch(/different request/)
    // no placement on A1 and no DELETE on B2
    expect(sim().mutations.length).toBe(before)
    expect((await x.client.call('intents.get', { intentId: review.id })).dispatch).toBeUndefined()
  })

  it('pushes one account event per account', async () => {
    // Events are not replayed across a reconnect: both devices must be on the line.
    await waitFor(() => x.client.state === 'ready' && y.client.state === 'ready', 8000, 'x and y ready')
    const seen = new Map<string, number>()
    const off = x.client.on('account', (s) => seen.set(s.accountNumber!, s.seq ?? 0))
    const i = await previewed(y, limitBuy('MSFT', 1, 1), B2)
    await y.client.submitIntent({ intentId: i.id, accountNumber: B2 })
    await waitFor(() => seen.has(B2), 5000, 'B2 event')
    off()
    const all = await x.client.call('account.snapshots')
    expect(all.map((s) => s.accountNumber).sort()).toEqual([A1, B2])
    expect(all.find((s) => s.accountNumber === B2)?.positions.some((p) => p.symbol === 'MSFT')).toBe(true)
    expect(all.find((s) => s.accountNumber === A1)?.positions.some((p) => p.symbol === 'MSFT')).toBe(false)
  })

  it('reconnect during submit: the SDK retries with the same intent id and the order goes out once', async () => {
    const i = await previewed(x)
    const before = posts()
    const p = x.client.submitIntent({ intentId: i.id, accountNumber: A1 })
    h.server.dropConnections(CLOSE.tooSlow, 'test drop during submit')
    const r = await p
    expect(['accepted', 'pending']).toContain(r.outcome)
    await waitFor(async () => (await x.client.call('intents.get', { intentId: i.id })).outcome === 'accepted', 8000, 'accepted')
    expect(posts() - before).toBe(1)
    await waitFor(() => y.client.state === 'ready', 8000, 'y back')
  })

  it('H4: an order retry after a reconnect only proceeds while the caller still allows it', async () => {
    const i = await previewed(x)
    let calls = 0
    const p = x.client.submitIntent(
      { intentId: i.id, accountNumber: A1 },
      {
        beforeRetry: () => {
          calls++
          throw new Error('Tasty Desk is locked. Unlock it first.')
        }
      }
    )
    h.server.dropConnections(CLOSE.tooSlow, 'test drop during submit')
    await expect(p).rejects.toThrow(/locked/)
    expect(calls).toBe(1)
    await waitFor(() => x.client.state === 'ready', 8000, 'x back')
    await waitFor(() => y.client.state === 'ready', 8000, 'y back')
  })

  it('an uncertain broker reply is reconciled (never resent) and the client sees it settle', async () => {
    const i = await previewed(x)
    const before = posts()
    const settled = new Promise<string>((resolve) => {
      const off = x.client.on('intent', (v) => {
        if (v.id === i.id && v.outcome === 'accepted') {
          off()
          resolve(v.outcome)
        }
      })
    })
    sim().faults.push({ on: 'submit', kind: 'place-then-fail' })
    const r = await x.client.submitIntent({ intentId: i.id, accountNumber: A1 })
    expect(r.outcome).toBe('unknown')
    expect(r.error).toMatch(/NOT be resent/)
    expect(await settled).toBe('accepted')
    expect((await x.client.submitIntent({ intentId: i.id, accountNumber: A1 })).outcome).toBe('accepted')
    expect(posts() - before).toBe(1)
  })

  it('a 2xx without an order id is unknown, not success', async () => {
    const i = await previewed(x)
    sim().faults.push({ on: 'submit', kind: 'malformed' })
    const r = await x.client.submitIntent({ intentId: i.id, accountNumber: A1 })
    expect(r.outcome).toBe('unknown')
    await waitFor(async () => (await x.client.call('intents.get', { intentId: i.id })).outcome === 'accepted', 8000, 'reconciled')
  })

  it('a late broker rejection reaches the intent', async () => {
    const i = await previewed(x)
    sim().faults.push({ on: 'submit', kind: 'reject-later' })
    expect((await x.client.submitIntent({ intentId: i.id, accountNumber: A1 })).outcome).toBe('accepted')
    const v = await waitFor(async () => {
      const g = await x.client.call('intents.get', { intentId: i.id })
      return g.outcome === 'rejected' && g
    }, 5000, 'late reject')
    expect(v.broker?.rejectReason).toMatch(/late rejection/)
  })

  it('a malformed dry-run is an error, never a pass', async () => {
    sim().faults.push({ on: 'dry-run', kind: 'malformed' })
    const i = await x.client.preview({ accountNumber: A1, order: limitBuy('AAPL', 1, 1) })
    expect(i.outcome).toBe('denied')
    expect(i.error).toMatch(/Malformed dry-run/)
  })
})

describe('revocation', () => {
  it('drops a live connection at once and refuses it afterwards', async () => {
    const t = await pairClient(h)
    const states: { state: string; closeCode?: number }[] = []
    t.client.on('state', (s) => states.push(s))
    const t0 = Date.now()
    h.store.revokeDevice(t.deviceId)
    await waitFor(() => t.client.state === 'failed', 3000, 'revocation')
    expect(Date.now() - t0).toBeLessThan(2000)
    expect(states.at(-1)?.closeCode).toBe(CLOSE.revoked)
    const again = newClient(h.url, t.signer, t.deviceId)
    again.connect()
    await waitFor(() => again.state === 'failed', 3000, 'refused')
    expect(again.error).toMatch(/revoked/)
  })

  it('an admin device can revoke another over the protocol', async () => {
    const admin = await pairClient(h, ['read', 'admin'])
    const victim = await pairClient(h)
    const list = await admin.client.call('devices.list')
    expect(list.find((d) => d.id === victim.deviceId)?.connected).toBe(true)
    await admin.client.call('devices.revoke', { deviceId: victim.deviceId })
    await waitFor(() => victim.client.state === 'failed', 3000, 'revocation')
    admin.client.close()
  })
})

describe('agents (MCP) on the server', () => {
  const mcp = (token: string) => (method: string, params: unknown, tok = token) =>
    fetch(`${h.url}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${tok}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
    })
  const tool = async (rpc: ReturnType<typeof mcp>, name: string, args: unknown) => (await (await rpc('tools/call', { name, arguments: args })).json()).result

  it('serves /mcp with the token, scopes agents to enabled accounts and sends approved intents once', async () => {
    const admin = await pairClient(h, ['read', 'preview', 'trade', 'modify', 'admin'])
    const reader = await pairClient(h, ['read'])
    const asked: AgentApproval[] = []
    const readerAsked: AgentApproval[] = []
    admin.client.on('approval', (a) => asked.push(a))
    reader.client.on('approval', (a) => readerAsked.push(a))
    // Off: the endpoint is invisible.
    expect((await fetch(`${h.url}/mcp`, { method: 'POST' })).status).toBe(404)
    await expect(reader.client.call('agent.update', { patch: { enabled: true } })).rejects.toThrow(/admin/)
    const st = await admin.client.call('agent.update', { patch: { enabled: true, permissions: { 'orders:place': true } as never } })
    expect(st.running).toBe(true)
    expect(st.url).toBe(`${h.url}/mcp`)
    const { token } = await admin.client.call('agent.token')
    await expect(reader.client.call('agent.token')).rejects.toThrow(/admin/)
    const rpc = mcp(token)
    expect((await rpc('tools/list', {}, 'nope')).status).toBe(401)
    const tools = (await (await rpc('tools/list', {})).json()).result.tools.map((x: { name: string }) => x.name)
    expect(tools).toEqual(expect.arrayContaining(['preview_order', 'place_order', 'get_intent', 'list_intents']))
    const quotes = JSON.parse((await tool(rpc, 'get_quotes', { symbols: ['AAPL'] })).content[0].text)
    expect(quotes[0].bid).toBeGreaterThan(0)

    // No account enabled for agents yet: nothing account-scoped works.
    expect(JSON.parse((await tool(rpc, 'get_accounts', {})).content[0].text).accounts).toEqual([])
    const denied = await tool(rpc, 'preview_order', { accountNumber: A1, order: limitBuy('AAPL', 1, 1) })
    expect(denied.isError).toBe(true)
    expect(denied.content[0].text).toMatch(/not enabled for agents/)
    await admin.client.call('agent.update', { patch: { accounts: [A1] } })
    expect(JSON.parse((await tool(rpc, 'get_accounts', {})).content[0].text).accounts.map((a: { accountNumber: string }) => a.accountNumber)).toEqual([A1])

    const preview = JSON.parse((await tool(rpc, 'preview_order', { accountNumber: A1, order: limitBuy('AAPL', 1, 1) })).content[0].text)
    expect(preview.intentId).toBeTruthy()
    expect(preview.agentLimits.ok).toBe(true)
    const before = posts()
    const pending = tool(rpc, 'place_order', { intentId: preview.intentId, accountNumber: A1 })
    const req = await waitFor(() => asked[0], 5000, 'approval push')
    expect(req.intentId).toBe(preview.intentId)
    expect(req.accountNumber).toBe(A1)
    expect(req.lines.join('\n')).toMatch(/Buy to Open 1 AAPL/)
    expect(req.env).toBe('SIMULATOR')
    expect(readerAsked).toHaveLength(0) // no trade permission: not asked
    await expect(reader.client.call('approvals.respond', { id: req.id, approved: true })).rejects.toThrow()
    await admin.client.call('approvals.respond', { id: req.id, approved: true })
    const placed = await pending
    expect(placed.isError).toBeFalsy()
    const out = JSON.parse(placed.content[0].text)
    expect(out.outcome).toBe('accepted')
    // A retried place_order (dropped reply) returns the stored outcome: one dispatch.
    const again = JSON.parse((await tool(rpc, 'place_order', { intentId: preview.intentId, accountNumber: A1 })).content[0].text)
    expect(again.outcome).toBe('accepted')
    expect(asked).toHaveLength(1)
    expect(posts() - before).toBe(1)
    expect(h.store.recentAudit('agent', 5)[0]).toMatchObject({ tool: 'place_order', outcome: 'ok' })
    const intent = JSON.parse((await tool(rpc, 'get_intent', { intentId: preview.intentId })).content[0].text)
    expect(intent.broker.orderId).toBeTruthy()

    // Regenerating cuts the old token off.
    await admin.client.call('agent.regenerateToken')
    expect((await rpc('tools/list', {})).status).toBe(401)
    await admin.client.call('agent.update', { patch: { enabled: false } })
    admin.client.close()
    reader.client.close()
  })

  it('rejects at once when no device can approve', async () => {
    const admin = await pairClient(h, ['read', 'admin'])
    await admin.client.call('agent.update', { patch: { enabled: true, accounts: [A1], permissions: { 'orders:place': true } as never } })
    const { token } = await admin.client.call('agent.token')
    const rpc = mcp(token)
    const preview = JSON.parse((await tool(rpc, 'preview_order', { accountNumber: A1, order: limitBuy('AAPL', 1, 1) })).content[0].text)
    const body = await tool(rpc, 'place_order', { intentId: preview.intentId, accountNumber: A1 })
    expect(body.isError).toBe(true)
    expect(body.content[0].text).toMatch(/rejected/)
    await admin.client.call('agent.update', { patch: { enabled: false } })
    admin.client.close()
  })
})

describe('jobs', () => {
  it('computes historical volatility and IV rank in a worker, streaming progress', async () => {
    const t = await pairClient(h)
    const updates: JobUpdate[] = []
    t.client.on('job', (u) => updates.push(u))
    const kinds = await t.client.call('jobs.kinds')
    expect(kinds.map((k) => k.kind)).toContain('volatility')
    const { jobId } = await t.client.call('jobs.start', { kind: 'volatility', params: { symbol: 'SPY', days: 365 } })
    const done = await waitFor(() => updates.find((u) => u.jobId === jobId && u.state !== 'running'), 20_000, 'job result')
    expect(done.state).toBe('done')
    expect(updates.some((u) => u.state === 'running' && (u.progress ?? 0) > 0)).toBe(true)
    const r = done.result as { symbol: string; bars: number; hv: Record<string, number>; hvRank: { rank: number }; ivRank: { rank: number } | null }
    expect(r.symbol).toBe('SPY')
    expect(r.bars).toBeGreaterThan(200)
    expect(r.hv['20']).toBeGreaterThan(0.01)
    expect(r.hv['20']).toBeLessThan(2)
    expect(r.hvRank.rank).toBeGreaterThanOrEqual(0)
    expect(r.ivRank?.rank).toBeGreaterThanOrEqual(0)
    // Second run comes from the candle cache.
    const from = Math.floor(Date.now() / 1000) - 360 * 86400
    expect(h.store.candles('mock').load('SPY{=1d}', from).length).toBeGreaterThan(200)
    // coverage: a longer request than what was fetched is not answered from the cache
    expect(h.store.candles('mock').load('SPY{=1d}', from - 400 * 86400)).toHaveLength(0)
    // simulated bars never land in the production cache (finding #18)
    expect(h.store.candles('production').load('SPY{=1d}', 0)).toHaveLength(0)
    await expect(t.client.call('jobs.start', { kind: 'nope', params: {} })).rejects.toThrow(/Unknown job kind/)
    t.client.close()
  })
})

describe('user state', () => {
  it('stores per-server JSON documents shared live across devices', async () => {
    // Two different devices (say the desktop and the phone) and a second connection of the first.
    const desk = await pairClient(h)
    const phone = await pairClient(h)
    const desk2 = newClient(h.url, desk.signer, desk.deviceId)
    desk2.connect()
    await waitFor(() => desk2.state === 'ready', 5000, 'second connection')
    const seen = { desk: [] as UserStateEntry[], phone: [] as UserStateEntry[], desk2: [] as UserStateEntry[] }
    desk.client.on('userState', (e) => seen.desk.push(e))
    phone.client.on('userState', (e) => seen.phone.push(e))
    desk2.on('userState', (e) => seen.desk2.push(e))

    const drawings = { drawings: [{ id: 'd1', type: 'hline', points: [{ time: 1700000000, price: 412.5 }] }] }
    const set = await desk.client.call('state.set', { key: 'chart/SPY', value: drawings, baseRev: 0 })
    expect(set).toMatchObject({ key: 'chart/SPY', value: drawings, deviceId: desk.deviceId })
    expect(set.rev).toBeGreaterThan(0)
    // Everyone else hears about it; the writer's own connection does not.
    await waitFor(() => seen.phone.length === 1 && seen.desk2.length === 1, 5000, 'state events')
    expect(seen.phone[0]).toMatchObject({ key: 'chart/SPY', value: drawings, rev: set.rev })
    expect(seen.desk).toHaveLength(0)

    // Per server, not per device: the phone reads what the desk wrote.
    await phone.client.call('state.set', { key: 'chart/QQQ', value: { drawings: [] } })
    await phone.client.call('state.set', { key: 'prefs/theme', value: 'dark' })
    const charts = await phone.client.call('state.get', { prefix: 'chart/' })
    expect(charts.entries.map((e) => e.key)).toEqual(['chart/QQQ', 'chart/SPY'])
    expect(charts.rev).toBeGreaterThan(set.rev)
    expect((await desk.client.call('state.get', { keys: ['prefs/theme', 'missing'] })).entries).toMatchObject([{ key: 'prefs/theme', value: 'dark' }])

    // A write to another key doesn't invalidate SPY. A stale writer can't overwrite it.
    await expect(phone.client.call('state.set', { key: 'chart/SPY', value: {}, baseRev: 0 })).rejects.toMatchObject({ code: 'conflict' })
    const later = await phone.client.call('state.set', { key: 'chart/SPY', value: { drawings: [] }, baseRev: set.rev })
    expect(later.rev).toBeGreaterThan(set.rev)
    await expect(desk.client.call('state.set', { key: 'chart/SPY', value: drawings, baseRev: set.rev })).rejects.toMatchObject({ code: 'conflict' })
    expect((await desk.client.call('state.get', { keys: ['chart/SPY'] })).entries).toEqual([later])
    await waitFor(() => seen.desk.length >= 1, 5000, 'desk sees the phone')
    const del = await desk.client.call('state.delete', { key: 'chart/QQQ' })
    expect(del).toMatchObject({ key: 'chart/QQQ', deleted: true, value: null })
    await waitFor(() => seen.phone.some((e) => e.key === 'chart/QQQ' && e.deleted), 5000, 'delete event')
    expect((await desk.client.call('state.get', { prefix: 'chart/' })).entries.map((e) => e.key)).toEqual(['chart/SPY'])

    // Validation.
    await expect(desk.client.call('state.set', { key: 'bad key!', value: 1 })).rejects.toThrow(/key must be/)
    await expect(desk.client.call('state.set', { key: 'big', value: 'x'.repeat(300 * 1024) })).rejects.toThrow(/larger than/)
    await expect(desk.client.call('state.set', { key: 'k' } as never)).rejects.toThrow(/value is required/)
    await expect(desk.client.call('state.get', { prefix: '%' })).rejects.toThrow(/prefix must be/)
    await expect(desk.client.call('state.get', { after: '%' })).rejects.toThrow(/key must be/)

    // Everything in parts: three of the largest values never share one.
    for (const key of ['big/1', 'big/2', 'big/3']) await phone.client.call('state.set', { key, value: 'x'.repeat(256 * 1024 - 2) })
    const parts = [await desk.client.call('state.get', { after: '' })]
    while (parts.at(-1)!.next) parts.push(await desk.client.call('state.get', { after: parts.at(-1)!.next }))
    expect(parts.map((p) => p.entries.map((e) => e.key))).toEqual([['big/1'], ['big/2'], ['big/3', 'chart/SPY', 'prefs/theme']])
    expect(parts.flatMap((p) => p.entries)).toEqual((await desk.client.call('state.get', {})).entries)
    for (const c of [desk.client, phone.client, desk2]) c.close()
  })
})

describe('http surface', () => {
  it('answers health checks and refuses foreign origins and hosts', async () => {
    expect(await (await fetch(`${h.url}/healthz`)).json()).toMatchObject({ ok: true })
    const wsPath = `${h.url}/v1/ws`
    expect((await fetch(wsPath, { headers: { origin: 'https://evil.example' } })).status).toBe(403)
    expect((await fetch(wsPath)).status).toBe(426)
    const { request } = await import('node:http')
    const port = new URL(h.url).port
    const status = await new Promise<number>((resolve, reject) => {
      const r = request({ host: '127.0.0.1', port, path: '/healthz', headers: { host: `attacker.example:${port}` } }, (res) => {
        res.resume()
        resolve(res.statusCode ?? 0)
      })
      r.on('error', reject)
      r.end()
    })
    expect(status).toBe(403)
  })
})
