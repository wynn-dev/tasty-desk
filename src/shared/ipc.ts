import type {
  AccountSnapshot,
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
  QuotePatch,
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
  perf: 'perf:get'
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
  addPanel: 'win:addPanel'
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

  perf(): Promise<PerfStats>
  reportRendererPerf(stats: { fps: number; longTasks: number; patchApplyMs: number }): void

  on(evt: 'quotes', cb: (p: QuotePatch[]) => void): () => void
  on(evt: 'candles', cb: (p: CandleUpdate) => void): () => void
  on(evt: 'timesales', cb: (p: TimeSaleUpdate) => void): () => void
  on(evt: 'account', cb: (p: AccountSnapshot) => void): () => void
  on(evt: 'status', cb: (p: ConnectionStatus) => void): () => void
  on(evt: 'link', cb: (p: LinkState) => void): () => void
  on(evt: 'stage', cb: (p: StagedOrder) => void): () => void
  on(evt: 'settings', cb: (p: Settings) => void): () => void
  on(evt: 'addPanel', cb: (p: PanelSeed) => void): () => void
}

/** Candle stream key used to route candle updates back to the right chart. */
export function candleKey(streamerSymbol: string, period: string, rth: boolean): string {
  return `${streamerSymbol}{=${period}${rth ? ',tho=true' : ''}}`
}
