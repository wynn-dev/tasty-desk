import type {
  AccountSnapshot,
  AgentApproval,
  AgentSettings,
  AgentStatus,
  BracketRequest,
  CandleUpdate,
  ConnectionStatus,
  DryRunResult,
  Instrument,
  LinkColor,
  LinkState,
  OptionChain,
  OrderRequest,
  PanelSeed,
  PerfStats,
  QuoteBatch,
  ServerLinkStatus,
  Settings,
  StagedOrder,
  SubmitResult,
  TimeSaleUpdate,
  Watchlist,
} from './types'
import type { DesktopInit, Freshness, LockSettings, LockState, StartupMark, UserStateEntry } from './desktop'

/** invoke() channels: renderer -> main request/response */
export const IPC = {
  init: 'win:init',
  saveLayout: 'win:saveLayout',
  popout: 'win:popout',
  newWindow: 'win:new',
  status: 'status:get',
  settingsGet: 'settings:get',
  settingsSet: 'settings:set',
  serverStatus: 'server:status',
  serverPair: 'server:pair',
  serverForget: 'server:forget',
  serverReconnect: 'server:reconnect',
  resolve: 'sym:resolve',
  search: 'sym:search',
  chain: 'sym:chain',
  accountSnapshot: 'acct:snapshot',
  selectAccount: 'acct:select',
  dryRun: 'order:dryRun',
  submit: 'order:submit',
  dryRunBracket: 'order:dryRunBracket',
  submitBracket: 'order:submitBracket',
  cancel: 'order:cancel',
  cancelComplex: 'order:cancelComplex',
  replace: 'order:replace',
  remoteWatchlists: 'wl:remote',
  linkGet: 'link:get',
  perf: 'perf:get',
  agentStatus: 'agent:status',
  agentUpdate: 'agent:update',
  agentRegenerateToken: 'agent:regenerateToken',
  agentCopy: 'agent:copy',
  agentRespond: 'agent:respond',
  unlock: 'lock:unlock',
  lockUpdate: 'lock:update'
} as const

/** send() channels: renderer -> main fire-and-forget */
export const SEND = {
  quoteSub: 'md:sub',
  quoteUnsub: 'md:unsub',
  candleSub: 'md:candleSub',
  candleUnsub: 'md:candleUnsub',
  tsSub: 'md:tsSub',
  tsUnsub: 'md:tsUnsub',
  linkSet: 'link:set',
  stage: 'link:stage',
  rendererPerf: 'perf:renderer',
  mark: 'perf:mark',
  lockNow: 'lock:now',
  userStateSet: 'ustate:set'
} as const

/** main -> renderer events */
export const EVT = {
  quotes: 'md:quotes',
  candles: 'md:candles',
  timesales: 'md:ts',
  account: 'acct:update',
  status: 'status:update',
  link: 'link:update',
  stage: 'link:staged',
  settings: 'settings:update',
  addPanel: 'win:addPanel',
  agentStatus: 'agent:statusUpdate',
  agentApproval: 'agent:approval',
  agentApprovalDone: 'agent:approvalDone',
  lock: 'lock:update',
  userState: 'ustate:update',
  freshness: 'fresh:update'
} as const

/** A candle update; `stale` marks bars from the startup cache. */
export type DesktopCandleUpdate = CandleUpdate & { stale?: boolean }

export interface TastyApi {
  /** Layout plus everything the first frame needs (one round trip). */
  init(): Promise<DesktopInit>
  saveLayout(layout: unknown): void
  popout(seed: PanelSeed, screenX: number, screenY: number): Promise<void>
  newWindow(): Promise<void>

  status(): Promise<ConnectionStatus>
  settings(): Promise<Settings>
  /** Local preferences; `readOnly` is forwarded to the server (which may refuse). */
  updateSettings(patch: Partial<Omit<Settings, 'env'>>): Promise<Settings>

  /** The Tasty Desk server this app is paired with. Brokerage secrets never reach the app. */
  server(): Promise<ServerLinkStatus>
  /** Pair with a link from `tdsrv pair`, or a URL + code (+ fingerprint for self-signed TLS). */
  pairServer(input: { link?: string; url?: string; code?: string; fingerprint?: string; name?: string }): Promise<ServerLinkStatus>
  /** Forget the server and this device's key. */
  forgetServer(): Promise<ServerLinkStatus>
  reconnectServer(): Promise<ServerLinkStatus>

  resolve(input: string): Promise<Instrument>
  search(q: string): Promise<{ symbol: string; description: string }[]>
  chain(underlying: Instrument): Promise<OptionChain>

  accountSnapshot(): Promise<AccountSnapshot>
  selectAccount(accountNumber: string): Promise<void>

  dryRun(o: OrderRequest): Promise<DryRunResult>
  submit(o: OrderRequest): Promise<SubmitResult>
  dryRunBracket(o: BracketRequest): Promise<DryRunResult>
  submitBracket(o: BracketRequest): Promise<SubmitResult>
  cancel(orderId: string): Promise<{ ok: boolean; error?: string }>
  cancelComplex(complexId: string): Promise<{ ok: boolean; error?: string }>
  replace(orderId: string, o: OrderRequest): Promise<SubmitResult>

  remoteWatchlists(): Promise<Watchlist[]>

  linkState(): Promise<LinkState>
  setLink(color: LinkColor, instrument: Instrument): void
  stage(order: StagedOrder): void

  subscribeQuotes(symbols: string[]): void
  unsubscribeQuotes(symbols: string[]): void
  subscribeCandles(streamerSymbol: string, period: string, fromTime: number, rth: boolean): void
  unsubscribeCandles(streamerSymbol: string, period: string, rth: boolean): void
  subscribeTimeSales(streamerSymbol: string): void
  unsubscribeTimeSales(streamerSymbol: string): void

  /** Agent access (MCP) on the server. The token itself never reaches the renderer. */
  agentStatus(): Promise<AgentStatus>
  updateAgent(patch: Partial<AgentSettings>): Promise<AgentStatus>
  regenerateAgentToken(): Promise<AgentStatus>
  /** Main fetches the token from the server (admin devices only) and writes it, or the Claude Code command, to the clipboard. */
  copyAgent(kind: 'token' | 'command'): Promise<void>
  respondApproval(id: string, approved: boolean): Promise<void>

  perf(): Promise<PerfStats>
  reportRendererPerf(stats: { fps: number; longTasks: number; patchApplyMs: number }): void
  /** startup timing (ms epoch) */
  mark(name: StartupMark, at: number): void

  /** App lock: Touch ID (or the macOS password) to unlock. */
  unlock(): Promise<LockState>
  lockNow(): void
  updateLock(patch: Partial<LockSettings>): Promise<LockState>

  /** Shared through the server with the owner's other devices; null deletes. */
  setUserState(key: string, value: unknown): void

  on(evt: 'quotes', cb: (p: QuoteBatch) => void): () => void
  on(evt: 'candles', cb: (p: DesktopCandleUpdate) => void): () => void
  on(evt: 'timesales', cb: (p: TimeSaleUpdate) => void): () => void
  on(evt: 'account', cb: (p: AccountSnapshot) => void): () => void
  on(evt: 'status', cb: (p: ConnectionStatus) => void): () => void
  on(evt: 'link', cb: (p: LinkState) => void): () => void
  on(evt: 'stage', cb: (p: StagedOrder) => void): () => void
  on(evt: 'settings', cb: (p: Settings) => void): () => void
  on(evt: 'addPanel', cb: (p: PanelSeed) => void): () => void
  on(evt: 'agentStatus', cb: (p: AgentStatus) => void): () => void
  on(evt: 'agentApproval', cb: (p: AgentApproval) => void): () => void
  on(evt: 'agentApprovalDone', cb: (id: string) => void): () => void
  on(evt: 'lock', cb: (p: LockState) => void): () => void
  on(evt: 'userState', cb: (p: UserStateEntry) => void): () => void
  on(evt: 'freshness', cb: (p: Freshness) => void): () => void
}

export {
  QF_ASK,
  QF_ASK_SIZE,
  QF_BID,
  QF_BID_SIZE,
  QF_CHANGE,
  QF_DAY_CLOSE,
  QF_DELTA,
  QF_GAMMA,
  QF_HIGH,
  QF_IV,
  QF_LAST,
  QF_LAST_SIZE,
  QF_LOW,
  QF_MAX_FLOATS_PER_QUOTE,
  QF_OPEN,
  QF_OPEN_INTEREST,
  QF_PREV_CLOSE,
  QF_RHO,
  QF_THEO,
  QF_THETA,
  QF_TS,
  QF_VEGA,
  QF_VOLUME,
  applyQuoteMask,
  candleKey,
  encodeQuote,
  quoteFieldMask,
  skipQuoteMask
} from '@tasty-desk/core/quoteCodec'
