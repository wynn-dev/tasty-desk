import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CLOSE, TastyDeskClient, formatFingerprint, parsePairingLink, type WebSocketLike } from '@tasty-desk/protocol'
import { createPairingCode } from '../src/auth'
import { loadTls } from '../src/tls'
import { makeSigner, startServer, waitFor, type Harness } from './helpers'

// Built-in TLS with a self-signed certificate: the client pins its
// fingerprint and reports it in the signed challenge (channel binding).

const hasOpenssl = spawnSync('openssl', ['version']).status === 0
const dir = mkdtempSync(join(tmpdir(), 'tdsrv-tls-'))
let h: Harness
let fp = ''

beforeAll(async () => {
  if (!hasOpenssl) return
  const r = spawnSync('openssl', [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
    '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem'), '-days', '2',
    '-subj', '/CN=localhost', '-addext', 'subjectAltName=IP:127.0.0.1'
  ])
  if (r.status !== 0) throw new Error(r.stderr.toString())
  fp = loadTls(join(dir, 'cert.pem'), join(dir, 'key.pem')).fingerprint
  h = await startServer({ tls: { cert: join(dir, 'cert.pem'), key: join(dir, 'key.pem') } })
})
afterAll(async () => {
  await h?.close()
  rmSync(dir, { recursive: true, force: true })
})

function pinnedClient(url: string, signer: Awaited<ReturnType<typeof makeSigner>>, seen: string, deviceId?: string) {
  return new TastyDeskClient({
    url,
    signer,
    deviceId,
    client: { name: 'tls-test', version: '1', platform: 'test' },
    createSocket: (u) => {
      // Bun's client cannot show us the peer certificate, so the test plays the
      // platform part and reports what it "saw".
      const ws = new WebSocket(u, { tls: { rejectUnauthorized: false } } as never) as unknown as WebSocketLike
      ws.tlsFingerprint = () => seen
      return ws
    }
  })
}

describe.skipIf(!hasOpenssl)('built-in TLS', () => {
  it('serves https and puts the self-signed fingerprint in the server url', async () => {
    expect(h.url.startsWith('https://127.0.0.1:')).toBe(true)
    expect(h.server.tls?.selfSigned).toBe(true)
    const res = await fetch(`${h.url}/healthz`, { tls: { rejectUnauthorized: false } } as RequestInit)
    expect(res.ok).toBe(true)
    expect(parsePairingLink(`tastydesk://pair?url=${encodeURIComponent(h.url)}&code=7KQ2M-9XD4P&fp=${formatFingerprint(fp)}`).fingerprint).toBe(fp)
  })

  it('pairs when the client saw our certificate', async () => {
    const c = pinnedClient(h.url, await makeSigner(), formatFingerprint(fp))
    const d = await c.pair(createPairingCode(h.store, { ttlMs: 60_000 }), 'pinned')
    expect(d.permissions).toEqual(['read', 'preview'])
    expect(c.state).toBe('ready')
    c.close()
  })

  it('refuses a client that saw a different certificate (TLS relay / MITM)', async () => {
    const c = pinnedClient(h.url, await makeSigner(), 'ab'.repeat(32))
    const codes: number[] = []
    c.on('state', (s) => s.closeCode && codes.push(s.closeCode))
    await expect(c.pair(createPairingCode(h.store, { ttlMs: 60_000 }), 'relayed')).rejects.toThrow(/TLS certificate mismatch/)
    expect(codes).toEqual([CLOSE.authFailed])
  })

  it('authenticates a known device over TLS', async () => {
    const signer = await makeSigner()
    const first = pinnedClient(h.url, signer, fp)
    const d = await first.pair(createPairingCode(h.store, { ttlMs: 60_000 }), 'again')
    first.close()
    const again = pinnedClient(h.url, signer, fp, d.id)
    again.connect()
    await waitFor(() => again.state === 'ready', 5000, 'tls auth')
    again.close()
  })
})
