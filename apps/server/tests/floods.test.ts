import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CLOSE, PROTOCOL_VERSION } from '@tasty-desk/protocol'
import { createPairingCode } from '../src/auth'
import { configPath, defaultConfig, loadConfig } from '../src/config'
import { makeSigner, newClient, pairClient, startServer, waitFor, type Harness, type TestClient } from './helpers'

// Whoever reaches the port without a paired key can't keep a paired device
// out, and can't fill the audit log, however many connections or attempts.

let cleanup: (() => unknown)[] = []
afterEach(async () => {
  for (const f of cleanup.reverse()) await f()
  cleanup = []
})

async function server(patch: Parameters<typeof startServer>[0] = {}): Promise<Harness> {
  const h = await startServer({ limits: { authPerMinute: 1000, orderActionsPerMinute: 30 }, ...patch })
  cleanup.push(() => h.close())
  return h
}
const behindProxy = { proxy: { trustForwarded: true, trustedProxies: ['127.0.0.1'] } }

interface Sock {
  ws: WebSocket
  hello: boolean
  /** close code once closed (1006 when the server never let it in) */
  closed?: number
}

/** A connection that says `first` after the hello, or nothing; `from` is the address a trusted proxy reports for it. */
function connect(h: Harness, from?: string, first?: object): Promise<Sock> {
  return new Promise((done) => {
    const ws = new WebSocket(`${h.url.replace(/^http/, 'ws')}/v1/ws`, from ? ({ headers: { 'x-forwarded-for': from } } as never) : undefined)
    const s: Sock = { ws, hello: false }
    ws.onmessage = () => {
      if (s.hello) return
      s.hello = true
      if (first) ws.send(JSON.stringify(first))
      done(s)
    }
    ws.onclose = (e) => {
      s.closed = e.code
      done(s)
    }
    ws.onerror = () => {}
    cleanup.push(() => ws.close())
  })
}
const open = (socks: Sock[]) => socks.filter((s) => s.hello && s.closed === undefined)

/** A sign-in that is refused: nobody's device. Resolves with the close code. */
async function refusedSignIn(h: Harness, from?: string): Promise<number> {
  const s = await connect(h, from, { t: 'auth', protocol: PROTOCOL_VERSION, deviceId: 'dev_nobody', signature: 'AAAA' })
  await waitFor(() => s.closed !== undefined, 5000, 'the refusal')
  return s.closed!
}

/** A pairing attempt with a key of its own and this code. Resolves with the close code, or 0 when it paired. */
async function pairAttempt(h: Harness, code: string): Promise<number> {
  const c = newClient(h.url, await makeSigner())
  let closed = 0
  c.on('state', (s) => s.closeCode && (closed ||= s.closeCode))
  await c.pair(code, 'x').catch(() => {})
  c.close()
  return closed
}

async function signsIn(h: Harness, t: TestClient) {
  const again = newClient(h.url, t.signer, t.deviceId)
  cleanup.push(() => again.close())
  again.connect()
  await waitFor(() => again.state === 'ready', 5000, 'the paired device to sign in')
  expect((await again.call('status')).env).toBe('mock')
  again.close()
}

const refusedRows = (h: Harness) => h.store.db.query("SELECT detail FROM audit WHERE action IN ('device.auth', 'device.pair') AND outcome = 'denied'").all() as { detail: string }[]

describe('connections that have not signed in', () => {
  it('300 silent ones from its own address do not keep a paired device from signing in', async () => {
    const h = await server()
    const stays = await pairClient(h)
    cleanup.push(() => stays.client.close())
    const back = await pairClient(h)
    back.client.close()

    const flood = await Promise.all(Array.from({ length: 300 }, () => connect(h)))
    // Every one was let in, and only a few are left: the newest.
    expect(flood.filter((s) => s.hello)).toHaveLength(300)
    await waitFor(() => open(flood).length <= 64, 5000, 'the older silent connections to be closed')
    expect(open(flood)).toHaveLength(64)
    expect(flood.filter((s) => s.closed !== undefined).every((s) => s.closed === CLOSE.timeout)).toBe(true)

    await signsIn(h, back)
    await signsIn(h, back)
    // A device that was connected all along is not one of "the oldest".
    expect((await stays.client.call('status')).env).toBe('mock')
  })

  it('32 paired devices at one address all sign in when they reconnect in the same moment after a restart', async () => {
    // the sign-in limit as released: a good sign-in does not count towards it
    const h = await server({ limits: { authPerMinute: 20, orderActionsPerMinute: 30 } })
    const devices = await Promise.all(
      Array.from({ length: 32 }, async (_, n) => {
        const signer = await makeSigner()
        return { signer, deviceId: h.store.addDevice({ name: `Device ${n}`, publicKey: signer.publicKey, permissions: ['read'] }).id }
      })
    )
    await h.restart()
    const closed: number[] = []
    const clients = devices.map((d) => newClient(h.url, d.signer, d.deviceId))
    cleanup.push(() => clients.forEach((c) => c.close()))
    for (const c of clients) {
      c.on('state', (s) => s.closeCode && closed.push(s.closeCode))
      c.connect()
    }
    await waitFor(() => closed.length > 0 || clients.every((c) => c.state === 'ready'), 5000, 'all of them to sign in')
    // not one was closed on the way and had to try again
    expect(closed).toEqual([])
    expect(await Promise.all(clients.map(async (c) => (await c.call('status')).env))).toEqual(Array(32).fill('mock'))
  })

  it('are limited for each address a trusted proxy reports, and in all', async () => {
    const h = await server(behindProxy)
    const t = await pairClient(h)
    cleanup.push(() => t.client.close())

    const one = await Promise.all(Array.from({ length: 100 }, () => connect(h, '10.1.1.1')))
    await waitFor(() => open(one).length <= 64, 5000, 'one address to be held to its share')
    expect(open(one)).toHaveLength(64)

    // Eight of another address are not touched by the first address's flood.
    const other = await Promise.all(Array.from({ length: 8 }, () => connect(h, '10.1.1.2')))
    await Promise.all(Array.from({ length: 100 }, () => connect(h, '10.1.1.1')))
    expect(open(other)).toHaveLength(8)

    const many = await Promise.all(Array.from({ length: 300 }, (_, i) => connect(h, `10.2.${i >> 8}.${i & 255}`)))
    expect(many.filter((s) => s.hello)).toHaveLength(300)
    await waitFor(() => open([...one, ...other, ...many]).length <= 256, 5000, 'the total to be held')
    // The signed-in device is not counted among them, and signs in again beside them.
    expect((await t.client.call('status')).env).toBe('mock')
    await signsIn(h, t)
  })
})

describe('sign-in attempts', () => {
  it("someone else's wrong codes and refused sign-ins do not keep out a paired device with a good key", async () => {
    const h = await server({ limits: { authPerMinute: 3, orderActionsPerMinute: 30 } })
    const t = await pairClient(h)
    t.client.close()

    // The address's attempts for this minute are used up by others (the pairing above was one).
    expect([await pairAttempt(h, 'AAAAA-AAAAA'), await pairAttempt(h, 'AAAAA-AAAAA'), await pairAttempt(h, 'AAAAA-AAAAA')]).toEqual([CLOSE.authFailed, CLOSE.authFailed, CLOSE.rateLimited])
    expect(await refusedSignIn(h)).toBe(CLOSE.rateLimited)

    // The device with a good key signs in, as often as it needs to.
    for (let i = 0; i < 6; i++) await signsIn(h, t)

    // Pairing is as hard as before: a refused sign-in or pairing still counts, and a good code is refused too until the minute is over.
    expect(await refusedSignIn(h)).toBe(CLOSE.rateLimited)
    expect(await pairAttempt(h, createPairingCode(h.store, { ttlMs: 60_000, permissions: ['read'] }))).toBe(CLOSE.rateLimited)
  })

  it('refused sign-ins are still limited for each address', async () => {
    const h = await server({ limits: { authPerMinute: 3, orderActionsPerMinute: 30 } })
    const codes: number[] = []
    for (let i = 0; i < 5; i++) codes.push(await refusedSignIn(h))
    expect(codes).toEqual([CLOSE.authFailed, CLOSE.authFailed, CLOSE.authFailed, CLOSE.rateLimited, CLOSE.rateLimited])
  })

  it('400 refused ones from one address add six audit rows', async () => {
    const h = await server({ limits: { authPerMinute: 5, orderActionsPerMinute: 30 } })
    for (let i = 0; i < 50; i++) await Promise.all(Array.from({ length: 8 }, () => refusedSignIn(h)))
    const rows = refusedRows(h)
    expect(rows.filter((r) => /^rate limited/.test(r.detail))).toHaveLength(1)
    expect(rows).toHaveLength(6)
  })

  it('refused ones from 200 addresses add a bounded number of audit rows', async () => {
    const h = await server({ ...behindProxy, limits: { authPerMinute: 5, orderActionsPerMinute: 30 } })
    for (let round = 0; round < 3; round++) for (let i = 0; i < 200; i += 8) await Promise.all(Array.from({ length: 8 }, (_, j) => refusedSignIn(h, `10.3.0.${i + j}`)))
    // 600 attempts, each within its own address's limit.
    expect(refusedRows(h)).toHaveLength(120)
  })
})

describe('limits in config.json', () => {
  it('are refused, by name, when they would block everything or switch a limit off', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tdsrv-limits-'))
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
    const write = (patch: object) => writeFileSync(configPath(dir), JSON.stringify({ ...defaultConfig(dir, { serverId: 'srv_test' }), ...patch }))
    const limits = defaultConfig(dir).limits
    for (const name of ['cancelsPerMinute', 'authPerMinute', 'orderActionsPerMinute']) {
      for (const bad of [0, -1, '120', 'many', true, [], {}]) {
        write({ limits: { ...limits, [name]: bad } })
        expect(() => loadConfig(dir)).toThrow(new RegExp(`limits\\.${name} must be a number of at least 1`))
      }
    }
    // A number too large for JSON reads as "no limit".
    writeFileSync(configPath(dir), JSON.stringify({ ...defaultConfig(dir, { serverId: 'srv_test' }), limits: { ...limits, cancelsPerMinute: 'HUGE' } }).replace('"HUGE"', '1e999'))
    expect(() => loadConfig(dir)).toThrow(/limits\.cancelsPerMinute must be a number/)
    for (const name of ['intentTtlSeconds', 'quoteMaxAgeMs']) {
      for (const bad of ['120', -1, true]) {
        write({ orders: { [name]: bad } })
        expect(() => loadConfig(dir)).toThrow(new RegExp(`orders\\.${name} must be a number`))
      }
    }

    // What works today still loads: the defaults, no cancel limit named (120 then), and order settings as numbers.
    write({})
    expect(loadConfig(dir).limits).toEqual(limits)
    write({ limits: { authPerMinute: 20, orderActionsPerMinute: 30 }, orders: { intentTtlSeconds: 60, quoteMaxAgeMs: 2000 } })
    expect(loadConfig(dir).limits.cancelsPerMinute).toBe(120)
    write({ limits: { ...limits, cancelsPerMinute: null } })
    expect(() => loadConfig(dir)).not.toThrow()
  })
})
