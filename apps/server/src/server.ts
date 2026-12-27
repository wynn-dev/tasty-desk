import type { Server, ServerWebSocket } from 'bun'
import { rmSync, statSync } from 'node:fs'
import { networkInterfaces } from 'node:os'
import { join } from 'node:path'
import { blankSecrets, type MarketSink } from '@tasty-desk/core'
import type {
  BracketRequest,
  CandleUpdate,
  ChainExpiration,
  DevicePermission,
  Instrument,
  InstrumentType,
  MarketMetrics,
  OrderIntent,
  OrderRequest,
  PriceAlerts,
  Quote,
  QuoteBatch,
  ServerAlarm,
  SyncedWatchlists,
  TimeSaleUpdate,
  VolSurface,
  Watchlist
} from '@tasty-desk/core/types'
import { enrichChain, mid, nearestStrikeIndex } from '@tasty-desk/core/options'
import {
  CLOSE,
  CONFIRMED_ACTIONS,
  ERR,
  SYNC_LIMITS,
  MAX_FRAME_BYTES,
  MAX_SUBSCRIPTION_BATCH,
  METHOD_PERMISSION,
  MIN_PROTOCOL_VERSION,
  PROTOCOL_FEATURES,
  PROTOCOL_VERSION,
  RpcError,
  USER_STATE_KEY_RE,
  USER_STATE_MAX_KEYS,
  USER_STATE_MAX_VALUE_BYTES,
  USER_STATE_PART_BYTES,
  WS_PATH,
  agentContent,
  approvalContent,
  canonicalJson,
  encodeQuoteFrame,
  grantContent,
  intentContent,
  randomBase64Url,
  readOnlyContent,
  type AuthMsg,
  type ClientMsg,
  type ConfirmedContent,
  type EventMap,
  type EventName,
  type MethodName,
  type PairMsg,
  type RequestMsg,
  type ServerMsg
} from '@tasty-desk/protocol'
import { METRICS_SYMBOL_RE, MetricsService, type MetricsSubscriber } from './analytics/metrics'
import { SurfaceService, type SurfaceOptions, type SurfaceSubscriber } from './analytics/surface'
import { AlertService } from './alerts'
import { ApprovalBroker, type ApprovalTarget } from './approvals'
import { authenticate, checkConfirmation, checkTradeKey, gainsPower, hasPermission, isPhone, lacks, mayTrade, pair, parsePermissionList, powerToSend, publicDevice, type AuthOutcome, type Confirmed } from './auth'
import { ENV_LABEL, writeSecretFile, type ServerConfig } from './config'
import type { DeviceRecord, Store } from './db'
import { INTENT_OUTCOMES, type IntentOutcome, type OptionChain } from '@tasty-desk/core/types'
import { JobRunner } from './jobs/runner'
import { checkListen, classifyHost, clientIp, type ListenDecision } from './listen'
import { lockDataDir } from './lock'
import { AgentService } from './mcp/agents'
import { checkHost, loopbackHosts } from './mcp/security'
import { agentTokenSeenBy } from './mcp/token'
import { bracketSchema, orderPowers, orderSchema, replaceChangesSchema } from './mcp/tools'
import { IntentStore, type IntentRow } from './orders/intents'
import { OrderEngine, OrderError, plainId, type CancelParams, type EnginePrincipal } from './orders/engine'
import { RUNTIME_FILE } from './paths'
import { KeyedRateLimiter } from './ratelimit'
import { isDiskFull } from './reserve'
import type { SecretBox } from './secrets'
import { CREDENTIALS_SECRET, ServerSession } from './session'
import { loadTls, type TlsInfo } from './tls'
import { Updater, type UpdaterOptions } from './update/updater'
import { VERSION } from './version'

const AUTH_TIMEOUT_MS = 15_000
/** The disk is almost full below this. */
const DISK_LOW = 500 * 1024 * 1024
/** above this many buffered bytes a connection counts as congested (quotes coalesce) */
const SOFT_BUFFER = 256 * 1024
/** hard cap: Bun closes the socket (client reconnects and resubscribes) */
const HARD_BUFFER = 8 * 1024 * 1024
const MAX_CONNECTIONS = 256
/** Mac apps up to 0.2.2 take frames of at most 4 MB; this leaves room for the rest of the answer */
const OLD_MAC_MAX_STATE = 4 * 1024 * 1024 - 1024
/**
 * Connections that have not signed in yet: for each address, and in all. Counted apart from signed-in ones.
 * For an address it is far more than one person's devices that connect in the same moment (after a restart,
 * or all behind one router or proxy address): none of those may be closed before it had time to sign in.
 */
const MAX_UNSIGNED_PER_ADDRESS = 64
const MAX_UNSIGNED = 256
const MAX_REFUSED_ROWS_PER_MINUTE = 120
const MAX_QUOTE_SUBS_PER_CONN = 20_000
const MAX_SUB_BATCH = MAX_SUBSCRIPTION_BATCH
/** removed order methods: answered with a pointer to what took their place */
const LEGACY_ORDER_METHODS = new Set(['orders.dryRun', 'orders.dryRunBracket', 'orders.submitBracket', 'orders.replace', 'orders.cancelComplex', 'orders.cancel'])
/**
 * Events where only the latest value matters: held and coalesced under
 * backpressure, keyed by what they describe (one slot per account, per
 * intent), never by event name alone.
 */
const COALESCE = new Set<EventName>(['status', 'account', 'agentStatus', 'device', 'intent', 'metrics', 'surface', 'alerts', 'serverUpdate'])

function holdKey(name: EventName, data: unknown): string {
  const d = data as { accountNumber?: string; id?: string; symbol?: string }
  if (name === 'account') return `account:${d?.accountNumber ?? ''}`
  if (name === 'intent') return `intent:${d?.id ?? ''}`
  if (name === 'metrics' || name === 'surface') return `${name}:${d?.symbol ?? ''}`
  return name
}

/** Spot from a merged quote: mid, else last. */
const spotOf = (q: Readonly<Quote> | undefined) => (q ? (mid(q.bid, q.ask) ?? (q.last && q.last > 0 ? q.last : undefined)) : undefined)

export interface DeskServerOptions {
  config: ServerConfig
  store: Store
  box: SecretBox
  /** TASTY_FORCE_READONLY=1 or --read-only */
  forceReadOnly: boolean
  /** --insecure: allow plain HTTP on any address (loud warning) */
  insecure?: boolean
  /** --allow-private-http (or config) */
  allowPrivateHttp?: boolean
  host?: string
  port?: number
  log?: (line: string) => void
  heartbeatMs?: number
  devicePollMs?: number
  /** volatility-surface sampler tuning (tests) */
  surface?: SurfaceOptions
  /** how this server updates itself; without it, it says that it can't and never looks */
  update?: Omit<UpdaterOptions, 'version' | 'quiet' | 'install' | 'databaseBytes' | 'changed' | 'log'> & {
    version?: string
    /** the server has stopped: put the new version in place and end this process */
    replace(v: { from: string; to: string }): void
  }
}

interface SockData {
  ip: string
  conn?: Conn
}

export class Conn implements MarketSink, ApprovalTarget, MetricsSubscriber, SurfaceSubscriber {
  private static seq = 0
  readonly connId = ++Conn.seq
  readonly nonce = randomBase64Url(32)
  /** who this is, as last announced to the client; what it MAY do comes from permissions() */
  device: DeviceRecord | null = null
  /** TLS fingerprint the client reported at auth (bound into trade confirmations) */
  tlsFingerprint?: string
  /** trade confirmation nonces already used on this connection */
  readonly usedConfirms = new Set<string>()
  authing = false
  lastRx = Date.now()
  /** quote symbols this connection subscribed (set-based: duplicates do not count twice) */
  quoteSubs = new Set<string>()
  private held = new Map<string, { name: EventName; data: unknown }>()
  /** while events are held: re-check congestion (Bun only calls drain after real backpressure) */
  private heldTimer: ReturnType<typeof setInterval> | null = null
  authTimer: ReturnType<typeof setTimeout> | null = null
  /** did it hold `read` when the store last answered? Only for alarms, see hears() */
  private lastRead: boolean | undefined

  constructor(
    readonly ws: ServerWebSocket<SockData>,
    readonly ip: string,
    private lookup: (deviceId: string) => DeviceRecord | undefined
  ) {}

  get deviceId() {
    return this.device?.id ?? ''
  }

  /** Always the stored record, never a copy: a change by any process counts from the next check. */
  permissions(): readonly DevicePermission[] {
    const d = this.device && this.lookup(this.device.id)
    const held = d && !d.revokedAt ? d.permissions : []
    this.lastRead = hasPermission(held, 'read')
    return held
  }

  can(p: Parameters<typeof hasPermission>[1]) {
    return hasPermission(this.permissions(), p)
  }

  /**
   * May this connection get this event? If the store cannot be read, no:
   * except alarms, which must go out just then, to whoever held `read` when it
   * last answered. For events only, never to allow an action.
   */
  hears(name: EventName) {
    try {
      return this.can('read')
    } catch {
      return name === 'alarm' && (this.lastRead ?? hasPermission(this.device?.permissions ?? [], 'read'))
    }
  }

  send(msg: ServerMsg) {
    // Status and error text can be tastytrade's own words: no token it repeats reaches a device.
    this.ws.send(blankSecrets(JSON.stringify(msg)))
  }

  push<E extends EventName>(name: E, data: EventMap[E]) {
    if (COALESCE.has(name) && (this.held.size || this.congested())) {
      const key = holdKey(name, data)
      // Re-insert so the order of delivery follows the latest update.
      this.held.delete(key)
      this.held.set(key, { name, data })
      // Congested is a soft threshold far below Bun's backpressure limit, so
      // its drain callback may never come: poll until the buffer has room.
      if (!this.heldTimer)
        this.heldTimer = setInterval(() => {
          if (!this.congested()) this.drain()
        }, 50)
      return
    }
    this.send({ t: 'evt', name, data } as ServerMsg)
  }

  /** Socket drained: send what was held back. */
  drain() {
    if (this.heldTimer) clearInterval(this.heldTimer)
    this.heldTimer = null
    if (!this.held.size) return
    const held = this.held
    this.held = new Map()
    for (const { name, data } of held.values()) this.send({ t: 'evt', name, data } as ServerMsg)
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
  pushMetrics(m: MarketMetrics) {
    this.push('metrics', m)
  }
  pushSurface(s: VolSurface) {
    this.push('surface', s)
  }

  /** The socket closed: nothing more to send. */
  dispose() {
    if (this.heldTimer) clearInterval(this.heldTimer)
    this.heldTimer = null
    this.held.clear()
  }

  kick(code: number, reason: string) {
    if (this.heldTimer) clearInterval(this.heldTimer)
    this.heldTimer = null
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
/** The one order or complex order a cancel names, on which account, and its request id. */
const cancelTarget = (p: Record<string, unknown>): CancelParams => ({
  accountNumber: str(p.accountNumber, 'accountNumber', 32),
  orderId: p.orderId === undefined ? undefined : plainId(str(p.orderId, 'orderId', 64)),
  complexOrderId: p.complexOrderId === undefined ? undefined : plainId(str(p.complexOrderId, 'complexOrderId', 64)),
  clientRequestId: str(p.clientRequestId, 'clientRequestId', 128)
})
const strList = (v: unknown, name: string, max = 5000): string[] => {
  if (!Array.isArray(v) || v.length > max || !v.every((x) => typeof x === 'string' && x.length > 0 && x.length <= 128))
    throw new RpcError(ERR.badRequest, `${name} must be a list of symbols`)
  return v as string[]
}
const metricSymbols = (v: unknown): string[] => {
  const list = strList(v, 'symbols', 100).map((s) => s.trim().toUpperCase())
  const bad = list.find((s) => !METRICS_SYMBOL_RE.test(s))
  if (bad) throw new RpcError(ERR.badRequest, `Not a symbol: ${bad}`)
  return list
}
const stateKey = (v: unknown): string => {
  if (typeof v !== 'string' || !USER_STATE_KEY_RE.test(v)) throw new RpcError(ERR.badRequest, 'key must be 1-128 characters of letters, digits and ._:/-')
  return v
}
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {})

function parseOrder(v: unknown): OrderRequest {
  const r = orderSchema.safeParse(v)
  if (!r.success) throw new RpcError(ERR.badRequest, `Invalid order: ${r.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ')}`)
  return r.data as OrderRequest
}

function parseChanges(v: unknown) {
  const r = replaceChangesSchema.safeParse(v)
  if (!r.success) throw new RpcError(ERR.badRequest, `Invalid changes: ${r.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ')}`)
  return r.data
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

/** `confirmed`: the trade-key signature on this call, if it needed one */
type Handler = (c: Conn, p: Record<string, unknown>, confirmed?: Confirmed) => unknown | Promise<unknown>

function simReconcile(v: string) {
  const [fastMs, slowMs] = v.split(',').map(Number)
  return Number.isFinite(fastMs) && Number.isFinite(slowMs) ? { fastMs, slowMs, fastForMs: 0 } : undefined
}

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
  readonly engine: OrderEngine
  readonly metrics: MetricsService
  readonly surfaces: SurfaceService
  readonly alerts: AlertService
  readonly updates: Updater
  tls: TlsInfo | null = null
  listen!: ListenDecision
  url = ''
  private server: Server<SockData> | null = null
  private conns = new Map<number, Conn>()
  private authLimiter: KeyedRateLimiter
  /** audit rows of refused sign-ins: "rate limited" ones for each address, and all of them together */
  private limitedRows: KeyedRateLimiter
  private refusedRows: KeyedRateLimiter
  private orderLimiter: KeyedRateLimiter
  private cancelLimiter: KeyedRateLimiter
  private timers: ReturnType<typeof setInterval>[] = []
  /** when each device (and the log) was told that the disk is almost full */
  private toldDisk = new Map<string, number>()
  private devicesRev = 0
  private secretsRev = 0
  private credBlob: string | undefined
  private log: (line: string) => void

  constructor(private opts: DeskServerOptions) {
    const cfg = opts.config
    const log = opts.log ?? ((l) => console.log(l))
    this.log = (l) => log(blankSecrets(l))
    this.session = new ServerSession({ config: cfg, store: opts.store, box: opts.box, forceReadOnly: opts.forceReadOnly, log: (l) => this.log(l) })
    this.approvals = new ApprovalBroker(
      () => [...this.conns.values()].filter((c) => c.device),
      (req, outcome, deviceId) => {
        const write = () => opts.store.audit({ actor: 'device', deviceId, action: 'agent.approval', args: req.title, outcome: outcome === 'approved' ? 'ok' : 'rejected', detail: outcome })
        if (req.operation === 'cancel') opts.store.reserve.forCancel(write)
        else write()
      }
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
    this.limitedRows = new KeyedRateLimiter(() => 1)
    this.refusedRows = new KeyedRateLimiter(() => MAX_REFUSED_ROWS_PER_MINUTE)
    this.orderLimiter = new KeyedRateLimiter(() => cfg.limits.orderActionsPerMinute)
    // Cancels get their own capacity: a flood of placements never blocks getting out.
    this.cancelLimiter = new KeyedRateLimiter(() => cfg.limits.cancelsPerMinute ?? 120)
    this.engine = new OrderEngine({
      intents: new IntentStore(opts.store.db, opts.store.reserve),
      env: this.session.env,
      broker: () => {
        const b = this.session.brokerage
        return b ? { port: b, gen: this.session.brokerageGen } : null
      },
      quotes: { executable: (s, side, age) => this.session.hub.executable(s, side, age), snapshotQuotes: (s, ms) => this.session.hub.snapshotQuotes(s, ms) },
      guardTrading: () => this.session.guardTrading(),
      publish: (v) => this.broadcast('intent', v),
      mayTrade: (id) => mayTrade(opts.store.device(id)),
      alarm: (a) => this.raiseAlarm(a),
      audit: (row) => opts.store.audit(row),
      intentTtlMs: cfg.orders?.intentTtlSeconds ? cfg.orders.intentTtlSeconds * 1000 : undefined,
      quoteMaxAgeMs: cfg.orders?.quoteMaxAgeMs,
      // Test-only, simulator only: "fastMs,slowMs" reconciliation timing.
      reconcile: this.session.env === 'mock' && process.env.TDSRV_SIM_RECONCILE ? simReconcile(process.env.TDSRV_SIM_RECONCILE) : undefined,
      log: (l) => this.log(l)
    })
    this.agents.attachEngine(this.engine)
    this.metrics = new MetricsService((symbols) => this.brokerage().api.marketMetrics(symbols), { log: (l) => this.log(l) })
    this.surfaces = new SurfaceService({
      hub: this.session.hub,
      resolve: (s) => this.brokerage().resolve(s),
      chain: (u) => this.brokerage().chain(u),
      metrics: (s) => this.metrics.getOne(s),
      log: (l) => this.log(l)
    }, opts.surface)
    const alertsKey = `alerts:${this.session.env}`
    this.alerts = new AlertService({
      feed: this.session.hub,
      load: () => opts.store.getKv<PriceAlerts>(alertsKey),
      save: (l) => opts.store.setKv(alertsKey, l),
      changed: (l) => this.broadcast('alerts', l),
      log: (l) => this.log(l)
    })
    const { update } = opts
    this.updates = new Updater({
      version: VERSION,
      ...(update ?? { cannot: { why: 'This server does not run as a service.' }, automatic: false, api: '', key: '' }),
      quiet: {
        sending: () => this.engine.sending(),
        lost: () => this.engine.lost(),
        open: () => {
          if (this.approvals.size) return 'An agent waits for the owner to approve an order.'
          if (this.engine.intents.unsent(this.session.env).length) return 'An order review is open.'
          return this.jobs.size ? 'A calculation is running.' : null
        }
      },
      install: (v) => this.installUpdate(v),
      databaseBytes: () => statSync(opts.store.db.filename).size,
      changed: (u) => this.broadcast('serverUpdate', u),
      log: (l) => this.log(l)
    })
    this.session.on({
      status: (s) => {
        this.broadcast('status', s)
        // `tdsrv status` reads the runtime file: keep the effective mode current (M7).
        if (this.server && (s.readOnly !== this.runtimeMode?.readOnly || s.readOnlyLocked !== this.runtimeMode?.readOnlyLocked || s.env !== this.runtimeMode?.env)) this.writeRuntime()
      },
      account: (s) => this.broadcast('account', s),
      orders: (acct, orders) => this.engine.onOrders(acct, orders),
      // Every order in an answer already came in by `orders`; this adds only how a conflict was settled.
      order: (acct, o) => o.settled && this.engine.onOrder(acct, o),
      orderBook: (acct) => this.engine.orderBook(acct),
      resynced: (acct) => this.engine.onResynced(acct)
    })
  }

  /** Keep the space for cancels, and say well before the disk is full that it soon will be: to every device, once a day until there is room. */
  private checkDisk() {
    const { reserve } = this.opts.store
    reserve.fill()
    const free = reserve.free()
    if (free > 1.2 * DISK_LOW) this.toldDisk.clear()
    if (free >= DISK_LOW) return
    const now = Date.now()
    const due = (who: string) => now - (this.toldDisk.get(who) ?? 0) >= 86_400_000
    const alarm: ServerAlarm = {
      level: 'warning',
      message: `The server's disk is almost full: ${Math.floor(free / 1024 / 1024)} MB left. Free some space on it: once it is full, new orders and changes are refused and only cancels still work.`,
      time: now
    }
    const to = [...this.conns.values()].filter((c) => c.hears('alarm') && due(c.deviceId))
    for (const c of to) c.push('alarm', alarm)
    if (due('log')) this.log(`ALARM (${alarm.level}) ${alarm.message}`)
    for (const who of ['log', ...to.map((c) => c.deviceId)]) if (due(who)) this.toldDisk.set(who, now)
  }

  /** Operator alarm: pushed to every device, logged, audited (best effort). */
  raiseAlarm(a: Omit<ServerAlarm, 'time'>) {
    const alarm: ServerAlarm = { ...a, time: Date.now() }
    this.log(`ALARM (${a.level}) ${a.message}`)
    this.broadcast('alarm', alarm)
    try {
      this.opts.store.audit({ actor: 'server', action: 'alarm', args: a.intentId, outcome: 'error', detail: a.message })
    } catch {
      /* the alarm itself already went out */
    }
  }

  /**
   * The device as an order-engine principal, with fresh permissions at
   * dispatch time. `confirmedBy` is the trade key that signed this call: a
   * device that needs one never sends without it, whichever method got here.
   */
  private devicePrincipal(c: Conn, confirmedBy?: string): EnginePrincipal {
    const deviceId = c.deviceId
    const store = this.opts.store
    return {
      ref: { kind: 'device', id: deviceId, name: c.device?.name },
      take: (kind) => (kind === 'cancel' ? this.cancelLimiter : this.orderLimiter).take(deviceId),
      owns: (row: IntentRow) => row.principal.kind === 'device' && row.principal.id === deviceId,
      authorize: (row: IntentRow) => {
        const d = store.device(deviceId)
        if (!d || d.revokedAt) throw new OrderError('forbidden', 'This device was revoked; nothing was sent')
        const need = lacks(d.permissions, powerToSend(row.operation))
        if (need)
          throw new OrderError('forbidden', `This device does not have the "${need}" permission. On the server run: tdsrv devices grant ${deviceId} ${need}`)
        if (d.needsTradeKey && (!confirmedBy || d.tradeKeyPublic !== confirmedBy))
          throw new OrderError('forbidden', 'This device confirms trades with Face ID or Touch ID, and its current trade key did not sign this order; nothing was sent')
      }
    }
  }

  /** What a confirmed call is about, from the server's own records (see checkConfirmation). */
  private confirmedContent(c: Conn, method: MethodName, p: Record<string, unknown>): ConfirmedContent {
    if (method === 'orders.submit') return intentContent(this.engine.get(this.devicePrincipal(c), str(p.intentId, 'intentId', 64)))
    if (method === 'approvals.respond') {
      const pending = this.approvals.pendingRequest(str(p.id, 'id', 64))
      if (!pending) throw new RpcError(ERR.forbidden, 'This approval is no longer pending')
      return approvalContent(pending)
    }
    const given = this.handover(method, p)
    if (!given) throw new RpcError(ERR.conflict, 'This changed while it was being confirmed. Nothing was changed; try again.')
    return given
  }

  /** Whether a device that signs its trades must sign this call (one of CONFIRMED_ACTIONS). */
  private needsSignature(method: MethodName, p: Record<string, unknown>): boolean {
    if (method === 'orders.submit') return true
    return method === 'approvals.respond' ? p.approved === true : !!this.handover(method, p)
  }

  /**
   * A change that hands trading power to an agent or another device, as it has
   * to be signed: what it changes, from the server's own records. Undefined
   * for a change that gives none (taking power away needs no signature).
   */
  private handover(method: MethodName, p: Record<string, unknown>): ConfirmedContent | undefined {
    const env = this.session.env
    if (method === 'agent.update') {
      try {
        return this.agents.widens(obj(p.patch)) ? agentContent(env, this.agents.status()) : undefined
      } catch (e) {
        throw new RpcError(ERR.badRequest, (e as Error).message)
      }
    }
    if (method === 'agent.token') {
      return orderPowers(this.agents.settings).length ? agentContent(env, this.agents.status()) : undefined
    }
    if (method === 'devices.grant') {
      const d = this.opts.store.resolveDevice(str(p.deviceId, 'deviceId', 64))
      const next = Array.isArray(p.permissions) ? parsePermissionList(p.permissions as string[]) : []
      return gainsPower(d.permissions, next) ? grantContent(env, d) : undefined
    }
    if (method === 'server.setReadOnly') return p.readOnly === false && this.session.readOnly ? readOnlyContent(env) : undefined
    return undefined
  }

  /** The signature rule for a handover once more, right before it is made: nothing it was decided on may have changed. */
  private checkHandover(c: Conn, method: MethodName, p: Record<string, unknown>, confirmed?: Confirmed) {
    const d = this.opts.store.device(c.deviceId)
    if (!d?.needsTradeKey) return
    const given = this.handover(method, p)
    if (given && (!confirmed || d.tradeKeyPublic !== confirmed.key || canonicalJson(given) !== confirmed.about))
      throw new RpcError(ERR.conflict, 'This changed while it was being confirmed. Nothing was changed; try again.')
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

  /**
   * `trial`: a new version shows first that it works. It listens and has its
   * database open, but answers nobody except its own health check, talks to
   * nobody and changes nothing outside the database until `open`: it may still
   * be undone, database included.
   */
  async start(o: { trial?: boolean } = {}) {
    // First of all: a start that finds another server here must change nothing.
    this.unlock = lockDataDir(this.opts.store.dataDir)
    try {
      this.bind()
      if (!o.trial) this.open()
    } catch (e) {
      await this.stop()
      throw e
    }
  }

  private unlock: (() => void) | null = null
  private opened = false

  private bind() {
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
    this.opts.store.onCacheProblem = (kind, line) => this.logSometimes(kind, line)
    // Now, so a damaged chart cache is replaced (and said) at start and not at the first chart.
    try {
      this.opts.store.candles(this.session.env)
    } catch (e) {
      this.log(`Could not open the chart cache; charts work without it: ${(e as Error).message}`)
    }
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
        // No protocol-level ping frames: the application heartbeat (ping/pong
        // messages, see heartbeat()) already detects dead peers, and under load
        // WebSocket clients (Bun's among them) dropped the connection on ping
        // control frames with 1002 "unsupported control frame", losing events
        // (the flaky "one account event per account" test).
        sendPings: false,
        perMessageDeflate: false,
        open: (ws) => this.onOpen(ws),
        message: (ws, m) => this.onMessage(ws, m),
        drain: (ws) => ws.data.conn?.drain(),
        close: (ws, code) => this.onClose(ws, code)
      }
    })
    this.url = this.publicUrl()
    for (const w of this.listen.warnings) this.log(`WARNING: ${w}`)
  }

  /**
   * Begin to work: everything that acts, and everybody who connects. `works`
   * is called when all that can fail here is done, and before anything goes
   * out or anybody is let in: until it returns, a trial can still be undone.
   */
  open(works?: () => void) {
    this.checkDisk()
    this.timers.push(setInterval(() => this.checkDisk(), 30_000))
    const hb = this.opts.heartbeatMs ?? 15_000
    this.timers.push(setInterval(() => this.heartbeat(hb), hb))
    this.timers.push(setInterval(() => this.syncFromStore(), this.opts.devicePollMs ?? 500))
    // Before anything of an earlier run is taken up again, or can be sent.
    if (this.session.env === 'mock') this.engine.intents.forgetSimulator()
    this.engine.start()
    this.timers.push(
      setInterval(() => {
        try {
          this.engine.intents.prune()
          this.opts.store.pruneAudit()
        } catch (e) {
          this.log(`prune failed: ${(e as Error).message}`)
        }
      }, 3600_000)
    )
    this.alerts.start()
    works?.()
    this.opened = true
    this.startedAt = new Date().toISOString()
    this.writeRuntime()
    void this.session.start().catch(() => {})
    this.updates.start()
  }

  /** Answers why not now, or stops everything and has the new version put in place. */
  private async installUpdate(v: { from: string; to: string }): Promise<string | null> {
    // From this check to the first `await` nothing else runs, and after it nothing can be sent any more.
    let busy: string | null
    try {
      busy = this.engine.sending()
      // Closing comes last: it can't be taken back.
      if (!busy) {
        this.opts.store.audit({ actor: 'server', action: 'server.update', args: `${v.from} to ${v.to}`, outcome: 'ok' })
        busy = this.engine.close('The server is being updated; nothing was sent. Review the order again once it is back.')
      }
    } catch (e) {
      busy = `The server can't write to its database: ${(e as Error).message}.`
    }
    if (busy) return busy
    // The apps hear why the connection ends, and which reviews ended with it.
    await Bun.sleep(100)
    // Whatever stopping does: nothing works here any more, so it goes on to the restart.
    await Promise.race([this.stop({ keepLock: true }), Bun.sleep(5000)]).catch((e) => this.log(`Update: ${(e as Error).message}`))
    this.opts.update!.replace(v)
    return null
  }

  /** The address to reach this listener at from this computer. */
  get listenUrl(): string {
    const listener = new URL(this.server!.url)
    if (listener.hostname === '0.0.0.0') listener.hostname = '127.0.0.1'
    if (listener.hostname === '[::]') listener.hostname = '[::1]'
    return listener.href
  }

  private startedAt = ''
  private runtimeMode: { env: string; readOnly: boolean; readOnlyLocked: boolean } | null = null

  /** The runtime file the CLI reads: where we listen and the EFFECTIVE mode, rewritten when it changes. */
  private writeRuntime() {
    const mode = { env: this.session.env, readOnly: this.session.readOnly, readOnlyLocked: this.session.readOnlyLocked }
    this.runtimeMode = mode
    try {
      writeSecretFile(
        join(this.opts.config.dataDir, RUNTIME_FILE),
        JSON.stringify({ pid: process.pid, locks: true, url: this.url, listenUrl: this.listenUrl, port: this.port, startedAt: this.startedAt, version: VERSION, ...mode, updatedAt: new Date().toISOString() })
      )
    } catch (e) {
      this.log(`could not write the runtime file: ${(e as Error).message}`)
    }
  }

  /** `keepLock`: this process ends right after, and until then no other server may start on this data. */
  async stop(o: { keepLock?: boolean } = {}) {
    for (const t of this.timers) clearInterval(t)
    this.timers = []
    this.updates.stop()
    this.approvals.rejectAll()
    this.engine.stop()
    this.metrics.stop()
    this.surfaces.stop()
    this.alerts.stop()
    for (const c of this.conns.values()) c.kick(CLOSE.shutdown, 'Server shutting down')
    this.conns.clear()
    this.session.stop()
    this.server?.stop(true)
    this.server = null
    // Without the lock, the runtime file is another server's.
    if (!this.unlock) return
    rmSync(join(this.opts.config.dataDir, RUNTIME_FILE), { force: true })
    if (o.keepLock) return
    this.unlock()
    this.unlock = null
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
    if (!this.opened && url.pathname !== '/healthz') return new Response('The server is starting', { status: 503, headers })
    switch (url.pathname) {
      case WS_PATH: {
        const origin = req.headers.get('origin')
        if (origin && !this.allowedOrigins().includes(origin.toLowerCase())) return new Response('Forbidden origin', { status: 403, headers })
        let signedIn = 0
        for (const c of this.conns.values()) if (c.device) signedIn++
        if (signedIn >= MAX_CONNECTIONS) return new Response('Too many connections', { status: 503, headers })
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
    const c = new Conn(ws, ws.data.ip, (id) => this.opts.store.device(id))
    ws.data.conn = c
    this.conns.set(c.connId, c)
    this.limitUnsigned(c.ip)
    c.authTimer = setTimeout(() => !c.device && c.kick(CLOSE.timeout, 'Authentication timed out'), AUTH_TIMEOUT_MS)
    c.send({
      t: 'hello',
      protocol: PROTOCOL_VERSION,
      minProtocol: MIN_PROTOCOL_VERSION,
      server: { id: this.opts.config.serverId, name: this.opts.config.name, version: VERSION },
      nonce: c.nonce
    })
  }

  /**
   * Connections that have not signed in are counted apart from signed-in
   * devices and limited for each address and in all. Over a limit the newest
   * stays, and the one that has waited longest without starting to sign in is
   * closed: holding connections open keeps nobody out, a paired device at the
   * same address included.
   */
  private limitUnsigned(ip: string) {
    const waiting = [...this.conns.values()].filter((c) => !c.device) // oldest first
    const here = waiting.filter((c) => c.ip === ip)
    const over = here.length > MAX_UNSIGNED_PER_ADDRESS ? here : waiting.length > MAX_UNSIGNED ? waiting : undefined
    const oldest = over?.find((c) => !c.authing)
    if (!oldest) return
    oldest.kick(CLOSE.timeout, 'Too many connections waiting to sign in')
  }

  private onClose(ws: ServerWebSocket<SockData>, _code: number) {
    const c = ws.data.conn
    if (!c) return
    if (c.authTimer) clearTimeout(c.authTimer)
    c.dispose()
    this.conns.delete(c.connId)
    this.session.hub.dropSink(c)
    this.approvals.detach(c)
    this.jobs.cancelOwner(c)
    this.metrics.drop(c)
    this.surfaces.drop(c)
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
    // Valid JSON that is no message (null, a number, a list): nothing below may read a field of it.
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return c.kick(CLOSE.badRequest, 'Malformed message')
    c.lastRx = Date.now()
    if (!c.device) {
      if (msg.t !== 'auth' && msg.t !== 'pair') return c.kick(CLOSE.badRequest, 'Authenticate first')
      if (c.authing) return
      void this.onAuth(c, msg).catch((e) => this.failed(c, 'sign-in', e))
      return
    }
    switch (msg.t) {
      case 'req':
        void this.dispatch(c, msg).catch((e) => this.failed(c, 'request', e))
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

  /**
   * An error nobody expected while handling one connection's message ends that
   * connection, never the server: every other device stays connected. An order
   * call cut off this way is what a dropped connection is to its app: the
   * outcome is asked for again by intent id, and the engine's own record of
   * the send decides it.
   */
  private failed(c: Conn, what: string, e: unknown) {
    this.logSometimes(`failed ${what}`, `${what} failed unexpectedly (${c.ip}): ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`)
    c.kick(CLOSE.internal, 'Internal error')
  }

  private lastLogged = new Map<string, number>()

  /** For a line a peer or a full disk could repeat without end: once a minute for each kind. */
  private logSometimes(kind: string, line: string) {
    const now = Date.now()
    if (now - (this.lastLogged.get(kind) ?? -Infinity) < 60_000) return
    this.lastLogged.set(kind, now)
    this.log(line)
  }

  /** A write that only keeps a record (last seen, a refused sign-in): when it fails, the sign-in and the server go on. */
  private record(what: string, write: () => void) {
    try {
      write()
    } catch (e) {
      this.logSometimes(`record ${what}`, `Could not record ${what}: ${(e as Error).message}`)
    }
  }

  private tooManyAttempts(c: Conn, what: 'auth' | 'pair') {
    // One row a minute for each address says it; the attempts after it add nothing.
    if (this.limitedRows.take(c.ip)) this.auditRefused({ actor: 'server', action: `device.${what}`, outcome: 'denied', detail: `rate limited ${c.ip}` })
    c.kick(CLOSE.rateLimited, 'Too many attempts. Wait a minute and try again.')
  }

  /** The audit row of a refused sign-in. However many addresses try, a bounded number of rows a minute: a flood must not fill the disk. */
  private auditRefused(row: Parameters<Store['audit']>[0]) {
    if (this.refusedRows.take('')) this.record('a refused sign-in', () => this.opts.store.audit(row))
  }

  private async onAuth(c: Conn, msg: AuthMsg | PairMsg) {
    c.authing = true
    const protocol: unknown = msg.protocol
    if (typeof protocol !== 'number' || !Number.isInteger(protocol) || protocol < MIN_PROTOCOL_VERSION || protocol > PROTOCOL_VERSION)
      return c.kick(CLOSE.badRequest, `Unsupported protocol version${typeof protocol === 'number' ? ` ${protocol}` : ''}; this server speaks ${MIN_PROTOCOL_VERSION}-${PROTOCOL_VERSION}`)
    // Every pairing attempt counts against its address. A sign-in counts only when it is refused (below):
    // a paired device with a good key is never kept out by what someone else at its address tried.
    if (msg.t === 'pair' && !this.authLimiter.take(c.ip)) return this.tooManyAttempts(c, msg.t)
    const ctx = { store: this.opts.store, serverId: this.opts.config.serverId, nonce: c.nonce, tlsFingerprint: this.tls?.fingerprint }
    let out: AuthOutcome
    try {
      out = msg.t === 'auth' ? await authenticate(ctx, msg) : await pair(ctx, msg)
      if (out.ok) {
        // The signature check awaited: the device may have been changed or revoked since it was read.
        const now = this.opts.store.device(out.device.id)
        out = now && !now.revokedAt ? { ...out, device: now } : { ok: false, code: 'revoked', message: 'This device was revoked on the server. Pair it again.' }
      }
      // Now, or at its first sign-in if it paired before the server kept this: a phone never trades without a trade key.
      if (out.ok && isPhone(msg) && !out.device.needsTradeKey) out = { ...out, device: this.opts.store.requireTradeKey(out.device.id) }
    } catch (e) {
      this.logSometimes('auth error', `auth error: ${(e as Error).message}`)
      if (isDiskFull(e)) return c.kick(CLOSE.internal, `The server's disk is full. Free some space, then try again${msg.t === 'pair' ? ' with a new pairing code' : ''}.`)
      return c.kick(CLOSE.internal, 'Authentication failed')
    }
    if (c.ws.readyState !== 1) return
    if (!out.ok) {
      if (msg.t === 'auth' && !this.authLimiter.take(c.ip)) return this.tooManyAttempts(c, msg.t)
      this.auditRefused({
        actor: 'server',
        deviceId: msg.t === 'auth' && typeof msg.deviceId === 'string' ? msg.deviceId.slice(0, 64) : undefined,
        action: `device.${msg.t}`,
        outcome: 'denied',
        detail: `${out.message} (${c.ip})`
      })
      return c.kick(out.code === 'revoked' ? CLOSE.revoked : out.code === 'bad_request' ? CLOSE.badRequest : CLOSE.authFailed, out.message)
    }
    if (c.authTimer) clearTimeout(c.authTimer)
    c.device = out.device
    c.tlsFingerprint = msg.tlsFingerprint
    const { device } = out
    this.record('when a device was last seen', () => this.opts.store.touchDevice(device.id, c.ip))
    if (out.paired) {
      this.record('a pairing', () =>
        this.opts.store.audit({ actor: 'device', deviceId: device.id, action: 'device.paired', args: device.name, outcome: 'ok', detail: `permissions ${device.permissions.join(',')} from ${c.ip}` })
      )
      this.log(`Paired device ${out.device.id} "${out.device.name}" (${out.device.permissions.join(', ')})`)
    }
    c.send({
      t: 'ready',
      protocol: PROTOCOL_VERSION,
      device: publicDevice(out.device, true),
      paired: out.paired,
      status: this.session.status,
      heartbeatMs: this.opts.heartbeatMs ?? 15_000,
      features: [...PROTOCOL_FEATURES]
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
    if (store.rev('devices_rev') !== this.devicesRev) this.syncDevices()
    const sr = store.rev('secrets_rev')
    if (sr !== this.secretsRev) {
      this.secretsRev = sr
      this.pushAgentStatus() // the CLI may have made a new agent token
      const blob = store.getSecret(`${CREDENTIALS_SECRET}:${this.session.env}`)
      if (blob !== this.credBlob) {
        this.credBlob = blob
        this.log('tastytrade credentials changed; reconnecting')
        void this.session.restart()
      }
    }
  }

  /**
   * Revoked devices are dropped at once; live connections hear about permission
   * changes. The only place that advances devicesRev: marking a revision as seen
   * anywhere else would skip changes another process made up to it.
   */
  syncDevices() {
    const rev = this.opts.store.rev('devices_rev')
    for (const c of this.conns.values()) {
      if (!c.device) continue
      const fresh = this.opts.store.device(c.device.id)
      if (!fresh || fresh.revokedAt) {
        this.log(`Dropping revoked device ${c.device.id}`)
        c.kick(CLOSE.revoked, 'This device was revoked on the server')
        continue
      }
      if (hasPermission(fresh.permissions, 'read') !== hasPermission(c.device.permissions, 'read')) {
        // Ends (or, on reconnect, replays) its market data subscriptions and jobs too.
        c.kick(CLOSE.shutdown, 'The read permission of this device changed')
        continue
      }
      if (fresh.permissions.join() !== c.device.permissions.join() || fresh.name !== c.device.name || fresh.tradeKeyPublic !== c.device.tradeKeyPublic) {
        c.device = fresh
        c.push('device', publicDevice(fresh, true))
        this.approvals.update(c)
        // It may be able to lift the block of these now, or no longer.
        if (c.hears('intent')) for (const v of this.engine.list({ unresolved: true })) if (v.stillCounts) c.push('intent', v)
      }
    }
    this.devicesRev = rev
    // canAdmin may have changed, or a revoked device may know the agent token.
    this.pushAgentStatus()
  }

  private broadcast<E extends EventName>(name: E, data: EventMap[E], except?: Conn) {
    for (const c of this.conns.values()) if (c !== except && c.hears(name)) c.push(name, data)
  }

  private pushAgentStatus() {
    for (const c of this.conns.values()) if (c.can('read')) c.push('agentStatus', this.agents.status(c.can('admin')))
  }

  // ------------------------------------------------------------ RPC

  private async dispatch(c: Conn, msg: RequestMsg) {
    const id = typeof msg.id === 'number' ? msg.id : undefined
    const reply = (ok: boolean, result?: unknown, error?: { code: string; message: string }) => {
      if (id === undefined) return
      c.send(ok ? { t: 'res', id, ok: true, result: result ?? null } : { t: 'res', id, ok: false, error })
    }
    if (typeof msg.method !== 'string') return reply(false, undefined, { code: ERR.badRequest, message: 'A request names its method as a string' })
    const method = msg.method as MethodName
    let need = Object.hasOwn(METHOD_PERMISSION, method) ? METHOD_PERMISSION[method] : undefined
    const handler = need ? this.handlers[method] : undefined
    if (!need || !handler) {
      const legacy = LEGACY_ORDER_METHODS.has(method)
      return reply(false, undefined, {
        code: legacy ? ERR.badRequest : ERR.unknownMethod,
        message:
          String(method) === 'orders.cancel'
            ? 'orders.cancel was removed: review the cancel with orders.prepareCancel, then send it with orders.submit. Nothing was sent; update this app.'
            : legacy
              ? `${method} was removed in protocol v2: preview into an intent and submit it with its account (see PROTOCOL.md)`
              : `Unknown method ${method}`
      })
    }
    const params = obj(msg.params)
    const isOrder = method === 'orders.submit' || method === 'orders.prepareCancel' || method === 'orders.cancelAgain' || method === 'orders.preview'
    // never write a confirmation signature to the audit log
    const { confirm: _confirm, ...auditParams } = params
    let allowed: boolean
    try {
      // Sending a reviewed cancel takes what reviewing it took; the engine checks owner and permission again.
      if (method === 'orders.submit' && typeof params.intentId === 'string' && this.engine.row(params.intentId)?.operation === 'cancel') need = 'modify'
      allowed = c.can(need)
    } catch (e) {
      return reply(false, undefined, { code: ERR.internal, message: `Could not read this device's permissions, so nothing was done: ${(e as Error).message}` })
    }
    if (!allowed) {
      const message = `This device does not have the "${need}" permission. On the server run: tdsrv devices grant ${c.deviceId} ${need}`
      if (isOrder) this.safeAudit({ actor: 'device', deviceId: c.deviceId, action: method, permission: need, args: summarize(auditParams), outcome: 'denied', detail: message })
      return reply(false, undefined, { code: ERR.forbidden, message })
    }
    try {
      let confirmed: Confirmed | undefined
      if (CONFIRMED_ACTIONS.includes(method)) {
        const check = await checkConfirmation(
          {
            serverId: this.opts.config.serverId,
            connectionNonce: c.nonce,
            tlsFingerprint: c.tlsFingerprint,
            used: c.usedConfirms,
            // Read from the store each time: a key registered on another connection applies at once.
            device: () => this.opts.store.device(c.deviceId)
          },
          method,
          params,
          () => this.needsSignature(method, params),
          () => this.confirmedContent(c, method, params)
        )
        if (!check.ok) {
          this.safeAudit({ actor: 'device', deviceId: c.deviceId, action: method, permission: need, args: summarize(auditParams), outcome: 'denied', detail: check.message })
          return reply(false, undefined, { code: ERR.confirmRequired, message: check.message })
        }
        confirmed = check.confirmed
        if (confirmed) this.safeAudit({ actor: 'device', deviceId: c.deviceId, action: 'trade.confirmed', permission: need, args: summarize(auditParams), outcome: 'ok', detail: `${method} signed with the trade key` })
      }
      reply(true, await handler(c, params, confirmed))
    } catch (e) {
      const code = e instanceof RpcError || e instanceof OrderError ? e.code : ERR.internal
      const message = (e as Error).message || 'Request failed'
      if (isOrder && !(e instanceof OrderError))
        this.safeAudit({ actor: 'device', deviceId: c.deviceId, action: method, permission: need, args: summarize(auditParams), outcome: 'error', detail: message })
      if (isOrder && e instanceof OrderError && (e.code === 'forbidden' || e.code === 'rate_limited'))
        this.safeAudit({ actor: 'device', deviceId: c.deviceId, action: method, permission: need, args: summarize(auditParams), outcome: 'denied', detail: message })
      reply(false, undefined, { code: code === 'read_only' ? ERR.readOnly : code, message })
    }
  }

  /**
   * Make a change only an admin may make. The caller is checked again under the
   * write lock, so it can never undo (or outrun) a change that took its admin away.
   */
  private asAdmin<T>(c: Conn, change: () => T): T {
    return this.opts.store.exclusive(() => {
      if (!c.can('admin')) throw new RpcError(ERR.forbidden, 'This device no longer has the "admin" permission; nothing was changed')
      return change()
    })
  }

  private safeAudit(row: Parameters<Store['audit']>[0]) {
    try {
      this.opts.store.audit(row)
    } catch (e) {
      this.raiseAlarm({ level: 'warning', message: `Could not write the audit log: ${(e as Error).message}` })
    }
  }

  /** This device's default account (view state): its choice if still valid, else the first. */
  private defaultAccount(c: Conn): string | undefined {
    const b = this.session.brokerage
    if (!b?.isReady) return undefined
    const pref = this.opts.store.getKv<string>(`deviceAccount:${c.deviceId}:${this.session.env}`)
    return pref && b.account(pref) ? pref : b.accounts[0]?.accountNumber
  }

  private watchlists(): SyncedWatchlists {
    return this.opts.store.getKv<SyncedWatchlists>('watchlists') ?? { lists: [], rev: 0 }
  }

  /**
   * The chain plus analytics (protocol 2.1 `chain.enriched`): expiration
   * kind, time to settlement, tastytrade's per-expiration IV, expected moves
   * at the current spot, straddle-implied moves where live quotes exist,
   * earnings / ex-dividend markers, and the underlying's market metrics.
   * Metrics and the spot are fetched alongside the chain and are optional:
   * a failure there never fails the chain.
   */
  private async enrichedChain(u: Instrument): Promise<OptionChain> {
    const b = this.brokerage()
    const hub = this.session.hub
    const metricsSym = u.instrumentType === 'Future' || u.symbol.startsWith('/') ? undefined : u.symbol
    const spotSym = u.streamerSymbol || u.symbol
    const [chain, metrics, snap] = await Promise.all([
      b.chain(u),
      metricsSym ? this.metrics.getOne(metricsSym).catch(() => undefined) : undefined,
      spotOf(hub.peek(spotSym)) === undefined ? hub.snapshotQuotes([spotSym], 1500).catch(() => undefined) : undefined
    ])
    // Later futures options are priced off a future of their own.
    const own = [...new Set(chain.expirations.flatMap((e) => e.underlyingStreamer ?? []))].filter((s) => s !== spotSym && spotOf(hub.peek(s)) === undefined)
    const ownSnap = own.length ? await hub.snapshotQuotes(own, 1500).catch(() => undefined) : undefined
    const spots = new Map<string, number | undefined>()
    const spotFor = (e: ChainExpiration) => {
      const s = e.underlyingStreamer ?? spotSym
      if (!spots.has(s)) spots.set(s, spotOf(hub.peek(s)) ?? spotOf(snap?.get(s)) ?? spotOf(ownSnap?.get(s)))
      return spots.get(s)
    }
    return enrichChain(chain, {
      metrics,
      spot: spotFor,
      straddle: (e) => {
        const spot = spotFor(e)
        if (spot === undefined) return undefined
        const k = e.strikes[nearestStrikeIndex(e.strikes, spot)]
        if (!k) return undefined
        const c = hub.peek(k.callStreamer)
        const p = hub.peek(k.putStreamer)
        const cm = mid(c?.bid, c?.ask)
        const pm = mid(p?.bid, p?.ask)
        return cm !== undefined && pm !== undefined ? cm + pm : undefined
      }
    })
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
    'device.me': (c) => publicDevice(this.opts.store.device(c.deviceId) ?? c.device!, true),
    'symbols.resolve': (_c, p) => this.brokerage().resolve(str(p.input, 'input', 128)),
    'symbols.search': (_c, p) => this.brokerage().search(str(p.query, 'query', 64)),
    'chain.get': (_c, p) => {
      const u = obj(p.underlying)
      str(u.symbol, 'underlying.symbol', 64)
      str(u.instrumentType, 'underlying.instrumentType', 32)
      return this.enrichedChain(u as unknown as Instrument)
    },
    'market.metrics': (_c, p) => this.metrics.get(metricSymbols(p.symbols)),
    'market.metrics.sub': async (c, p) => {
      try {
        return await this.metrics.subscribe(c, metricSymbols(p.symbols))
      } catch (e) {
        if (e instanceof RpcError) throw e
        throw new RpcError(ERR.badRequest, (e as Error).message)
      }
    },
    'market.metrics.unsub': (c, p) => {
      this.metrics.unsubscribe(c, strList(p.symbols, 'symbols', 500))
      return null
    },
    'analytics.surface.subscribe': (c, p) => {
      const symbol = str(p.symbol, 'symbol', 32)
      if (!this.session.brokerage) throw new RpcError(ERR.notConnected, 'Not connected to tastytrade')
      try {
        return this.surfaces.subscribe(c, symbol)
      } catch (e) {
        throw new RpcError(ERR.rateLimited, (e as Error).message)
      }
    },
    'analytics.surface.unsubscribe': (c, p) => {
      this.surfaces.unsubscribe(c, str(p.symbol, 'symbol', 32))
      return null
    },
    'account.snapshot': (c, p) => {
      const acct = p.accountNumber === undefined ? this.defaultAccount(c) : str(p.accountNumber, 'accountNumber', 32)
      const b = this.session.brokerage
      if (acct && b?.isReady && !b.account(acct)) throw new RpcError(ERR.forbidden, `Account ${acct} is not on this tastytrade login`)
      // Exercise a different account's stream update arriving before the device default.
      if (this.session.env === 'mock' && process.env.TDSRV_SIM_EARLY_ACCOUNT && p.accountNumber === undefined) {
        const other = this.session.snapshots().find((s) => s.accountNumber !== acct)
        if (other) c.push('account', other)
      }
      return this.session.snapshot(acct)
    },
    'account.snapshots': () => this.session.snapshots(),
    'account.select': (c, p) => {
      const acct = str(p.accountNumber, 'accountNumber', 32)
      const b = this.brokerage()
      if (!b.account(acct)) throw new RpcError(ERR.forbidden, `Account ${acct} is not on this tastytrade login`)
      // View state only: which account this device shows by default. Orders always name their account.
      this.opts.store.setKv(`deviceAccount:${c.deviceId}:${this.session.env}`, acct)
      return null
    },
    'account.todayOrders': (_c, p) => {
      const acct = str(p.accountNumber, 'accountNumber', 32)
      const b = this.brokerage()
      if (!b.account(acct)) throw new RpcError(ERR.forbidden, `Account ${acct} is not on this tastytrade login`)
      return b.todayOrders(acct)
    },
    'watchlists.remote': () => this.brokerage().remoteWatchlists(),
    'quotes.sub': (c, p) => {
      // Set-based: a symbol counts once however often it is (re)sent.
      const fresh = [...new Set(strList(p.symbols, 'symbols', MAX_SUB_BATCH))].filter((s) => !c.quoteSubs.has(s))
      if (c.quoteSubs.size + fresh.length > MAX_QUOTE_SUBS_PER_CONN) throw new RpcError(ERR.badRequest, `Too many quote subscriptions on this connection (max ${MAX_QUOTE_SUBS_PER_CONN})`)
      for (const s of fresh) c.quoteSubs.add(s)
      if (fresh.length) this.session.hub.subscribeQuotes(c, fresh)
      return null
    },
    'quotes.unsub': (c, p) => {
      const gone = [...new Set(strList(p.symbols, 'symbols', MAX_SUB_BATCH))].filter((s) => c.quoteSubs.delete(s))
      if (gone.length) this.session.hub.unsubscribeQuotes(c, gone)
      return null
    },
    'candles.sub': (c, p) => {
      const period = str(p.period, 'period', 8)
      if (!/^\d*(?:[smhdw]|mo)$/.test(period)) throw new RpcError(ERR.badRequest, 'period must look like 5m, 1h, 1d or 1mo')
      const from = typeof p.fromTime === 'number' ? p.fromTime : NaN
      const fromTime = Number.isFinite(from) ? from : Date.now() - 86400_000
      if (p.extend === true) this.session.hub.extendCandles(c, str(p.symbol, 'symbol', 128), period, fromTime, p.rth === true)
      else this.session.hub.subscribeCandles(c, str(p.symbol, 'symbol', 128), period, fromTime, p.rth === true)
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
    'orders.preview': async (c, p) => {
      const accountNumber = str(p.accountNumber, 'accountNumber', 32)
      const op = p.operation
      if (op !== undefined && op !== 'place' && op !== 'bracket' && op !== 'replace') throw new RpcError(ERR.badRequest, 'operation must be place, bracket or replace')
      const clientRequestId = p.clientRequestId === undefined ? undefined : str(p.clientRequestId, 'clientRequestId', 128)
      const quick = p.submit === true
      // Review + send in one action: never in production.
      if (quick && this.opts.store.device(c.deviceId)?.needsTradeKey)
        throw new RpcError(ERR.confirmRequired, 'This device confirms every order with its trade key, so review and send are two steps. Preview, then submit.')
      if (quick && this.session.env === 'production') throw new RpcError(ERR.badRequest, 'Quick send (preview and submit in one action) is not allowed in production. Review, then submit.')
      const principal = this.devicePrincipal(c)
      const params =
        op === 'replace' || (op === undefined && p.orderId !== undefined)
          ? { accountNumber, operation: 'replace' as const, orderId: plainId(str(p.orderId, 'orderId', 64)), changes: parseChanges(p.changes), clientRequestId }
          : op === 'bracket' || (op === undefined && p.bracket !== undefined)
            ? { accountNumber, operation: 'bracket' as const, bracket: parseBracket(p.bracket), clientRequestId }
            : { accountNumber, operation: 'place' as const, order: parseOrder(p.order), clientRequestId }
      if (p.closes !== undefined && typeof p.closes !== 'boolean') throw new RpcError(ERR.badRequest, 'closes must be true or false')
      if (p.alone !== undefined && typeof p.alone !== 'boolean') throw new RpcError(ERR.badRequest, 'alone must be true or false')
      const intent: OrderIntent = await this.engine.preview(principal, { ...params, closes: p.closes, alone: p.alone })
      if (!quick || intent.review !== 'reviewed') return intent
      return this.engine.submit(principal, { intentId: intent.id, accountNumber, expect: { operation: params.operation } })
    },
    'orders.submit': (c, p, confirmed) => {
      if (p.order !== undefined || p.bracket !== undefined || p.intentId === undefined)
        throw new RpcError(ERR.badRequest, 'orders.submit takes { intentId, accountNumber } from orders.preview (protocol v2); raw orders are not accepted')
      return this.engine.submit(this.devicePrincipal(c, confirmed?.key), {
        intentId: str(p.intentId, 'intentId', 64),
        accountNumber: str(p.accountNumber, 'accountNumber', 32),
        request: p.request === undefined ? undefined : obj(p.request)
      })
    },
    'orders.prepareCancel': (c, p) => this.engine.prepareCancel(this.devicePrincipal(c), cancelTarget(p)),
    'orders.cancelAgain': (c, p) =>
      this.engine.prepareCancelAgain(this.devicePrincipal(c), {
        accountNumber: str(p.accountNumber, 'accountNumber', 32),
        intentId: str(p.intentId, 'intentId', 64),
        orderId: p.orderId === undefined ? undefined : str(p.orderId, 'orderId', 64),
        clientRequestId: str(p.clientRequestId, 'clientRequestId', 128)
      }),
    'intents.get': (c, p) =>
      p.clientRequestId === undefined
        ? this.engine.get(null, str(p.intentId, 'intentId', 64))
        : this.engine.byRequest(this.devicePrincipal(c), str(p.accountNumber, 'accountNumber', 32), str(p.clientRequestId, 'clientRequestId', 128)),
    'intents.list': (c, p) =>
      this.engine.list({
        account: p.accountNumber === undefined ? undefined : str(p.accountNumber, 'accountNumber', 32),
        limit: Number.isInteger(p.limit) ? (p.limit as number) : undefined,
        since: Number.isFinite(p.since) ? (p.since as number) : undefined,
        unresolved: p.unresolved === true,
        device: c.deviceId
      }),
    'intents.recheck': (_c, p) => this.engine.recheck(str(p.intentId, 'intentId', 64)),
    'intents.acknowledge': (c, p) => {
      if (p.seen !== undefined && !Number.isFinite(p.seen)) throw new RpcError(ERR.badRequest, 'seen must be a number')
      if (p.outcome !== undefined && !INTENT_OUTCOMES.includes(p.outcome as IntentOutcome)) throw new RpcError(ERR.badRequest, `outcome must be one of ${INTENT_OUTCOMES.join(', ')}`)
      if (p.hideOnly !== undefined && typeof p.hideOnly !== 'boolean') throw new RpcError(ERR.badRequest, 'hideOnly must be true or false')
      const v = this.engine.acknowledge(str(p.intentId, 'intentId', 64), c.deviceId, p.seen as number | undefined, p.outcome as IntentOutcome | undefined, p.hideOnly)
      this.safeAudit({ actor: 'device', deviceId: c.deviceId, action: 'intents.acknowledge', args: v.id, outcome: 'ok', detail: `outcome ${v.outcome}` })
      return v
    },
    'server.setReadOnly': (c, p, confirmed) => {
      if (typeof p.readOnly !== 'boolean') throw new RpcError(ERR.badRequest, 'readOnly must be true or false')
      try {
        this.session.setReadOnly(p.readOnly, () => {
          this.checkHandover(c, 'server.setReadOnly', p, confirmed)
          return c.can('admin')
        })
      } catch (e) {
        throw e instanceof RpcError ? e : new RpcError(ERR.forbidden, (e as Error).message)
      }
      this.opts.store.audit({ actor: 'device', deviceId: c.deviceId, action: 'server.setReadOnly', args: String(p.readOnly), outcome: 'ok' })
      return this.session.status
    },
    'server.updateStatus': () => this.updates.view,
    'server.checkUpdate': () => this.updates.check(),
    'server.update': (c) => {
      const { canUpdate, cannot, fix } = this.updates.view
      if (!canUpdate) throw new RpcError(ERR.badRequest, `${cannot}${fix ? ` To update: ${fix}` : ''}`)
      this.opts.store.audit({ actor: 'device', deviceId: c.deviceId, action: 'server.update', permission: 'trade', outcome: 'ok', detail: 'asked for the newest release' })
      return this.updates.request()
    },
    'devices.list': () => {
      const online = new Set([...this.conns.values()].map((c) => c.device?.id).filter(Boolean))
      return this.opts.store.devices().map((d) => publicDevice(d, online.has(d.id)))
    },
    'devices.grant': (c, p, confirmed) => {
      const d = this.opts.store.resolveDevice(str(p.deviceId, 'deviceId', 64))
      const perms = Array.isArray(p.permissions) ? parsePermissionList(p.permissions as string[]) : []
      const out = this.asAdmin(c, () => {
        this.checkHandover(c, 'devices.grant', p, confirmed)
        return this.opts.store.setPermissions(d.id, perms)
      })
      this.opts.store.audit({ actor: 'device', deviceId: c.deviceId, action: 'devices.grant', args: `${d.id} ${perms.join(',')}`, outcome: 'ok' })
      this.syncDevices()
      return publicDevice(out)
    },
    'devices.revoke': (c, p) => {
      const d = this.opts.store.resolveDevice(str(p.deviceId, 'deviceId', 64))
      const out = this.asAdmin(c, () => this.opts.store.revokeDevice(d.id))
      this.opts.store.audit({ actor: 'device', deviceId: c.deviceId, action: 'devices.revoke', args: d.id, outcome: 'ok' })
      queueMicrotask(() => this.syncDevices())
      return publicDevice(out)
    },
    'agent.status': (c) => this.agents.status(c.can('admin')),
    'agent.update': (c, p, confirmed) => {
      if (this.agents.loosensNewer(obj(p.patch), p.settingsVersion))
        throw new RpcError(ERR.badRequest, 'Agent settings changed in the meantime, so nothing was changed. Check them and try again.')
      try {
        this.agents.update(obj(p.patch), (write) =>
          this.asAdmin(c, () => {
            this.checkHandover(c, 'agent.update', p, confirmed)
            return write()
          })
        )
      } catch (e) {
        throw e instanceof RpcError ? e : new RpcError(ERR.badRequest, (e as Error).message)
      }
      this.opts.store.audit({ actor: 'device', deviceId: c.deviceId, action: 'agent.update', args: summarize(p.patch), outcome: 'ok' })
      return this.agents.status(true)
    },
    'agent.regenerateToken': (c) => {
      this.agents.regenerateToken((write) => this.asAdmin(c, write))
      this.opts.store.audit({ actor: 'device', deviceId: c.deviceId, action: 'agent.regenerateToken', outcome: 'ok' })
      return this.agents.status(true)
    },
    'agent.token': (c, p, confirmed) =>
      // Not handed out unless it is on record who has it.
      this.asAdmin(c, () => {
        this.checkHandover(c, 'agent.token', p, confirmed)
        const out = this.agents.revealToken()
        agentTokenSeenBy(this.opts.store, c.deviceId)
        this.opts.store.audit({ actor: 'device', deviceId: c.deviceId, action: 'agent.token', outcome: 'ok', detail: 'token revealed to device' })
        return out
      }),
    'approvals.respond': (c, p, confirmed) => {
      if (typeof p.approved !== 'boolean') throw new RpcError(ERR.badRequest, 'approved must be true or false')
      try {
        this.approvals.respond(c, str(p.id, 'id', 64), p.approved, confirmed?.key)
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
      // The check awaited: consent given for one key must not replace another.
      const fresh = this.opts.store.exclusive(() => {
        const now = this.opts.store.device(device.id)
        if (!now || now.revokedAt || now.tradeKeyPublic !== device.tradeKeyPublic)
          throw new RpcError(ERR.conflict, 'The trade key of this device just changed. Try again.')
        return this.opts.store.setTradeKey(device.id, out.publicKey)
      })
      this.opts.store.audit({ actor: 'device', deviceId: c.deviceId, action: 'device.setTradeKey', outcome: 'ok', detail: device.tradeKeyPublic ? 'replaced' : 'registered' })
      this.syncDevices()
      return publicDevice(fresh, true)
    },
    'devices.clearTradeKey': (c, p) => {
      const d = this.opts.store.resolveDevice(str(p.deviceId, 'deviceId', 64))
      const out = this.asAdmin(c, () => {
        // Otherwise an admin phone could drop its own key and register one without Face ID.
        if (d.id === c.deviceId && this.opts.store.device(d.id)?.tradeKeyPublic)
          throw new RpcError(ERR.forbidden, `A device cannot clear its own trade key. Use another admin device, or on the server run: tdsrv devices trade-key-reset ${d.id}`)
        return this.opts.store.setTradeKey(d.id, null)
      })
      this.opts.store.audit({ actor: 'device', deviceId: c.deviceId, action: 'devices.clearTradeKey', args: d.id, outcome: 'ok' })
      this.syncDevices()
      return publicDevice(out)
    },
    'watchlists.get': () => this.watchlists(),
    'watchlists.set': (c, p) => {
      const cur = this.watchlists()
      if (p.baseRev !== cur.rev) throw new RpcError(ERR.conflict, `Watchlists changed on another device (rev ${cur.rev}); reload and retry`)
      const next: SyncedWatchlists = { lists: parseWatchlists(p.lists), rev: cur.rev + 1 }
      this.opts.store.setKv('watchlists', next)
      this.broadcast('watchlists', next, c)
      return next
    },
    'alerts.list': () => this.alerts.list(),
    'alerts.add': (_c, p) => {
      if (!INSTRUMENT_TYPES.includes(p.instrumentType as InstrumentType)) throw new RpcError(ERR.badRequest, 'instrumentType is not one we know')
      return this.alerts.add({ symbol: str(p.symbol, 'symbol', 64), streamerSymbol: str(p.streamerSymbol, 'streamerSymbol', 128), instrumentType: p.instrumentType as InstrumentType, price: p.price as number })
    },
    'alerts.move': (_c, p) => this.alerts.move(str(p.id, 'id', 64), p.price as number),
    'alerts.remove': (_c, p) => {
      this.alerts.remove(strList(p.ids, 'ids', 1000))
      return null
    },
    'jobs.kinds': () => this.jobs.kinds(),
    'jobs.start': (c, p) => {
      try {
        return { jobId: this.jobs.start(str(p.kind, 'kind', 32), obj(p.params), c, (u) => c.push('job', u)) }
      } catch (e) {
        throw new RpcError(ERR.badRequest, (e as Error).message)
      }
    },
    'state.get': (_c, p) => {
      const store = this.opts.store
      let entries
      if (p.keys !== undefined) {
        if (!Array.isArray(p.keys) || p.keys.length > 500) throw new RpcError(ERR.badRequest, 'keys must be a list of at most 500 keys')
        entries = store.getState({ keys: p.keys.map(stateKey) })
      } else if (p.prefix !== undefined && p.prefix !== '') {
        if (typeof p.prefix !== 'string' || !/^[A-Za-z0-9._:/-]{1,128}$/.test(p.prefix)) throw new RpcError(ERR.badRequest, 'prefix must be 1-128 characters of letters, digits and ._:/-')
        entries = store.getState({ prefix: p.prefix })
      } else if (p.after !== undefined) {
        return { ...store.getStatePart(p.after === '' ? '' : stateKey(p.after), USER_STATE_PART_BYTES), rev: store.stateRev() }
      } else {
        entries = store.getState()
        // Mac apps up to 0.2.2 ask for everything at once, and drop the connection (again and again) over a frame this large.
        if (Buffer.byteLength(JSON.stringify(entries)) > OLD_MAC_MAX_STATE)
          throw new RpcError(ERR.badRequest, 'Too much saved state for one answer. Update the app to sync charts and settings.')
      }
      return { entries, rev: store.stateRev() }
    },
    'state.set': (c, p) => {
      const key = stateKey(p.key)
      if (p.value === undefined) throw new RpcError(ERR.badRequest, 'value is required (use state.delete to remove a key)')
      const json = JSON.stringify(p.value)
      if (Buffer.byteLength(json) > USER_STATE_MAX_VALUE_BYTES) throw new RpcError(ERR.badRequest, `value is larger than ${USER_STATE_MAX_VALUE_BYTES / 1024} KiB`)
      const store = this.opts.store
      const full = store.stateCount() >= USER_STATE_MAX_KEYS
      const current = full || p.baseRev !== undefined ? store.getState({ keys: [key] })[0] : undefined
      if (p.baseRev !== undefined && p.baseRev !== (current?.rev ?? 0)) throw new RpcError(ERR.conflict, 'State changed on another device. Reload and retry.')
      if (full && !current) throw new RpcError(ERR.badRequest, `at most ${USER_STATE_MAX_KEYS} keys`)
      const entry = store.setState(key, json, c.deviceId)
      this.broadcast('userState', entry, c)
      return entry
    },
    'state.delete': (c, p) => {
      const entry = this.opts.store.deleteState(stateKey(p.key), c.deviceId)
      this.broadcast('userState', entry, c)
      return entry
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
