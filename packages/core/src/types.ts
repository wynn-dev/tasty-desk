// Types shared by the server, the protocol SDK and every client. Keep this file
// free of runtime imports so it can be used from any process or platform.
import type { LostExit } from './brackets'

import type { UNREAD } from './unread'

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
 * A last trade that nothing streams any more is marked with QF_OLD_LAST.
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
  /** Accounts whose live order list keeps failing, with the time of the last complete read (null if none). */
  staleOrders?: Record<string, number | null>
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

/** An amount tastytrade's report lacks, or that can't be read, is left out: it is unknown, not 0. */
export interface Balances {
  netLiq?: number
  cash?: number
  equityBp?: number
  derivativeBp?: number
  dayTradingBp?: number
  maintenanceReq?: number
  maintenanceExcess?: number
  pendingCash?: number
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
  averageOpenPrice?: number
  closePrice?: number
  /** Dollars per point, when reported or verified for this contract. */
  multiplier?: number
  /** What it realized on `realizedDayGainDate`; what counts today is `realizedToday` in pnl.ts. */
  realizedDayGain?: number
  /** YYYY-MM-DD, or as tastytrade sent it when it is no date */
  realizedDayGainDate?: string
  /** What the day's P/L is measured from, for all of the position. */
  dayOpenPrice?: number
  createdAt?: string
  /** ms epoch from `updated-at`, when tastytrade sends it */
  updatedAt?: number
  streamerSymbol?: string
  /** set by the account store: an order filled in it, or its last report can't be read, and what it is now is not confirmed yet */
  stale?: boolean
  /** server-local: what of it could not be read */
  [UNREAD]?: readonly string[]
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
  instrumentType: InstrumentType | ''
  symbol?: string
  quantity: number
  action?: LegAction
  /** Broker wording kept for cancel reviews only. It establishes no side. */
  unrecognizedAction?: string
  remainingQuantity?: number
  /** the most of it ever seen filled, when this version shows less */
  filled?: number
  fills?: { price?: number; quantity: number; time?: string }[]
  /** put back by `wholeOrder`, as the last report does not name it: nothing that report says is about this leg */
  leftOut?: true
}

/** A leg an order has, and the most it was ever seen to be for (0: never read) and to have filled. `placed`: that is what we placed it for, so all of it. */
export type LegKnown = Required<Pick<OrderLeg, 'action' | 'symbol' | 'instrumentType' | 'quantity'>> & { filled?: number; placed?: boolean }

export interface Order {
  id: string
  accountNumber: string
  status?: OrderStatus
  orderType?: OrderType | string
  timeInForce?: TimeInForce | string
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
  /** the order this one took the place of */
  replacesOrderId?: string
  externalIdentifier?: string
  receivedAt?: string
  updatedAt?: number
  terminalAt?: string
  rejectReason?: string
  /** server-local: when this version was merged (never sent by tastytrade) */
  localAt?: number
  /** server-local: what the newest report that has `cancellable` said, of which status and when (its updated-at) */
  cancelSaid?: { can: boolean; status?: string; at?: number }
  /** server-local: two conflicting versions were settled as this one (never sent by tastytrade) */
  settled?: boolean
  /** set by the account store and the apps (replaced.ts), never by tastytrade: it ended, and another report showed that tastytrade had taken it on */
  takenOn?: boolean
  /** server-local: the database of an older server named it or one of its fills (`fillRecords`), so no agent may change or cancel it */
  beforeUpgrade?: boolean
  /** server-local: what of it could not be read */
  [UNREAD]?: readonly string[]
  /**
   * What tastytrade's reports of this order disagree in, while they do: it is
   * shown as last reported, and nothing may be decided on it. A report that it
   * ended counts all the same.
   */
  uncertain?: string
  /** a list left it out, and tastytrade has no such order: it is no longer listed, and goes on counting before a send for a day */
  notFound?: boolean
  /** the legs it is known to have and the report shown leaves out, or has as another type: `wholeOrder` has them all */
  missingLegs?: LegKnown[]
}

/** What a closed position realized. */
export type ClosedGain = Pick<Position, 'symbol' | 'realizedDayGain' | 'realizedDayGainDate'>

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
  /**
   * What positions closed today realized, for the day's P/L only: they are never
   * in `positions`. `complete`: false while some may be missing. An older server
   * leaves it out.
   */
  closedToday?: { gains: ClosedGain[]; complete: boolean }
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
  /** tastytrade `option-chain-type` (Standard, Non-standard, ...) */
  chainType?: string
  strikes: ChainStrike[]

  // ---- enrichment (protocol 2.1, `chain.enriched`; every field optional) ----
  /** normalized class of `type`: W weekly, M standard monthly, Q quarterly, EOM end of month */
  kind?: ExpirationKind
  /** years to settlement (calendar days / 365; AM = 09:30 ET, PM = the close on the date) */
  t?: number
  /** implied volatility of this expiration from tastytrade market metrics (decimal, 0.18 = 18%) */
  iv?: number
  /** 1σ expected move in underlying points at `spot` (S·σ·√t), when the server knew the spot */
  expectedMove?: number
  /** straddle-implied move: 0.85 × ATM straddle mid, when live quotes were available */
  straddleMove?: number
  /** underlying price the moves were computed from */
  spot?: number
  /** the next earnings report falls on or before this expiration (and not before today) */
  earnings?: boolean
  /** the next ex-dividend date falls on or before this expiration */
  exDividend?: boolean
}

/** W weekly (incl. dailies), M standard monthly ("Regular"), Q quarterly, EOM end of month, '?' other. */
export type ExpirationKind = 'W' | 'M' | 'Q' | 'EOM' | '?'

export interface OptionChain {
  underlying: string
  instrumentType: 'Equity Option' | 'Future Option'
  sharesPerContract: number
  /** every option here is known to be exercisable early; absent = European, or not known */
  american?: true
  /** Option tick table (equity options). */
  tickSizes?: TickSize[]
  expirations: ChainExpiration[]
  /** option roots in this chain (SPX: SPXW, SPX, SPXO), protocol 2.1 */
  roots?: string[]
  /** market metrics of the underlying at the time of the request, protocol 2.1 */
  metrics?: MarketMetrics
}

// ---------------------------------------------------------------- market metrics

/**
 * tastytrade `/market-metrics` for one symbol, normalized: every volatility is
 * a decimal (0.18 = 18%), including the 30-day IV and HV fields tastytrade
 * sends in percent. Ranks and percentiles are 0..1.
 */
export interface MarketMetrics {
  symbol: string
  /** IV index (30-day constant-maturity implied volatility) */
  ivIndex?: number
  ivIndex15d?: number
  /** change of the IV index over 5 days (decimal points) */
  ivIndex5dChange?: number
  /** IV rank 0..1 (tastytrade's default source) */
  ivRank?: number
  /** IV rank as thinkorswim computes it, 0..1 */
  ivRankTos?: number
  ivRankSource?: string
  ivPercentile?: number
  iv30?: number
  hv30?: number
  hv60?: number
  hv90?: number
  /** IV30 − HV30 (decimal) */
  ivHv30Diff?: number
  /** 0..5, higher is more liquid */
  liquidityRating?: number
  liquidityRank?: number
  beta?: number
  corrSpy3m?: number
  dividendYield?: number
  dividendExDate?: string
  dividendPayDate?: string
  earnings?: { date?: string; estimated?: boolean; timeOfDay?: string; lateFlag?: boolean; visible?: boolean }
  borrowRate?: number
  lendability?: string
  expirationIvs: { date: string; chainType?: string; settlement?: string; iv: number }[]
  /** ms epoch when the server fetched it */
  fetchedAt: number
}

// ---------------------------------------------------------------- volatility surface

/**
 * Data quality of a surface point or cell (`SURFACE_FLAG` in `@tasty-desk/core/options`):
 * 0 live (fresh option IV), 1 interpolated between live points, 2 extrapolated
 * beyond the sampled range (flat), 3 stale (older than the stale threshold),
 * 4 missing (no data for the whole expiry: filled from neighbouring expiries).
 */
export type SurfaceFlag = 0 | 1 | 2 | 3 | 4

/** One expiration of the surface: the sampled smile plus its summary. */
export interface SurfaceExpiry {
  date: string
  dte: number
  /** years to settlement */
  t: number
  kind: ExpirationKind
  settlement?: string
  root?: string
  /** underlying used for this expiry (futures: the expiry's future) */
  spot?: number
  /** smile, ascending strike: OTM puts below spot, OTM calls above (both sides at the ATM strike are averaged) */
  strikes: number[]
  /** IV per strike (decimal), null while unknown */
  ivs: (number | null)[]
  /** call-equivalent delta per strike (put delta + 1), null while unknown */
  deltas: (number | null)[]
  /** SurfaceFlag per strike */
  flags: number[]
  /**
   * The quoted bid and ask of the same option(s) as `ivs`, in volatility: the
   * feed's IV moved by the quote's distance from its midpoint. null when that
   * side is not quoted, or the IV is not live. Optional (protocol 2.1 addition).
   */
  bidIvs?: (number | null)[]
  askIvs?: (number | null)[]
  /** ATM IV interpolated at the spot (decimal) */
  atmIv?: number
  /** tastytrade's IV for this expiration, for cross-checking */
  metricsIv?: number
  /** ATM call + put mid */
  straddle?: number
  /** 1σ move S·σ_atm·√t */
  expectedMove?: number
  /** 25Δ risk reversal: IV(25Δ call) − IV(25Δ put) */
  rr25?: number
  /** 25Δ butterfly: (IV(25Δ call) + IV(25Δ put)) / 2 − ATM IV */
  bf25?: number
  rr10?: number
  bf10?: number
  /** put-call skew: (IV(25Δ put) − IV(25Δ call)) / ATM IV */
  pcSkew?: number
  /** counts for data-quality display */
  quality: { points: number; live: number; stale: number; missing: number }
}

export interface VolSurface {
  symbol: string
  /** state of the sampler */
  state: 'loading' | 'live' | 'stale' | 'error'
  error?: string
  /** increases with every published update */
  seq: number
  /** ms epoch the surface was computed */
  asOf: number
  /** ms epoch of the newest option IV that went into it */
  dataAt?: number
  spot?: number
  /** options this surface subscribes (the server's budget is ≤ 1,500 per surface) */
  subscribed: number
  /** grid columns: call-equivalent deltas, descending (0.95 = 5Δ put … 0.05 = 5Δ call) */
  gridDeltas: number[]
  /** grid rows follow `expiries`; IV per [expiry][delta] (decimal) */
  grid: number[][]
  /** SurfaceFlag per grid cell */
  gridFlags: number[][]
  expiries: SurfaceExpiry[]
  metrics?: { ivIndex?: number; ivRank?: number; ivPercentile?: number; hv30?: number }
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

/** Watchlists kept on the Tasty Desk server and shared by every paired device. */
export interface SyncedWatchlists {
  lists: Watchlist[]
  /** increments on every change; writes name the rev they were based on */
  rev: number
}

// ---------------------------------------------------------------- price alerts

/**
 * "Say so when this trades at `price`." Watched by the server, against the last
 * trade only: a bid or an ask never reaches it. Said once.
 */
export interface PriceAlert {
  id: string
  /** as people write it: MSFT, /ESH7, an option's OCC symbol */
  symbol: string
  instrumentType: InstrumentType
  streamerSymbol: string
  price: number
  /** where the price has to go, worked out from the last trade when it was set */
  side: 'above' | 'below'
  /** the last trade when it was set (or last moved), and when that was (ms) */
  from: { price: number; at: number }
  createdAt: number
  /** the first trade at the price or beyond it, and when it was; then the alert is over */
  reached?: { price: number; at: number }
}

/** Every alert the server keeps: those that wait, and the last that were reached. */
export interface PriceAlerts {
  alerts: PriceAlert[]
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
  /** `ratio` is the leg's full quantity (ten 1:2:1 butterflies = 10, 20, 10) */
  legs: { instrument: Instrument; side: 'buy' | 'sell'; ratio: number }[]
  /** limit price per spread unit, a magnitude */
  price?: number
  /** instead of `price`: a stop order with this trigger */
  stop?: number
  /** what `price` is for a multi-leg order; absent = worked out from live quotes */
  priceEffect?: PriceEffect
  /** set by a panel that wants to know a ticket took the draft (`stageTaken`) */
  id?: string
  /** replace current legs (true) or append (false) */
  replace: boolean
  /** nobody chose a size: a new order starts with the usual one of its kind, not with `ratio` */
  usualSize?: true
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
  | 'surface'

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
  /** revoked devices that could have copied this token; it still works for whoever has it */
  tokenMayBeKnownTo?: { id: string; name: string; revokedAt: string }[]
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
  /** replace / cancel: the order acted on */
  targetOrderId?: string
  targetComplexOrderId?: string
  /** exactly what would be sent to tastytrade; a trade-key signature covers it */
  request?: Record<string, unknown>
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
  /** a biometric trade key is registered: every order action from this device must be signed with it */
  tradeKey?: boolean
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
 * - unknown: sent, outcome not known yet; reconciling, never resent. Also a
 *   cancel tastytrade answered without showing the order being cancelled, and
 *   a cancel after which another order of the group still works
 */
/**
 * `settled`: a cancel whose request had an unknown outcome, but whose
 * target(s) are all done (filled before the cancel, mixed, expired): the
 * order's fate is known (see `broker.cancelResult`); whether tastytrade
 * acted on the cancel request is unknown and no longer matters. Also an
 * acknowledged one after which an order it did not list filled.
 */
export const INTENT_OUTCOMES = ['reviewed', 'pending', 'accepted', 'rejected', 'refused', 'expired', 'denied', 'unknown', 'settled'] as const
export type IntentOutcome = (typeof INTENT_OUTCOMES)[number]

/**
 * What a cancel achieved, from the target orders' states (separate from
 * whether the cancel request was acknowledged: a `rejected` cancel can carry
 * one too, e.g. `filled`). Targets are the orders that were open when the
 * cancel was prepared:
 * requested: every target still open is Cancel Requested (some may have filled, see `filledQuantity`) · cancelled: every target cancelled ·
 * filled: filled before the cancel took effect · partial: partly filled, and then it ended (its status says how) ·
 * mixed: the orders ended differently (`orders` says how each did; not necessarily with a fill) ·
 * other: expired, rejected or removed.
 * Absent while any order of the group, reviewed or not, still works
 */
export type CancelResult = 'requested' | 'cancelled' | 'filled' | 'partial' | 'mixed' | 'other'

export interface IntentPrincipal {
  kind: 'device' | 'agent'
  id: string
  name?: string
}

export interface IntentBrokerOrder {
  id: string
  /** as tastytrade reported it when stored; as orderStatus works it out in a view */
  status?: string
  /** a cancel lists what its review listed (target), and what else there is since: member (in the same group), replacement (took the place of one of them outside the group; this cancel does not reach it) */
  role?: 'order' | 'trigger' | 'exit' | 'original' | 'replacement' | 'target' | 'member'
  filledQuantity?: number
  /** what each leg filled, only while the server's record of fills cannot be saved (kept here so a restart does not lose it) */
  unsavedFills?: { leg: string; filled: number }[]
  quantity?: number
  rejectReason?: string
  updatedAt?: number
  /** false: open, but tastytrade says it cannot be cancelled (now) */
  cancellable?: boolean
  /** as on the order: what tastytrade's reports of it disagree in, while they do */
  uncertain?: string
  /** as on the order */
  notFound?: boolean
}

/** Broker lifecycle of what an intent sent. */
export interface IntentBroker {
  /** primary order (placement / replacement / cancel target) */
  orderId?: string
  complexOrderId?: string
  /** replace: the order being replaced */
  originalOrderId?: string
  /** status of the primary order; in a view in words, for people (orderStatusText) */
  status?: string
  rejectReason?: string
  orders: IntentBrokerOrder[]
  /** the outcome was worked out from these orders, not from tastytrade's answer to our request: it follows them when they change */
  inferred?: boolean
  /** cancel intents: what the cancel achieved, from the targets' states */
  cancelResult?: CancelResult
  updatedAt?: number
}

/** Another cancel that may be sent after an unknown one: of its whole target, or of one order of its group. */
export interface CancelChoice {
  /** only this order of the group; absent: everything still open of what the unknown one was for */
  orderId?: string
  /** the open orders it is for */
  orders: string[]
}

/** What one leg of an order does to the signed `position` it was reviewed against. `reverses`: closes it and opens the other side. */
export interface LegEffect {
  symbol: string
  action: LegAction
  quantity: number
  position: number
  effect: 'opens' | 'adds' | 'reduces' | 'closes' | 'reverses'
}

/** A server-stored, reviewed order action. Submitting sends exactly `request`. */
export interface OrderIntent {
  id: string
  accountNumber: string
  env: Env
  operation: IntentOperation
  principal: IntentPrincipal
  /** the idempotency key its principal sent it with: the link between a send whose answer was lost and this record */
  clientRequestId?: string
  createdAt: number
  expiresAt: number
  /** replace / cancel: the order acted on */
  targetOrderId?: string
  targetComplexOrderId?: string
  /** `td-<intentId>`, set on the tastytrade order */
  externalIdentifier?: string
  /** exactly what is (or was) sent to tastytrade, dasherized JSON */
  request?: Record<string, unknown>
  /** place, bracket (its entry), replace: what each leg does to its position; one that takes from it is sent only while that is still true */
  effects?: LegEffect[]
  /** a close that is sent only while no other order in its symbol works, is on its way or has an unknown outcome */
  alone?: true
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
   * What is known now was acknowledged on THIS device (clients set it from
   * `acknowledgements`); the server never hides or erases it.
   */
  acknowledgedAt?: number
  acknowledgedBy?: string
  /** set by the apps: this device's own action was shown as unknown before, so a failure must still be reported */
  wasUnknown?: boolean
  /** set by the desktop: Stop was pressed while it was being sent */
  stopped?: boolean
  /** set by the desktop: this computer still follows what comes of its send, so a failure must still be reported */
  followed?: boolean
  /** set by the desktop: the exits this bracket of this computer lost, not dismissed yet */
  lostExits?: LostExit[]
  /** set by the desktop: this computer sent it, as the device it is now or as one it was before it was paired again */
  own?: boolean
  /** set by the apps: an intent of a simulator that was restarted since; no server has it any more */
  gone?: boolean
  /** every device that acknowledged the warning or result, when, and what it was shown: the `broker.updatedAt` (0 without one) and the outcome. Anything newer, and any other outcome, is unseen again */
  acknowledgements?: { by: string; at: number; seen?: number; outcome?: IntentOutcome }[]
  /**
   * An order, bracket or change with an unknown outcome that still counts as a
   * close, until a device that may trade acknowledges it. `acknowledgements`
   * then leaves out any such device: it is to be shown the warning again.
   */
  stillCounts?: boolean
  /** an operator alarm about this intent (e.g. persistence failed after the broker answered) */
  alarm?: string
  /** cancel: the earlier cancel with an unknown outcome that this one was sent after */
  resendOf?: string
  /** an unknown cancel: the other cancels a device may review now (`orders.cancelAgain`), exactly these; absent when there is none */
  cancelAgain?: CancelChoice[]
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
