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
  env: Env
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
  env: Env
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
  /** Largest order value (USD) an agent may send. */
  maxNotional: number
  allowedInstrumentTypes: InstrumentType[]
  /** Order, change and cancel actions allowed per rolling minute. */
  maxActionsPerMinute: number
}

export interface AgentAuditEntry {
  time: string
  tool: string
  permission?: AgentPermission
  args: string
  outcome: 'ok' | 'error' | 'denied' | 'rejected'
  detail?: string
}

/** What a client may know about agent access. Never includes the token. */
export interface AgentStatus {
  settings: AgentSettings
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
