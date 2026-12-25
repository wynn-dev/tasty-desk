import { afterEach, expect, it } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { blankSecrets, Brokerage, holdSecret, HttpTransport } from '@tasty-desk/core'
import { defaultConfig, saveConfig } from '../src/config'
import { Store } from '../src/db'
import { OrderEngine } from '../src/orders/engine'
import { IntentStore } from '../src/orders/intents'
import { DB_FILE } from '../src/paths'
import { createMasterKey, loadMasterKey } from '../src/secrets'
import { saveCredentials } from '../src/session'
import { device, limitBuy, rawOrder, until } from './fakeBroker'

// What tastytrade says about an order is saved with it. Here its answers to a
// dry-run, an order, a cancel and a token request all repeat the login and the
// access token, and none of them may be in the database files: not while the
// server runs, not after `tdsrv logout`, and not in what a device or an AI
// agent is given by a server started later. The order engine, the brokerage
// and the HTTP transport are the real ones; every value is made up and every
// request is answered inside this test.

const LOGIN = { clientSecret: 'made-up-client-secret-0123456789abcdef', refreshToken: 'made-up-refresh-token-0123456789abcdef' }

const undo: (() => unknown)[] = []
afterEach(async () => {
  for (const f of undo.splice(0).reverse()) await f()
})

class Socket {
  readyState = 0
  onopen: ((e: unknown) => void) | null = null
  onmessage: ((e: { data: string }) => void) | null = null
  onerror: ((e: unknown) => void) | null = null
  onclose: ((e: unknown) => void) | null = null
  constructor() {
    setTimeout(() => {
      this.readyState = 1
      this.onopen?.({})
    }, 1)
  }
  send(t: string) {
    const m = JSON.parse(t)
    setTimeout(() => this.onmessage?.({ data: JSON.stringify({ action: m.action, status: 'ok', value: m.value, 'request-id': m['request-id'] }) }), 1)
  }
  close() {
    this.readyState = 3
  }
}

/** tastytrade, as far as one account with one working order goes. What is switched on in `refuse` is refused, with the request repeated. */
function echoBroker(working: ReturnType<typeof rawOrder>) {
  const broker = {
    accessTokens: [] as string[],
    refuse: { dryRun: false, order: false, cancel: false, token: false },
    /** every request that changes something */
    sent: [] as string[]
  }
  const legOf = { 'instrument-type': 'Equity', symbol: 'AAPL', quantity: '1', 'remaining-quantity': '1', action: 'Buy to Open', fills: [] }
  const bpe = { 'change-in-buying-power': '1', 'change-in-buying-power-effect': 'Debit' }
  const refused = (status: number, init: RequestInit) => {
    const said = `Authorization: ${new Headers(init.headers).get('authorization')}, refresh_token ${LOGIN.refreshToken}, client_secret ${LOGIN.clientSecret}`
    return Response.json({ error: { code: 'request_refused', message: `Refused, the request was: ${said}`, errors: [{ code: 'echo', message: said }] }, request: { headers: said } }, { status })
  }
  const fetch = async (input: string, init: RequestInit): Promise<Response> => {
    const url = new URL(input)
    if (url.hostname !== 'api.cert.tastyworks.com') throw new Error(`test: no request leaves this machine (${url.host})`)
    const method = String(init.method)
    const body = init.body ? JSON.parse(String(init.body)) : {}
    if (url.pathname === '/oauth/token') {
      if (broker.refuse.token) return Response.json({ error: { code: 'invalid_grant', message: `Grant refused for request ${init.body}` }, request: body }, { status: 401 })
      broker.accessTokens.push(`made-up-access-token-${broker.accessTokens.length + 1}-0123456789abcdef`)
      // Short enough that every dry-run, order and cancel renews it first.
      return Response.json({ access_token: broker.accessTokens.at(-1), expires_in: 200 })
    }
    const [, p = url.pathname] = /^\/accounts\/A1\/(.*)/.exec(url.pathname) ?? []
    if (method === 'GET') {
      if (p === '/customers/me/accounts') return Response.json({ data: { items: [{ account: { 'account-number': 'A1' }, 'authority-level': 'owner' }] } })
      if (p === '/instruments/equities') return Response.json({ data: { items: [{ symbol: 'AAPL', 'instrument-type': 'Equity', 'streamer-symbol': 'AAPL' }] } })
      if (p === 'balances') return Response.json({ data: {} })
      if (p === 'positions') return Response.json({ data: { items: [] } })
      if (p === 'orders/live') return Response.json({ data: { items: [working] } })
      if (p === `orders/${working.id}`) return Response.json({ data: working })
      return Response.json({ error: { code: 'not_found', message: 'Not found' } }, { status: 404 })
    }
    if (p.endsWith('/dry-run')) return broker.refuse.dryRun ? refused(422, init) : Response.json({ data: { order: rawOrder({ legs: [legOf], ...body }), 'buying-power-effect': bpe } })
    broker.sent.push(`${method} ${p}`)
    if (method === 'DELETE') return broker.refuse.cancel ? refused(422, init) : Response.json({ data: { ...working, status: 'Cancel Requested' } })
    return broker.refuse.order ? refused(422, init) : Response.json({ data: { order: rawOrder({ ...body }), 'buying-power-effect': bpe } })
  }
  return { ...broker, fetch, refuse: broker.refuse, accessTokens: broker.accessTokens, sent: broker.sent }
}

/** The server's order side on `dir`, with a session to `broker` if there is one. */
async function desk(dir: string, broker?: ReturnType<typeof echoBroker>) {
  const db = new Store(dir)
  let brokerage: Brokerage | undefined
  const engine = new OrderEngine({
    intents: new IntentStore(db.db),
    env: 'sandbox',
    broker: () => (brokerage ? { port: brokerage, gen: 1 } : null),
    quotes: { executable: () => ({ reason: 'missing' }), snapshotQuotes: async () => new Map() },
    guardTrading: () => {},
    publish: () => {},
    mayTrade: () => true,
    alarm: () => {},
    audit: (row) => db.audit(row)
  })
  if (broker) {
    const b: Brokerage = (brokerage = new Brokerage({
      env: 'sandbox',
      transport: new HttpTransport('sandbox', LOGIN, () => {}, { fetch: broker.fetch }),
      streamerUrl: 'ws://127.0.0.1:9',
      onStatus: () => {},
      onAccount: () => {},
      onOrders: (acct, os) => engine.onOrders(acct, os),
      onLate: (acct, os) => b.hearLate(acct, os),
      onOrder: (acct, o) => o.settled && engine.onOrder(acct, o),
      orderBook: (acct) => engine.orderBook(acct),
      onResynced: (acct) => engine.onResynced(acct),
      resyncRetryMs: 5,
      streamer: { createSocket: () => new Socket() as unknown as WebSocket }
    }))
  }
  engine.start()
  if (brokerage) {
    await brokerage.start()
    await until(() => !brokerage!.accountUnavailable('A1') && !brokerage!.store('A1').resyncInFlight, 4000, 'the first sync')
  }
  let open = true
  const close = () => {
    if (!open) return
    open = false
    engine.stop()
    brokerage?.stop()
    db.close()
  }
  undo.push(close)
  return { db, engine, close }
}

it('what tastytrade repeats of the login in an error is never saved with the order, so it is gone after logout and after a restart', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tdsrv-saved-'))
  undo.push(() => rmSync(root, { recursive: true, force: true }))
  const dir = join(root, 'data')
  saveConfig(root, defaultConfig(root, { env: 'sandbox', listen: { host: '127.0.0.1', port: 0 }, dataDir: dir }))
  createMasterKey(root)
  const working = rawOrder()
  const broker = echoBroker(working)
  let d = await desk(dir, broker)
  saveCredentials(d.db, loadMasterKey(root).box, 'sandbox', LOGIN)
  const me = device()
  const order = { accountNumber: 'A1', operation: 'place' as const, order: limitBuy() }
  let n = 0
  const preview = () => d.engine.preview(me, { ...order, clientRequestId: `request-${++n}` })

  // 1. the dry-run is refused
  broker.refuse.dryRun = true
  const dry = await preview()
  broker.refuse.dryRun = false
  // 2. the order is refused
  broker.refuse.order = true
  const placed = await d.engine.submit(me, { intentId: (await preview()).id, accountNumber: 'A1' })
  broker.refuse.order = false
  // 3. the cancel is refused
  broker.refuse.cancel = true
  const cancel = await d.engine.submit(me, { intentId: (await d.engine.prepareCancel(me, { accountNumber: 'A1', orderId: String(working.id), clientRequestId: 'cancel-1' })).id, accountNumber: 'A1' })
  broker.refuse.cancel = false
  // 4. the token request before a dry-run is refused
  broker.refuse.token = true
  const noToken = await preview()

  expect(broker.sent).toEqual(['POST orders', `DELETE orders/${working.id}`])
  expect(broker.accessTokens.length).toBeGreaterThanOrEqual(4)
  // Each refusal is saved in tastytrade's words, with a label where a secret stood.
  const all = '[access token hidden], refresh_token [refresh token hidden], client_secret [client secret hidden]'
  expect(dry.error).toBe(`Dry-run failed: Authorization: Bearer ${all}`)
  expect(dry.dryRun?.errors.map((e) => e.message)).toContain(`Authorization: Bearer ${all}`)
  expect(placed).toMatchObject({ outcome: 'rejected', error: expect.stringContaining(`Authorization: Bearer ${all}`) })
  expect(cancel).toMatchObject({ outcome: 'rejected', error: expect.stringContaining(`Authorization: Bearer ${all}`) })
  expect(JSON.stringify(noToken)).toMatch(/Grant refused for request .*\[refresh token hidden\].*\[client secret hidden\]/)
  const ids = [dry.id, placed.id, cancel.id, noToken.id]

  const secrets = [LOGIN.clientSecret, LOGIN.refreshToken, ...broker.accessTokens]
  const found = (text: string) => secrets.filter((s) => text.includes(s) || text.includes(s.slice(0, 20)))
  const inFiles = () => [DB_FILE, `${DB_FILE}-wal`].flatMap((f) => (existsSync(join(dir, f)) ? found(readFileSync(join(dir, f)).toString('latin1')).map((s) => `${f}: ${s}`) : []))

  // While the server runs, and after it stopped.
  expect(inFiles()).toEqual([])
  d.close()
  expect(inFiles()).toEqual([])

  // `tdsrv logout`, as its own process.
  const env = { ...process.env, TDSRV_HOME: '', TDSRV_MASTER_KEY: '', TDSRV_MASTER_KEY_FILE: '' }
  const p = Bun.spawn([process.execPath, resolve(import.meta.dir, '../src/cli.ts'), '--config', root, 'logout'], { env, stdout: 'pipe', stderr: 'pipe', stdin: 'ignore' })
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
  expect({ code, err }).toEqual({ code: 0, err: '' })
  expect(out).toContain('Removed the stored tastytrade login for sandbox')
  expect(inFiles()).toEqual([])

  // A server started later holds none of these secrets, so nothing would hide them on the way out.
  for (let i = 0; i < 4; i++) {
    holdSecret('client secret', `made-up-later-secret-${i}-0123456789abcdef`)
    holdSecret('refresh token', `made-up-later-refresh-${i}-0123456789abcdef`)
    holdSecret('access token', `made-up-later-access-${i}-0123456789abcdef`)
  }
  expect(blankSecrets(secrets.join(' '))).toBe(secrets.join(' '))
  d = await desk(dir)
  // What a device gets (intents.list, intents.get) and what an AI agent gets (list_intents, get_intent).
  const given = JSON.stringify([d.engine.list({}), d.engine.list({ account: 'A1', device: 'dev_a' }), ids.map((id) => d.engine.get(null, id)), d.db.recentAudit(undefined, 50)])
  expect(d.engine.list({}).map((i) => i.id).sort()).toEqual([...ids].sort())
  expect(given).toContain('[access token hidden]')
  expect(found(given)).toEqual([])
})
