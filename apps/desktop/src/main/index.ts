import { enableCompileCache } from 'node:module'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { app, BrowserWindow, clipboard, ipcMain, Menu, powerMonitor, type IpcMainInvokeEvent, type MenuItemConstructorOptions } from 'electron'
import type { WatchlistEdit } from '@shared/watchlists'
import type { BootState, DesktopInit, Freshness, LockSettings, StartupMark, StartupTimes } from '@shared/desktop'
import { cancelWaiting, unseenCancelResult, unseenFailure, type CancelTarget } from '@shared/cancels'
import { EVT, IPC, SEND, type CancelJobResult, type CancelPlan } from '@shared/ipc'
import type {
  AccountSnapshot,
  AgentApproval,
  AgentSettings,
  AgentStatus,
  Instrument,
  IntentOutcome,
  LinkColor,
  LinkState,
  OrderIntent,
  PanelKind,
  PanelSeed,
  PerfStats,
  Quote,
  Settings,
  StagedOrder
} from '@shared/types'
import { ERR, ORDER_ACTIONS, parsePairingLink, workingOrder, type MethodName, type Params, type PreviewParams, type Result, type RpcError, type SubmitParams, type TastyDeskClient } from '@tasty-desk/protocol'
import { approvalTerms, cancelTerms, CHANGED, intentTerms } from '@shared/terms'
import { DesktopAnalytics } from './analytics'
import { benchEnabled, benchLists, pairBench, runBench } from './bench'
import { StartupCache } from './cache'
import { cancelKey, cancelPrompt, cancelTargets, describeCancels, describeTarget } from './cancels'
import { AppLock, DEFAULT_LOCK, orderPrompt, testHooksEnabled, type Authenticator, type OrderGrant } from './lock'
import { DesktopMarket } from './market'
import { setServerReadOnly, updateAgentSettings } from './protection'
import { ServerLink, type PairInput } from './serverLink'
import { store } from './settings'
import { afterLostAnswer, forgotten, isLocal, localId, notSent, resultSeen, shownIntent, standIn, type SentAction } from './uncertain'
import { UserStateSync } from './userState'
import { WatchlistSync } from './watchlists'
import { WindowManager } from './windows'

// Cache compiled code for modules loaded after this point (ws, dynamic imports).
try {
  enableCompileCache?.()
} catch {
  /* not fatal */
}

const startup: StartupTimes = { launchedAt: process.getCreationTime?.() ?? Date.now(), marks: {} }

// Snappier UI on macOS: keep the GPU compositor busy-free and avoid
// renderer throttling for windows on secondary monitors.
app.commandLine.appendSwitch('disable-renderer-backgrounding')
// Let Chromium suspend animation frames in hidden windows. Quote flushes and
// deadlines still need their timers to run at full speed on every monitor.
app.commandLine.appendSwitch('disable-background-timer-throttling')
// e2e windows often sit behind other windows; keep them painting so tests see real frames.
if (testHooksEnabled()) app.commandLine.appendSwitch('disable-backgrounding-occluded-windows')
app.setName('Tasty Desk')
app.setAboutPanelOptions({
  applicationName: 'Tasty Desk',
  credits: 'Market data and brokerage by tastytrade.'
})

let windows: WindowManager
let link: ServerLink
const EMPTY_ACCOUNT: AccountSnapshot = { accounts: [], positions: [], orders: [] }
/** every account's latest state, from the server's per-account events */
const accounts = new Map<string, AccountSnapshot>()
/** the account this app shows: view state only (orders always carry their account) */
let selected: string | undefined
/** recent order intents (all devices and agents), newest state wins */
const intents = new Map<string, OrderIntent>()
/** agent requests waiting for an answer: what the Touch ID prompt says is approved */
const approvals = new Map<string, AgentApproval>()
const MAX_INTENTS = 300

function shown(): AccountSnapshot {
  if (!selected) return EMPTY_ACCOUNT
  const s = accounts.get(selected)
  if (s) return s
  const any = accounts.values().next().value as AccountSnapshot | undefined
  return any ? { ...EMPTY_ACCOUNT, accounts: any.accounts, accountNumber: selected, selected } : EMPTY_ACCOUNT
}

/** accounts whose shown state came from the startup cache (display only) */
const fromCache = new Set<string>()
/** accounts with an authoritative, loaded snapshot on the current connection */
const liveAccounts = new Set<string>()
/** Last loaded snapshot per account, retained across disconnects. */
const refreshedAt = new Map<string, number>()

/**
 * `live` = from the server (not the startup cache). The first authoritative
 * snapshot always replaces cached data; within one server epoch, events
 * that arrive out of order never go back in seq. Freshness is per account:
 * the desk is live only when the selected account is loaded on this
 * connection (H2).
 */
function noteAccount(s: AccountSnapshot, live = true) {
  const acct = s.accountNumber
  if (!acct) return
  const prev = accounts.get(acct)
  if (!live) {
    if (prev) return
    fromCache.add(acct)
    selected ??= acct
    if (cached.savedAt) refreshedAt.set(acct, cached.savedAt)
  } else {
    const sameEpoch = !!prev && !fromCache.has(acct) && prev.epoch === s.epoch
    if (sameEpoch && (prev!.seq ?? 0) > (s.seq ?? 0)) return
    fromCache.delete(acct)
    if (s.loaded !== false) {
      liveAccounts.add(acct)
      refreshedAt.set(acct, Date.now())
    }
  }
  accounts.set(acct, s)
  if (acct === selected) broadcast(EVT.account, s)
  if (live) {
    updateFreshness()
    cache.touch()
  }
}

const ownWorkingOrder = (i: OrderIntent) => workingOrder(i) && i.principal.kind === 'device' && i.principal.id === link?.client?.deviceId

/** A review that can still be sent. */
const sendable = (i: OrderIntent) => i.outcome === 'reviewed' && Date.now() < i.expiresAt

/** Keep reviews that can be sent, working orders, unknown or in-flight actions, unseen cancel results and late failures through eviction (H10). */
const unresolved = (i: OrderIntent) => sendable(i) || ownWorkingOrder(i) || i.outcome === 'unknown' || i.outcome === 'pending' || unseenFailure(i) || unseenCancelResult(i, link?.client?.deviceId)

/** Store an intent and show it; returns what is shown. */
function noteIntent(raw: OrderIntent): OrderIntent {
  // Acknowledging an unknown outcome is per device: only this device's own
  // acknowledgement hides the warning here; the server never erases it.
  const me = link?.client?.deviceId
  const prev = intents.get(raw.id)
  if (prev && prev.updatedAt > raw.updatedAt) return prev
  // The server's record of a send whose answer was lost: its request id says which.
  const mine = !!me && raw.principal.kind === 'device' && raw.principal.id === me
  const lostSend = mine && raw.clientRequestId && !isLocal(raw.id) ? intents.get(localId(raw.clientRequestId)) : undefined
  const before = prev ?? lostSend
  const i = shownIntent(before, raw, me)
  if (mine && resultSeen(i)) forgetSent(i)
  intents.set(i.id, i)
  if (intents.size > MAX_INTENTS) {
    const oldest = [...intents.values()]
      .filter((x) => !unresolved(x))
      .sort((a, b) => a.updatedAt - b.updatedAt)
      .slice(0, intents.size - MAX_INTENTS)
    for (const o of oldest) intents.delete(o.id)
  }
  broadcast(EVT.intent, i)
  if (lostSend) {
    // Whoever holds the stand-in's id follows it to the record; no late answer about the stand-in undoes that.
    intents.delete(lostSend.id)
    broadcast(EVT.intent, { ...lostSend, acknowledgedAt: Date.now(), replacedBy: i.id, updatedAt: Number.MAX_SAFE_INTEGER })
  }
  return i
}

/** The result of a send is known and seen: nothing to look for after a restart. */
function forgetSent(i: Pick<OrderIntent, 'id' | 'clientRequestId'>) {
  store.dropSent(i.id)
  if (i.clientRequestId) store.dropSent(localId(i.clientRequestId))
}

/** The next version of a stand-in, shown everywhere. */
function noteStandIn(i: OrderIntent, patch: Partial<OrderIntent>): OrderIntent {
  const next = { ...i, ...patch, updatedAt: i.updatedAt + 1 }
  if (intents.has(i.id)) {
    intents.set(i.id, next)
    broadcast(EVT.intent, next)
  }
  return next
}

store.onUnsaved = (unsaved) => broadcast(EVT.unsaved, unsaved)

/** What the server says about an intent, by the id it gave it. */
async function ask(c: TastyDeskClient, id: string, method: 'intents.get' | 'intents.recheck' | 'intents.acknowledge', shown?: { seen: number; outcome?: IntentOutcome }): Promise<OrderIntent> {
  try {
    return noteFrom(c, await c.call(method, method === 'intents.acknowledge' ? { intentId: id, ...shown } : { intentId: id }))
  } catch (e) {
    const i = intents.get(id)
    const gone = i && sameServer(c) && forgotten(i, link.connectionStatus().env, e)
    if (!gone) throw new Error((e as Error).message)
    return noteStandIn(i, gone)
  }
}

/** Ask the server for its record of a send whose answer was lost, by the request id it was sent with. */
async function findRecord(c: TastyDeskClient, i: OrderIntent): Promise<OrderIntent> {
  try {
    return noteFrom(c, await c.call('intents.get', { accountNumber: i.accountNumber, clientRequestId: i.clientRequestId! }))
  } catch (e) {
    // It may have been replaced while we asked.
    const cur = intents.get(i.id) ?? i
    if ((e as RpcError).code !== ERR.notFound) return noteStandIn(cur, { lastCheckAt: Date.now(), lastCheckComplete: false })
    const error = `The server has no record of this ${i.operation === 'cancel' ? 'cancel. If the order is still working, cancel it again.' : 'order. Check Orders before you send it again.'}`
    // This is a result of its own: shown also when the unknown row was dismissed before.
    return noteStandIn(cur, { lastCheckAt: Date.now(), lastCheckComplete: true, error, acknowledgedAt: undefined })
  }
}

let linkState: LinkState = {}
const rendererPerf = new Map<number, { fps: number; longTasks: number; patchApplyMs: number }>()

// ------------------------------------------------------------------ startup cache

const cache = new StartupCache(() => ({
  env: (() => {
    const e = link?.ready ? link.connectionStatus().env : undefined
    return e && e !== 'unknown' ? e : cache.data.env
  })(),
  account: accounts.size ? shown() : undefined,
  savedAt: selected ? refreshedAt.get(selected) ?? 0 : 0,
  ...market.cacheSnapshot(),
  userState: userState.all(),
  pendingUserState: userState.pendingKeys(),
  chartBases: userState.chartBases(),
  watchlists: watchlists.forCache(),
  link: linkState
}))
const cached = cache.data
linkState = { ...(cached.link ?? {}) }
let resumeAt = 0
const market = new DesktopMarket(store.settings.flushIntervalMs, {
  cachedCandles: (key) => cache.candles(key),
  onDirty: () => cache.touch()
})
const analytics = new DesktopAnalytics((id) => windows.syncVisibility(id))
const userState = new UserStateSync(
  { entries: cached.userState, pending: cached.pendingUserState, chartBases: cached.chartBases },
  (e, except) => broadcast(EVT.userState, e, except),
  () => cache.touch()
)
const watchlists = new WatchlistSync(
  { cached: cached.watchlists, own: benchEnabled() ? benchLists() : store.ownLists },
  {
    notify: (v) => {
      broadcast(EVT.watchlists, v)
      cache.touch()
    },
    keepOwn: (own) => {
      store.keepOwnLists(own)
      cache.touch()
    }
  }
)

// ------------------------------------------------------------------ freshness

let freshness: Freshness = { live: false, asOf: cached.savedAt || undefined }

function updateFreshness() {
  const live = !!link?.ready && !!selected && liveAccounts.has(selected) && !fromCache.has(selected)
  const asOf = !live && selected ? refreshedAt.get(selected) : undefined
  if (live === freshness.live && asOf === freshness.asOf) return
  freshness = { live, asOf }
  broadcast(EVT.freshness, freshness)
}

// ------------------------------------------------------------------ app lock

const lock = new AppLock(
  { ...DEFAULT_LOCK, ...(store.lock ?? {}) },
  (s: LockSettings) => store.setLock(s),
  (s) => broadcast(EVT.lock, s)
)

// A renderer owns local tickets, charts, quote IDs and pending approvals. Only
// the next document in each window may interact with the new server.
const reloading = new WeakSet<Electron.WebContents>()
if (cached.account) noteAccount(cached.account, false)

function resetDesk() {
  accounts.clear()
  intents.clear()
  selected = undefined
  liveAccounts.clear()
  fromCache.clear()
  freshness = { live: false }
  refreshedAt.clear()
  linkState = {}
  market.reset()
  analytics.reset()
  userState.reset()
  watchlists.reset()
  cache.reset()
  for (const w of BrowserWindow.getAllWindows()) {
    if (w.isDestroyed()) continue
    reloading.add(w.webContents)
    w.reload()
  }
}

function broadcast(channel: string, payload: unknown, except?: number) {
  for (const w of BrowserWindow.getAllWindows()) {
    if (!w.isDestroyed() && !reloading.has(w.webContents) && w.webContents.id !== except) w.webContents.send(channel, payload)
  }
}

/** Settings as the renderers see them: local preferences plus the server's env and read-only. */
function settingsView(): Settings {
  const st = link.connectionStatus()
  return { ...store.settings, env: st.env, readOnly: st.readOnly }
}

let lastStatusJson = ''
function pushStatus() {
  const st = link.connectionStatus()
  if (!link.ready) liveAccounts.clear()
  updateFreshness()
  const json = JSON.stringify(st)
  if (json === lastStatusJson) return
  lastStatusJson = json
  broadcast(EVT.status, st)
  broadcast(EVT.settings, settingsView())
}

/**
 * Call the server. Errors keep their message so the renderer can show it.
 * Order actions (send, change, cancel) pass the app lock first: Touch ID,
 * every time or once per unlock. Enforced here in main, for every caller.
 */
async function call<M extends MethodName>(method: M, ...args: Params<M> extends void ? [] : [Params<M>]): Promise<Result<M>> {
  const c = link.client
  if (!c) throw new Error('Not paired with a Tasty Desk server. Open Server settings to pair.')
  if (ORDER_ACTIONS.includes(method)) await authorize(`${method}:${JSON.stringify(args[0] ?? null)}`, orderPrompt(method, args[0], intents))
  try {
    const result = await c.call(method, ...args)
    if (c !== link.client) throw new Error('The server connection changed.')
    return result
  } catch (e) {
    throw new Error((e as Error).message)
  }
}

/** The environment order prompts are judged against (fails closed unless it is the simulator). */
const tradingEnv = () => link?.connectionStatus().env

/** A Touch ID grant for exactly one order action (see AppLock.authorize). */
async function authorize(scope: string, what: string): Promise<OrderGrant> {
  const c = client()
  const grant = await lock.authorize(scope, what, tradingEnv())
  if (c !== link.client) throw new Error('The server connection changed.')
  return grant
}

/**
 * Cancels in flight from this app, per target (M1): a second click (from any
 * window) while one is on its way is refused instead of sending another
 * DELETE. The server dedupes too.
 */
const cancelsInFlight = new Set<string>()

/** Is `c` still this app's connection to the same server, as the same device (it may have reconnected)? */
const sameServer = (c: TastyDeskClient) => !!link.client && link.client.url === c.url && link.client.deviceId === c.deviceId

/** Store an intent `c` answered with, unless the app moved to another server meanwhile. */
const noteFrom = (c: TastyDeskClient, i: OrderIntent) => (sameServer(c) ? noteIntent(i) : i)

/**
 * After an order action failed: a definite refusal is an error (nothing was
 * sent); anything else may have gone out, so its intent is shown as unknown.
 */
function lost(c: TastyDeskClient, e: unknown, known: OrderIntent | undefined, action: SentAction): OrderIntent {
  const message = (e as Error).message
  if (notSent(e)) {
    forgetSent(action)
    throw new Error(message)
  }
  return noteFrom(c, afterLostAnswer(known, action, message))
}

/** An order action about to go out through `c`: written down first, so its result is still looked for after a restart. */
function sending(c: TastyDeskClient, a: Omit<SentAction, 'env' | 'deviceId' | 'sentAt'>): SentAction {
  const env = link.connectionStatus().env
  const action = { ...a, sentAt: Date.now(), env: env === 'unknown' ? 'production' : env, deviceId: c.deviceId ?? '' }
  if (sameServer(c)) store.addSent(action)
  return action
}

/** This device's intent sent with that request id, if the server has told us of it. */
const byRequest = (c: TastyDeskClient, clientRequestId: string) => [...intents.values()].find((i) => i.clientRequestId === clientRequestId && i.principal.id === c.deviceId)

/** Send one cancel through `c`, the server it was authorized for. */
async function runCancel(c: TastyDeskClient, t: CancelTarget, grant: OrderGrant): Promise<OrderIntent> {
  const k = cancelKey(t)
  if (cancelsInFlight.has(k)) throw new Error('This order is already being cancelled.')
  cancelsInFlight.add(k)
  const clientRequestId = crypto.randomUUID()
  try {
    grant.assertValid()
    if (!sameServer(c)) throw new Error('This app was paired with another server meanwhile. The cancel was not sent.')
    const action = sending(c, { id: localId(clientRequestId), clientRequestId, accountNumber: t.accountNumber, operation: 'cancel', target: t, summary: [`Cancel ${describeTarget(t, accounts)}`, `Account ${t.accountNumber}`] })
    try {
      return noteFrom(c, await c.cancelOrder({ ...t, clientRequestId }, { beforeRetry: () => grant.assertValid() }))
    } catch (e) {
      return lost(c, e, byRequest(c, clientRequestId), action)
    }
  } finally {
    cancelsInFlight.delete(k)
  }
}

/** The batch each window is confirming: exactly these targets are cancelled, once. */
const cancelPlans = new Map<number, { id: string; client: TastyDeskClient; targets: CancelTarget[]; terms: string }>()

function client() {
  const c = link.client
  if (!c) throw new Error('Not paired with a Tasty Desk server. Open Server settings to pair.')
  return c
}

function setupLink() {
  link = new ServerLink(pushStatus, resetDesk)
  // Sends of an earlier run whose result nobody has seen: unknown again, and looked up on `ready`. Never sent again.
  for (const a of store.sent) intents.set(a.id, standIn(a))
  link.onClient((c) => {
    // Wake → live: the first quotes from a connection made after the wake.
    const born = Date.now()
    c.on('quotes', () => {
      if (!resumeAt || born < resumeAt) return
      startup.marks['resume-live'] = Date.now()
      console.log(`[startup] wake → live quotes ${Date.now() - resumeAt} ms`)
      resumeAt = 0
    })
    // Wait for identity before replaying the old windows' subscriptions.
    market.detach()
    analytics.detach()
    const firstReady = c.on('ready', () => {
      firstReady()
      if (c !== link.client) return
      market.attach(c)
      analytics.attach(c)
    })
    userState.attach(c)
    watchlists.attach(c)
    // The server can accept a connection before the brokerage has accounts.
    // Only the device default (or an existing choice) selects one, never the
    // first account event to arrive. The client emits status after each ready.
    let accountSession: number | undefined
    c.on('status', (s) => {
      if (c !== link.client || s.api !== 'connected' || accountSession === s.sessionId) return
      accountSession = s.sessionId
      void call('account.snapshot')
        .then((a) => {
          if (c !== link.client || accountSession !== s.sessionId) return []
          if (!selected || !accounts.has(selected)) selected = a.accountNumber
          noteAccount(a)
          return call('account.snapshots')
        })
        .then((all) => {
          if (c !== link.client || accountSession !== s.sessionId) return
          for (const a of all) noteAccount(a)
          broadcast(EVT.account, shown())
          updateFreshness()
        })
        .catch(() => {})
    })
    c.on('ready', () => {
      if (c !== link.client) return
      // A new connection: every account needs a fresh snapshot before it counts as live.
      accountSession = undefined
      liveAccounts.clear()
      updateFreshness()
      // Recent intents, and separately every unresolved one however old (H10).
      void call('intents.list', { limit: 100 }).then(
        (list) => {
          for (const i of list.reverse()) noteIntent(i)
        },
        () => {}
      )
      void call('intents.list', { unresolved: true }).then(
        (list) => {
          for (const i of list) noteIntent(i)
        },
        () => {}
      )
      // What this app still shows as open, asked for one by one: it may have
      // ended while we were away, behind any number of newer intents.
      // Wake replaces the SDK client, so it may not know our working orders.
      const tracked = new Set(c.pendingIntents)
      for (const i of [...intents.values()])
        if (isLocal(i.id)) void findRecord(c, i)
        else if (i.outcome === 'unknown' || i.outcome === 'pending' || (i.operation === 'cancel' && cancelWaiting(i)) || (ownWorkingOrder(i) && !tracked.has(i.id)))
          void ask(c, i.id, 'intents.get').catch(() => {})
      pushStatus()
    })
    c.on('account', (a) => c === link.client && noteAccount(a))
    c.on('intent', (i) => c === link.client && noteIntent(i))
    c.on('alarm', (a) => {
      if (c !== link.client) return
      console.error(`[server alarm] ${a.message}`)
      broadcast(EVT.alarm, a)
    })
    c.on('agentStatus', (a) => c === link.client && broadcast(EVT.agentStatus, a))
    c.on('approval', (a) => {
      if (c !== link.client) return
      approvals.set(a.id, a)
      broadcast(EVT.agentApproval, a)
      const w = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows().find((x) => !x.isDestroyed() && x.isVisible())
      if (w && !w.isDestroyed()) {
        if (w.isMinimized()) w.restore()
        w.flashFrame(true)
        setTimeout(() => !w.isDestroyed() && w.flashFrame(false), 10_000)
      }
    })
    c.on('approvalDone', ({ id }) => {
      if (c !== link.client) return
      approvals.delete(id)
      broadcast(EVT.agentApprovalDone, id)
    })
  })
}

/** Without a server, agent settings show as off and read-only. */
function offlineAgentStatus(): AgentStatus {
  return {
    settings: {
      enabled: false,
      port: 0,
      permissions: { 'market:read': false, 'account:read': false, 'orders:read': false, 'orders:preview': false, 'orders:place': false, 'orders:modify': false },
      requireApproval: true,
      maxNotional: 0,
      allowedInstrumentTypes: [],
      maxActionsPerMinute: 10,
      accounts: []
    },
    running: false,
    error: 'Not connected to a Tasty Desk server',
    url: '',
    forceReadOnly: false,
    audit: [],
    canAdmin: false
  }
}

function handle<A extends unknown[], R>(channel: string, fn: (e: IpcMainInvokeEvent, ...args: A) => R | Promise<R>) {
  ipcMain.handle(channel, async (e, ...args) => {
    if (channel === IPC.init) reloading.delete(e.sender)
    else if (reloading.has(e.sender)) throw new Error('The server changed.')
    return fn(e, ...(args as A))
  })
}

function bootState(): BootState {
  const quotes = new Map<string, Quote>(Object.entries(cache.data.quotes))
  for (const [s, q] of market.liveQuoteEntries()) quotes.set(s, q)
  return {
    status: link.connectionStatus(),
    settings: settingsView(),
    account: shown(),
    link: linkState,
    agent: link.ready ? null : offlineAgentStatus(),
    quotes: [...quotes],
    userState: userState.all(),
    watchlists: watchlists.view(),
    freshness,
    lock: lock.state(),
    unsaved: store.unsaved,
    testHooks: testHooksEnabled()
  }
}

function registerIpc() {
  handle(IPC.init, (e): DesktopInit => ({ ...windows.initFor(e.sender.id), boot: bootState() }))
  ipcMain.on(IPC.saveLayout, (e, layout: unknown) => {
    windows.saveLayout(e.sender.id, layout)
    const panels = (layout as { panels?: Record<string, unknown> } | null)?.panels
    if (panels && Object.keys(panels).length === 0) windows.closeIfEmpty(e.sender.id)
  })
  handle(IPC.popout, (_e, seed: PanelSeed, x: number, y: number) => {
    windows.create(undefined, [seed], { x, y })
  })
  handle(IPC.newWindow, () => {
    windows.create(undefined, [{ component: 'watchlist' }])
  })

  handle(IPC.status, () => link.connectionStatus())
  handle(IPC.settingsGet, () => settingsView())
  handle(IPC.settingsSet, async (_e, patch: Partial<Settings>) => {
    const { env: _env, readOnly, ...rest } = patch ?? {}
    // Refused before anything is saved: no protection changes while locked, and a declined one changes nothing.
    if (readOnly !== undefined || rest.confirmOrders !== undefined) lock.assertUnlocked()
    try {
      if (typeof readOnly === 'boolean' && readOnly !== link.connectionStatus().readOnly) await setServerReadOnly(lock, client(), readOnly)
      if (Object.keys(rest).length) store.updateSettings(rest)
      if (rest.flushIntervalMs) market.setFlushInterval(rest.flushIntervalMs)
    } finally {
      lastStatusJson = ''
      pushStatus()
    }
    return settingsView()
  })

  handle(IPC.serverStatus, () => link.status())
  handle(IPC.serverPair, (_e, input: PairInput) => link.pair(input ?? {}))
  handle(IPC.serverForget, () => {
    market.detach()
    analytics.detach()
    userState.detach()
    watchlists.detach()
    link.forget()
    return link.status()
  })
  handle(IPC.serverReconnect, async () => {
    await link.reconnect()
    return link.status()
  })

  handle(IPC.resolve, (_e, input: string) => call('symbols.resolve', { input }))
  handle(IPC.search, (_e, query: string) => call('symbols.search', { query }))
  handle(IPC.chain, (_e, underlying: Instrument) => call('chain.get', { underlying }))
  handle(IPC.metrics, (_e, symbols: string[]) => call('market.metrics', { symbols: Array.isArray(symbols) ? symbols.slice(0, 100).map(String) : [] }))
  const symList = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.length > 0 && x.length <= 32).slice(0, 100) : [])
  const sym = (v: unknown) => (typeof v === 'string' && v.length > 0 && v.length <= 32 ? v : '')
  ipcMain.on(SEND.metricsSub, (e, s: unknown) => !reloading.has(e.sender) && analytics.subscribeMetrics(e.sender, symList(s)))
  ipcMain.on(SEND.metricsUnsub, (e, s: unknown) => analytics.unsubscribeMetrics(e.sender, symList(s)))
  ipcMain.on(SEND.surfaceSub, (e, s: unknown) => !reloading.has(e.sender) && sym(s) && analytics.subscribeSurface(e.sender, sym(s)))
  ipcMain.on(SEND.surfaceUnsub, (e, s: unknown) => sym(s) && analytics.unsubscribeSurface(e.sender, sym(s)))
  handle(IPC.accountSnapshot, () => shown())
  handle(IPC.selectAccount, async (_e, accountNumber: string) => {
    const acct = String(accountNumber)
    // The server checks the account is on the login and remembers this device's choice.
    await call('account.select', { accountNumber: acct })
    selected = acct
    if (!accounts.has(acct) || !liveAccounts.has(acct)) noteAccount(await call('account.snapshot', { accountNumber: acct }))
    broadcast(EVT.account, shown())
    updateFreshness()
  })

  // Orders (protocol v2): preview into a server-stored intent, then submit
  // that intent. Every call names its account; nothing is rebuilt here.
  handle(IPC.preview, async (_e, { submit, ...p }: PreviewParams, said?: string) => {
    const i = noteIntent(await call('orders.preview', p))
    // An older server would send it whatever is held by then.
    if (p.closes && i.outcome === 'reviewed' && !i.effects) throw new Error('This server cannot check that the order still closes the position. Nothing was sent. Update the server.')
    // Quick send (simulator and sandbox only): the stored order goes out if it is what the button said. A retry finds it already sent.
    const send = submit && i.outcome === 'reviewed' && (i.env === 'mock' || i.env === 'sandbox') && intentTerms(i, []) === said
    return send ? submitIntent({ intentId: i.id, accountNumber: i.accountNumber }, said) : i
  })
  const allOrders = () => [...accounts.values()].flatMap((a) => a.orders)
  /** What the button stood for when it was pressed must be what goes out now. (Every button says it; only a script may leave it out.) */
  const assertSaid = (said: string | undefined, now: string) => {
    if (said !== undefined && said !== now) throw new Error(CHANGED)
  }
  /** The review to send, asked from the server if it is not at hand. */
  const review = async (id: string): Promise<OrderIntent> => {
    const at = intents.get(id)
    if (at) return at
    const c = client()
    try {
      return noteFrom(c, await c.call('intents.get', { intentId: id }))
    } catch (e) {
      throw new Error((e as RpcError).code === ERR.notFound ? 'The server has no record of this review. Nothing was sent. Review it again.' : 'This review could not be checked with the server. Nothing was sent. Try again.')
    }
  }
  const submitIntent = async (p: SubmitParams, said?: string) => {
    const c = client()
    const target = { intentId: String(p.intentId), accountNumber: String(p.accountNumber) }
    const known = await review(target.intentId)
    if (c !== link.client) throw new Error('The server connection changed.')
    assertSaid(said, intentTerms(known, allOrders()))
    // Same gate as every order action: refused while locked, Touch ID per
    // policy, and the grant is for THIS intent only.
    const grant = await authorize(`intent:${target.intentId}`, orderPrompt('orders.submit', p, new Map([[known.id, known]])))
    grant.assertValid()
    const action = sending(c, {
      id: target.intentId,
      accountNumber: target.accountNumber,
      operation: known.operation,
      summary: known.summary,
      target: { accountNumber: target.accountNumber, orderId: known.targetOrderId, complexOrderId: known.targetComplexOrderId }
    })
    try {
      // The SDK retries with the same intent id across reconnects (never sends
      // twice), and only while the grant holds (locking stops it).
      return noteFrom(c, await c.submitIntent(target, { beforeRetry: () => grant.assertValid() }))
    } catch (e) {
      return lost(c, e, intents.get(target.intentId) ?? known, action)
    }
  }
  handle(IPC.submitIntent, (_e, p: SubmitParams, said?: string) => submitIntent(p, said))
  handle(IPC.cancelOrder, async (_e, p: CancelTarget, said?: string) => {
    const c = client()
    const [t] = cancelTargets([p])
    assertSaid(said, cancelTerms([t], allOrders()))
    if (cancelsInFlight.has(cancelKey(t))) throw new Error('This order is already being cancelled.')
    return runCancel(c, t, await authorize(`cancel:${cancelKey(t)}`, cancelPrompt([t], accounts)))
  })
  // Cancel All and brackets, step 1: what exactly will be cancelled, in main's words.
  handle(IPC.planCancels, (e, raw: unknown): CancelPlan => {
    const targets = cancelTargets(raw)
    if (!targets.length) throw new Error('Nothing to cancel.')
    const plan = { id: crypto.randomUUID(), client: client(), targets, terms: cancelTerms(targets, allOrders()) }
    cancelPlans.set(e.sender.id, plan)
    return { id: plan.id, terms: plan.terms, ...describeCancels(targets, accounts) }
  })
  // Step 2: the confirmed plan, once. One prompt with the same list, one grant for exactly that batch.
  handle(IPC.cancelOrders, async (e, planId: string): Promise<CancelJobResult[]> => {
    const plan = cancelPlans.get(e.sender.id)
    if (!plan || plan.id !== planId) throw new Error('This list of cancels is out of date. Nothing was sent; try again.')
    cancelPlans.delete(e.sender.id)
    const { client: c, targets } = plan
    assertSaid(plan.terms, cancelTerms(targets, allOrders()))
    const out: CancelJobResult[] = targets.map((t) => ({ label: describeTarget(t, accounts) }))
    const grant = await authorize(`cancel-batch:${targets.map(cancelKey).sort().join(',')}`, cancelPrompt(targets, accounts))
    let next = 0
    const worker = async () => {
      while (next < targets.length) {
        const n = next++
        try {
          out[n].intent = await runCancel(c, targets[n], grant)
        } catch (err) {
          out[n].error = (err as Error).message
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(4, targets.length) }, worker))
    // as they are now: the first may have changed while the last was sent
    for (const r of out) if (r.intent) r.intent = intents.get(r.intent.id) ?? r.intent
    return out
  })
  // Another cancel after an unknown one: the server reviews it (nothing is
  // sent), the owner confirms its summary, then it goes through submitIntent.
  handle(IPC.reviewCancelAgain, async (_e, id: string, orderId?: string) => {
    const c = client()
    const first = intents.get(String(id))
    // one of the server's choices, exactly: the whole group has no orderId
    if (!first?.cancelAgain?.some((x) => x.orderId === orderId)) throw new Error('Another cancel is not possible right now. Recheck the first one.')
    return noteFrom(c, await call('orders.cancelAgain', { accountNumber: first.accountNumber, intentId: first.id, orderId, clientRequestId: crypto.randomUUID() }))
  })
  handle(IPC.intents, () => [...intents.values()].sort((a, b) => b.createdAt - a.createdAt))
  handle(IPC.recheckIntent, async (_e, id: string) => {
    const local = isLocal(String(id)) ? intents.get(String(id)) : undefined
    return local ? findRecord(client(), local) : ask(client(), String(id), 'intents.recheck')
  })
  handle(IPC.acknowledgeIntent, async (_e, id: string, seen: number, outcome?: IntentOutcome) => {
    const i = intents.get(String(id))
    if (!i || !(isLocal(i.id) || i.gone)) return ask(client(), String(id), 'intents.acknowledge', { seen: Number(seen), outcome })
    // Unknown: only hidden, its record is still looked for. The server has no record of it: known, and now seen.
    const hidden = noteStandIn(i, { acknowledgedAt: Date.now() })
    if (i.gone || i.lastCheckComplete) {
      intents.delete(i.id)
      forgetSent(i)
    }
    return hidden
  })
  handle(IPC.remoteWatchlists, () => call('watchlists.remote'))
  handle(IPC.editWatchlists, (_e, edit: WatchlistEdit) => watchlists.edit(edit))

  handle(IPC.agentStatus, () => (link.ready ? call('agent.status') : offlineAgentStatus()))
  handle(IPC.agentUpdate, (_e, patch: Partial<AgentSettings>) => updateAgentSettings(lock, client(), patch ?? {}))
  handle(IPC.agentRegenerateToken, () => {
    lock.assertUnlocked()
    return call('agent.regenerateToken')
  })
  handle(IPC.agentCopy, async (_e, kind: 'token' | 'command') => {
    lock.assertUnlocked()
    // The token goes from the server straight to the clipboard; never to a renderer.
    const { token, url } = await call('agent.token')
    clipboard.writeText(kind === 'token' ? token : `claude mcp add --transport http tasty-desk ${url} --header "Authorization: Bearer ${token}"`)
  })
  handle(IPC.agentRespond, async (_e, id: string, approved: boolean, said?: string) => {
    // Approving an agent's order is placing it.
    if (approved === true) {
      const a = approvals.get(String(id))
      if (!a) throw new Error('This request is no longer waiting for an answer.')
      assertSaid(said, approvalTerms(a))
      await authorize(`approval:${a.id}`, `approve an agent's order action: ${a.title}: ${a.lines.join('; ')}`)
    }
    await call('approvals.respond', { id: String(id), approved: approved === true })
  })

  handle(IPC.linkGet, () => linkState)
  ipcMain.on(SEND.linkSet, (e, color: LinkColor, inst: Instrument) => {
    if (reloading.has(e.sender) || color === 'none') return
    linkState[color] = inst
    broadcast(EVT.link, linkState)
    cache.touch()
  })
  ipcMain.on(SEND.linkPick, (e, color: LinkColor) => {
    for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed() && w.webContents !== e.sender) w.webContents.send(EVT.linkPick, color)
  })
  ipcMain.on(SEND.stage, (e, order: StagedOrder) => {
    if (reloading.has(e.sender)) return
    // Staged orders go to the sender's window first (ticket in same window),
    // and to all windows so a ticket on another monitor in the same color picks it up.
    broadcast(EVT.stage, { ...order, origin: e.sender.id })
  })
  // The ticket may be in another window than the panel that staged.
  ipcMain.on(SEND.stageTaken, (_e, id: string) => broadcast(EVT.stageTaken, id))

  ipcMain.on(SEND.quoteSub, (e, syms: string[]) => !reloading.has(e.sender) && market.subscribeQuotes(e.sender, syms))
  ipcMain.on(SEND.quoteUnsub, (e, syms: string[]) => market.unsubscribeQuotes(e.sender, syms))
  ipcMain.on(SEND.candleSub, (e, sym: string, period: string, from: number, rth: boolean) => !reloading.has(e.sender) && market.subscribeCandles(e.sender, sym, period, from, rth))
  ipcMain.on(SEND.candleUnsub, (e, sym: string, period: string, rth: boolean) => market.unsubscribeCandles(e.sender, sym, period, rth))
  ipcMain.on(SEND.tsSub, (e, sym: string) => !reloading.has(e.sender) && market.subscribeTimeSales(e.sender, sym))
  ipcMain.on(SEND.tsUnsub, (e, sym: string) => market.unsubscribeTimeSales(e.sender, sym))

  ipcMain.on(SEND.userStateSet, (e, key: unknown, value: unknown, source?: unknown) => {
    if (reloading.has(e.sender) || typeof key !== 'string' || !/^[A-Za-z0-9._:/-]{1,128}$/.test(key)) return
    userState.set(key, value === undefined ? null : value, e.sender.id, source)
  })

  handle(IPC.unlock, () => lock.unlock())
  handle(IPC.lockUpdate, (_e, patch: Partial<LockSettings>) => lock.update(patch ?? {}))
  ipcMain.on(SEND.lockNow, () => lock.lockNow('manual'))

  ipcMain.on(SEND.mark, (_e, name: StartupMark, at: number) => {
    if (startup.marks[name] || typeof at !== 'number') return
    startup.marks[name] = at
    console.log(`[startup] ${name} ${Math.round(at - startup.launchedAt)} ms after launch`)
    // Touch ID right away at launch, once something is on screen behind it.
    if (name === 'first-content' && lock.isLocked) void lock.unlock()
  })

  ipcMain.on(SEND.rendererPerf, (e, s: { fps: number; longTasks: number; patchApplyMs: number }) => rendererPerf.set(e.sender.id, s))
  handle(IPC.perf, (): PerfStats => {
    const metrics = app.getAppMetrics()
    const procs = metrics.map((m) => ({ type: m.type, cpu: m.cpu.percentCPUUsage, memMB: m.memory.workingSetSize / 1024 }))
    const main = metrics.find((m) => m.type === 'Browser')
    return {
      ...market.stats,
      subscriptions: market.subscriptionCount,
      mainCpu: main?.cpu.percentCPUUsage ?? 0,
      mainMemMB: (main?.memory.workingSetSize ?? 0) / 1024,
      totalMemMB: procs.reduce((a, p) => a + p.memMB, 0),
      processes: procs
    }
  })
}

/**
 * Provisioning (also used by tests and the benchmark): TASTY_DESK_PAIR=<tastydesk:// link>
 * pairs at startup unless this app is already paired with that server.
 */
async function autoPair() {
  const linkText = process.env.TASTY_DESK_PAIR
  if (!linkText) return false
  try {
    const l = parsePairingLink(linkText)
    if (store.server?.url === l.url) return false
    await link.pair({ link: linkText, name: process.env.TASTY_DESK_DEVICE_NAME })
    return true
  } catch (e) {
    console.error('[server] automatic pairing failed:', (e as Error).message)
    return false
  }
}

/**
 * e2e hooks (TASTY_DESK_TEST_HOOKS=1, unpackaged builds only): a scripted
 * Touch ID, a way to lock and to simulate waking from sleep, startup marks.
 */
function installTestHooks() {
  if (!testHooksEnabled()) return
  const t = {
    auth: (process.env.TASTY_DESK_TEST_AUTH || 'allow') as 'allow' | 'deny' | 'wait',
    prompts: [] as string[],
    idleSeconds: 0,
    settle: null as null | ((ok: boolean) => void),
    client: () => link.client,
    startup: () => startup,
    lockNow: () => lock.lockNow('manual'),
    resume: () => powerMonitor.emit('resume')
  }
  const auth: Authenticator = (reason) => {
    t.prompts.push(reason)
    if (t.auth === 'allow') return Promise.resolve({ ok: true })
    if (t.auth === 'deny') return Promise.resolve({ ok: false, error: 'Cancelled' })
    return new Promise((res) => {
      t.settle = (ok) => {
        t.settle = null
        res(ok ? { ok: true } : { ok: false, error: 'Cancelled' })
      }
    })
  }
  lock.setAuthenticator(auth)
  // The real idle time is the whole Mac's; tests drive it explicitly.
  lock.setIdleSource(() => t.idleSeconds)
  ;(globalThis as Record<string, unknown>).__tastyTest = t
}

const PANEL_MENU: [PanelKind, string, string][] = [
  ['watchlist', 'Watchlist', 'CmdOrCtrl+1'],
  ['chart', 'Chart', 'CmdOrCtrl+2'],
  ['chain', 'Option Chain', 'CmdOrCtrl+3'],
  ['ticket', 'Order Ticket', 'CmdOrCtrl+4'],
  ['positions', 'Positions', 'CmdOrCtrl+5'],
  ['orders', 'Orders', 'CmdOrCtrl+6'],
  ['account', 'Account', 'CmdOrCtrl+7'],
  ['timesales', 'Time & Sales', 'CmdOrCtrl+8'],
  ['surface', 'Vol Surface', 'CmdOrCtrl+9']
]

function buildMenu() {
  const template: MenuItemConstructorOptions[] = [
    { role: 'appMenu' },
    {
      label: 'File',
      submenu: [
        { label: 'New Window', accelerator: 'CmdOrCtrl+N', click: () => windows.create(undefined, [{ component: 'watchlist' }]) },
        { type: 'separator' },
        { label: 'Lock Tasty Desk', accelerator: 'CmdOrCtrl+Shift+L', click: () => lock.lockNow('manual') },
        { type: 'separator' },
        { role: 'close' }
      ]
    },
    { role: 'editMenu' },
    {
      label: 'Panels',
      submenu: PANEL_MENU.map(([component, label, accelerator]) => ({
        label,
        accelerator,
        click: () => windows.addPanelToFocused({ component })
      }))
    },
    {
      label: 'View',
      submenu: [{ role: 'reload' }, { role: 'toggleDevTools' }, { type: 'separator' }, { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { type: 'separator' }, { role: 'togglefullscreen' }]
    },
    { role: 'windowMenu' }
  ]
  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}

app.whenReady().then(async () => {
  // Packaged builds get the icon from the bundle; show it in dev too.
  if (!app.isPackaged && process.platform === 'darwin') {
    const icon = join(import.meta.dirname, '../../../../assets/icon.png')
    if (existsSync(icon)) app.dock?.setIcon(icon)
  }
  windows = new WindowManager()
  setupLink()
  registerIpc()
  installTestHooks()
  if (benchEnabled()) {
    buildMenu()
    try {
      await pairBench(link, autoPair)
    } catch (e) {
      console.error(`[bench] ${(e as Error).message}`)
      return app.exit(1)
    }
    process.env.TASTY_PERF = '1'
    void runBench(windows, () => market)
    return
  }
  lock.start()
  // Start key decryption + WebSocket connect in parallel with window creation,
  // and build the native menu right after windows are queued.
  const linkBoot = autoPair().then((paired) => (paired ? undefined : link.start()))
  windows.restore()
  setImmediate(buildMenu)
  await linkBoot

  powerMonitor.on('resume', () => {
    // Sockets are usually dead after sleep; reconnect promptly.
    resumeAt = Date.now()
    startup.marks.resume = resumeAt
    void link.reconnect()
  })

  app.on('activate', () => {
    if (!BrowserWindow.getAllWindows().length) windows.restore()
  })
})

app.on('before-quit', () => {
  link?.client?.close()
  windows?.setQuitting()
  store.flush()
  void cache.write(true)
})

app.on('window-all-closed', () => {
  // Trading desks are usually closed on purpose; quit fully like TWS.
  app.quit()
})
