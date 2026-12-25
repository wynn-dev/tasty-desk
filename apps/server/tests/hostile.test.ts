import { afterEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { CandleUpdate } from '@tasty-desk/core/types'
import { CLOSE, PROTOCOL_VERSION, challengePayload, toBase64Url, type DeviceSigner } from '@tasty-desk/protocol'
import { dailyCandles } from '../src/jobs/runner'
import { makeSigner, newClient, pairClient, startServer, waitFor, type Harness } from './helpers'

// Nothing a peer sends, and no write that only keeps a record, may end the
// server: whoever sent it is refused or closed, everyone else stays connected.

const CMD = process.env.TDSRV_BIN ? [resolve(process.env.TDSRV_BIN)] : [process.execPath, resolve(import.meta.dir, '../src/cli.ts')]
// Nothing of the caller's environment reaches the server under test.
const env = { PATH: process.env.PATH ?? '', HOME: tmpdir() }

let cleanup: (() => unknown)[] = []
afterEach(async () => {
  for (const f of cleanup.reverse()) await f()
  cleanup = []
})

interface Run {
  url: string
  ws: string
  log(): string
  /** null while it runs */
  code(): number | null
}

/** A real `tdsrv start --simulator` process in a folder of its own. */
async function realServer(before?: (dataDir: string) => void): Promise<Run & { cfg: string }> {
  const root = mkdtempSync(join(tmpdir(), 'tdsrv-hostile-'))
  const cfg = join(root, 'cfg')
  const data = join(root, 'data')
  cleanup.push(() => rmSync(root, { recursive: true, force: true }))
  const init = Bun.spawnSync([...CMD, 'init', '--config', cfg, '--env', 'simulator', '--port', '0', '--data', data, '--yes'], { env })
  if (init.exitCode) throw new Error(`init: ${init.stdout}${init.stderr}`)
  before?.(join(data, 'simulator'))
  const p = Bun.spawn([...CMD, 'start', '--config', cfg], { env, stdout: 'pipe', stderr: 'pipe', stdin: 'ignore' })
  let log = ''
  let code: number | null = null
  const read = async (s: ReadableStream<Uint8Array>) => {
    const d = new TextDecoder()
    for await (const c of s) log += d.decode(c, { stream: true })
  }
  const drained = Promise.all([read(p.stdout), read(p.stderr)])
  void p.exited.then(() => drained).then(() => (code = p.exitCode ?? 128))
  cleanup.push(() => (p.kill('SIGKILL'), p.exited))
  await waitFor(() => code !== null || /Pair a device/.test(log), 15_000, 'the server to start')
  const url = /listening\s+(\S+)/.exec(log)?.[1]
  if (code !== null || !url) throw new Error(`the server did not start: ${log}`)
  return { cfg, url, ws: `${url.replace(/^http/, 'ws')}/v1/ws`, log: () => log, code: () => code }
}

async function pairWith(run: Run & { cfg: string }, permissions = 'all') {
  const r = Bun.spawnSync([...CMD, 'pair', '--config', run.cfg, '--json', '--permissions', permissions], { env })
  if (r.exitCode) throw new Error(`pair: ${r.stdout}${r.stderr}`)
  const signer = await makeSigner()
  const client = newClient(run.url, signer)
  cleanup.push(() => client.close())
  const device = await client.pair((JSON.parse(r.stdout.toString()) as { code: string }).code, 'Owner')
  return { client, signer, deviceId: device.id }
}

interface Raw {
  ws: WebSocket
  nonce: string
  serverId: string
  /** close code once closed */
  closed?: number
  got: { t: string; id?: number; ok?: boolean; error?: { code: string } }[]
}

/** A bare socket, to send what no client library would. */
function raw(url: string): Promise<Raw> {
  return new Promise((done, fail) => {
    const ws = new WebSocket(url)
    const r: Raw = { ws, nonce: '', serverId: '', got: [] }
    ws.onmessage = (e) => {
      if (typeof e.data !== 'string') return
      const m = JSON.parse(e.data)
      r.got.push(m)
      if (m.t === 'hello') {
        r.nonce = m.nonce
        r.serverId = m.server.id
        done(r)
      }
    }
    ws.onclose = (e) => {
      r.closed = e.code
      fail(new Error(`closed before hello (${e.code})`))
    }
    ws.onerror = () => {}
    cleanup.push(() => ws.close())
  })
}

async function signedIn(url: string, d: { signer: DeviceSigner; deviceId: string }): Promise<Raw> {
  const r = await raw(url)
  const signature = toBase64Url(await d.signer.sign(challengePayload({ purpose: 'auth', serverId: r.serverId, nonce: r.nonce, subject: d.deviceId })))
  r.ws.send(JSON.stringify({ t: 'auth', protocol: PROTOCOL_VERSION, deviceId: d.deviceId, signature, client: { name: 'test', version: '1', platform: 'test' } }))
  await waitFor(() => r.got.some((m) => m.t === 'ready'), 5000, 'sign-in')
  return r
}

/** Valid JSON that is no message, and messages whose fields are not what they should be. */
const NOT_MESSAGES = ['null', '[]', '1', '"x"', 'true', '{}', '{"t":null}', '{"t":{"toString":1}}']
const odd = { toString: 1 }
const BAD_SIGN_INS = [
  { t: 'auth', protocol: odd },
  { t: 'pair', protocol: odd },
  { t: 'auth', protocol: PROTOCOL_VERSION, deviceId: odd, signature: 'AAAA' },
  { t: 'auth', protocol: PROTOCOL_VERSION, deviceId: 'dev_x', signature: odd },
  { t: 'auth', protocol: PROTOCOL_VERSION, deviceId: 'dev_x', signature: 'AAAA', tlsFingerprint: odd, client: odd },
  { t: 'pair', protocol: PROTOCOL_VERSION, code: odd, publicKey: odd, signature: odd, name: odd },
  { t: 'pair', protocol: PROTOCOL_VERSION, code: 'AAAAA-AAAAA', publicKey: 'AAAA', signature: 'AAAA', name: odd, tlsFingerprint: 7 }
].map((m) => JSON.stringify(m))
const BAD_REQUESTS = [
  { t: 'req', id: 1, method: odd },
  { t: 'req', id: odd, method: odd, params: odd },
  { t: 'req', id: 2, method: null },
  { t: 'req', id: 3, method: 'orders.preview', params: { accountNumber: '5WT00001', operation: odd } },
  { t: 'req', id: 4, method: 'orders.submit', params: { intentId: odd, accountNumber: odd, confirm: odd } },
  { t: 'req', id: 5, method: 'orders.prepareCancel', params: { accountNumber: odd, orderId: odd, clientRequestId: odd } },
  { t: 'req', id: 6, method: 'devices.grant', params: { deviceId: odd, permissions: [odd] } },
  { t: 'req', id: 7, method: 'candles.sub', params: { symbol: 'AAPL', period: '5m', fromTime: odd } },
  { t: 'ping', ts: odd }
].map((m) => JSON.stringify(m))

describe('a real server process', () => {
  it('keeps running whatever a peer sends, before and after sign-in', async () => {
    const run = await realServer()
    const owner = await pairWith(run)
    const up = async (after: string) => {
      // The process, its HTTP side, and a device that was connected all along.
      if (run.code() !== null) throw new Error(`the server ended after ${after}:\n${run.log().slice(-600)}`)
      expect((await fetch(`${run.url}/healthz`)).ok).toBe(true)
      expect((await owner.client.call('status')).env).toBe('mock')
    }

    for (const text of [...NOT_MESSAGES, ...BAD_SIGN_INS]) {
      const r = await raw(run.ws)
      r.ws.send(text)
      // Refused and closed: a stranger's connection is never left open on a message that made no sense.
      await waitFor(() => r.closed !== undefined, 5000, `the connection to close after ${text}`)
      expect([CLOSE.badRequest, CLOSE.authFailed] as number[]).toContain(r.closed!)
      await up(text)
    }

    for (const text of NOT_MESSAGES) {
      const r = await signedIn(run.ws, owner)
      r.ws.send(text)
      await waitFor(() => r.closed !== undefined, 5000, `the connection to close after ${text}`)
      expect(r.closed).toBe(CLOSE.badRequest)
      await up(`${text} after sign-in`)
    }

    // A request with a field of the wrong kind is that caller's error; the same connection goes on.
    const r = await signedIn(run.ws, owner)
    for (const text of BAD_REQUESTS) r.ws.send(text)
    r.ws.send(JSON.stringify({ t: 'req', id: 99, method: 'status' }))
    await waitFor(() => r.got.some((m) => m.id === 99) || r.closed !== undefined, 5000, 'the answer behind the bad requests')
    expect(r.closed).toBeUndefined()
    expect(r.got.find((m) => m.id === 99)?.ok).toBe(true)
    for (const id of [1, 2, 3, 4, 5, 6]) expect(r.got.find((m) => m.id === id)).toMatchObject({ ok: false, error: { code: 'bad_request' } })
    // A start time that is no number is left out, as before: the chart starts a day back.
    expect(r.got.find((m) => m.id === 7)).toMatchObject({ ok: true })
    await up('requests with fields of the wrong kind')
    // No order came of any of it.
    expect((await owner.client.call('account.snapshot', { accountNumber: '5WT00001' })).orders).toEqual([])
    expect(await owner.client.call('intents.list', { accountNumber: '5WT00001' })).toEqual([])
  }, 60_000)

  it('sets a damaged chart cache aside at start, says so once, and serves daily charts', async () => {
    const run = await realServer((dataDir) => writeFileSync(join(dataDir, 'candles-simulator.db'), crypto.getRandomValues(new Uint8Array(16_384))))
    expect(run.log().match(/chart cache .* was damaged/g)).toHaveLength(1)
    const owner = await pairWith(run, 'read')
    await waitFor(async () => (await owner.client.call('status')).marketData === 'connected', 10_000, 'market data')
    const snaps: CandleUpdate[] = []
    owner.client.on('candles', (u) => u.snapshot && snaps.push(u))
    owner.client.subscribeCandles('SPY', '1d', Date.now() - 300 * 86400_000, false)
    await waitFor(() => snaps.length > 0, 10_000, 'daily bars')
    // Saved again in the new cache; the server is still there afterwards.
    await new Promise((r) => setTimeout(r, 300))
    expect(run.code()).toBeNull()
    expect((await owner.client.call('status')).env).toBe('mock')
    expect(run.log().match(/chart cache/g)).toHaveLength(1)
  }, 60_000)
})

describe('writes that only keep a record', () => {
  let h: Harness
  let lines: string[]
  const start = async () => {
    lines = []
    h = await startServer({}, { log: (l) => lines.push(l) })
    cleanup.push(() => h.close())
    await waitFor(() => h.server.session.status.marketData === 'connected', 10_000, 'the simulator')
  }
  const full = () => {
    throw Object.assign(new Error('database or disk is full'), { code: 'SQLITE_FULL' })
  }

  it('a device signs in while "last seen" and the audit log cannot be written', async () => {
    await start()
    const t = await pairClient(h, ['read'])
    t.client.close()
    h.store.touchDevice = full
    h.store.audit = full
    for (let i = 0; i < 3; i++) {
      const again = newClient(h.url, t.signer, t.deviceId)
      cleanup.push(() => again.close())
      again.connect()
      await waitFor(() => again.state === 'ready', 5000, 'sign-in')
      expect((await again.call('status')).env).toBe('mock')
      again.close()
    }
    // A refused sign-in still gets its answer, and the server stays.
    const stranger = newClient(h.url, await makeSigner(), 'dev_unknown')
    const codes: number[] = []
    stranger.on('state', (s) => s.closeCode && codes.push(s.closeCode))
    stranger.connect()
    await waitFor(() => codes.length > 0, 5000, 'the refusal')
    expect(codes).toEqual([CLOSE.authFailed])
    expect((await fetch(`${h.url}/healthz`)).ok).toBe(true)
    // Said in the log, once for each kind however often it happens.
    expect(lines.filter((l) => /last seen.*disk is full/.test(l))).toHaveLength(1)
    expect(lines.filter((l) => /refused sign-in.*disk is full/.test(l))).toHaveLength(1)
  })

  it('daily bars reach the chart while the chart cache cannot be written', async () => {
    await start()
    const t = await pairClient(h, ['read'])
    cleanup.push(() => t.client.close())
    h.store.candles('mock').save = full
    const snaps: CandleUpdate[] = []
    t.client.on('candles', (u) => u.snapshot && snaps.push(u))
    for (const symbol of ['SPY', 'AAPL']) t.client.subscribeCandles(symbol, '1d', Date.now() - 300 * 86400_000, false)
    await waitFor(() => snaps.length === 2, 10_000, 'both daily charts')
    expect((await t.client.call('status')).marketData).toBe('connected')
    expect(lines.filter((l) => /Could not save daily bars.*disk is full/.test(l))).toHaveLength(1)
  })

  it('a chart cache that turns out damaged while running is replaced, and the bars kept', async () => {
    await start()
    const file = join(h.config.dataDir, 'candles-simulator.db')
    h.store.candles('mock').save = () => {
      throw Object.assign(new Error('database disk image is malformed'), { code: 'SQLITE_CORRUPT' })
    }
    const bars = [{ time: Math.floor(Date.now() / 1000) - 86400, open: 1, high: 2, low: 1, close: 2, volume: 10 }]
    h.store.keepCandles('mock', 'SPY{=1d}', bars)
    expect(existsSync(`${file}.damaged`)).toBe(true)
    expect(h.store.candles('mock').load('SPY{=1d}', bars[0].time)).toHaveLength(1)
    expect(lines.filter((l) => /chart cache .* was damaged/.test(l))).toHaveLength(1)
  })

  it('the volatility jobs get their daily bars while the chart cache is full, damaged or unreadable', async () => {
    await start()
    const ctx = { session: h.server.session, store: h.store }
    const corrupt = () => {
      throw Object.assign(new Error('database disk image is malformed'), { code: 'SQLITE_CORRUPT' })
    }
    const file = join(h.config.dataDir, 'candles-simulator.db')
    const since = Math.floor(Date.now() / 1000) - 50 * 86400

    // Full: the bars are fetched and returned, only not kept.
    h.store.candles('mock').save = full
    expect((await dailyCandles(ctx, 'SPY', 60)).length).toBeGreaterThan(30)

    // Found damaged while the bars are saved: replaced, and the job's own save goes to the new cache.
    h.store.candles('mock').save = corrupt
    expect((await dailyCandles(ctx, 'SPY', 60)).length).toBeGreaterThan(30)
    expect(existsSync(`${file}.damaged`)).toBe(true)
    expect(h.store.candles('mock').load('SPY{=1d}', since).length).toBeGreaterThan(30)

    // Found damaged while read: replaced, and the bars fetched.
    h.store.candles('mock').load = corrupt
    expect((await dailyCandles(ctx, 'AAPL', 60)).length).toBeGreaterThan(30)
    expect(h.store.candles('mock').load('AAPL{=1d}', since).length).toBeGreaterThan(30)

    // Unreadable for another reason: the bars are fetched.
    h.store.candles('mock').load = () => {
      throw Object.assign(new Error('disk I/O error'), { code: 'SQLITE_IOERR' })
    }
    expect((await dailyCandles(ctx, 'QQQ', 60)).length).toBeGreaterThan(30)
    expect(lines.filter((l) => /Could not read daily bars.*disk I\/O error/.test(l))).toHaveLength(1)
  })
})
