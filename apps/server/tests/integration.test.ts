import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { applyQuoteMask } from '@tasty-desk/core/quoteCodec'
import type { AgentApproval, CandleUpdate, JobUpdate, OrderRequest, Quote, QuoteBatch } from '@tasty-desk/core/types'
import { CLOSE, RpcError, challengePayload, toBase64Url, type UserStateEntry } from '@tasty-desk/protocol'
import { createPairingCode } from '../src/auth'
import { makeSigner, newClient, pairClient, startServer, waitFor, type Harness, type TestClient } from './helpers'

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

  it('answers lookups', async () => {
    const inst = await t.client.call('symbols.resolve', { input: 'AAPL' })
    expect(inst).toMatchObject({ symbol: 'AAPL', instrumentType: 'Equity', streamerSymbol: 'AAPL' })
    const chain = await t.client.call('chain.get', { underlying: inst })
    expect(chain.expirations.length).toBeGreaterThan(3)
    const snap = await t.client.call('account.snapshot')
    expect(snap.accounts[0].accountNumber).toBe('5WT00001')
    expect(snap.positions.length).toBeGreaterThan(0)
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

describe('orders, permissions and read-only', () => {
  let t: TestClient
  beforeAll(async () => {
    t = await pairClient(h)
  })
  afterAll(() => t.client.close())

  it('previews with the default permissions but cannot trade', async () => {
    const dry = await t.client.call('orders.dryRun', { order: limitBuy('AAPL', 1, 1) })
    expect(dry.ok).toBe(true)
    const err = await t.client.call('orders.submit', { order: limitBuy('AAPL', 1, 1) }).catch((e: RpcError) => e)
    expect(err).toBeInstanceOf(RpcError)
    expect((err as RpcError).code).toBe('forbidden')
    expect((err as RpcError).message).toMatch(/tdsrv devices grant .* trade/)
    expect(h.store.recentAudit('device', 5).find((e) => e.tool === 'orders.submit')).toMatchObject({ outcome: 'denied', deviceId: t.deviceId })
    await expect(t.client.call('devices.list')).rejects.toThrow(/admin/)
  })

  it('places and cancels after a grant, audited with the device id', async () => {
    const changed = new Promise((r) => t.client.on('device', r))
    h.store.setPermissions(t.deviceId, ['read', 'preview', 'trade', 'modify'])
    await changed
    expect(t.client.device?.permissions).toContain('trade')
    const res = await t.client.call('orders.submit', { order: limitBuy('AAPL', 1, 1) })
    expect(res.ok).toBe(true)
    expect(res.externalIdentifier).toMatch(/^td-/)
    const snap = await waitFor(async () => {
      const s = await t.client.call('account.snapshot')
      return s.orders.find((o) => o.id === res.orderId && o.status === 'Live') && s
    })
    expect(snap.orders.find((o) => o.id === res.orderId)?.externalIdentifier).toBe(res.externalIdentifier)
    const c = await t.client.call('orders.cancel', { orderId: res.orderId! })
    expect(c.ok).toBe(true)
    const audit = h.store.recentAudit('device', 10)
    expect(audit.find((e) => e.tool === 'orders.submit' && e.outcome === 'ok')).toMatchObject({ deviceId: t.deviceId })
    expect(audit.find((e) => e.tool === 'orders.cancel' && e.outcome === 'ok')).toMatchObject({ deviceId: t.deviceId })
  })

  it('validates order params on the server', async () => {
    const bad = await t.client.call('orders.submit', { order: { ...limitBuy('AAPL', 1, 1), legs: [] } as OrderRequest }).catch((e: RpcError) => e)
    expect((bad as RpcError).code).toBe('bad_request')
  })

  it('read-only: anyone may turn it on, only admin off, locks hold', async () => {
    let st = await t.client.call('server.setReadOnly', { readOnly: true })
    expect(st.readOnly).toBe(true)
    const blocked = await t.client.call('orders.submit', { order: limitBuy('AAPL', 1, 1) }).catch((e: RpcError) => e)
    expect((blocked as RpcError).code).toBe('read_only')
    const cancel = await t.client.call('orders.cancel', { orderId: '1' }).catch((e: RpcError) => e)
    expect(cancel instanceof RpcError ? cancel.message : (cancel as { error?: string }).error).toMatch(/read-only/i)
    // Review still works.
    expect((await t.client.call('orders.dryRun', { order: limitBuy('AAPL', 1, 1) })).ok).toBe(true)
    await expect(t.client.call('server.setReadOnly', { readOnly: false })).rejects.toThrow(/admin/)
    h.store.setPermissions(t.deviceId, ['read', 'preview', 'trade', 'modify', 'admin'])
    await waitFor(() => t.client.device?.permissions.includes('admin'), 3000, 'admin grant')
    st = await t.client.call('server.setReadOnly', { readOnly: false })
    expect(st.readOnly).toBe(false)
  })

  it('a forced read-only server cannot be switched off remotely', async () => {
    const ro = await startServer({}, { forceReadOnly: true })
    try {
      await waitFor(() => ro.server.session.status.api === 'connected', 10_000, 'brokerage')
      const c = await pairClient(ro, ['read', 'preview', 'trade', 'modify', 'admin'])
      expect(c.client.status).toMatchObject({ readOnly: true, readOnlyLocked: true })
      const err = await c.client.call('orders.submit', { order: limitBuy('AAPL', 1, 1) }).catch((e: RpcError) => e)
      expect((err as RpcError).message).toMatch(/TASTY_FORCE_READONLY/)
      await expect(c.client.call('server.setReadOnly', { readOnly: false })).rejects.toThrow(/cannot be switched off/)
      expect((await c.client.call('orders.dryRun', { order: limitBuy('AAPL', 1, 1) })).ok).toBe(true)
      c.client.close()
    } finally {
      await ro.close()
    }
  })

  it('rate-limits order actions per device', async () => {
    const strict = await startServer({ limits: { authPerMinute: 100, orderActionsPerMinute: 2 } })
    try {
      await waitFor(() => strict.server.session.status.api === 'connected', 10_000, 'brokerage')
      const c = await pairClient(strict, ['read', 'preview', 'trade', 'modify'])
      const r1 = await c.client.call('orders.submit', { order: limitBuy('AAPL', 1, 1) })
      const r2 = await c.client.call('orders.cancel', { orderId: r1.orderId! })
      expect(r2.ok).toBe(true)
      const r3 = await c.client.call('orders.submit', { order: limitBuy('AAPL', 1, 1) }).catch((e: RpcError) => e)
      expect((r3 as RpcError).code).toBe('rate_limited')
      c.client.close()
    } finally {
      await strict.close()
    }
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
  it('serves /mcp with the token and pushes approvals to trading devices', async () => {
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
    const rpc = (method: string, params: unknown, tok = token) =>
      fetch(`${h.url}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${tok}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
      })
    expect((await rpc('tools/list', {}, 'nope')).status).toBe(401)
    const tools = (await (await rpc('tools/list', {})).json()).result.tools.map((x: { name: string }) => x.name)
    expect(tools).toContain('place_order')
    const quotes = JSON.parse((await (await rpc('tools/call', { name: 'get_quotes', arguments: { symbols: ['AAPL'] } })).json()).result.content[0].text)
    expect(quotes[0].bid).toBeGreaterThan(0)

    const pending = rpc('tools/call', { name: 'place_order', arguments: { order: limitBuy('AAPL', 1, 1) } })
    const req = await waitFor(() => asked[0], 5000, 'approval push')
    expect(req.lines.join('\n')).toMatch(/Buy to Open 1 AAPL/)
    expect(req.env).toBe('SIMULATOR')
    expect(readerAsked).toHaveLength(0) // no trade permission: not asked
    await expect(reader.client.call('approvals.respond', { id: req.id, approved: true })).rejects.toThrow()
    await admin.client.call('approvals.respond', { id: req.id, approved: true })
    const placed = (await (await pending).json()).result
    expect(placed.isError).toBeFalsy()
    expect(JSON.parse(placed.content[0].text).orderId).toBeTruthy()
    expect(h.store.recentAudit('agent', 5)[0]).toMatchObject({ tool: 'place_order', outcome: 'ok' })

    // Regenerating cuts the old token off.
    await admin.client.call('agent.regenerateToken')
    expect((await rpc('tools/list', {})).status).toBe(401)
    await admin.client.call('agent.update', { patch: { enabled: false } })
    admin.client.close()
    reader.client.close()
  })

  it('rejects at once when no device can approve', async () => {
    const admin = await pairClient(h, ['read', 'admin'])
    await admin.client.call('agent.update', { patch: { enabled: true, permissions: { 'orders:place': true } as never } })
    const { token } = await admin.client.call('agent.token')
    const r = await fetch(`${h.url}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'place_order', arguments: { order: limitBuy('AAPL', 1, 1) } } })
    })
    const body = (await r.json()).result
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
    expect(h.store.loadCandles('SPY{=1d}', 0).length).toBeGreaterThan(200)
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
    const set = await desk.client.call('state.set', { key: 'chart/SPY', value: drawings })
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

    // Last write wins; deletes are pushed too.
    const later = await phone.client.call('state.set', { key: 'chart/SPY', value: { drawings: [] } })
    expect(later.rev).toBeGreaterThan(set.rev)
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
