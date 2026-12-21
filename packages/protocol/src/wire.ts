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
  DryRunResult,
  Instrument,
  JobUpdate,
  OptionChain,
  Order,
  OrderRequest,
  SubmitResult,
  TimeSaleUpdate,
  SyncedDrawings,
  SyncedWatchlists,
  Watchlist
} from '@tasty-desk/core/types'
import type { TradeConfirmation } from './confirm'

/** Wire protocol version spoken by this package. See apps/server/PROTOCOL.md. */
export const PROTOCOL_VERSION = 1
export const MIN_PROTOCOL_VERSION = 1

/** WebSocket path on the server. */
export const WS_PATH = '/v1/ws'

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
  /** no heartbeat */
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
  /** server sends `ping` this often; reconnect if nothing arrives for 2.5x */
  heartbeatMs: number
  /** optional capabilities (absent on older servers): 'tradeConfirm', 'watchlists', 'drawings' */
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
  account: AccountSnapshot
  candles: CandleUpdate
  timesales: TimeSaleUpdate
  /** an agent action waiting for the owner; sent to devices allowed to approve it */
  approval: AgentApproval
  approvalDone: { id: string }
  agentStatus: AgentStatus
  /** this device's record changed (permissions granted or removed) */
  device: DeviceInfo
  job: JobUpdate
  /** server-side watchlists changed (any device) */
  watchlists: SyncedWatchlists
  /** drawings for a symbol changed on another device */
  drawings: SyncedDrawings
}

export type EventName = keyof EventMap

export interface EventMsg<E extends EventName = EventName> {
  t: 'evt'
  name: E
  data: EventMap[E]
}

export type ServerMsg = HelloMsg | ReadyMsg | ErrorMsg | ResponseMsg | EventMsg | PingMsg
export type ClientMsg = AuthMsg | PairMsg | RequestMsg | PingMsg

// ------------------------------------------------------------------ methods

export interface JobStart {
  kind: string
  params: Record<string, unknown>
}

/** Every RPC method: params and result types. */
export interface Methods {
  status: { params: void; result: ConnectionStatus }
  'device.me': { params: void; result: DeviceInfo }
  'symbols.resolve': { params: { input: string }; result: Instrument }
  'symbols.search': { params: { query: string }; result: { symbol: string; description: string }[] }
  'chain.get': { params: { underlying: Instrument }; result: OptionChain }
  'account.snapshot': { params: void; result: AccountSnapshot }
  'account.select': { params: { accountNumber: string }; result: null }
  'account.todayOrders': { params: void; result: Order[] }
  'watchlists.remote': { params: void; result: Watchlist[] }
  'quotes.sub': { params: { symbols: string[] }; result: null }
  'quotes.unsub': { params: { symbols: string[] }; result: null }
  'candles.sub': { params: { symbol: string; period: string; fromTime: number; rth: boolean }; result: null }
  'candles.unsub': { params: { symbol: string; period: string; rth: boolean }; result: null }
  'ts.sub': { params: { symbol: string }; result: null }
  'ts.unsub': { params: { symbol: string }; result: null }
  'orders.dryRun': { params: { order: OrderRequest }; result: DryRunResult }
  'orders.dryRunBracket': { params: { bracket: BracketRequest }; result: DryRunResult }
  'orders.submit': { params: { order: OrderRequest }; result: SubmitResult }
  'orders.submitBracket': { params: { bracket: BracketRequest }; result: SubmitResult }
  'orders.replace': { params: { orderId: string; order: OrderRequest }; result: SubmitResult }
  'orders.cancel': { params: { orderId: string }; result: { ok: boolean; error?: string } }
  'orders.cancelComplex': { params: { complexOrderId: string }; result: { ok: boolean; error?: string } }
  'server.setReadOnly': { params: { readOnly: boolean }; result: ConnectionStatus }
  'devices.list': { params: void; result: DeviceInfo[] }
  'devices.grant': { params: { deviceId: string; permissions: DevicePermission[] }; result: DeviceInfo }
  'devices.revoke': { params: { deviceId: string }; result: DeviceInfo }
  'agent.status': { params: void; result: AgentStatus }
  'agent.update': { params: { patch: Partial<AgentSettings> }; result: AgentStatus }
  'agent.regenerateToken': { params: void; result: AgentStatus }
  /** reveals the MCP bearer token (admin only; the desktop puts it on the clipboard) */
  'agent.token': { params: void; result: { token: string; url: string } }
  'approvals.respond': { params: { id: string; approved: boolean }; result: null }
  'jobs.kinds': { params: void; result: { kind: string; description: string }[] }
  'jobs.start': { params: JobStart; result: { jobId: string } }
  'jobs.cancel': { params: { jobId: string }; result: null }
  /** register this device's biometric trade key; replacing one needs `previous`, signed by the old key */
  'device.setTradeKey': { params: { publicKey: string; proof: string; previous?: string }; result: DeviceInfo }
  /** admin: forget a device's trade key (e.g. after Face ID was re-enrolled and the key is gone) */
  'devices.clearTradeKey': { params: { deviceId: string }; result: DeviceInfo }
  'watchlists.get': { params: void; result: SyncedWatchlists }
  /** replace every list; fails with `conflict` unless `baseRev` is the current rev */
  'watchlists.set': { params: { lists: Watchlist[]; baseRev: number }; result: SyncedWatchlists }
  'drawings.get': { params: { symbol: string }; result: SyncedDrawings }
  'drawings.set': { params: { symbol: string; drawings: unknown[] }; result: SyncedDrawings }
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
  'account.select': 'trade',
  'account.todayOrders': 'read',
  'watchlists.remote': 'read',
  'quotes.sub': 'read',
  'quotes.unsub': 'read',
  'candles.sub': 'read',
  'candles.unsub': 'read',
  'ts.sub': 'read',
  'ts.unsub': 'read',
  'orders.dryRun': 'preview',
  'orders.dryRunBracket': 'preview',
  'orders.submit': 'trade',
  'orders.submitBracket': 'trade',
  'orders.replace': 'modify',
  'orders.cancel': 'modify',
  'orders.cancelComplex': 'modify',
  'server.setReadOnly': 'read',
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
  'device.setTradeKey': 'read',
  'devices.clearTradeKey': 'admin',
  'watchlists.get': 'read',
  'watchlists.set': 'read',
  'drawings.get': 'read',
  'drawings.set': 'read'
}

/** Methods that place, change or cancel orders: rate limited and audited with the device id. */
export const ORDER_ACTIONS: readonly MethodName[] = [
  'orders.submit',
  'orders.submitBracket',
  'orders.replace',
  'orders.cancel',
  'orders.cancelComplex'
]

/**
 * Calls that need a trade-key signature (`confirm`) from a device that has
 * registered a trade key. `approvals.respond` needs one only to approve.
 */
export const CONFIRMED_ACTIONS: readonly MethodName[] = [...ORDER_ACTIONS, 'approvals.respond']

/** Size limits for synced data. */
export const SYNC_LIMITS = { lists: 50, itemsPerList: 500, drawingsBytes: 256 * 1024, drawingsPerSymbol: 500 } as const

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
