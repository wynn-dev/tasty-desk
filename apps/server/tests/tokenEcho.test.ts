import { afterEach, expect, it, spyOn } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { AccountStreamer, blankSecrets, holdSecret } from '@tasty-desk/core'
import { defaultConfig, saveConfig } from '../src/config'
import { Store } from '../src/db'
import { McpHandler } from '../src/mcp/server'
import { loopbackHosts } from '../src/mcp/security'
import type { ToolContext } from '../src/mcp/tools'
import { createMasterKey, loadMasterKey } from '../src/secrets'
import { DeskServer } from '../src/server'
import { saveCredentials } from '../src/session'
import { installEchoBroker, REFUSED } from './echoBroker'
import { pairClient, waitFor, type Harness } from './helpers'

// tastytrade and the quote feed word their own errors. Here both repeat the
// request in them, and nothing that leaves the server may hold a token. All
// values are made up, and nothing connects outside this machine.

const LOGIN = { clientSecret: 'made-up-client-secret-0123456789abcdef', refreshToken: 'made-up-refresh-token-0123456789abcdef' }
const NEXT_LOGIN = { clientSecret: 'made-up-second-secret-0123456789abcdef', refreshToken: `${REFUSED}refresh-token-0123456789abcdef` }

const undo: (() => unknown)[] = []
afterEach(async () => {
  for (const f of undo.splice(0).reverse()) await f()
})

/** Every WebSocket of this process: only to this machine, and what each one received is kept. */
function watchSockets() {
  const Real = globalThis.WebSocket
  const received: { url: string; text: string }[] = []
  globalThis.WebSocket = class extends Real {
    constructor(url: string | URL, protocols?: string | string[]) {
      if (!/^ws:\/\/127\.0\.0\.1:/.test(String(url))) throw new Error(`test: no connection leaves this machine (${url})`)
      super(url, protocols)
      this.addEventListener('message', (e) => typeof e.data === 'string' && received.push({ url: String(url), text: e.data }))
    }
  } as typeof WebSocket
  undo.push(() => (globalThis.WebSocket = Real))
  return received
}

/** A quote feed that refuses the token and repeats it. */
function echoFeed() {
  const feed = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: (req, server) => (server.upgrade(req) ? undefined : new Response('websocket only', { status: 400 })),
    websocket: {
      message(ws, raw) {
        const msg = JSON.parse(String(raw))
        if (msg.type === 'SETUP') ws.send(JSON.stringify({ type: 'AUTH_STATE', channel: 0, state: 'UNAUTHORIZED' }))
        if (msg.type === 'AUTH') ws.send(JSON.stringify({ type: 'ERROR', channel: 0, error: 'UNAUTHORIZED', message: `Token not accepted: ${msg.token}` }))
      }
    }
  })
  undo.push(() => feed.stop(true))
  return `ws://127.0.0.1:${feed.port}`
}

it('no token that tastytrade or the quote feed repeats reaches a device, the log or the audit log', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tdsrv-echo-'))
  undo.push(() => rmSync(root, { recursive: true, force: true }))
  const config = defaultConfig(root, { env: 'sandbox', listen: { host: '127.0.0.1', port: 0 }, dataDir: join(root, 'data') })
  createMasterKey(root)
  saveConfig(root, config)
  const { box } = loadMasterKey(root)
  const store = new Store(config.dataDir)
  undo.push(() => store.close())
  saveCredentials(store, box, 'sandbox', LOGIN)

  const sockets = watchSockets()
  const broker = installEchoBroker()
  undo.push(broker.restore)
  broker.feedUrl = echoFeed()
  // The account stream has no stand-in: it stays off.
  const stream = spyOn(AccountStreamer.prototype, 'start').mockImplementation(() => {})
  undo.push(() => stream.mockRestore())
  const printed: string[] = []
  for (const stream of ['log', 'warn', 'error'] as const) {
    const spy = spyOn(console, stream).mockImplementation((...a: unknown[]) => void printed.push(a.join(' ')))
    undo.push(() => spy.mockRestore())
  }

  const server = new DeskServer({ config, store, box, forceReadOnly: true, log: (l) => printed.push(l), devicePollMs: 50 })
  await server.start()
  undo.push(() => server.stop())
  const { session } = server
  const { client } = await pairClient({ store, url: server.url } as Harness, ['read'])
  undo.push(() => client.close())
  const toDevice = () => sockets.filter((s) => s.url.startsWith(server.url.replace(/^http/, 'ws'))).map((s) => s.text).join('\n')

  // 1. The quote feed refuses its token and repeats it.
  await waitFor(() => session.status.marketDataError?.includes(broker.quoteToken), 8000, 'the quote feed error')
  await waitFor(() => toDevice().includes('Token not accepted'), 8000, 'the quote feed error on the device')

  // 2. tastytrade refuses the account list and repeats the Authorization header. A refused read
  // renews the token first, so the error holds a token that is seconds old.
  broker.denyAccounts = true
  const before = broker.accessTokens.length
  await session.restart()
  expect(broker.accessTokens.length).toBeGreaterThan(before)
  expect(session.status.apiError).toContain('Not allowed with Authorization: Bearer [access token hidden]')
  await waitFor(() => toDevice().includes('Not allowed with Authorization'), 8000, 'the account error on the device')

  // 3. The login is replaced while the server runs; tastytrade refuses the new one and repeats the request.
  saveCredentials(store, box, 'sandbox', NEXT_LOGIN)
  await waitFor(() => session.status.apiError?.includes('Grant refused'), 8000, 'the refused login')
  // The error itself holds neither: the transport took them out before anything could save it.
  expect(session.status.apiError).toMatch(/Grant refused for request .*\[refresh token hidden\].*\[client secret hidden\]/)
  await waitFor(() => toDevice().includes('Grant refused'), 8000, 'the refused login on the device')

  // 4. The audit log, as an order's refusal would be written there.
  store.audit({ actor: 'device', action: 'order.submit', args: `Bearer ${broker.accessTokens[0]}`, outcome: 'error', detail: session.status.apiError })

  const secrets = [...Object.values(LOGIN), ...Object.values(NEXT_LOGIN), broker.quoteToken, ...broker.accessTokens]
  expect(broker.accessTokens.length).toBeGreaterThanOrEqual(2)
  const left = (text: string) => secrets.filter((s) => text.includes(s) || text.includes(s.slice(0, 24)))
  expect(left(toDevice())).toEqual([])
  expect(left(printed.join('\n'))).toEqual([])
  expect(left(JSON.stringify(store.recentAudit(undefined, 50)))).toEqual([])
  // What was said is still there, with a label where each token stood.
  expect(toDevice()).toContain('Token not accepted: [quote token hidden]')
  expect(toDevice()).toContain('Not allowed with Authorization: Bearer [access token hidden]')
  expect(toDevice()).toMatch(/Grant refused for request .*\[refresh token hidden\].*\[client secret hidden\]/)
  expect(printed.join('\n')).toContain('[dxlink] error UNAUTHORIZED Token not accepted: [quote token hidden]')
  expect(JSON.stringify(store.recentAudit(undefined, 1))).toContain('Bearer [access token hidden]')
})

it('no token reaches an AI agent in a tool answer', async () => {
  const token = 'made-up-agent-access-0123456789abcdef'
  holdSecret('access token', token)
  let port = 0
  const context = {
    settings: () => ({ enabled: true, permissions: { 'account:read': true }, accounts: ['A1'] }),
    stillAdmitted() {},
    audit() {},
    session() {
      throw new Error(`Not allowed with Authorization: Bearer ${token}`)
    }
  } as unknown as ToolContext
  const handler = new McpHandler({
    token: () => 'agent-token',
    permissions: () => ({ 'account:read': true }) as never,
    context: () => context,
    version: 'test',
    allowedHosts: () => loopbackHosts(port),
    allowedOrigins: () => []
  })
  const http = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: (req) => handler.handle(req) })
  undo.push(() => http.stop(true))
  port = http.port!
  const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: 'Bearer agent-token' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_accounts', arguments: {} } })
  })
  const answer = await res.text()
  expect(res.status).toBe(200)
  expect(answer).toContain('Not allowed with Authorization: Bearer [access token hidden]')
  expect(answer).not.toContain(token.slice(0, 24))
  expect(JSON.parse(answer).result.isError).toBe(true)
})

async function loginCommands(tokenError?: object) {
  const root = mkdtempSync(join(tmpdir(), 'tdsrv-echo-cli-'))
  undo.push(() => rmSync(root, { recursive: true, force: true }))
  const env = { ...process.env, TDSRV_HOME: '', TDSRV_MASTER_KEY: '', TDSRV_MASTER_KEY_FILE: '', TDSRV_TEST_ECHO_BROKER: '1', TDSRV_TEST_TOKEN_ERROR: JSON.stringify(tokenError) }
  const tdsrv = async (...args: string[]) => {
    const p = Bun.spawn([process.execPath, '--preload', resolve(import.meta.dir, 'echoBroker.ts'), resolve(import.meta.dir, '../src/cli.ts'), '--config', join(root, 'cfg'), ...args], { env, stdout: 'pipe', stderr: 'pipe', stdin: 'ignore' })
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
    return { code, text: out + err }
  }
  writeFileSync(join(root, 'secret'), NEXT_LOGIN.clientSecret)
  writeFileSync(join(root, 'refresh'), NEXT_LOGIN.refreshToken)
  const files = ['--secret-file', join(root, 'secret'), '--refresh-file', join(root, 'refresh')]
  expect((await tdsrv('init', '--env', 'sandbox', '--data', join(root, 'data'), '--yes', '--read-only')).code).toBe(0)
  return { tdsrv, files }
}

for (const description of ['Invalid JWT', 'Token lacks grant ID', 'Grant expired', undefined]) {
  it(`login reports ${description ?? 'HTTP 400'} and only suggests recopying an unreadable token`, async () => {
    const { tdsrv, files } = await loginCommands({ error_code: 'invalid_grant', error_description: description })
    const login = await tdsrv('login', ...files)
    expect(login.code).toBe(1)
    expect(login.text).toContain(`tastytrade refused these credentials: ${description ?? 'HTTP 400'}. Nothing was saved.`)
    if (description === 'Invalid JWT' || description === 'Token lacks grant ID') {
      expect(login.text).toContain('Copy the whole token from Create Grant on my.tastytrade.com')
      expect(login.text).toContain('client secret first, then the refresh token')
    } else expect(login.text).not.toContain('Create Grant')
  })
}

it('no token reaches the output of a command', async () => {
  const { tdsrv, files } = await loginCommands()
  const left = (text: string) => Object.values(NEXT_LOGIN).filter((s) => text.includes(s) || text.includes(s.slice(0, 24)))

  // `login` asks tastytrade, which refuses and repeats the request.
  const login = await tdsrv('login', ...files)
  expect(login.code).toBe(1)
  expect(login.text).toContain('Grant refused for request')
  expect(login.text).toContain('[refresh token hidden]')
  expect(left(login.text)).toEqual([])

  // `doctor` tries the stored login.
  expect((await tdsrv('login', '--no-verify', ...files)).code).toBe(0)
  const doctor = await tdsrv('doctor')
  expect(doctor.text).toContain('Grant refused for request')
  expect(doctor.text).toContain('[client secret hidden]')
  expect(left(doctor.text)).toEqual([])
})

it('blanking leaves other text alone and covers a token that was replaced', () => {
  const kept = Array.from({ length: 4 }, (_, i) => `made-up-rolling-token-${i}-0123456789abcdef`)
  for (const t of kept) holdSecret('access token', t)
  const text = `a ${kept[0]} b ${kept[3]} c`
  expect(blankSecrets(text)).toBe('a [access token hidden] b [access token hidden] c')
  expect(blankSecrets('An order for 1 F at 1.00 was rejected: buying power')).toBe('An order for 1 F at 1.00 was rejected: buying power')
})
