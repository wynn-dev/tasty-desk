import type { Server, ServerWebSocket } from 'bun'
import { existsSync, rmSync } from 'node:fs'
import { networkInterfaces } from 'node:os'
import { join } from 'node:path'
import type { MarketSink } from '@tasty-desk/core'
import type { BracketRequest, CandleUpdate, Env, Instrument, InstrumentType, OrderRequest, QuoteBatch, SyncedDrawings, SyncedWatchlists, TimeSaleUpdate, Watchlist } from '@tasty-desk/core/types'
import {
  CLOSE,
  CONFIRMED_ACTIONS,
  ERR,
  SYNC_LIMITS,
  MAX_FRAME_BYTES,
  METHOD_PERMISSION,
  MIN_PROTOCOL_VERSION,
  ORDER_ACTIONS,
  PROTOCOL_VERSION,
  RpcError,
  WS_PATH,
  encodeQuoteFrame,
  randomBase64Url,
  type AuthMsg,
  type ClientMsg,
  type EventMap,
  type EventName,
  type MethodName,
  type PairMsg,
  type RequestMsg,
  type ServerMsg
} from '@tasty-desk/protocol'
import { ApprovalBroker, type ApprovalTarget } from './approvals'
import { authenticate, checkConfirmation, checkTradeKey, hasPermission, pair, parsePermissionList, publicDevice, type AuthOutcome } from './auth'
import { ENV_LABEL, writeSecretFile, type ServerConfig } from './config'
import type { DeviceRecord, Store } from './db'
import { JobRunner } from './jobs/runner'
import { checkListen, classifyHost, clientIp, type ListenDecision } from './listen'
import { AgentService } from './mcp/agents'
import { checkHost, loopbackHosts } from './mcp/security'
import { bracketSchema, orderSchema } from './mcp/tools'
import { RUNTIME_FILE } from './paths'
import { KeyedRateLimiter } from './ratelimit'
import type { SecretBox } from './secrets'
import { CREDENTIALS_SECRET, ServerSession } from './session'
import { loadTls, type TlsInfo } from './tls'
import { VERSION } from './version'

const AUTH_TIMEOUT_MS = 15_000
/** above this many buffered bytes a connection counts as congested (quotes coalesce) */
const SOFT_BUFFER = 256 * 1024
/** hard cap: Bun closes the socket (client reconnects and resubscribes) */
const HARD_BUFFER = 8 * 1024 * 1024
const MAX_CONNECTIONS = 256
const MAX_QUOTE_SUBS_PER_CONN = 20_000
/** events where only the latest value matters: held and coalesced under backpressure */
const COALESCE = new Set<EventName>(['status', 'account', 'agentStatus', 'device'])

export interface DeskServerOptions {
  config: ServerConfig
  store: Store
  box: SecretBox
  /** TASTY_FORCE_READONLY=1 or --read-only */
  forceReadOnly: boolean
  /** --simulator */
  env?: Env
  /** --insecure: allow plain HTTP on any address (loud warning) */
  insecure?: boolean
  /** --allow-private-http (or config) */
  allowPrivateHttp?: boolean
  host?: string
  port?: number
  log?: (line: string) => void
  heartbeatMs?: number
  devicePollMs?: number
}

interface SockData {
  ip: string
  conn?: Conn
}

class Conn implements MarketSink, ApprovalTarget {
  private static seq = 0
  readonly connId = ++Conn.seq
  readonly nonce = randomBase64Url(32)
  device: DeviceRecord | null = null
  /** TLS fingerprint the client reported at auth (bound into trade confirmations) */
  tlsFingerprint?: string
  /** trade confirmation nonces already used on this connection */
  readonly usedConfirms = new Set<string>()
  authing = false
  lastRx = Date.now()
  quoteSubCount = 0
  private held = new Map<EventName, unknown>()
  authTimer: ReturnType<typeof setTimeout> | null = null

  constructor(
    readonly ws: ServerWebSocket<SockData>,
    readonly ip: string
  ) {}

  get deviceId() {
    return this.device?.id ?? ''
  }

  permissions() {
    return this.device?.permissions ?? []
  }

  can(p: Parameters<typeof hasPermission>[1]) {
    return hasPermission(this.permissions(), p)
  }

  send(msg: ServerMsg) {
    this.ws.send(JSON.stringify(msg))
  }

  push<E extends EventName>(name: E, data: EventMap[E]) {
    if (COALESCE.has(name) && (this.held.size || this.congested())) {
      this.held.set(name, data)
      return
    }
    this.send({ t: 'evt', name, data } as ServerMsg)
  }

  /** Socket drained: send what was held back. */
  drain() {
    if (!this.held.size) return
    const held = this.held
    this.held = new Map()
    for (const [name, data] of held) this.send({ t: 'evt', name, data } as ServerMsg)
  }

  // MarketSink
  quotes(batch: QuoteBatch) {
    this.ws.send(encodeQuoteFrame(batch))
  }
  candles(u: CandleUpdate) {
    this.push('candles', u)
  }
  timesales(u: TimeSaleUpdate) {
    this.push('timesales', u)
  }
  congested() {
    return this.ws.getBufferedAmount() > SOFT_BUFFER
  }

  kick(code: number, reason: string) {
    try {
      this.send({ t: 'error', code: String(code), message: reason })
      this.ws.close(code, reason)
    } catch {
      /* already closed */
    }
  }
}

const str = (v: unknown, name: string, max = 256): string => {
  if (typeof v !== 'string' || !v.trim() || v.length > max) throw new RpcError(ERR.badRequest, `${name} must be a non-empty string`)
  return v.trim()
}
const strList = (v: unknown, name: string, max = 5000): string[] => {
  if (!Array.isArray(v) || v.length > max || !v.every((x) => typeof x === 'string' && x.length > 0 && x.length <= 128))
    throw new RpcError(ERR.badRequest, `${name} must be a list of symbols`)
  return v as string[]
}
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {})

function parseOrder(v: unknown): OrderRequest {
  const r = orderSchema.safeParse(v)
  if (!r.success) throw new RpcError(ERR.badRequest, `Invalid order: ${r.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ')}`)
  return r.data as OrderRequest
}

function parseBracket(v: unknown): BracketRequest {
  const r = bracketSchema.safeParse(v)
  if (!r.success) throw new RpcError(ERR.badRequest, `Invalid bracket: ${r.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ')}`)
  return r.data as BracketRequest
}

const INSTRUMENT_TYPES: InstrumentType[] = ['Equity', 'Equity Option', 'Future', 'Future Option', 'Cryptocurrency']

function parseWatchlists(v: unknown): Watchlist[] {
  if (!Array.isArray(v) || v.length > SYNC_LIMITS.lists) throw new RpcError(ERR.badRequest, `lists must be a list of at most ${SYNC_LIMITS.lists} watchlists`)
  const names = new Set<string>()
  return v.map((l) => {
    const o = obj(l)
    const name = str(o.name, 'list name', 64)
    if (names.has(name.toLowerCase())) throw new RpcError(ERR.badRequest, `Duplicate watchlist name ${name}`)
    names.add(name.toLowerCase())
    if (!Array.isArray(o.items) || o.items.length > SYNC_LIMITS.itemsPerList)
      throw new RpcError(ERR.badRequest, `A watchlist holds at most ${SYNC_LIMITS.itemsPerList} symbols`)
    const items = o.items.map((i) => {
      const it = obj(i)
      const instrumentType = str(it.instrumentType, 'instrumentType', 32) as InstrumentType
      if (!INSTRUMENT_TYPES.includes(instrumentType)) throw new RpcError(ERR.badRequest, `Unknown instrument type ${instrumentType}`)
      return { symbol: str(it.symbol, 'symbol', 128), instrumentType, streamerSymbol: str(it.streamerSymbol, 'streamerSymbol', 128) }
    })
    return { name, items }
  })
}

function summarize(v: unknown): string {
  try {
    const s = JSON.stringify(v ?? {})
    return s.length > 600 ? `${s.slice(0, 597)}...` : s
  } catch {
    return '[unserializable]'
  }
}

/** First non-internal IPv4, preferring a tailnet address, then private. */
function guessReachableHost(): string {
  const addrs = Object.values(networkInterfaces())
    .flat()
    .filter((a): a is NonNullable<typeof a> => !!a && a.family === 'IPv4' && !a.internal)
    .map((a) => a.address)
  return addrs.find((a) => classifyHost(a) === 'tailnet') ?? addrs.find((a) => classifyHost(a) === 'private') ?? addrs[0] ?? '127.0.0.1'
}

type Handler = (c: Conn, p: Record<string, unknown>) => unknown | Promise<unknown>

/**
 * The Tasty Desk server: one Bun.serve with
 *   /v1/ws    the client protocol (see PROTOCOL.md)
 *   /mcp      MCP for agents (when enabled)
 *   /healthz  liveness
 */
export class DeskServer {
  readonly session: ServerSession
  readonly approvals: ApprovalBroker
  readonly agents: AgentService
  readonly jobs: JobRunner
  tls: TlsInfo | null = null
  listen!: ListenDecision
  url = ''
  private server: Server<SockData> | null = null
  private conns = new Map<number, Conn>()
  private authLimiter: KeyedRateLimiter
  private orderLimiter: KeyedRateLimiter
  private timers: ReturnType<typeof setInterval>[] = []
  private devicesRev = 0
  private secretsRev = 0
  private credBlob: string | undefined
  private log: (line: string) => void

  constructor(private opts: DeskServerOptions) {
    const cfg = opts.config
    this.log = opts.log ?? ((l) => console.log(l))
    this.session = new ServerSession({ config: cfg, store: opts.store, box: opts.box, forceReadOnly: opts.forceReadOnly, env: opts.env })
    this.approvals = new ApprovalBroker(
      () => [...this.conns.values()].filter((c) => c.device),
      (req, outcome, deviceId) =>
        opts.store.audit({ actor: 'device', deviceId, action: 'agent.approval', args: req.title, outcome: outcome === 'approved' ? 'ok' : 'rejected', detail: outcome })
    )
    this.agents = new AgentService({
      store: opts.store,
      box: opts.box,
      session: () => this.session,
      approvals: this.approvals,
      publicUrl: () => this.publicUrl(),
      allowedHosts: () => this.allowedHosts(),
      allowedOrigins: () => this.allowedOrigins(),
      forceReadOnly: opts.forceReadOnly || cfg.readOnly,
      onChange: () => this.pushAgentStatus()
    })
    this.jobs = new JobRunner(() => ({ session: this.session, store: opts.store }))
    this.authLimiter = new KeyedRateLimiter(() => cfg.limits.authPerMinute)
    this.orderLimiter = new KeyedRateLimiter(() => cfg.limits.orderActionsPerMinute)
    this.session.on({
      status: (s) => this.broadcast('status', s),
      account: (s) => this.broadcast('account', s)
    })
  }

  get port() {
    return this.server?.port ?? 0
  }

  get connectionCount() {
    return [...this.conns.values()].filter((c) => c.device).length
  }

  /** Base URL clients use: config.publicUrl, else derived from where we listen. */
  publicUrl(): string {
    if (this.opts.config.publicUrl) return this.opts.config.publicUrl.replace(/\/+$/, '')
    const host = this.opts.host ?? this.opts.config.listen.host
    const cls = classifyHost(host)
    const h = cls === 'any' ? guessReachableHost() : host
    const shown = h.includes(':') && !h.startsWith('[') ? `[${h}]` : h
    return `${this.tls ? 'https' : 'http'}://${shown}:${this.port}`
  }

  private boundLoopback() {
    return classifyHost(this.opts.host ?? this.opts.config.listen.host) === 'loopback'
  }

  /** Host header allow-list on a loopback listener (DNS rebinding); off behind TLS or a proxy. */
  private allowedHosts(): string[] | null {
    if (!this.boundLoopback() || this.opts.config.proxy.trustForwarded) return null
    const extra = this.opts.config.publicUrl ? [new URL(this.opts.config.publicUrl).host.toLowerCase()] : []
    return [...loopbackHosts(this.port), ...extra]
  }

  /** Browser origins allowed to open the websocket or call /mcp. Native clients send none. */
  private allowedOrigins(): string[] {
    const out = [new URL(this.publicUrl()).origin.toLowerCase()]
    if (this.boundLoopback()) for (const h of loopbackHosts(this.port)) out.push(`${this.tls ? 'https' : 'http'}://${h}`)
    return out
  }

  // ------------------------------------------------------------ lifecycle

  async start() {
    const cfg = this.opts.config
    const host = this.opts.host ?? cfg.listen.host
    const port = this.opts.port ?? cfg.listen.port
    this.listen = checkListen({
      host,
      tls: !!cfg.tls,
      allowPrivateHttp: this.opts.allowPrivateHttp ?? cfg.allowPrivateHttp,
      insecure: !!this.opts.insecure
    })
    if (!this.listen.ok) throw new Error(this.listen.error)
    if (cfg.tls) this.tls = loadTls(cfg.tls.cert, cfg.tls.key)
    this.devicesRev = this.opts.store.rev('devices_rev')
    this.secretsRev = this.opts.store.rev('secrets_rev')
    this.credBlob = this.opts.store.getSecret(`${CREDENTIALS_SECRET}:${this.session.env}`)

    this.server = Bun.serve<SockData>({
      hostname: host,
      port,
      tls: this.tls ? { cert: this.tls.cert, key: this.tls.key } : undefined,
      fetch: (req, server) => this.fetch(req, server),
      websocket: {
        maxPayloadLength: MAX_FRAME_BYTES,
        backpressureLimit: HARD_BUFFER,
        closeOnBackpressureLimit: true,
        idleTimeout: 120,
        sendPings: true,
        perMessageDeflate: false,
        open: (ws) => this.onOpen(ws),
        message: (ws, m) => this.onMessage(ws, m),
        drain: (ws) => ws.data.conn?.drain(),
        close: (ws, code) => this.onClose(ws, code)
      }
    })
    this.url = this.publicUrl()
    for (const w of this.listen.warnings) this.log(`WARNING: ${w}`)

    const hb = this.opts.heartbeatMs ?? 15_000
    this.timers.push(setInterval(() => this.heartbeat(hb), hb))
    this.timers.push(setInterval(() => this.syncFromStore(), this.opts.devicePollMs ?? 500))
    writeSecretFile(join(cfg.dataDir, RUNTIME_FILE), JSON.stringify({ pid: process.pid, url: this.url, port: this.port, startedAt: new Date().toISOString(), version: VERSION }))
    void this.session.start().catch(() => {})
  }

  async stop() {
    for (const t of this.timers) clearInterval(t)
    this.timers = []
    this.approvals.rejectAll()
    for (const c of this.conns.values()) c.kick(CLOSE.shutdown, 'Server shutting down')
    this.conns.clear()
    this.session.stop()
    this.server?.stop(true)
    this.server = null
    const rt = join(this.opts.config.dataDir, RUNTIME_FILE)
    if (existsSync(rt)) rmSync(rt, { force: true })
  }

  /** Close every client connection (clients reconnect unless the code is fatal). */
  dropConnections(code: number = CLOSE.shutdown, reason = 'Server closed the connection') {
    for (const c of this.conns.values()) c.kick(code, reason)
  }

  // ------------------------------------------------------------ HTTP

  private fetch(req: Request, server: Server<SockData>): Response | Promise<Response> | undefined {
    const url = new URL(req.url)
    const peer = server.requestIP(req)?.address ?? ''
    const cfg = this.opts.config
    const ip = clientIp(peer, req.headers.get('x-forwarded-for'), cfg.proxy.trustForwarded, cfg.proxy.trustedProxies)
    const headers = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }
    if (!checkHost(req.headers.get('host'), this.allowedHosts())) return new Response('Forbidden host', { status: 403, headers })
    switch (url.pathname) {
      case WS_PATH: {
        const origin = req.headers.get('origin')
        if (origin && !this.allowedOrigins().includes(origin.toLowerCase())) return new Response('Forbidden origin', { status: 403, headers })
        if (this.conns.size >= MAX_CONNECTIONS) return new Response('Too many connections', { status: 503, headers })
        if (server.upgrade(req, { data: { ip } })) return undefined
        return new Response('Expected a WebSocket upgrade', { status: 426, headers })
      }
      case '/healthz':
        return Response.json({ ok: true, version: VERSION }, { headers })
      case '/mcp':
        return this.agents.handle(req)
      case '/':
        return new Response('Tasty Desk server. Pair a client with `tdsrv pair` on the server.\n', { headers })
      default:
        return new Response('Not found', { status: 404, headers })
    }
  }

  // ------------------------------------------------------------ websocket

  private onOpen(ws: ServerWebSocket<SockData>) {
    const c = new Conn(ws, ws.data.ip)
    ws.data.conn = c
    this.conns.set(c.connId, c)
    c.authTimer = setTimeout(() => !c.device && c.kick(CLOSE.authFailed, 'Authentication timed out'), AUTH_TIMEOUT_MS)
    c.send({
      t: 'hello',
      protocol: PROTOCOL_VERSION,
      minProtocol: MIN_PROTOCOL_VERSION,
      server: { id: this.opts.config.serverId, name: this.opts.config.name, version: VERSION },
      nonce: c.nonce
    })
  }

  private onClose(ws: ServerWebSocket<SockData>, _code: number) {
    const c = ws.data.conn
    if (!c) return
    if (c.authTimer) clearTimeout(c.authTimer)
    this.conns.delete(c.connId)
    this.session.hub.dropSink(c)
    this.approvals.detach(c)
    this.jobs.cancelOwner(c)
  }

  private onMessage(ws: ServerWebSocket<SockData>, raw: string | Buffer) {
    const c = ws.data.conn
    if (!c) return
    if (typeof raw !== 'string') return c.kick(CLOSE.badRequest, 'Clients send text frames only')
    let msg: ClientMsg
    try {
      msg = JSON.parse(raw)
    } catch {
      return c.kick(CLOSE.badRequest, 'Malformed message')
    }
    c.lastRx = Date.now()
    if (!c.device) {
      if (msg.t !== 'auth' && msg.t !== 'pair') return c.kick(CLOSE.badRequest, 'Authenticate first')
      if (c.authing) return
      void this.onAuth(c, msg)
      return
    }
    switch (msg.t) {
      case 'req':
        void this.dispatch(c, msg)
        return
      case 'ping':
        c.send({ t: 'pong', ts: msg.ts })
        return
      case 'pong':
        return
      default:
        c.kick(CLOSE.badRequest, 'Unexpected message')
    }
  }

  private async onAuth(c: Conn, msg: AuthMsg | PairMsg) {
    c.authing = true
    if (!Number.isInteger(msg.protocol) || msg.protocol < MIN_PROTOCOL_VERSION || msg.protocol > PROTOCOL_VERSION)
      return c.kick(CLOSE.badRequest, `Unsupported protocol version ${msg.protocol}; this server speaks ${MIN_PROTOCOL_VERSION}-${PROTOCOL_VERSION}`)
    if (!this.authLimiter.take(c.ip)) {
      this.opts.store.audit({ actor: 'server', action: `device.${msg.t}`, outcome: 'denied', detail: `rate limited ${c.ip}` })
      return c.kick(CLOSE.rateLimited, 'Too many attempts. Wait a minute and try again.')
    }
    const ctx = { store: this.opts.store, serverId: this.opts.config.serverId, nonce: c.nonce, tlsFingerprint: this.tls?.fingerprint }
    let out: AuthOutcome
    try {
      out = msg.t === 'auth' ? await authenticate(ctx, msg) : await pair(ctx, msg)
    } catch (e) {
      this.log(`auth error: ${(e as Error).message}`)
      return c.kick(CLOSE.internal, 'Authentication failed')
    }
    if (c.ws.readyState !== 1) return
    if (!out.ok) {
      this.opts.store.audit({
        actor: 'server',
        deviceId: msg.t === 'auth' ? String(msg.deviceId).slice(0, 64) : undefined,
        action: `device.${msg.t}`,
        outcome: 'denied',
        detail: `${out.message} (${c.ip})`
      })
      return c.kick(out.code === 'revoked' ? CLOSE.revoked : out.code === 'bad_request' ? CLOSE.badRequest : CLOSE.authFailed, out.message)
    }
    if (c.authTimer) clearTimeout(c.authTimer)
    c.device = out.device
    c.tlsFingerprint = msg.tlsFingerprint
    this.opts.store.touchDevice(out.device.id, c.ip)
    if (out.paired) {
      this.opts.store.audit({ actor: 'device', deviceId: out.device.id, action: 'device.paired', args: out.device.name, outcome: 'ok', detail: `permissions ${out.device.permissions.join(',')} from ${c.ip}` })
      this.log(`Paired device ${out.device.id} "${out.device.name}" (${out.device.permissions.join(', ')})`)
      this.devicesRev = this.opts.store.rev('devices_rev')
    }
    c.send({
      t: 'ready',
      protocol: PROTOCOL_VERSION,
      device: publicDevice(out.device, true),
      paired: out.paired,
      status: this.session.status,
      heartbeatMs: this.opts.heartbeatMs ?? 15_000,
      features: ['tradeConfirm', 'watchlists', 'drawings']
    })
    this.approvals.attach(c)
  }

  private heartbeat(ms: number) {
    const now = Date.now()
    for (const c of this.conns.values()) {
      if (!c.device) continue
      if (now - c.lastRx > ms * 3) {
        c.kick(CLOSE.timeout, 'No heartbeat')
        continue
      }
      c.send({ t: 'ping', ts: now })
    }
  }

  /** Pick up changes the CLI made: revoked devices, new permissions, new credentials. */
  private syncFromStore() {
    const store = this.opts.store
    const dr = store.rev('devices_rev')
    if (dr !== this.devicesRev) {
      this.devicesRev = dr
      this.syncDevices()
    }
    const sr = store.rev('secrets_rev')
    if (sr !== this.secretsRev) {
      this.secretsRev = sr
      const blob = store.getSecret(`${CREDENTIALS_SECRET}:${this.session.env}`)
      if (blob !== this.credBlob) {
        this.credBlob = blob
        this.log('tastytrade credentials changed; reconnecting')
        void this.session.restart()
      }
    }
  }

  /** Revoked devices are dropped at once; permission changes apply to live connections. */
  syncDevices() {
    for (const c of this.conns.values()) {
      if (!c.device) continue
      const fresh = this.opts.store.device(c.device.id)
      if (!fresh || fresh.revokedAt) {
        this.log(`Dropping revoked device ${c.device.id}`)
        c.kick(CLOSE.revoked, 'This device was revoked on the server')
        continue
      }
      if (fresh.permissions.join() !== c.device.permissions.join() || fresh.name !== c.device.name || fresh.tradeKeyPublic !== c.device.tradeKeyPublic) {
        c.device = fresh
        c.push('device', publicDevice(fresh, true))
        this.approvals.detach(c)
        this.approvals.attach(c)
        c.push('agentStatus', this.agents.status(c.can('admin')))
      }
    }
  }

  private broadcast<E extends EventName>(name: E, data: EventMap[E]) {
    for (const c of this.conns.values()) if (c.device) c.push(name, data)
  }

  private pushAgentStatus() {
    for (const c of this.conns.values()) if (c.device) c.push('agentStatus', this.agents.status(c.can('admin')))
  }

  // ------------------------------------------------------------ RPC

  private async dispatch(c: Conn, msg: RequestMsg) {
    const id = typeof msg.id === 'number' ? msg.id : undefined
    const method = String(msg.method) as MethodName
    const reply = (ok: boolean, result?: unknown, error?: { code: string; message: string }) => {
      if (id === undefined) return
      c.send(ok ? { t: 'res', id, ok: true, result: result ?? null } : { t: 'res', id, ok: false, error })
    }
    const need = Object.hasOwn(METHOD_PERMISSION, method) ? METHOD_PERMISSION[method] : undefined
    const handler = need ? this.handlers[method] : undefined
    if (!need || !handler) return reply(false, undefined, { code: ERR.unknownMethod, message: `Unknown method ${method}` })
    const isOrder = ORDER_ACTIONS.includes(method)
    const params = obj(msg.params)
    // never write a confirmation signature to the audit log
    const { confirm: _confirm, ...auditParams } = params
    if (!c.can(need)) {
      const message = `This device does not have the "${need}" permission. On the server run: tdsrv devices grant ${c.deviceId} ${need}`
      if (isOrder) this.opts.store.audit({ actor: 'device', deviceId: c.deviceId, action: method, permission: need, args: summarize(auditParams), outcome: 'denied', detail: message })
      return reply(false, undefined, { code: ERR.forbidden, message })
    }
    if (isOrder && !this.orderLimiter.take(c.deviceId)) {
      const message = `Rate limit: at most ${this.opts.config.limits.orderActionsPerMinute} order actions per minute per device.`
      this.opts.store.audit({ actor: 'device', deviceId: c.deviceId, action: method, permission: need, args: summarize(auditParams), outcome: 'denied', detail: message })
      return reply(false, undefined, { code: ERR.rateLimited, message })
    }
    let confirmed = false
    if (CONFIRMED_ACTIONS.includes(method)) {
      // Re-read the device: a trade key registered on another connection applies at once.
      const fresh = this.opts.store.device(c.deviceId) ?? c.device!
      const problem = await checkConfirmation(
        { serverId: this.opts.config.serverId, connectionNonce: c.nonce, tlsFingerprint: c.tlsFingerprint, device: fresh, used: c.usedConfirms },
        method,
        params
      )
      if (problem) {
        this.opts.store.audit({ actor: 'device', deviceId: c.deviceId, action: method, permission: need, args: summarize(auditParams), outcome: 'denied', detail: problem })
        return reply(false, undefined, { code: ERR.confirmRequired, message: problem })
      }
      confirmed = !!fresh.tradeKeyPublic
    }
    try {
      const result = await handler(c, params)
      if (isOrder) {
        const r = result as { ok?: boolean; error?: string; orderId?: string; complexOrderId?: string; externalIdentifier?: string; verified?: boolean }
        this.opts.store.audit({
          actor: 'device',
          deviceId: c.deviceId,
          action: method,
          permission: need,
          args: summarize(auditParams),
          outcome: r?.ok ? 'ok' : 'error',
          detail: r?.ok
            ? [r.orderId && `order ${r.orderId}`, r.complexOrderId && `complex ${r.complexOrderId}`, r.externalIdentifier, r.verified && 'verified after uncertain submit', confirmed && 'confirmed with trade key']
                .filter(Boolean)
                .join(' ')
            : r?.error
        })
      }
      reply(true, result)
    } catch (e) {
      const code = e instanceof RpcError ? e.code : ERR.internal
      const message = (e as Error).message || 'Request failed'
      if (isOrder) {
        const denied = /read-only/i.test(message)
        this.opts.store.audit({ actor: 'device', deviceId: c.deviceId, action: method, permission: need, args: summarize(auditParams), outcome: denied ? 'denied' : 'error', detail: message })
      }
      reply(false, undefined, { code: /read-only/i.test(message) ? ERR.readOnly : code, message })
    }
  }

  private watchlists(): SyncedWatchlists {
    return this.opts.store.getKv<SyncedWatchlists>('watchlists') ?? { lists: [], rev: 0 }
  }

  private drawings(symbol: string): SyncedDrawings {
    return this.opts.store.getKv<SyncedDrawings>(`drawings:${symbol}`) ?? { symbol, drawings: [], rev: 0 }
  }

  private brokerage() {
    try {
      return this.session.need()
    } catch (e) {
      throw new RpcError(ERR.notConnected, (e as Error).message)
    }
  }

  private readonly handlers: Partial<Record<MethodName, Handler>> = {
    status: () => this.session.status,
    'device.me': (c) => publicDevice(c.device!, true),
    'symbols.resolve': (_c, p) => this.brokerage().resolve(str(p.input, 'input', 128)),
    'symbols.search': (_c, p) => this.brokerage().search(str(p.query, 'query', 64)),
    'chain.get': (_c, p) => {
      const u = obj(p.underlying)
      str(u.symbol, 'underlying.symbol', 64)
      str(u.instrumentType, 'underlying.instrumentType', 32)
      return this.brokerage().chain(u as unknown as Instrument)
    },
    'account.snapshot': () => this.session.snapshot(),
    'account.select': async (_c, p) => {
      await this.brokerage().selectAccount(str(p.accountNumber, 'accountNumber', 32))
      return null
    },
    'account.todayOrders': () => this.brokerage().todayOrders(),
    'watchlists.remote': () => this.brokerage().remoteWatchlists(),
    'quotes.sub': (c, p) => {
      const syms = strList(p.symbols, 'symbols')
      if (c.quoteSubCount + syms.length > MAX_QUOTE_SUBS_PER_CONN) throw new RpcError(ERR.badRequest, 'Too many quote subscriptions on this connection')
      c.quoteSubCount += syms.length
      this.session.hub.subscribeQuotes(c, syms)
      return null
    },
    'quotes.unsub': (c, p) => {
      const syms = strList(p.symbols, 'symbols')
      c.quoteSubCount = Math.max(0, c.quoteSubCount - syms.length)
      this.session.hub.unsubscribeQuotes(c, syms)
      return null
    },
    'candles.sub': (c, p) => {
      const period = str(p.period, 'period', 8)
      if (!/^\d*(?:[smhdw]|mo)$/.test(period)) throw new RpcError(ERR.badRequest, 'period must look like 5m, 1h, 1d or 1mo')
      const from = Number(p.fromTime)
      this.session.hub.subscribeCandles(c, str(p.symbol, 'symbol', 128), period, Number.isFinite(from) ? from : Date.now() - 86400_000, p.rth === true)
      return null
    },
    'candles.unsub': (c, p) => {
      this.session.hub.unsubscribeCandles(c, str(p.symbol, 'symbol', 128), str(p.period, 'period', 8), p.rth === true)
      return null
    },
    'ts.sub': (c, p) => {
      this.session.hub.subscribeTimeSales(c, str(p.symbol, 'symbol', 128))
      return null
    },
    'ts.unsub': (c, p) => {
      this.session.hub.unsubscribeTimeSales(c, str(p.symbol, 'symbol', 128))
      return null
    },
    'orders.dryRun': (_c, p) => this.brokerage().dryRun(parseOrder(p.order)),
    'orders.dryRunBracket': (_c, p) => this.brokerage().dryRunBracket(parseBracket(p.bracket)),
    'orders.submit': (_c, p) => {
      const o = parseOrder(p.order)
      this.session.guardTrading()
      return this.brokerage().submit(o)
    },
    'orders.submitBracket': (_c, p) => {
      const b = parseBracket(p.bracket)
      this.session.guardTrading()
      return this.brokerage().submitBracket(b)
    },
    'orders.replace': (_c, p) => {
      const id = str(p.orderId, 'orderId', 64)
      const o = parseOrder(p.order)
      this.session.guardTrading()
      return this.brokerage().replace(id, o)
    },
    'orders.cancel': (_c, p) => {
      const id = str(p.orderId, 'orderId', 64)
      this.session.guardTrading()
      return this.brokerage().cancel(id)
    },
    'orders.cancelComplex': (_c, p) => {
      const id = str(p.complexOrderId, 'complexOrderId', 64)
      this.session.guardTrading()
      return this.brokerage().cancelComplex(id)
    },
    'server.setReadOnly': (c, p) => {
      if (typeof p.readOnly !== 'boolean') throw new RpcError(ERR.badRequest, 'readOnly must be true or false')
      try {
        this.session.setReadOnly(p.readOnly, c.can('admin'))
      } catch (e) {
        throw new RpcError(ERR.forbidden, (e as Error).message)
      }
      this.opts.store.audit({ actor: 'device', deviceId: c.deviceId, action: 'server.setReadOnly', args: String(p.readOnly), outcome: 'ok' })
      return this.session.status
    },
    'devices.list': () => {
      const online = new Set([...this.conns.values()].map((c) => c.device?.id).filter(Boolean))
      return this.opts.store.devices().map((d) => publicDevice(d, online.has(d.id)))
    },
    'devices.grant': (c, p) => {
      const d = this.opts.store.resolveDevice(str(p.deviceId, 'deviceId', 64))
      const perms = Array.isArray(p.permissions) ? parsePermissionList(p.permissions as string[]) : []
      const out = this.opts.store.setPermissions(d.id, perms)
      this.opts.store.audit({ actor: 'device', deviceId: c.deviceId, action: 'devices.grant', args: `${d.id} ${perms.join(',')}`, outcome: 'ok' })
      this.devicesRev = this.opts.store.rev('devices_rev')
      this.syncDevices()
      return publicDevice(out)
    },
    'devices.revoke': (c, p) => {
      const d = this.opts.store.resolveDevice(str(p.deviceId, 'deviceId', 64))
      const out = this.opts.store.revokeDevice(d.id)
      this.opts.store.audit({ actor: 'device', deviceId: c.deviceId, action: 'devices.revoke', args: d.id, outcome: 'ok' })
      this.devicesRev = this.opts.store.rev('devices_rev')
      queueMicrotask(() => this.syncDevices())
      return publicDevice(out)
    },
    'agent.status': (c) => this.agents.status(c.can('admin')),
    'agent.update': (c, p) => {
      try {
        this.agents.update(obj(p.patch))
      } catch (e) {
        throw new RpcError(ERR.badRequest, (e as Error).message)
      }
      this.opts.store.audit({ actor: 'device', deviceId: c.deviceId, action: 'agent.update', args: summarize(p.patch), outcome: 'ok' })
      return this.agents.status(true)
    },
    'agent.regenerateToken': (c) => {
      this.agents.regenerateToken()
      this.opts.store.audit({ actor: 'device', deviceId: c.deviceId, action: 'agent.regenerateToken', outcome: 'ok' })
      return this.agents.status(true)
    },
    'agent.token': (c) => {
      const out = this.agents.revealToken()
      this.opts.store.audit({ actor: 'device', deviceId: c.deviceId, action: 'agent.token', outcome: 'ok', detail: 'token revealed to device' })
      return out
    },
    'approvals.respond': (c, p) => {
      if (typeof p.approved !== 'boolean') throw new RpcError(ERR.badRequest, 'approved must be true or false')
      try {
        this.approvals.respond(c, str(p.id, 'id', 64), p.approved)
      } catch (e) {
        throw new RpcError(ERR.forbidden, (e as Error).message)
      }
      return null
    },
    'device.setTradeKey': async (c, p) => {
      const device = this.opts.store.device(c.deviceId)!
      const out = await checkTradeKey(this.opts.config.serverId, device, p)
      if (!out.ok) {
        this.opts.store.audit({ actor: 'device', deviceId: c.deviceId, action: 'device.setTradeKey', outcome: 'denied', detail: out.message })
        throw new RpcError(ERR.forbidden, out.message)
      }
      const fresh = this.opts.store.setTradeKey(device.id, out.publicKey)
      this.opts.store.audit({ actor: 'device', deviceId: c.deviceId, action: 'device.setTradeKey', outcome: 'ok', detail: device.tradeKeyPublic ? 'replaced' : 'registered' })
      this.devicesRev = this.opts.store.rev('devices_rev')
      this.syncDevices()
      return publicDevice(fresh, true)
    },
    'devices.clearTradeKey': (c, p) => {
      const d = this.opts.store.resolveDevice(str(p.deviceId, 'deviceId', 64))
      const out = this.opts.store.setTradeKey(d.id, null)
      this.opts.store.audit({ actor: 'device', deviceId: c.deviceId, action: 'devices.clearTradeKey', args: d.id, outcome: 'ok' })
      this.devicesRev = this.opts.store.rev('devices_rev')
      this.syncDevices()
      return publicDevice(out)
    },
    'watchlists.get': () => this.watchlists(),
    'watchlists.set': (c, p) => {
      const cur = this.watchlists()
      if (p.baseRev !== cur.rev) throw new RpcError(ERR.conflict, `Watchlists changed on another device (rev ${cur.rev}); reload and retry`)
      const next: SyncedWatchlists = { lists: parseWatchlists(p.lists), rev: cur.rev + 1 }
      this.opts.store.setKv('watchlists', next)
      for (const o of this.conns.values()) if (o.device && o !== c) o.push('watchlists', next)
      return next
    },
    'drawings.get': (_c, p) => this.drawings(str(p.symbol, 'symbol', 128)),
    'drawings.set': (c, p) => {
      const symbol = str(p.symbol, 'symbol', 128)
      if (!Array.isArray(p.drawings) || p.drawings.length > SYNC_LIMITS.drawingsPerSymbol) throw new RpcError(ERR.badRequest, 'drawings must be a list')
      if (JSON.stringify(p.drawings).length > SYNC_LIMITS.drawingsBytes) throw new RpcError(ERR.badRequest, 'Too many drawings for one symbol')
      const next: SyncedDrawings = { symbol, drawings: p.drawings, rev: this.drawings(symbol).rev + 1, deviceId: c.deviceId }
      this.opts.store.setKv(`drawings:${symbol}`, next)
      for (const o of this.conns.values()) if (o.device && o !== c) o.push('drawings', next)
      return next
    },
    'jobs.kinds': () => this.jobs.kinds(),
    'jobs.start': (c, p) => {
      try {
        return { jobId: this.jobs.start(str(p.kind, 'kind', 32), obj(p.params), c, (u) => c.push('job', u)) }
      } catch (e) {
        throw new RpcError(ERR.badRequest, (e as Error).message)
      }
    },
    'jobs.cancel': (c, p) => {
      try {
        this.jobs.cancel(str(p.jobId, 'jobId', 64), c)
      } catch (e) {
        throw new RpcError(ERR.badRequest, (e as Error).message)
      }
      return null
    }
  }
}

export { ENV_LABEL }
