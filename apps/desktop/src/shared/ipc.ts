import type {
  AccountSnapshot,
  AgentApproval,
  AgentSettings,
  AgentStatus,
  BracketRequest,
  CandleUpdate,
  ConnectionStatus,
  CredentialsInput,
  DryRunResult,
  Env,
  Instrument,
  LinkColor,
  LinkState,
  OptionChain,
  OrderRequest,
  PanelSeed,
  PerfStats,
  Quote,
  QuoteBatch,
  Settings,
  StagedOrder,
  SubmitResult,
  TimeSaleUpdate,
  Watchlist,
  WindowInit
} from './types'

/** invoke() channels: renderer -> main request/response */
export const IPC = {
  init: 'win:init',
  saveLayout: 'win:saveLayout',
  popout: 'win:popout',
  newWindow: 'win:new',
  status: 'status:get',
  settingsGet: 'settings:get',
  settingsSet: 'settings:set',
  setCredentials: 'creds:set',
  clearCredentials: 'creds:clear',
  setEnv: 'env:set',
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
  agentRespond: 'agent:respond'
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
  rendererPerf: 'perf:renderer'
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
  agentApprovalDone: 'agent:approvalDone'
} as const

export interface TastyApi {
  init(): Promise<WindowInit>
  saveLayout(layout: unknown): void
  popout(seed: PanelSeed, screenX: number, screenY: number): Promise<void>
  newWindow(): Promise<void>

  status(): Promise<ConnectionStatus>
  settings(): Promise<Settings>
  updateSettings(patch: Partial<Omit<Settings, 'env'>>): Promise<Settings>
  setCredentials(c: CredentialsInput): Promise<ConnectionStatus>
  clearCredentials(): Promise<ConnectionStatus>
  setEnv(env: Env): Promise<ConnectionStatus>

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

  /** Agent access (MCP). The token itself never reaches the renderer. */
  agentStatus(): Promise<AgentStatus>
  updateAgent(patch: Partial<AgentSettings>): Promise<AgentStatus>
  regenerateAgentToken(): Promise<AgentStatus>
  /** Main writes the token (or the Claude Code command) to the clipboard. */
  copyAgent(kind: 'token' | 'command'): Promise<void>
  respondApproval(id: string, approved: boolean): Promise<void>

  perf(): Promise<PerfStats>
  reportRendererPerf(stats: { fps: number; longTasks: number; patchApplyMs: number }): void

  on(evt: 'quotes', cb: (p: QuoteBatch) => void): () => void
  on(evt: 'candles', cb: (p: CandleUpdate) => void): () => void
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
}

/** Candle stream key used to route candle updates back to the right chart. */
export function candleKey(streamerSymbol: string, period: string, rth: boolean): string {
  return `${streamerSymbol}{=${period}${rth ? ',tho=true' : ''}}`
}

// ------------------------------------------------------------ packed quote codec
export const QF_BID = 1 << 0
export const QF_ASK = 1 << 1
export const QF_BID_SIZE = 1 << 2
export const QF_ASK_SIZE = 1 << 3
export const QF_LAST = 1 << 4
export const QF_LAST_SIZE = 1 << 5
export const QF_CHANGE = 1 << 6
export const QF_VOLUME = 1 << 7
export const QF_OPEN = 1 << 8
export const QF_HIGH = 1 << 9
export const QF_LOW = 1 << 10
export const QF_PREV_CLOSE = 1 << 11
export const QF_DAY_CLOSE = 1 << 12
export const QF_OPEN_INTEREST = 1 << 13
export const QF_IV = 1 << 14
export const QF_DELTA = 1 << 15
export const QF_GAMMA = 1 << 16
export const QF_THETA = 1 << 17
export const QF_VEGA = 1 << 18
export const QF_RHO = 1 << 19
export const QF_THEO = 1 << 20
export const QF_TS = 1 << 21
export const QF_MAX_FLOATS_PER_QUOTE = 23 // id + mask + up to 21 data fields

/** Compute the bitmask of all defined fields on a Quote snapshot. */
export function quoteFieldMask(q: Quote): number {
  let m = 0
  if (q.bid !== undefined) m |= QF_BID
  if (q.ask !== undefined) m |= QF_ASK
  if (q.bidSize !== undefined) m |= QF_BID_SIZE
  if (q.askSize !== undefined) m |= QF_ASK_SIZE
  if (q.last !== undefined) m |= QF_LAST
  if (q.lastSize !== undefined) m |= QF_LAST_SIZE
  if (q.change !== undefined) m |= QF_CHANGE
  if (q.volume !== undefined) m |= QF_VOLUME
  if (q.open !== undefined) m |= QF_OPEN
  if (q.high !== undefined) m |= QF_HIGH
  if (q.low !== undefined) m |= QF_LOW
  if (q.prevClose !== undefined) m |= QF_PREV_CLOSE
  if (q.dayClose !== undefined) m |= QF_DAY_CLOSE
  if (q.openInterest !== undefined) m |= QF_OPEN_INTEREST
  if (q.iv !== undefined) m |= QF_IV
  if (q.delta !== undefined) m |= QF_DELTA
  if (q.gamma !== undefined) m |= QF_GAMMA
  if (q.theta !== undefined) m |= QF_THETA
  if (q.vega !== undefined) m |= QF_VEGA
  if (q.rho !== undefined) m |= QF_RHO
  if (q.theo !== undefined) m |= QF_THEO
  if (q.ts !== undefined) m |= QF_TS
  return m
}

/** Write `[id, mask, ...values]` into `buf` at `i`, returning the next offset. */
export function encodeQuote(buf: Float64Array, i: number, id: number, mask: number, q: Quote): number {
  buf[i++] = id
  buf[i++] = mask
  if (mask & QF_BID) buf[i++] = q.bid!
  if (mask & QF_ASK) buf[i++] = q.ask!
  if (mask & QF_BID_SIZE) buf[i++] = q.bidSize!
  if (mask & QF_ASK_SIZE) buf[i++] = q.askSize!
  if (mask & QF_LAST) buf[i++] = q.last!
  if (mask & QF_LAST_SIZE) buf[i++] = q.lastSize!
  if (mask & QF_CHANGE) buf[i++] = q.change!
  if (mask & QF_VOLUME) buf[i++] = q.volume!
  if (mask & QF_OPEN) buf[i++] = q.open!
  if (mask & QF_HIGH) buf[i++] = q.high!
  if (mask & QF_LOW) buf[i++] = q.low!
  if (mask & QF_PREV_CLOSE) buf[i++] = q.prevClose!
  if (mask & QF_DAY_CLOSE) buf[i++] = q.dayClose!
  if (mask & QF_OPEN_INTEREST) buf[i++] = q.openInterest!
  if (mask & QF_IV) buf[i++] = q.iv!
  if (mask & QF_DELTA) buf[i++] = q.delta!
  if (mask & QF_GAMMA) buf[i++] = q.gamma!
  if (mask & QF_THETA) buf[i++] = q.theta!
  if (mask & QF_VEGA) buf[i++] = q.vega!
  if (mask & QF_RHO) buf[i++] = q.rho!
  if (mask & QF_THEO) buf[i++] = q.theo!
  return i
}

/** Apply masked values from `data` starting at `i` onto `dst`, returning the next offset. */
export function applyQuoteMask(dst: Quote, data: Float64Array, i: number, mask: number, ts: number): number {
  if (mask & QF_BID) dst.bid = data[i++]
  if (mask & QF_ASK) dst.ask = data[i++]
  if (mask & QF_BID_SIZE) dst.bidSize = data[i++]
  if (mask & QF_ASK_SIZE) dst.askSize = data[i++]
  if (mask & QF_LAST) dst.last = data[i++]
  if (mask & QF_LAST_SIZE) dst.lastSize = data[i++]
  if (mask & QF_CHANGE) dst.change = data[i++]
  if (mask & QF_VOLUME) dst.volume = data[i++]
  if (mask & QF_OPEN) dst.open = data[i++]
  if (mask & QF_HIGH) dst.high = data[i++]
  if (mask & QF_LOW) dst.low = data[i++]
  if (mask & QF_PREV_CLOSE) dst.prevClose = data[i++]
  if (mask & QF_DAY_CLOSE) dst.dayClose = data[i++]
  if (mask & QF_OPEN_INTEREST) dst.openInterest = data[i++]
  if (mask & QF_IV) dst.iv = data[i++]
  if (mask & QF_DELTA) dst.delta = data[i++]
  if (mask & QF_GAMMA) dst.gamma = data[i++]
  if (mask & QF_THETA) dst.theta = data[i++]
  if (mask & QF_VEGA) dst.vega = data[i++]
  if (mask & QF_RHO) dst.rho = data[i++]
  if (mask & QF_THEO) dst.theo = data[i++]
  if (mask & QF_TS) dst.ts = ts
  return i
}

/** Advance `i` past the data fields encoded for `mask` (excluding `QF_TS`). */
export function skipQuoteMask(i: number, mask: number): number {
  let m = mask & (QF_TS - 1)
  while (m) {
    m &= m - 1
    i++
  }
  return i
}
