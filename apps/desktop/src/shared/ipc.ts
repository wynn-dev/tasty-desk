import type {
  AccountSnapshot,
  AgentApproval,
  AgentSettings,
  AgentStatus,
  CandleUpdate,
  ConnectionStatus,
  Instrument,
  LinkColor,
  LinkState,
  MarketMetrics,
  OptionChain,
  OrderIntent,
  PanelKind,
  PanelSeed,
  PerfStats,
  PriceAlert,
  QuoteBatch,
  ServerLinkStatus,
  Settings,
  ServerAlarm,
  StagedOrder,
  TimeSaleUpdate,
  VolSurface,
  Watchlist,
} from './types'
import type { AlertsView } from './alerts'
import type { WatchlistEdit, WatchlistsView } from './watchlists'
import type { CancelItem, CancelTarget } from './cancels'
import type { DeskCommand, PanelPlace, PlacedPanel } from './desk'
import type { Look } from './looks'
import type { OrderResult } from './results'
import type { DesktopInit, Freshness, LockSettings, LockState, NewsState, OrdersToShow, StartupMark, UserStateEntry } from './desktop'
import type { RestartHold, UpdateHalf, Updates } from './update'
import type { PreviewParams, SubmitParams } from '@tasty-desk/protocol'

/** The symbol of every link group, and which group's pick this answers when it was made in the window it goes to. */
export interface LinkUpdate {
  links: LinkState
  answers?: LinkColor
}

/** invoke() channels: renderer -> main request/response */
export const IPC = {
  init: 'win:init',
  saveLayout: 'win:saveLayout',
  popout: 'win:popout',
  newWindow: 'win:new',
  moveBack: 'win:moveBack',
  askOtherWindow: 'win:askOther',
  showPanel: 'win:showPanel',
  status: 'status:get',
  settingsGet: 'settings:get',
  settingsSet: 'settings:set',
  lookSet: 'look:set',
  serverStatus: 'server:status',
  serverPair: 'server:pair',
  serverForget: 'server:forget',
  serverReconnect: 'server:reconnect',
  resolve: 'sym:resolve',
  search: 'sym:search',
  chain: 'sym:chain',
  metrics: 'sym:metrics',
  accountSnapshot: 'acct:snapshot',
  selectAccount: 'acct:select',
  preview: 'order:preview',
  submitIntent: 'order:submitIntent',
  stopSends: 'order:stopSends',
  planCancels: 'order:planCancels',
  cancelOrders: 'order:cancelMany',
  reviewCancelAgain: 'order:reviewCancelAgain',
  intents: 'intent:list',
  recheckIntent: 'intent:recheck',
  acknowledgeIntent: 'intent:acknowledge',
  dismissResults: 'intent:dismissResults',
  openNews: 'news:open',
  remoteWatchlists: 'wl:remote',
  editWatchlists: 'wl:edit',
  addAlert: 'alert:add',
  moveAlert: 'alert:move',
  removeAlerts: 'alert:remove',
  linkGet: 'link:get',
  perf: 'perf:get',
  agentStatus: 'agent:status',
  agentUpdate: 'agent:update',
  agentRegenerateToken: 'agent:regenerateToken',
  agentCopy: 'agent:copy',
  agentRespond: 'agent:respond',
  unlock: 'lock:unlock',
  lockUpdate: 'lock:update',
  updateNow: 'update:now'
} as const

/** send() channels: renderer -> main fire-and-forget */
export const SEND = {
  resultsShown: 'intent:resultsShown',
  newsMute: 'news:mute',
  quoteSub: 'md:sub',
  quoteUnsub: 'md:unsub',
  candleSub: 'md:candleSub',
  candleUnsub: 'md:candleUnsub',
  tsSub: 'md:tsSub',
  tsUnsub: 'md:tsUnsub',
  linkSet: 'link:set',
  linkPick: 'link:pick',
  stage: 'link:stage',
  stageTaken: 'link:stageTaken',
  rendererPerf: 'perf:renderer',
  mark: 'perf:mark',
  panelClosed: 'win:panelClosed',
  edit: 'win:edit',
  copyText: 'win:copyText',
  lockNow: 'lock:now',
  userStateSet: 'ustate:set',
  metricsSub: 'an:metricsSub',
  metricsUnsub: 'an:metricsUnsub',
  surfaceSub: 'an:surfaceSub',
  surfaceUnsub: 'an:surfaceUnsub',
  updateCheck: 'update:check',
  updateAuto: 'update:auto',
  zoomStep: 'win:zoomStep',
  zoomChanged: 'win:zoomChanged',
  draft: 'win:draft',
  deskDone: 'win:deskDone'
} as const

/** main -> renderer events */
export const EVT = {
  quotes: 'md:quotes',
  candles: 'md:candles',
  timesales: 'md:ts',
  account: 'acct:update',
  status: 'status:update',
  link: 'link:update',
  linkPick: 'link:picked',
  stage: 'link:staged',
  stageTaken: 'link:stagedTaken',
  settings: 'settings:update',
  look: 'look:update',
  undo: 'win:undo',
  desk: 'win:desk',
  canMoveBack: 'win:canMoveBack',
  showPanel: 'win:panelShown',
  dockLayout: 'win:dockLayout',
  windowVisible: 'win:visible',
  fullScreen: 'win:fullScreen',
  agentStatus: 'agent:statusUpdate',
  agentApproval: 'agent:approval',
  agentApprovalDone: 'agent:approvalDone',
  lock: 'lock:update',
  userState: 'ustate:update',
  watchlists: 'wl:update',
  alerts: 'alert:update',
  freshness: 'fresh:update',
  unsaved: 'state:unsaved',
  intent: 'intent:update',
  results: 'intent:results',
  news: 'news:update',
  newsSound: 'news:sound',
  showOrders: 'win:showOrders',
  showAlerts: 'win:showAlerts',
  waiting: 'intent:waiting',
  alarm: 'server:alarm',
  metrics: 'an:metrics',
  surface: 'an:surface',
  update: 'update:state'
} as const

/** A candle update; `stale` marks bars from the startup cache. */
export type DesktopCandleUpdate = CandleUpdate & { stale?: boolean }

/** What a press of Cancel would do, reviewed by the server target by target. Confirming its id sends those reviews and nothing else. */
export interface CancelPlan {
  id: string
  items: CancelItem[]
}

export interface TastyApi {
  /** Layout plus everything the first frame needs (one round trip). */
  init(): Promise<DesktopInit>
  saveLayout(layout: unknown): void
  /** `place`: where it was, for Move back */
  popout(seed: PanelSeed, screenX: number, screenY: number, place?: PanelPlace): Promise<void>
  newWindow(): Promise<void>
  /** Puts a panel of a popped-out window back where it came from; `alone` closes the emptied window. False when no other window is left. */
  moveBack(seed: PanelSeed, alone: boolean): Promise<boolean>
  /** Hands a command to another window that has the panel, and brings that to the front. False when none has it. */
  askOtherWindow(kind: PanelKind, command: DeskCommand): Promise<boolean>
  /** A tab was closed here: kept for Reopen. `last`: the window closes with it. */
  panelClosed(panel: PlacedPanel, last: boolean): void
  /** Brings a panel of this kind and link group in another window to the front. False when none has one. */
  showPanel(kind: PanelKind, link: LinkColor): Promise<boolean>
  /** Cut, copy or paste in the field that has the focus. */
  edit(what: 'cut' | 'copy' | 'paste'): void
  copyText(text: string): void

  status(): Promise<ConnectionStatus>
  settings(): Promise<Settings>
  /** Local preferences; `readOnly` is forwarded to the server (which may refuse). */
  updateSettings(patch: Partial<Omit<Settings, 'env'>>): Promise<Settings>
  /** Another look for this computer, in all its windows. */
  setLook(look: Look): Promise<void>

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
  /** tastytrade market metrics (cached ~60 s on the server) */
  metrics(symbols: string[]): Promise<MarketMetrics[]>
  /** `metrics` events for these symbols while subscribed (refcounted per window) */
  subscribeMetrics(symbols: string[]): void
  unsubscribeMetrics(symbols: string[]): void
  /** `surface` events for an underlying while subscribed (refcounted per window) */
  subscribeSurface(symbol: string): void
  unsubscribeSurface(symbol: string): void

  /** The account this app shows (view state; every order names its own account). */
  accountSnapshot(): Promise<AccountSnapshot>
  selectAccount(accountNumber: string): Promise<void>

  /**
   * Dry-run into a server-stored intent: the exact request that would be sent.
   * With `submit` (quick send) it is sent too, but only if it reads exactly as
   * `said`, the words on the button; else it comes back reviewed, not sent.
   */
  preview(p: PreviewParams, said?: string): Promise<OrderIntent>
  /**
   * Send exactly that intent, at most once (retried with the same id if the link drops).
   * Here and below `said` is what the button stood for when it was pressed
   * (shared/terms.ts): if main reads anything else now, nothing is sent.
   */
  submitIntent(p: SubmitParams, said: string): Promise<OrderIntent>
  /** Give up these sends (intent ids), as far as nothing went out: they are never tried again, and an attempt under way is the last. */
  stopSends(ids: string[]): Promise<void>
  /** Every cancel, step 1: the server reviews each target and lists the orders it ends. Sends nothing. */
  planCancels(targets: CancelTarget[]): Promise<CancelPlan>
  /** Step 2: one authorization prompt with those lists, then each review is sent (at most 4 at a time); the server refuses one whose orders changed. A plan works once. */
  cancelOrders(planId: string): Promise<CancelItem[]>
  /** Review another cancel after an unknown one (one of its `cancelAgain`). Sends nothing: show its summary, then submitIntent. */
  reviewCancelAgain(intentId: string, orderId?: string): Promise<OrderIntent>
  /** Recent intents (all devices and agents), newest first. */
  intents(): Promise<OrderIntent[]>
  recheckIntent(intentId: string): Promise<OrderIntent>
  /** `seen`: the `broker.updatedAt` that was on screen (0 without one); anything newer is shown again. */
  acknowledgeIntent(intentId: string, seen: number, outcome: OrderIntent['outcome']): Promise<OrderIntent>
  /** These results were seen: this app shows them nowhere any more. By intent id, or the id a quick send asked with. */
  dismissResults(ids: string[]): Promise<void>
  resultsShown(ids: string[]): void
  /** Clicked: what the line says first leaves it in every window. Orders are shown in a window with an Orders panel, alerts in their list. */
  openNews(ids: string[]): Promise<void>
  /** No sound for orders and alerts on this computer. */
  muteNews(muted: boolean): void

  /** The owner's lists at tastytrade, to import. */
  remoteWatchlists(): Promise<Watchlist[]>
  /** Change the server's watchlists, on every device. Rejects, with the reason, when the change was not saved. */
  editWatchlists(edit: WatchlistEdit): Promise<void>

  /** Say so, once, when the last trade reaches `price`. Rejects, with the reason, when it was not set. Never an order. */
  addAlert(on: Pick<PriceAlert, 'symbol' | 'instrumentType' | 'streamerSymbol' | 'price'>): Promise<PriceAlert>
  moveAlert(id: string, price: number): Promise<PriceAlert>
  removeAlerts(ids: string[]): Promise<void>

  linkState(): Promise<LinkState>
  setLink(color: LinkColor, instrument: Instrument): void
  /** Tell the other windows a newer symbol was asked for in this link group. */
  pickLink(color: LinkColor): void
  stage(order: StagedOrder): void
  /** a ticket took the staged order with this id */
  stageTaken(id: string): void

  subscribeQuotes(symbols: string[]): void
  unsubscribeQuotes(symbols: string[]): void
  subscribeCandles(streamerSymbol: string, period: string, fromTime: number, rth: boolean): void
  unsubscribeCandles(streamerSymbol: string, period: string, rth: boolean): void
  subscribeTimeSales(streamerSymbol: string): void
  unsubscribeTimeSales(streamerSymbol: string): void

  /** Agent access (MCP) on the server: null while not connected. The token itself never reaches the renderer. */
  agentStatus(): Promise<AgentStatus | null>
  updateAgent(patch: Partial<AgentSettings>): Promise<AgentStatus>
  regenerateAgentToken(): Promise<AgentStatus>
  /** Main fetches the token from the server (admin devices only) and writes it, or the Claude Code command, to the clipboard. */
  copyAgent(kind: 'token' | 'command'): Promise<void>
  respondApproval(id: string, approved: boolean, said?: string): Promise<void>

  perf(): Promise<PerfStats>
  reportRendererPerf(stats: { fps: number; longTasks: number; patchApplyMs: number }): void
  /** startup timing (ms epoch) */
  mark(name: StartupMark, at: number): void

  /** App lock: Touch ID (or the macOS password) to unlock. */
  unlock(): Promise<LockState>
  lockNow(): void
  updateLock(patch: Partial<LockSettings>): Promise<LockState>

  /** Look for a newer Tasty Desk now, app and server. `opened`: only to show it, so nothing is downloaded that is not by itself. */
  checkUpdate(opened?: boolean): void
  setAutoUpdate(on: boolean): void
  /** how large everything is drawn, 1 as it comes; a window has its `resize` when it changes */
  zoom(): number
  /** one step larger or smaller, as in the View menu; 0: as it comes. All windows share it, and it is kept. */
  stepZoom(by: -1 | 0 | 1): void
  /** Updates the server, then installs the app's version and opens it. The app does not restart while something would be cut off that is not in `accepted`: that comes back. */
  updateNow(accepted: RestartHold[], only?: UpdateHalf): Promise<RestartHold[]>
  /** Whether this window holds order input that was not sent. */
  setDraft(held: boolean): void

  /** Shared through the server with the owner's other devices; null deletes. */
  setUserState(key: string, value: unknown, source?: unknown): void

  on(evt: 'quotes', cb: (p: QuoteBatch) => void): () => void
  on(evt: 'candles', cb: (p: DesktopCandleUpdate) => void): () => void
  on(evt: 'timesales', cb: (p: TimeSaleUpdate) => void): () => void
  on(evt: 'account', cb: (p: AccountSnapshot) => void): () => void
  on(evt: 'status', cb: (p: ConnectionStatus) => void): () => void
  on(evt: 'link', cb: (p: LinkUpdate) => void): () => void
  on(evt: 'linkPick', cb: (color: LinkColor) => void): () => void
  on(evt: 'stage', cb: (p: StagedOrder) => void): () => void
  on(evt: 'stageTaken', cb: (id: string) => void): () => void
  on(evt: 'settings', cb: (p: Settings) => void): () => void
  on(evt: 'look', cb: (look: Look) => void): () => void
  /** Each is answered with `deskDone(id)`, also one that is ignored: until then main keeps Return and Space from this page. */
  on(evt: 'desk', cb: (command: DeskCommand, id: number) => void): () => void
  deskDone(id: number): void
  /** this window was popped out of one, and there is one to go back to */
  on(evt: 'canMoveBack', cb: (can: boolean) => void): () => void
  on(evt: 'showPanel', cb: (p: { kind: PanelKind; link: LinkColor }) => void): () => void
  /** the dock layout saved for the screens that are back */
  on(evt: 'dockLayout', cb: (layout: unknown) => void): () => void
  /** Edit > Undo or Redo, for what is not text */
  on(evt: 'undo', cb: (what: 'undo' | 'redo') => void): () => void
  on(evt: 'windowVisible', cb: (visible: boolean) => void): () => void
  on(evt: 'agentStatus', cb: (p: AgentStatus) => void): () => void
  on(evt: 'agentApproval', cb: (p: AgentApproval) => void): () => void
  on(evt: 'agentApprovalDone', cb: (id: string) => void): () => void
  on(evt: 'lock', cb: (p: LockState) => void): () => void
  on(evt: 'userState', cb: (p: UserStateEntry) => void): () => void
  on(evt: 'watchlists', cb: (p: WatchlistsView) => void): () => void
  on(evt: 'alerts', cb: (p: AlertsView) => void): () => void
  on(evt: 'freshness', cb: (p: Freshness) => void): () => void
  on(evt: 'unsaved', cb: (unsaved: boolean) => void): () => void
  on(evt: 'intent', cb: (p: OrderIntent) => void): () => void
  on(evt: 'results', cb: (p: OrderResult[]) => void): () => void
  on(evt: 'news', cb: (p: NewsState) => void): () => void
  /** to one window: play the sound of orders and alerts */
  on(evt: 'newsSound', cb: () => void): () => void
  on(evt: 'showOrders', cb: (p: OrdersToShow) => void): () => void
  /** to one window: a reached alert was clicked */
  on(evt: 'showAlerts', cb: () => void): () => void
  /** the sends that stopSends can still give up */
  on(evt: 'waiting', cb: (ids: string[]) => void): () => void
  on(evt: 'alarm', cb: (p: ServerAlarm) => void): () => void
  on(evt: 'metrics', cb: (p: MarketMetrics) => void): () => void
  on(evt: 'surface', cb: (p: VolSurface) => void): () => void
  on(evt: 'update', cb: (p: Updates) => void): () => void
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
  QF_OLD_LAST,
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
