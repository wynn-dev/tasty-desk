import type {
  AccountSnapshot,
  AgentApproval,
  AgentSettings,
  AgentStatus,
  BracketRequest,
  CandleUpdate,
  ConnectionStatus,
  DeviceInfo,
  DevicePermission,
  Instrument,
  JobUpdate,
  MarketMetrics,
  OptionChain,
  Order,
  IntentOutcome,
  OrderIntent,
  OrderRequest,
  OrderType,
  PriceAlert,
  PriceAlerts,
  PriceEffect,
  ServerAlarm,
  TimeInForce,
  TimeSaleUpdate,
  SyncedWatchlists,
  VolSurface,
  Watchlist
} from '@tasty-desk/core/types'
import type { TradeConfirmation } from './confirm'

/**
 * Wire protocol version spoken by this package. See apps/server/PROTOCOL.md.
 *
 * v2 (order safety): every order action names its account; orders are
 * previewed into server-stored intents and submitted by intent id; per-account
 * `account` events carry seq/generation; `intent` and `alarm` events. v1
 * clients (account-less order RPCs) are refused at the handshake.
 */
export const PROTOCOL_VERSION = 2
export const MIN_PROTOCOL_VERSION = 2

/**
 * Additive capabilities within a protocol version (`ready.features`). A
 * client checks for a feature before calling its methods; servers without it
 * answer `unknown_method`. Protocol 2.1 added:
 * - `chain.enriched`: `chain.get` expirations carry kind, t, iv, expected moves, event flags; the chain carries `metrics` and `roots`
 * - `market.metrics`: `market.metrics`, `market.metrics.sub` / `.unsub`, `metrics` events
 * - `tradeConfirm`: biometric trade keys (`device.setTradeKey`, `devices.clearTradeKey`, `confirm` on order actions; PROTOCOL.md §2a)
 * - `watchlists`: synced lists
 * - `analytics.surface`: `analytics.surface.subscribe` / `.unsubscribe`, `surface` events
 * - `state.parts`: `state.get {after}` answers in parts
 * - `alerts`: price alerts, watched by the server (`alerts.*`, `alerts` events)
 * - `server.update`: the server's own updates (`server.updateStatus`, `server.checkUpdate`, `server.update`, `serverUpdate` events)
 * - `orders.alone`: `orders.preview` takes `alone`, for a close that must be the only order in its symbol
 */
export const PROTOCOL_FEATURES = ['tradeConfirm', 'watchlists', 'chain.enriched', 'market.metrics', 'analytics.surface', 'state.parts', 'alerts', 'server.update', 'orders.alone'] as const
export type ProtocolFeature = (typeof PROTOCOL_FEATURES)[number]

/** WebSocket path on the server. */
export const WS_PATH = '/v1/ws'

/** Most symbols one quotes.sub / quotes.unsub may carry; clients batch larger sets. */
export const MAX_SUBSCRIPTION_BATCH = 1000

/** Largest text or binary frame either side accepts. */
export const MAX_FRAME_BYTES = 1024 * 1024

/** Application close codes (4000-4999 are reserved for applications). */
export const CLOSE = {
  /** unsupported protocol version or malformed handshake */
  badRequest: 4400,
  /** unknown device, bad signature, expired or wrong pairing code */
  authFailed: 4401,
  /** device revoked on the server */
  revoked: 4403,
  /** handshake or heartbeat timed out */
  timeout: 4408,
  /** frame too large */
  tooLarge: 4413,
  /** too many attempts */
  rateLimited: 4429,
  /** the client could not keep up and its buffer hit the hard limit */
  tooSlow: 4009,
  /** server shutting down */
  shutdown: 4001,
  internal: 4500
} as const

/** Close codes after which reconnecting cannot help without user action. */
export const FATAL_CLOSE_CODES: readonly number[] = [CLOSE.badRequest, CLOSE.authFailed, CLOSE.revoked]

export interface ServerInfo {
  /** random id created by `tdsrv init`; part of every signed challenge */
  id: string
  name: string
  version: string
}

export interface ClientInfo {
  name: string
  version: string
  platform: string
}

// ------------------------------------------------------------------ handshake

export interface HelloMsg {
  t: 'hello'
  protocol: number
  minProtocol: number
  server: ServerInfo
  /** 32 random bytes, base64url; sign it to authenticate. Valid for this connection only. */
  nonce: string
}

export interface AuthMsg {
  t: 'auth'
  protocol: number
  deviceId: string
  /** ECDSA P-256 / SHA-256 signature of challengePayload(...), base64url (raw r||s or DER) */
  signature: string
  /** SHA-256 of the TLS certificate the client saw (hex), for channel binding when known */
  tlsFingerprint?: string
  client: ClientInfo
}

export interface PairMsg {
  t: 'pair'
  protocol: number
  /** one-time code from `tdsrv pair` */
  code: string
  /** device public key: SubjectPublicKeyInfo DER, base64url */
  publicKey: string
  name: string
  signature: string
  tlsFingerprint?: string
  client: ClientInfo
}

export interface ReadyMsg {
  t: 'ready'
  protocol: number
  device: DeviceInfo
  /** true when this connection just registered the device */
  paired: boolean
  status: ConnectionStatus
  /** server sends `ping` this often, and drops a client silent for 3x */
  heartbeatMs: number
  /** additive capabilities (protocol 2.1+); absent on older servers */
  features?: string[]
}

export interface ErrorMsg {
  t: 'error'
  code: string
  message: string
}

// ------------------------------------------------------------------ RPC

export interface RequestMsg {
  t: 'req'
  /** omit for fire-and-forget calls (subscriptions); the server then sends no response */
  id?: number
  method: string
  params?: unknown
}

export interface ResponseMsg {
  t: 'res'
  id: number
  ok: boolean
  result?: unknown
  error?: { code: string; message: string }
}

export interface PingMsg {
  t: 'ping' | 'pong'
  ts: number
}

/** Server-pushed events. */
export interface EventMap {
  status: ConnectionStatus
  /** one account's state (v2: one event per account; carries accountNumber, seq, generation) */
  account: AccountSnapshot
  /** an order intent changed (created, sent, acknowledged, reconciled, ...) */
  intent: OrderIntent
  /** something the owner must look at (e.g. an order result that could not be saved) */
  alarm: ServerAlarm
  candles: CandleUpdate
  timesales: TimeSaleUpdate
  /** an agent action waiting for the owner; sent to devices allowed to approve it */
  approval: AgentApproval
  approvalDone: { id: string }
  agentStatus: AgentStatus
  /** this device's record changed (permissions granted or removed) */
  device: DeviceInfo
  job: JobUpdate
  /** a user-state key changed on another connection (see `state.*`) */
  userState: UserStateEntry
  /** server-side watchlists changed (any device) */
  watchlists: SyncedWatchlists
  /** price alerts changed: set, moved, removed or reached */
  alerts: PriceAlerts
  /** the server's own update moved on (see `server.update`) */
  serverUpdate: ServerUpdate
  /** market metrics of one symbol this connection subscribed changed (about once a minute) */
  metrics: MarketMetrics
  /** a volatility surface this connection subscribed was recomputed (every few seconds while it changes) */
  surface: VolSurface
}

export type EventName = keyof EventMap

export interface EventMsg<E extends EventName = EventName> {
  t: 'evt'
  name: E
  data: EventMap[E]
}

export type ServerMsg = HelloMsg | ReadyMsg | ErrorMsg | ResponseMsg | EventMsg | PingMsg
export type ClientMsg = AuthMsg | PairMsg | RequestMsg | PingMsg

// ------------------------------------------------------------------ the server's own updates

/**
 * - `unknown`: it has not looked yet
 * - `current`: the newest finished release runs
 * - `available`: `latest` is there and nothing is being done about it
 * - `downloading`: also covers the checks of what was downloaded
 * - `waiting`: `latest` is downloaded and checked, and installs once `reason` is over
 * - `installing`: the server restarts in a moment, and refuses connections until the new version has shown that it works
 * - `failed`: `reason` says what went wrong and `fix` what to do; the old version runs
 */
export type ServerUpdateState = 'unknown' | 'current' | 'available' | 'downloading' | 'waiting' | 'installing' | 'failed'

/** How the last installation ended. After the restart this tells success from going back. */
export interface ServerUpdateResult {
  from: string
  to: string
  /** ms since the epoch, by the server's clock; another value than before the restart = this is about the update just made */
  at: number
  /** `updated`: `to` runs. `went_back`: `to` did not start properly and `from` runs again, with everything as it was. */
  result: 'updated' | 'went_back'
  /** why it went back */
  reason?: string
}

/** The server's own update. Every text is for the user, as it is. */
export interface ServerUpdate {
  /** the version that runs */
  version: string
  /** the newest finished release, when it is higher than `version` */
  latest?: string
  /** when it last asked for releases and got an answer (ms) */
  checkedAt?: number
  state: ServerUpdateState
  /** somebody asked for this one (`server.update`), so it does not wait for the markets to close */
  requested: boolean
  /** `downloading`: 0 to 1 */
  progress?: number
  /** `waiting`: what it waits for; `failed`: what went wrong */
  reason?: string
  /** the exact next step (a command, mostly), for `failed`, `cannot` and, where there is one, `waiting` */
  fix?: string
  /** whether `server.update` can work on this server; `cannot` says why not. Turning automatic updates off is no obstacle. */
  canUpdate: boolean
  cannot?: string
  /** it also updates by itself, at the weekend while markets are closed */
  automatic: boolean
  last?: ServerUpdateResult
}

// ------------------------------------------------------------------ user state

/**
 * Small JSON documents the owner's apps share through their server: chart
 * drawings and indicators per symbol, preferences. Every paired device sees
 * the same values. Use baseRev to reject stale writes.
 */
export interface UserStateEntry {
  key: string
  /** any JSON value; `null` when `deleted` */
  value: unknown
  /** server-wide revision, increasing with every write */
  rev: number
  updatedAt: string
  /** the device that wrote it */
  deviceId?: string
  deleted?: boolean
}

/** Keys: 1-128 characters of letters, digits and `._:/-`, e.g. `chart/SPY`. */
export const USER_STATE_KEY_RE = /^[A-Za-z0-9._:/-]{1,128}$/
/** Largest value (serialized JSON) the server stores per key. */
export const USER_STATE_MAX_VALUE_BYTES = 256 * 1024
/** Most keys a server keeps. */
export const USER_STATE_MAX_KEYS = 5000
/** Largest part of the saved state (serialized) that `state.get {after}` answers with. */
export const USER_STATE_PART_BYTES = 512 * 1024

// ------------------------------------------------------------------ methods

export interface JobStart {
  kind: string
  params: Record<string, unknown>
}

/** Fields a replace may change (tastytrade's replace takes no legs). */
export interface ReplaceChanges {
  orderType: OrderType
  timeInForce: TimeInForce
  price?: number
  priceEffect?: PriceEffect
  stopTrigger?: number
  gtcDate?: string
}

export interface PreviewParams {
  accountNumber: string
  /** default: inferred (bracket when `bracket`, replace when `orderId`) */
  operation?: 'place' | 'bracket' | 'replace'
  order?: OrderRequest
  /**
   * `order` closes positions and must never open one: its review is refused
   * unless every leg only closes what is held. "to Close" legs say so
   * themselves; a plain futures Buy/Sell only with this.
   */
  closes?: boolean
  /**
   * a `closes` order with one leg: refused, at its review and again at its
   * send, while any other order in its symbol works, is on its way or has an
   * unknown outcome, dismissed or not. Its review needs a live bid and ask.
   * Only for a server with the `orders.alone` feature.
   */
  alone?: boolean
  bracket?: BracketRequest
  /** replace: the working order to change */
  orderId?: string
  changes?: ReplaceChanges
  /** idempotency key: the same key from the same device returns the same intent */
  clientRequestId?: string
  /** simulator/sandbox only: submit at once if the dry-run passes (refused in production) */
  submit?: boolean
}

export interface SubmitParams {
  intentId: string
  /** must match the intent's account */
  accountNumber: string
  /** optional: the reviewed request; any difference is refused */
  request?: Record<string, unknown>
}

export interface CancelParams {
  accountNumber: string
  orderId?: string
  complexOrderId?: string
  /** required idempotency key (a retry with the same key never cancels twice) */
  clientRequestId: string
}

export interface CancelAgainParams {
  accountNumber: string
  /** the cancel whose outcome is unknown (its `cancelAgain` lists what may be asked for) */
  intentId: string
  /** the `orderId` of the choice, if it has one */
  orderId?: string
  clientRequestId: string
}

/** Every RPC method: params and result types. */
export interface Methods {
  status: { params: void; result: ConnectionStatus }
  'device.me': { params: void; result: DeviceInfo }
  'symbols.resolve': { params: { input: string }; result: Instrument }
  'symbols.search': { params: { query: string }; result: { symbol: string; description: string }[] }
  'chain.get': { params: { underlying: Instrument }; result: OptionChain }
  /** one account's snapshot (default: this device's chosen account, else the first) */
  'account.snapshot': { params: { accountNumber?: string } | void; result: AccountSnapshot }
  /** every account's snapshot */
  'account.snapshots': { params: void; result: AccountSnapshot[] }
  /** remember this device's default account (view state only; orders always name their account) */
  'account.select': { params: { accountNumber: string }; result: null }
  'account.todayOrders': { params: { accountNumber: string }; result: Order[] }
  'watchlists.remote': { params: void; result: Watchlist[] }
  'quotes.sub': { params: { symbols: string[] }; result: null }
  'quotes.unsub': { params: { symbols: string[] }; result: null }
  /** `extend: true`: an existing subscription now needs history from an earlier `fromTime` (no new subscription) */
  'candles.sub': { params: { symbol: string; period: string; fromTime: number; rth: boolean; extend?: boolean }; result: null }
  'candles.unsub': { params: { symbol: string; period: string; rth: boolean }; result: null }
  'ts.sub': { params: { symbol: string }; result: null }
  'ts.unsub': { params: { symbol: string }; result: null }
  /** dry-run and store a reviewed intent (place, bracket or replace) */
  'orders.preview': { params: PreviewParams; result: OrderIntent }
  /** send exactly the reviewed intent, at most once; repeats return the stored state */
  'orders.submit': { params: SubmitParams; result: OrderIntent }
  /** review a cancel: its summary lists every open order it ends (nothing is sent until orders.submit, and only while they are as listed) */
  'orders.prepareCancel': { params: CancelParams; result: OrderIntent }
  /** review another cancel after an unknown one (nothing is sent until orders.submit) */
  'orders.cancelAgain': { params: CancelAgainParams; result: OrderIntent }
  /** by id, or this device's own by the request id it was sent with (`not_found` = the server has no record of it) */
  'intents.get': { params: { intentId: string } | { accountNumber: string; clientRequestId: string }; result: OrderIntent }
  /** recent intents; `unresolved: true` lists every unknown/pending one, and this device's cancels that were rejected or ended with a fill (or otherwise) it has not acknowledged since, regardless of age (no recency limit) */
  'intents.list': { params: { accountNumber?: string; limit?: number; since?: number; unresolved?: boolean } | void; result: OrderIntent[] }
  /** look for evidence of an unknown outcome now */
  'intents.recheck': { params: { intentId: string }; result: OrderIntent }
  /** the user saw the unknown-outcome warning or a cancel's result (kept, not erased); `seen` is the `broker.updatedAt` they were shown (0 without one), and without it no result is acknowledged; `outcome` is the one they were shown (an app's own "unknown" while an answer is lost counts), and any other one is unseen again; `hideOnly` hides it for this device and never lifts the block on another close */
  'intents.acknowledge': { params: { intentId: string; seen?: number; outcome?: IntentOutcome; hideOnly?: boolean }; result: OrderIntent }
  'server.setReadOnly': { params: { readOnly: boolean }; result: ConnectionStatus }
  /** what the server knows about its own update; every change follows as a `serverUpdate` event */
  'server.updateStatus': { params: void; result: ServerUpdate }
  /** look for a newer release now; answers when it has looked */
  'server.checkUpdate': { params: void; result: ServerUpdate }
  /**
   * Install the newest finished release now, whatever the markets do. The
   * server finds and checks it itself: there is nothing to pass. Answers at
   * once; asking again while it is under way changes nothing.
   */
  'server.update': { params: void; result: ServerUpdate }
  'devices.list': { params: void; result: DeviceInfo[] }
  'devices.grant': { params: { deviceId: string; permissions: DevicePermission[] }; result: DeviceInfo }
  'devices.revoke': { params: { deviceId: string }; result: DeviceInfo }
  'agent.status': { params: void; result: AgentStatus }
  /** With `settingsVersion`, a change that lets agents do more unapproved, or adds an account or instrument type, is refused if the settings are no longer that version. */
  'agent.update': { params: { patch: Partial<AgentSettings>; settingsVersion?: string }; result: AgentStatus }
  'agent.regenerateToken': { params: void; result: AgentStatus }
  /** reveals the MCP bearer token (admin only; the desktop puts it on the clipboard) */
  'agent.token': { params: void; result: { token: string; url: string } }
  'approvals.respond': { params: { id: string; approved: boolean }; result: null }
  'jobs.kinds': { params: void; result: { kind: string; description: string }[] }
  'jobs.start': { params: JobStart; result: { jobId: string } }
  'jobs.cancel': { params: { jobId: string }; result: null }
  /** entries under `prefix` (or the listed `keys`); all entries when both are omitted */
  /**
   * `after` reads everything in parts, in key order: start with '' and pass
   * each answer's `next` until there is none (feature `state.parts`).
   */
  'state.get': { params: { prefix?: string; keys?: string[]; after?: string }; result: { entries: UserStateEntry[]; rev: number; next?: string } }
  'state.set': { params: { key: string; value: unknown; baseRev?: number }; result: UserStateEntry }
  'state.delete': { params: { key: string }; result: UserStateEntry }
  /** register this device's biometric trade key; replacing one needs `previous`, signed by the old key */
  'device.setTradeKey': { params: { publicKey: string; proof: string; previous?: string }; result: DeviceInfo }
  /** admin: forget a device's trade key (e.g. after Face ID was re-enrolled and the key is gone) */
  'devices.clearTradeKey': { params: { deviceId: string }; result: DeviceInfo }
  'watchlists.get': { params: void; result: SyncedWatchlists }
  /** replace every list; fails with `conflict` unless `baseRev` is the current rev */
  'watchlists.set': { params: { lists: Watchlist[]; baseRev: number }; result: SyncedWatchlists }
  'alerts.list': { params: void; result: PriceAlerts }
  /** the server works out above or below from the last trade; refused without a live one. One already waiting at that price is returned as it is. */
  'alerts.add': { params: Pick<PriceAlert, 'symbol' | 'instrumentType' | 'streamerSymbol' | 'price'>; result: PriceAlert }
  /** another price for one that still waits; above or below is worked out again */
  'alerts.move': { params: { id: string; price: number }; result: PriceAlert }
  'alerts.remove': { params: { ids: string[] }; result: null }
  /** tastytrade market metrics (IV index/rank/percentile, HV, per-expiration IV, earnings, dividends); cached ~60 s */
  'market.metrics': { params: { symbols: string[] }; result: MarketMetrics[] }
  /** like `market.metrics`, and push `metrics` events when they change */
  'market.metrics.sub': { params: { symbols: string[] }; result: MarketMetrics[] }
  'market.metrics.unsub': { params: { symbols: string[] }; result: null }
  /** start (or join) the volatility surface of an underlying; returns the current state */
  'analytics.surface.subscribe': { params: SurfaceSubscribeParams; result: VolSurface }
  'analytics.surface.unsubscribe': { params: { symbol: string }; result: null }
}

export interface SurfaceSubscribeParams {
  /** underlying, as `symbols.resolve` takes it (SPY, SPX, /ES) */
  symbol: string
}

/** Params of an order action may carry a trade-key confirmation. */
export type Confirmed<P> = P & { confirm?: TradeConfirmation }

export type MethodName = keyof Methods
export type Params<M extends MethodName> = Methods[M]['params']
export type Result<M extends MethodName> = Methods[M]['result']

/**
 * Permission each method needs. `server.setReadOnly` needs admin only to turn
 * read-only off; `approvals.respond` additionally needs the permission of the
 * action being approved (trade or modify). The server enforces both.
 */
export const METHOD_PERMISSION: Record<MethodName, DevicePermission> = {
  status: 'read',
  'device.me': 'read',
  'symbols.resolve': 'read',
  'symbols.search': 'read',
  'chain.get': 'read',
  'account.snapshot': 'read',
  'account.snapshots': 'read',
  'account.select': 'read',
  'account.todayOrders': 'read',
  'watchlists.remote': 'read',
  'quotes.sub': 'read',
  'quotes.unsub': 'read',
  'candles.sub': 'read',
  'candles.unsub': 'read',
  'ts.sub': 'read',
  'ts.unsub': 'read',
  'orders.preview': 'preview',
  // plus trade for place/bracket, modify for replace; a reviewed cancel needs only modify: checked per intent by the server
  'orders.submit': 'preview',
  'orders.prepareCancel': 'modify',
  'orders.cancelAgain': 'modify',
  'intents.get': 'read',
  'intents.list': 'read',
  'intents.recheck': 'read',
  'intents.acknowledge': 'read',
  'server.setReadOnly': 'read',
  'server.updateStatus': 'read',
  'server.checkUpdate': 'read',
  'server.update': 'trade',
  'devices.list': 'admin',
  'devices.grant': 'admin',
  'devices.revoke': 'admin',
  'agent.status': 'read',
  'agent.update': 'admin',
  'agent.regenerateToken': 'admin',
  'agent.token': 'admin',
  'approvals.respond': 'read',
  'jobs.kinds': 'read',
  'jobs.start': 'read',
  'jobs.cancel': 'read',
  'state.get': 'read',
  'state.set': 'read',
  'state.delete': 'read',
  'device.setTradeKey': 'read',
  'devices.clearTradeKey': 'admin',
  'watchlists.get': 'read',
  'watchlists.set': 'read',
  // an alert is not an order: it only says something
  'alerts.list': 'read',
  'alerts.add': 'read',
  'alerts.move': 'read',
  'alerts.remove': 'read',
  'market.metrics': 'read',
  'market.metrics.sub': 'read',
  'market.metrics.unsub': 'read',
  'analytics.surface.subscribe': 'read',
  'analytics.surface.unsubscribe': 'read'
}

/**
 * Methods that may send orders. Their outcome can be unknown if the
 * connection drops; the SDK retries them with the same intent id (the server
 * never dispatches twice).
 */
export const ORDER_ACTIONS: readonly MethodName[] = ['orders.submit']

/**
 * Calls that need a trade-key signature (`confirm`) from a device that trades
 * with a trade key. `approvals.respond` needs one only to approve; the last
 * four only when they hand trading power to an agent or a device.
 */
export const CONFIRMED_ACTIONS: readonly MethodName[] = ['orders.submit', 'approvals.respond', 'agent.update', 'agent.token', 'devices.grant', 'server.setReadOnly']

/** Size limits for synced data. */
export const SYNC_LIMITS = { lists: 50, itemsPerList: 500 } as const

/** Price alerts a server keeps: waiting, and already reached (the oldest go first). */
export const ALERT_LIMITS = { waiting: 100, reached: 50 } as const

/** RPC error codes. */
export const ERR = {
  forbidden: 'forbidden',
  badRequest: 'bad_request',
  unknownMethod: 'unknown_method',
  rateLimited: 'rate_limited',
  readOnly: 'read_only',
  notConnected: 'not_connected',
  /** the connection dropped before an answer arrived; for orders the outcome is unknown */
  connectionLost: 'connection_lost',
  notFound: 'not_found',
  timeout: 'timeout',
  internal: 'internal',
  /** a trade-key signature is required, or the one given is invalid */
  confirmRequired: 'confirm_required',
  /** a write was based on an old revision; re-read and retry */
  conflict: 'conflict'
} as const

export class RpcError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message)
  }
}
