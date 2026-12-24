import { afterAll, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { challengePayload, toBase64Url, type AuthMsg, type PairMsg } from '@tasty-desk/protocol'
import { authenticate, createPairingCode, hasPermission, pair, parsePermissionList } from '../src/auth'
import { Store } from '../src/db'
import { KeyedRateLimiter } from '../src/ratelimit'
import { makeSigner } from './helpers'

const dir = mkdtempSync(join(tmpdir(), 'tdsrv-auth-'))
const store = new Store(dir)
afterAll(() => {
  store.close()
  rmSync(dir, { recursive: true, force: true })
})

const ctx = (nonce = 'nonce-1', tlsFingerprint?: string) => ({ store, serverId: 'srv-1', nonce, tlsFingerprint })
const client = { name: 't', version: '1', platform: 't' }

async function pairMsg(code: string, signer: Awaited<ReturnType<typeof makeSigner>>, nonce = 'nonce-1', tlsFingerprint?: string): Promise<PairMsg> {
  const sig = await signer.sign(challengePayload({ purpose: 'pair', serverId: 'srv-1', nonce, subject: signer.publicKey, tlsFingerprint }))
  return { t: 'pair', protocol: 1, code, publicKey: signer.publicKey, name: 'Laptop', signature: toBase64Url(sig), tlsFingerprint, client }
}

async function authMsg(deviceId: string, signer: Awaited<ReturnType<typeof makeSigner>>, nonce = 'nonce-2', purpose: 'auth' | 'pair' = 'auth', tlsFingerprint?: string): Promise<AuthMsg> {
  const sig = await signer.sign(challengePayload({ purpose, serverId: 'srv-1', nonce, subject: deviceId, tlsFingerprint }))
  return { t: 'auth', protocol: 1, deviceId, signature: toBase64Url(sig), tlsFingerprint, client }
}

describe('pairing', () => {
  it('registers a device once with the code permissions', async () => {
    const code = createPairingCode(store, { ttlMs: 60_000, permissions: ['read', 'preview', 'trade'] })
    const s = await makeSigner()
    const r = await pair(ctx(), await pairMsg(code, s))
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.paired).toBe(true)
    expect(r.device.permissions).toEqual(['read', 'preview', 'trade'])
    // Single use.
    const again = await pair(ctx(), await pairMsg(code, await makeSigner()))
    expect(again).toMatchObject({ ok: false, code: 'auth_failed' })
  })

  it('needs proof of the key: a signature for another nonce or key fails without spending the code', async () => {
    const code = createPairingCode(store, { ttlMs: 60_000 })
    const s = await makeSigner()
    expect(await pair(ctx('other-nonce'), await pairMsg(code, s))).toMatchObject({ ok: false, message: 'Bad signature' })
    const m = await pairMsg(code, s)
    m.publicKey = (await makeSigner()).publicKey
    expect(await pair(ctx(), m)).toMatchObject({ ok: false })
    expect((await pair(ctx(), await pairMsg(code, s))).ok).toBe(true)
  })

  it('rejects malformed keys and default-permission codes give read + preview', async () => {
    const code = createPairingCode(store, { ttlMs: 60_000 })
    const s = await makeSigner()
    const bad = { ...(await pairMsg(code, s)), publicKey: 'AAAA' }
    expect(await pair(ctx(), bad)).toMatchObject({ ok: false, code: 'bad_request' })
    const ok = await pair(ctx(), await pairMsg(code, s))
    expect(ok.ok && ok.device.permissions).toEqual(['read', 'preview'])
  })

  it('locks pairing after too many wrong codes until a new code is made', async () => {
    createPairingCode(store, { ttlMs: 60_000 })
    const s = await makeSigner()
    for (let i = 0; i < 20; i++) await pair(ctx(), await pairMsg('ZZZZZ-ZZZZZ', s))
    const good = createPairingCode(store, { ttlMs: 60_000 }) // resets the counter
    for (let i = 0; i < 20; i++) await pair(ctx(), await pairMsg('ZZZZZ-ZZZZY', s))
    const r = await pair(ctx(), await pairMsg(good, s))
    expect(r).toMatchObject({ ok: false })
    expect(!r.ok && r.message).toMatch(/locked/)
  })

  it('refuses a client that saw a different TLS certificate', async () => {
    const code = createPairingCode(store, { ttlMs: 60_000 })
    const s = await makeSigner()
    const r = await pair(ctx('nonce-1', 'aa'.repeat(32)), await pairMsg(code, s, 'nonce-1', 'bb'.repeat(32)))
    expect(r).toMatchObject({ ok: false, message: 'TLS certificate mismatch' })
    const ok = await pair(ctx('nonce-1', 'aa'.repeat(32)), await pairMsg(code, s, 'nonce-1', 'AA:'.repeat(31) + 'AA'))
    expect(ok.ok).toBe(true)
  })
})

describe('challenge auth', () => {
  it('accepts the right signature only, and never for revoked devices', async () => {
    const code = createPairingCode(store, { ttlMs: 60_000 })
    const s = await makeSigner()
    const p = await pair(ctx(), await pairMsg(code, s))
    if (!p.ok) throw new Error('pair failed')
    const id = p.device.id
    expect((await authenticate(ctx('nonce-2'), await authMsg(id, s))).ok).toBe(true)
    // Replay against a new nonce fails.
    expect(await authenticate(ctx('nonce-3'), await authMsg(id, s, 'nonce-2'))).toMatchObject({ ok: false, code: 'auth_failed' })
    // A pair-purpose signature is not an auth signature.
    expect(await authenticate(ctx('nonce-2'), await authMsg(id, s, 'nonce-2', 'pair'))).toMatchObject({ ok: false })
    // Someone else's key.
    expect(await authenticate(ctx('nonce-2'), await authMsg(id, await makeSigner()))).toMatchObject({ ok: false })
    expect(await authenticate(ctx('nonce-2'), await authMsg('dev_nope', s))).toMatchObject({ ok: false, code: 'auth_failed' })
    store.revokeDevice(id)
    expect(await authenticate(ctx('nonce-2'), await authMsg(id, s))).toMatchObject({ ok: false, code: 'revoked' })
  })

  it('refuses a paired device that saw a different TLS certificate, though its signature is good', async () => {
    const s = await makeSigner()
    const p = await pair(ctx(), await pairMsg(createPairingCode(store, { ttlMs: 60_000 }), s))
    if (!p.ok) throw new Error('pair failed')
    const signIn = async (seen: string) => authenticate(ctx('nonce-2', 'aa'.repeat(32)), await authMsg(p.device.id, s, 'nonce-2', 'auth', seen))
    expect(await signIn('bb'.repeat(32))).toEqual({ ok: false, code: 'auth_failed', message: 'TLS certificate mismatch' })
    expect((await signIn('aa'.repeat(32))).ok).toBe(true)
  })
})

describe('permissions', () => {
  it('parses lists and checks membership', () => {
    expect(parsePermissionList('trade, read')).toEqual(['read', 'trade'])
    expect(parsePermissionList(['all'])).toEqual(['read', 'preview', 'trade', 'modify', 'admin'])
    expect(() => parsePermissionList('root')).toThrow(/Unknown permission/)
    expect(hasPermission(['read', 'preview'], 'trade')).toBe(false)
    expect(hasPermission(['read', 'trade'], 'trade')).toBe(true)
    // admin does not imply trading
    expect(hasPermission(['admin'], 'trade')).toBe(false)
  })
})

describe('keyed rate limiter', () => {
  it('limits per key in a rolling window', () => {
    const r = new KeyedRateLimiter(() => 2, 1000)
    expect([r.take('a', 0), r.take('a', 1), r.take('a', 2), r.take('b', 2)]).toEqual([true, true, false, true])
    expect(r.take('a', 1001)).toBe(true)
  })

  it('caps the number of tracked keys', () => {
    const r = new KeyedRateLimiter(() => 5, 60_000, 3)
    expect(['a', 'b', 'c'].map((k) => r.take(k, 0))).toEqual([true, true, true])
    expect(r.take('d', 0)).toBe(false)
  })
})
