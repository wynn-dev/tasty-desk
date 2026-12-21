import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import type { AgentApproval, OrderRequest, SyncedDrawings, SyncedWatchlists } from '@tasty-desk/core/types'
import {
  RpcError,
  derToRaw,
  generateDeviceKey,
  rawToDer,
  softwareSigner,
  toBase64Url,
  tradeKeyPayload,
  type DeviceSigner,
  type TradeConfirmer
} from '@tasty-desk/protocol'
import { newClient, pairClient, startServer, waitFor, type Harness, type TestClient } from './helpers'

// Biometric trade keys (iOS) and the server-side watchlists and drawings the
// iPhone app syncs. Software keys stand in for the Secure Enclave here.

const limitBuy = (symbol: string, qty: number, price: number): OrderRequest => ({
  orderType: 'Limit',
  timeInForce: 'Day',
  price,
  priceEffect: 'Debit',
  legs: [{ instrumentType: 'Equity', symbol, quantity: qty, action: 'Buy to Open' }]
})

async function tradeKey() {
  const k = await generateDeviceKey()
  return softwareSigner(k.privateKeyPkcs8, k.publicKey)
}

/** Register `key` as the device's trade key (DER signatures, like the Secure Enclave). */
async function register(h: Harness, t: TestClient, key: DeviceSigner, previous?: DeviceSigner) {
  const payload = tradeKeyPayload({ serverId: h.config.serverId, deviceId: t.deviceId, publicKey: key.publicKey })
  const der = async (s: DeviceSigner) => toBase64Url(rawToDer(await s.sign(payload)))
  return t.client.call('device.setTradeKey', { publicKey: key.publicKey, proof: await der(key), previous: previous ? await der(previous) : undefined })
}

/** A confirmer that signs with `key` and remembers what it signed. */
function confirmer(key: DeviceSigner) {
  const seen: { payload: string; sig: Uint8Array }[] = []
  const fn: TradeConfirmer = async (payload) => {
    const sig = rawToDer(await key.sign(payload))
    seen.push({ payload: new TextDecoder().decode(payload), sig })
    return sig
  }
  return { fn, seen }
}

const code = (p: Promise<unknown>) => p.then(() => 'ok', (e: RpcError) => e.code)

let h: Harness
beforeAll(async () => {
  h = await startServer({ limits: { authPerMinute: 1000, orderActionsPerMinute: 1000 } })
  await waitFor(() => h.server.session.status.api === 'connected', 10_000, 'simulator brokerage')
})
afterAll(async () => {
  await h?.close()
})

describe('trade confirmation keys', () => {
  it('announces the feature and leaves devices without a trade key unchanged', async () => {
    const t = await pairClient(h, ['read', 'preview', 'trade'])
    expect(t.client.features).toContain('tradeConfirm')
    expect(t.client.device?.tradeKey).toBe(false)
    const r = await t.client.call('orders.submit', { order: limitBuy('AAPL', 1, 1) })
    expect(r.ok).toBe(true)
    t.client.close()
  })

  it('requires a valid, single-use signature over the exact order once a key is registered', async () => {
    const t = await pairClient(h, ['read', 'preview', 'trade', 'modify'])
    const key = await tradeKey()
    const info = await register(h, t, key)
    expect(info.tradeKey).toBe(true)
    await waitFor(() => t.client.device?.tradeKey === true, 3000, 'device event')

    // no signature: refused, audited, nothing sent
    expect(await code(t.client.call('orders.submit', { order: limitBuy('AAPL', 1, 1) }))).toBe('confirm_required')
    const denied = h.store.recentAudit('device', 3).find((e) => e.tool === 'orders.submit')
    expect(denied?.outcome).toBe('denied')

    // signed: accepted, and the audit says so without storing the signature
    const c = confirmer(key)
    const ok = await t.client.confirmedCall('orders.submit', { order: limitBuy('AAPL', 2, 1) }, c.fn, 'BUY 2 AAPL')
    expect(ok.ok).toBe(true)
    const audit = h.store.recentAudit('device', 3).find((e) => e.tool === 'orders.submit' && e.outcome === 'ok')
    expect(audit?.detail).toMatch(/confirmed with trade key/)
    expect(audit?.args).not.toMatch(/signature|confirm/)
    expect(c.seen[0].payload.split('\n').slice(0, 2)).toEqual(['tasty-desk/1', 'trade'])
    expect(c.seen[0].payload).toContain('"quantity":2')

    // replay of the same nonce and signature on the same connection
    const nonce = c.seen[0].payload.split('\n')[6]
    const replay = { order: limitBuy('AAPL', 2, 1), confirm: { nonce, signature: toBase64Url(c.seen[0].sig) } }
    expect(await code(t.client.call('orders.submit', replay as never))).toBe('confirm_required')

    // a signature over a different price does not authorize this order
    const tampered: TradeConfirmer = async (payload) => {
      const text = new TextDecoder().decode(payload).replace('"price":1', '"price":0.5')
      return rawToDer(await key.sign(new TextEncoder().encode(text)))
    }
    expect(await code(t.client.confirmedCall('orders.submit', { order: limitBuy('AAPL', 1, 1) }, tampered, 'x'))).toBe('confirm_required')

    // the device key cannot stand in for the trade key
    expect(await code(t.client.confirmedCall('orders.submit', { order: limitBuy('AAPL', 1, 1) }, confirmer(t.signer).fn, 'x'))).toBe('confirm_required')

    // cancel needs it too
    const placed = await t.client.confirmedCall('orders.submit', { order: limitBuy('AAPL', 1, 1) }, c.fn, 'x')
    expect(await code(t.client.call('orders.cancel', { orderId: placed.orderId! }))).toBe('confirm_required')
    expect((await t.client.confirmedCall('orders.cancel', { orderId: placed.orderId! }, c.fn, 'cancel')).ok).toBe(true)
    t.client.close()
  })

  it('binds signatures to the connection', async () => {
    const t = await pairClient(h, ['read', 'trade'])
    const key = await tradeKey()
    await register(h, t, key)
    const c = confirmer(key)
    await t.client.confirmedCall('orders.submit', { order: limitBuy('MSFT', 1, 1) }, c.fn, 'x')
    t.client.close()
    const again = newClient(h.url, t.signer, t.deviceId)
    again.connect()
    await waitFor(() => again.state === 'ready', 5000, 'reconnect')
    const nonce = c.seen[0].payload.split('\n')[6]
    const old = { order: limitBuy('MSFT', 1, 1), confirm: { nonce, signature: toBase64Url(c.seen[0].sig) } }
    expect(await code(again.call('orders.submit', old as never))).toBe('confirm_required')
    again.close()
  })

  it('replaces a trade key only with the old key’s signature, or after an admin clears it', async () => {
    const t = await pairClient(h, ['read', 'trade'])
    const k1 = await tradeKey()
    const k2 = await tradeKey()
    await register(h, t, k1)
    expect(await code(register(h, t, k2))).toBe('forbidden')
    // the proof must come from the key being registered
    const bogus = await code(t.client.call('device.setTradeKey', { publicKey: k2.publicKey, proof: toBase64Url(await k1.sign(new Uint8Array([1]))) }))
    expect(bogus).toBe('forbidden')
    expect((await register(h, t, k2, k1)).tradeKey).toBe(true)
    expect(await code(t.client.confirmedCall('orders.submit', { order: limitBuy('AAPL', 1, 1) }, confirmer(k1).fn, 'x'))).toBe('confirm_required')
    expect(await code(t.client.confirmedCall('orders.submit', { order: limitBuy('AAPL', 1, 1) }, confirmer(k2).fn, 'x'))).toBe('ok')

    const admin = await pairClient(h, ['read', 'admin'])
    expect((await admin.client.call('devices.clearTradeKey', { deviceId: t.deviceId })).tradeKey).toBe(false)
    await waitFor(() => t.client.device?.tradeKey === false, 3000, 'cleared')
    const k3 = await tradeKey()
    expect((await register(h, t, k3)).tradeKey).toBe(true)
    admin.client.close()
    t.client.close()
  })

  it('needs a signature to approve an agent order, not to reject one', async () => {
    const t = await pairClient(h, ['read', 'trade'])
    const key = await tradeKey()
    await register(h, t, key)
    const asks: AgentApproval[] = []
    t.client.on('approval', (a) => asks.push(a))
    const ask = () => h.server.approvals.request({ permission: 'trade', title: 'Agent order', lines: ['Buy 1 AAPL'] } as never, 'SIM')

    const first = ask()
    await waitFor(() => asks.length === 1, 3000, 'approval 1')
    expect(await code(t.client.call('approvals.respond', { id: asks[0].id, approved: true }))).toBe('confirm_required')
    await t.client.call('approvals.respond', { id: asks[0].id, approved: false })
    expect(await first).toBe(false)

    const second = ask()
    await waitFor(() => asks.length === 2, 3000, 'approval 2')
    await t.client.confirmedCall('approvals.respond', { id: asks[1].id, approved: true }, confirmer(key).fn, 'approve')
    expect(await second).toBe(true)
    t.client.close()
  })

  it('round-trips DER and raw signatures', async () => {
    const key = await tradeKey()
    const raw = await key.sign(new Uint8Array([9]))
    expect(derToRaw(rawToDer(raw))).toEqual(raw)
  })
})

describe('synced watchlists', () => {
  it('stores lists on the server, pushes changes to other devices and refuses stale writes', async () => {
    const a = await pairClient(h)
    const b = await pairClient(h)
    expect(a.client.features).toContain('watchlists')
    const pushed: SyncedWatchlists[] = []
    b.client.on('watchlists', (w) => pushed.push(w))
    const start = await a.client.call('watchlists.get')
    const lists = [{ name: 'Core', items: [{ symbol: 'SPY', instrumentType: 'Equity' as const, streamerSymbol: 'SPY' }] }]
    const saved = await a.client.call('watchlists.set', { lists, baseRev: start.rev })
    expect(saved.rev).toBe(start.rev + 1)
    await waitFor(() => pushed.length === 1, 3000, 'watchlists event')
    expect(pushed[0].lists[0].items[0].symbol).toBe('SPY')
    expect(await code(b.client.call('watchlists.set', { lists: [], baseRev: start.rev }))).toBe('conflict')
    expect((await b.client.call('watchlists.get')).lists).toEqual(lists)
    expect(await code(a.client.call('watchlists.set', { lists: [lists[0], lists[0]], baseRev: saved.rev }))).toBe('bad_request')
    const bond = [{ name: 'X', items: [{ symbol: 'A', instrumentType: 'Bond', streamerSymbol: 'A' }] }]
    expect(await code(a.client.call('watchlists.set', { lists: bond as never, baseRev: saved.rev }))).toBe('bad_request')
    a.client.close()
    b.client.close()
  })
})

describe('synced drawings', () => {
  it('keeps drawings per symbol and pushes them to the other devices', async () => {
    const a = await pairClient(h)
    const b = await pairClient(h)
    const pushed: SyncedDrawings[] = []
    b.client.on('drawings', (d) => pushed.push(d))
    expect((await a.client.call('drawings.get', { symbol: 'SPY' })).drawings).toEqual([])
    const line = { id: 'd1', type: 'horizontal-line', points: [{ time: 1, price: 600 }] }
    const out = await a.client.call('drawings.set', { symbol: 'SPY', drawings: [line] })
    expect(out.rev).toBe(1)
    await waitFor(() => pushed.length === 1, 3000, 'drawings event')
    expect(pushed[0]).toMatchObject({ symbol: 'SPY', deviceId: a.deviceId })
    expect((await b.client.call('drawings.get', { symbol: 'SPY' })).drawings).toEqual([line])
    expect((await b.client.call('drawings.get', { symbol: 'QQQ' })).drawings).toEqual([])
    expect(await code(a.client.call('drawings.set', { symbol: 'SPY', drawings: [{ big: 'x'.repeat(300_000) }] }))).toBe('bad_request')
    a.client.close()
    b.client.close()
  })
})
