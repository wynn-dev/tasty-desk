// Types shared by the server, the protocol SDK and every client. Keep this file
// free of runtime imports so it can be used from any process or platform.

export type Env = 'sandbox' | 'production' | 'mock'

export type InstrumentType =
  | 'Equity'
  | 'Equity Option'
  | 'Future'
  | 'Future Option'
  | 'Cryptocurrency'

/** A tradeable instrument plus the symbol DXLink streams it under. */
export interface Instrument {
  symbol: string
  instrumentType: InstrumentType
  streamerSymbol: string
  description?: string
  /** Underlying symbol for derivatives (e.g. AAPL for an AAPL option, /ES for /ESZ6). */
  underlying?: string
  multiplier?: number
  tickSize?: number
  /** tastytrade tick table: use `value` while price < `threshold`; last entry has no threshold. */
  tickSizes?: TickSize[]
}

export interface TickSize {
  threshold?: number
  value: number
}

/**
 * Merged market snapshot for one streamer symbol. Built in main from DXLink
 * Quote/Trade/Summary/Greeks events and patched into renderers.
 */
export interface Quote {
  bid?: number
  ask?: number
  bidSize?: number
  askSize?: number
  last?: number
  lastSize?: number
  change?: number
  volume?: number
  open?: number
  high?: number
  low?: number
  prevClose?: number
  dayClose?: number
  openInterest?: number
  iv?: number
  delta?: number
  gamma?: number
  theta?: number
  vega?: number
  rho?: number
  theo?: number
  /** ms epoch of the last update to any field. */
  ts?: number
}

/** [streamerSymbol, changed fields] */
export type QuotePatch = [string, Partial<Quote>]

/**
 * Compact quote update batch sent from main to a renderer window.
 * - `reset`: true on the first batch from a new MarketDataHub instance; clears the symbol-ID table.
 * - `defs`: optional `[id, streamerSymbol]` mappings for newly interned (or reused) symbol IDs.
 * - `ts`: batch timestamp (ms epoch) applied to entries whose bitmask sets QF_TS.
 * - `data`: flat Float64Array of repeated `[symId, mask, ...values]` with one float64 per set bit
 *   (0..20) in `mask`, in ascending bit order.
 */
export interface QuoteBatch {
  reset?: boolean
  defs?: [number, string][]
  ts: number
  data: Float64Array
}

export interface Candle {
  /** seconds since epoch (UTC) */
  time: number
  open: number
  high: number
  low: number
  close: number
  volume: number
  /** implied volatility of the underlying at the bar (DXLink `impVolatility`), when provided */
  iv?: number
}

export interface CandleUpdate {
  key: string
  /** true when the payload replaces the full history */
  snapshot: boolean
  candles: Candle[]
  /**
   * The history may be incomplete: the feed truncated it (snapshot snip) or
   * it was cut off by a quiet period rather than an explicit end (M5).
   */
  partial?: boolean
}

export interface TimeSale {
  time: number
  price: number
  size: number
  bid: number
  ask: number
  side: 'BUY' | 'SELL' | 'UNDEFINED'
  exchange: string
}

export interface TimeSaleUpdate {
  symbol: string
  items: TimeSale[]
}

export type ConnState = 'disconnected' | 'connecting' | 'connected' | 'error'

export interface ConnectionStatus {
  /** increments whenever streams are rebuilt; renderers re-subscribe on change */
  sessionId: number
  /** 'unknown' on clients that have not heard from the server: never assume the simulator */
  env: Env | 'unknown'
  hasCredentials: boolean
  readOnly: boolean
  /** read-only is set by server config or TASTY_FORCE_READONLY and cannot be switched off remotely */
  readOnlyLocked?: boolean
  api: ConnState
  apiError?: string
  marketData: ConnState
  marketDataLevel?: string
  marketDataError?: string
  account: ConnState
  accountError?: string
  /** clients only: their link to the Tasty Desk server */
  server?: ServerLinkStatus
}

// ---------------------------------------------------------------- account

export interface Account {
  accountNumber: string
  nickname?: string
  accountType?: string
  marginOrCash?: string
  /**
   * The login's authority on this account, from tastytrade's
   * `/customers/me/accounts` (`authority-level`, e.g. "owner"). Kept verbatim.
   */
  authorityLevel?: string
  /** derived from authorityLevel: this login may place, change and cancel orders */
  canTrade?: boolean
}

export interface Balances {
  netLiq: number
  cash: number
  equityBp: number
  derivativeBp: number
  dayTradingBp: number
  maintenanceReq: number
  maintenanceExcess: number
  pendingCash: number
  updatedAt?: string
}

export interface Position {
  key: string
  accountNumber: string
  symbol: string
  instrumentType: InstrumentType
  underlying: string
  /** signed: negative for short */
  quantity: number
  averageOpenPrice: number
  closePrice: number
  multiplier: number
  realizedDayGain: number
  createdAt?: string
  /** ms epoch from `updated-at`, when tastytrade sends it */
  updatedAt?: number
  streamerSymbol?: string
}

export type OrderStatus =
  | 'Received'
  | 'Routed'
  | 'In Flight'
  | 'Live'
  | 'Cancel Requested'
  | 'Replace Requested'
  | 'Contingent'
  | 'Filled'
  | 'Cancelled'
  | 'Expired'
  | 'Rejected'
  | 'Removed'
  | 'Partially Removed'

export type LegAction =
  | 'Buy to Open'
  | 'Buy to Close'
  | 'Sell to Open'
  | 'Sell to Close'
  | 'Buy'
  | 'Sell'

export type OrderType = 'Limit' | 'Market' | 'Stop' | 'Stop Limit'
export type TimeInForce = 'Day' | 'GTC' | 'GTD' | 'Ext' | 'GTC Ext' | 'Ext Overnight' | 'GTC Ext Overnight' | 'IOC'
export type PriceEffect = 'Debit' | 'Credit'

export interface OrderLeg {
  instrumentType: InstrumentType
  symbol: string
  quantity: number
  action: LegAction
  remainingQuantity?: number
  fills?: { price: number; quantity: number; time?: string }[]
}

export interface Order {
  id: string
  accountNumber: string
  status: OrderStatus
  orderType: OrderType | string
  timeInForce: TimeInForce | string
  price?: number
  priceEffect?: PriceEffect
  stopTrigger?: number
  gtcDate?: string
  underlying: string
  legs: OrderLeg[]
  cancellable: boolean
  editable: boolean
  complexOrderId?: string
  complexOrderTag?: string
  externalIdentifier?: string
  receivedAt?: string
  updatedAt?: number
  terminalAt?: string
  rejectReason?: string
  /** server-local: when this version was merged (never sent by tastytrade) */
  localAt?: number
}

/**
 * State of ONE account. Protocol v2: the server pushes one of these per
 * account; which account a client shows is the client's own view state.
 */
export interface AccountSnapshot {
  /** the account this snapshot describes (absent only when there is none) */
  accountNumber?: string
  /** every account on the login (same list in each snapshot) */
  accounts: Account[]
  /** @deprecated v1 name for accountNumber; kept equal to it */
  selected?: string
  balances?: Balances
  positions: Position[]
  orders: Order[]
  /**
   * The brokerage session that produced `seq` and `generation` (unique per
   * server start and per rebuilt session). seq/generation only compare
   * within one epoch; a snapshot from another epoch (or a client's cache)
   * never outranks a fresh one (H2).
   */
  epoch?: string
  /** bumps on every change of this account's state */
  seq?: number
  /** bumps every time a full REST snapshot was installed */
  generation?: number
  /** a REST snapshot was installed at least once */
  loaded?: boolean
}

// ---------------------------------------------------------------- orders

/** Order as the user builds it in the ticket (camelCase; converted to API JSON in main). */
export interface OrderRequest {
  orderType: OrderType
  timeInForce: TimeInForce
  gtcDate?: string
  price?: number
  priceEffect?: PriceEffect
  stopTrigger?: number
  legs: { instrumentType: InstrumentType; symbol: string; quantity: number; action: LegAction }[]
}

export interface BracketRequest {
  entry: OrderRequest
  takeProfit?: number
  stopLoss?: number
  /** time-in-force for the exit legs */
  exitTif: TimeInForce
}

export interface DryRunResult {
  ok: boolean
  errors: { code: string; message: string }[]
  warnings: { code: string; message: string }[]
  buyingPowerChange?: number
  newBuyingPower?: number
  marginChange?: number
  fees?: number
  /** raw server response for troubleshooting */
  raw?: unknown
}

export interface SubmitResult {
  ok: boolean
  orderId?: string
  complexOrderId?: string
  externalIdentifier: string
  error?: string
  /** submission outcome unknown (timeout/5xx); we verified via order lookup */
  verified?: boolean
}

// ---------------------------------------------------------------- chains

export interface ChainStrike {
  strike: number
  call: string
  callStreamer: string
  put: string
  putStreamer: string
}

export interface ChainExpiration {
  date: string
  dte: number
  type: string
  settlement?: string
  /** For futures options: the underlying future contract. */
  underlying?: string
  underlyingStreamer?: string
  root?: string
  /** Option tick table for this expiration (futures options). */
  tickSizes?: TickSize[]
  /** Dollar value of one point of option premium (futures options). */
  multiplier?: number
  strikes: ChainStrike[]
}

export interface OptionChain {
  underlying: string
  instrumentType: 'Equity Option' | 'Future Option'
  sharesPerContract: number
  /** Option tick table (equity options). */
  tickSizes?: TickSize[]
  expirations: ChainExpiration[]
}

// ---------------------------------------------------------------- watchlists

export interface WatchItem {
  symbol: string
  instrumentType: InstrumentType
  streamerSymbol: string
}

export interface Watchlist {
  name: string
  items: WatchItem[]
}

// ---------------------------------------------------------------- linking

export type LinkColor = 'none' | 'red' | 'green' | 'blue' | 'yellow' | 'purple'
export const LINK_COLORS: LinkColor[] = ['none', 'red', 'green', 'blue', 'yellow', 'purple']

export interface LinkState {
  [color: string]: Instrument | undefined
}

/** An order the user staged from another panel (e.g. option chain click). */
export interface StagedOrder {
  color: LinkColor
  legs: { instrument: Instrument; side: 'buy' | 'sell'; ratio: number }[]
  price?: number
  /** replace current legs (true) or append (false) */
  replace: boolean
  /**
   * Derived from a position (Close): the ticket drops the draft as soon as
   * that position changes or the account stops being live (H3).
   */
  source?: { kind: 'close'; positionKey: string; quantity: number }
}

// ---------------------------------------------------------------- windows / layout

export interface PanelSeed {
  component: PanelKind
  title?: string
  params?: Record<string, unknown>
}

export type PanelKind =
  | 'watchlist'
  | 'positions'
  | 'orders'
  | 'account'
  | 'ticket'
  | 'chain'
  | 'chart'
  | 'timesales'

export interface WindowInit {
  windowId: string
  /** serialized dockview layout, if one was saved */
  layout?: unknown
  /** panels to create when there is no saved layout */
  seed?: PanelSeed[]
  /** enable in-renderer perf instrumentation (TASTY_PERF=1) */
  perf?: boolean
  /** show live perf numbers in the status bar (TASTY_PERF_HUD=1) */
  perfHud?: boolean
}

export interface Settings {
  /** 'unknown' until the server has said which environment it runs */
  env: Env | 'unknown'
  readOnly: boolean
  /** Show order confirmation dialog before sending (always true for production). */
  confirmOrders: boolean
  flushIntervalMs: number
  watchlists: Watchlist[]
}

export interface CredentialsInput {
  env: Exclude<Env, 'mock'>
  clientSecret: string
  refreshToken: string
}

export interface PerfStats {
  ticksPerSec: number
  patchesPerSec: number
  dxlinkMsgsPerSec: number
  subscriptions: number
  mainCpu: number
  mainMemMB: number
  totalMemMB: number
  processes: { type: string; cpu: number; memMB: number }[]
}

// ---------------------------------------------------------------- agent access (MCP)

export type AgentPermission =
  | 'market:read'
  | 'account:read'
  | 'orders:read'
  | 'orders:preview'
  | 'orders:place'
  | 'orders:modify'

export const AGENT_PERMISSIONS: { id: AgentPermission; label: string; description: string }[] = [
  { id: 'market:read', label: 'Market data', description: 'Search symbols, read quotes and option chains.' },
  { id: 'account:read', label: 'Account', description: 'Read accounts, balances and positions.' },
  { id: 'orders:read', label: 'Orders', description: 'Read working orders and today’s orders.' },
  { id: 'orders:preview', label: 'Preview orders', description: 'Dry-run orders. Nothing is sent.' },
  { id: 'orders:place', label: 'Place orders', description: 'Send new orders, including brackets.' },
  { id: 'orders:modify', label: 'Change and cancel', description: 'Cancel orders and change price, type or time in force.' }
]

export interface AgentSettings {
  enabled: boolean
  port: number
  permissions: Record<AgentPermission, boolean>
  /** Ask in the app before every agent order, change or cancel. */
  requireApproval: boolean
  /**
   * Net premium cap (USD) for one agent order: |net price per unit| × units ×
   * multiplier, with market orders valued at a fresh ask (buy) / bid (sell).
   * It is NOT a risk limit: it does not bound the risk of short options,
   * or the execution price of stop and market orders.
   */
  maxNotional: number
  allowedInstrumentTypes: InstrumentType[]
  /** Order, change and cancel actions allowed per rolling minute. */
  maxActionsPerMinute: number
  /**
   * Accounts agents may see and trade. Default: none. The owner enables each
   * account in Agents settings; every agent tool is limited to these.
   */
  accounts: string[]
}

export interface AgentAuditEntry {
  time: string
  tool: string
  permission?: AgentPermission
  args: string
  outcome: 'ok' | 'error' | 'denied' | 'rejected' | 'unknown'
  detail?: string
}

/** What a client may know about agent access. Never includes the token. */
export interface AgentStatus {
  settings: AgentSettings
  /** changes whenever `settings` do; send it back with `agent.update` */
  settingsVersion?: string
  running: boolean
  error?: string
  url: string
  /** last 4 characters of the token, if one exists */
  tokenHint?: string
  forceReadOnly: boolean
  audit: AgentAuditEntry[]
  /** this device may change agent settings (admin permission) */
  canAdmin?: boolean
}

/** An agent action waiting for the user's decision in the app. */
export interface AgentApproval {
  id: string
  title: string
  lines: string[]
  env: string
  expiresAt: number
  /** v2: the exact intent being approved */
  intentId?: string
  accountNumber?: string
  operation?: IntentOperation
}

// ---------------------------------------------------------------- server, devices

/** Per-device permissions granted on the server. New devices get read + preview. */
export type DevicePermission = 'read' | 'preview' | 'trade' | 'modify' | 'admin'
export const DEVICE_PERMISSIONS: DevicePermission[] = ['read', 'preview', 'trade', 'modify', 'admin']
export const DEFAULT_DEVICE_PERMISSIONS: DevicePermission[] = ['read', 'preview']

export interface DeviceInfo {
  id: string
  name: string
  permissions: DevicePermission[]
  createdAt: string
  lastSeenAt?: string
  revokedAt?: string
  connected?: boolean
}

/** A client's link to its Tasty Desk server. */
export interface ServerLinkStatus {
  state: ConnState | 'unpaired'
  url?: string
  error?: string
  deviceId?: string
  deviceName?: string
  permissions: DevicePermission[]
  serverName?: string
  serverVersion?: string
  /** SHA-256 of the pinned self-signed certificate, hex with colons */
  pinnedFingerprint?: string
}

/** Progress or result of a server-side compute job. */
export interface JobUpdate {
  jobId: string
  kind: string
  state: 'running' | 'done' | 'error' | 'cancelled'
  progress?: number
  message?: string
  result?: unknown
  error?: string
}

// ---------------------------------------------------------------- order intents (protocol v2)

/** What a reviewed intent will do when submitted. */
export type IntentOperation = 'place' | 'bracket' | 'replace' | 'cancel'
/** Review / authorization state. */
export type IntentReview = 'reviewed' | 'approved' | 'expired' | 'denied'
/** Dispatch state: what happened to the one request we may send. */
export type IntentDispatch = 'dispatching' | 'acknowledged' | 'rejected' | 'refused' | 'unknown'
/**
 * What a client shows:
 * - reviewed: ready to submit (until expiresAt)
 * - pending: being sent right now
 * - accepted: tastytrade acknowledged it (see `broker` for the order's life)
 * - rejected: tastytrade refused it (at once or later)
 * - refused: the server refused to send it (nothing was sent)
 * - expired / denied: never sent
 * - unknown: sent, outcome not known yet; reconciling, never resent
 */
/**
 * `settled`: a cancel whose request had an unknown outcome, but whose
 * target(s) are all done (filled before the cancel, mixed, expired): the
 * order's fate is known (see `broker.cancelResult`); whether the cancel
 * request itself reached tastytrade is unknown and no longer matters.
 */
export type IntentOutcome = 'reviewed' | 'pending' | 'accepted' | 'rejected' | 'refused' | 'expired' | 'denied' | 'unknown' | 'settled'

/**
 * What a cancel achieved, from the target orders' states (separate from
 * whether the cancel request was acknowledged):
 * requested: Cancel Requested, nothing filled yet · cancelled: every target cancelled ·
 * filled: filled before the cancel took effect · partial: partly filled, rest cancelled ·
 * mixed: a group whose components ended differently (some filled, some cancelled) ·
 * other: expired, rejected or removed
 */
export type CancelResult = 'requested' | 'cancelled' | 'filled' | 'partial' | 'mixed' | 'other'

export interface IntentPrincipal {
  kind: 'device' | 'agent'
  id: string
  name?: string
}

export interface IntentBrokerOrder {
  id: string
  status: string
  role?: 'order' | 'trigger' | 'exit' | 'original' | 'replacement' | 'target'
  filledQuantity?: number
  quantity?: number
  rejectReason?: string
  updatedAt?: number
}

/** Broker lifecycle of what an intent sent. */
export interface IntentBroker {
  /** primary order (placement / replacement / cancel target) */
  orderId?: string
  complexOrderId?: string
  /** replace: the order being replaced */
  originalOrderId?: string
  /** status of the primary order */
  status?: string
  rejectReason?: string
  orders: IntentBrokerOrder[]
  /** cancel intents: what the cancel achieved, from the targets' states */
  cancelResult?: CancelResult
  updatedAt?: number
}

/** A server-stored, reviewed order action. Submitting sends exactly `request`. */
export interface OrderIntent {
  id: string
  accountNumber: string
  env: Env
  operation: IntentOperation
  principal: IntentPrincipal
  createdAt: number
  expiresAt: number
  /** replace / cancel: the order acted on */
  targetOrderId?: string
  targetComplexOrderId?: string
  /** `td-<intentId>`, set on the tastytrade order */
  externalIdentifier?: string
  /** exactly what is (or was) sent to tastytrade, dasherized JSON */
  request?: Record<string, unknown>
  /** human-readable description, one line per leg/setting */
  summary: string[]
  /** effective net price per unit used for review (limit, stop, or a fresh market side) */
  effectivePrice?: { price: number; effect: PriceEffect; basis: 'limit' | 'stop' | 'market-ask' | 'market-bid' }
  dryRun?: DryRunResult
  warnings: { code: string; message: string }[]
  review: IntentReview
  dispatch?: IntentDispatch
  outcome: IntentOutcome
  broker?: IntentBroker
  error?: string
  dispatchedAt?: number
  /** reconciliation of an unknown outcome */
  lastCheckAt?: number
  lastCheckComplete?: boolean
  checks?: number
  /**
   * The unknown-outcome warning was acknowledged on THIS device (clients set
   * it from `acknowledgements`); the server never hides or erases it.
   */
  acknowledgedAt?: number
  acknowledgedBy?: string
  /** every device that acknowledged the warning, and when */
  acknowledgements?: { by: string; at: number }[]
  /** an operator alarm about this intent (e.g. persistence failed after the broker answered) */
  alarm?: string
  updatedAt: number
}

/** Something the owner must look at (pushed as the `alarm` event and logged). */
export interface ServerAlarm {
  time: number
  level: 'warning' | 'critical'
  message: string
  intentId?: string
  accountNumber?: string
}
