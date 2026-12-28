import { enableCompileCache } from 'node:module'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { app, autoUpdater, BrowserWindow, clipboard, ipcMain, Menu, nativeTheme, powerMonitor, type IpcMainInvokeEvent, type MenuItemConstructorOptions, type WebContents } from 'electron'
import type { WatchlistEdit } from '@shared/watchlists'
import type { BootState, DesktopInit, Freshness, LockSettings, OrdersToShow, StartupMark, StartupTimes } from '@shared/desktop'
import { cancelLabel, cancelWaiting, sendFailure, unseenCancelResult, unseenFailure, type CancelItem } from '@shared/cancels'
import { EVT, IPC, SEND, type CancelPlan, type LinkUpdate } from '@shared/ipc'
import { asLook, lookOf } from '@shared/looks'
import { ofFirst, type NewsItem } from '@shared/orderNews'
import { MENU_KEYS, PANEL_KEYS } from '@shared/shortcuts'
import type { DeskCommand, PanelPlace, PlacedPanel } from '@shared/desk'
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
  PriceAlert,
  Quote,
  Settings,
  StagedOrder
} from '@shared/types'
import { ERR, ORDER_ACTIONS, parsePairingLink, STOPPED, workingOrder, type MethodName, type Params, type PreviewParams, type Result, type RpcError, type SubmitParams, type TastyDeskClient } from '@tasty-desk/protocol'
import { orderResults, resultFadeAt, resultVerdict, type OrderResult } from '@shared/results'
import { approvalTerms, CHANGED, intentTerms } from '@shared/terms'
import { isNewer, serverFailed, serverUnsure, stuck, toUpdate, type RestartHold, type UpdateHalf, type Updates, type UpdateState } from '@shared/update'
import { bracketExits } from '@tasty-desk/core/brackets'
import { unconfirmedText } from '@tasty-desk/core/orderStatus'
import { orderWords } from '@tasty-desk/core/orderWords'
import { keepTakenOn } from '@tasty-desk/core/replaced'
import { AlertSync } from './alerts'
import { DesktopAnalytics } from './analytics'
import { benchEnabled, benchLists, pairBench, runBench } from './bench'
import { StartupCache } from './cache'
import { cancelPrompt, cancelTargets, fourAtATime } from './cancels'
import { AppLock, DEFAULT_LOCK, orderPrompt, testHooksEnabled, type Authenticator, type OrderGrant, type Press } from './lock'
import { DesktopMarket } from './market'
import { OrderNews } from './news'
import { setServerReadOnly, updateAgentSettings, whileUnlocked } from './protection'
import { debuggerRequested, startupPairingLink } from './release'
import { ServerLink, type PairInput } from './serverLink'
import { ServerUpdateSync } from './serverUpdate'
import { store } from './settings'
import { afterLostAnswer, followed, keptSend, noRecord, notSent, oldRequest, seenLost, sentAction, sentTo, shownIntent, standIn, type SentAction } from './uncertain'
import { systemUpdates, Updater, updateSource, type UpdaterDeps } from './updates'
import { UserStateSync } from './userState'
import { WatchlistSync } from './watchlists'
import { WindowManager } from './windows'

// Cache compiled code for modules loaded after this point (ws, dynamic imports).
try {
  enableCompileCache?.()
} catch {
  /* not fatal */
}

// A release build is not driven from outside: it quits before it opens a window or its server connection.
if (debuggerRequested()) {
  console.error('Tasty Desk does not run with remote debugging.')
  app.exit(1)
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
  credits: 'Market data and brokerage by tastytrade. Not affiliated with tastytrade, Inc. Trading involves risk.'
})

let windows: WindowManager
let link: ServerLink
const EMPTY_ACCOUNT: AccountSnapshot = { accounts: [], positions: [], orders: [] }
/** every account's latest state, from the server's per-account events */
const accounts = new Map<string, AccountSnapshot>()
/** orders that took the place of another and were seen working (`keepTakenOn`) */
const takenOn = new Set<string>()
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
  s = { ...s, orders: keepTakenOn(takenOn, s.orders) }
  accounts.set(acct, s)
  if (live && s.loaded !== false) news.follow(s)
  if (acct === selected) broadcast(EVT.account, s)
  if (live) {
    lookAtExits()
    news.look()
    updateFreshness()
    cache.touch()
  }
}

const ownWorkingOrder = (i: OrderIntent) => workingOrder(i) && !!i.own

/** What this computer sent to the server it is paired with, and still follows. */
const sentHere = () => sentTo(store.sent, store.server?.serverId)

/** A review that can still be sent. */
const sendable = (i: OrderIntent) => i.outcome === 'reviewed' && Date.now() < i.expiresAt

/** Keep reviews that can be sent, working orders, unknown or in-flight actions, unseen cancel results and late failures through eviction (H10). */
const unresolved = (i: OrderIntent) => sendable(i) || ownWorkingOrder(i) || i.outcome === 'unknown' || i.outcome === 'pending' || unseenFailure(i) || unseenCancelResult(i) || !!i.lostExits

/** Store an intent and show it; returns what is shown. */
function noteIntent(raw: OrderIntent): OrderIntent {
  // Acknowledging an unknown outcome is per device: only this device's own
  // acknowledgement hides the warning here; the server never erases it.
  const me = link?.client?.deviceId
  const prev = intents.get(raw.id)
  if (prev && prev.updatedAt > raw.updatedAt) return prev
  const i = { ...shownIntent(prev, raw, me, sentHere().find((a) => a.id === raw.id)), stopped: givenUp.has(raw.id) || undefined }
  if (i.own) store.updateSent(i.id, (a) => keptSend(a, i, store.server?.serverId))
  intents.set(i.id, i)
  if (i.outcome === 'unknown' && raw.outcome === 'reviewed') {
    unsettled.add(i.id)
    askAgain()
  } else unsettled.delete(i.id)
  if (intents.size > MAX_INTENTS) {
    const oldest = [...intents.values()]
      .filter((x) => !unresolved(x))
      .sort((a, b) => a.updatedAt - b.updatedAt)
      .slice(0, intents.size - MAX_INTENTS)
    for (const o of oldest) intents.delete(o.id)
  }
  broadcast(EVT.intent, i)
  noteResult(prev, i)
  if (i.operation !== 'place') lookAtExits()
  news.look()
  return i
}

/** Lost sends of which the server has only the review: not sent so far, but until the server says that it expired they still may be. */
const unsettled = new Set<string>()
const ASK_AGAIN_MS = 5000
let askTimer: NodeJS.Timeout | undefined
/** Read them again every few seconds until the server settles each. Not while locked or offline: unlocking and the next connection go on with it. */
function askAgain() {
  if (askTimer || !unsettled.size || lock.isLocked || link.client?.state !== 'ready') return
  askTimer = setTimeout(async () => {
    askTimer = undefined
    const c = link.client
    if (lock.isLocked || c?.state !== 'ready') return
    const ids = [...unsettled].filter((id) => intents.get(id)?.outcome === 'unknown')
    // what is still not settled comes back with its answer
    unsettled.clear()
    await fourAtATime(ids, async (id) => {
      await ask(c, id, 'intents.get').catch(() => unsettled.add(id))
    })
    askAgain()
  }, ASK_AGAIN_MS)
}

/** Has everything the server knows of the actions so far arrived on this connection? */
let listed = false
/** and was none of it missed? Only then is a bracket that needs nothing more forgotten. */
let allRead = false
let looking = false
let lookAgain: NodeJS.Timeout | undefined
/**
 * Which exits of the brackets sent from here are gone, after anything that may say so
 * or explain it: their own state, a change or a cancel, the account's orders.
 * Once for all that came together, and only while all of it is here: a working
 * exit is one the account lists.
 */
function lookAtExits() {
  if (looking) return
  looking = true
  queueMicrotask(() => {
    looking = false
    clearTimeout(lookAgain)
    if (!listed) return
    let wait = 0
    for (const a of sentHere()) {
      const i = intents.get(a.id)
      // a stand-in does not say what was asked for
      if (a.operation !== 'bracket' || !i?.request || !liveAccounts.has(i.accountNumber)) continue
      const x = bracketExits(i, { orders: accounts.get(i.accountNumber)?.orders ?? [], intents: intents.values() }, a.exits)
      wait = wait && x.wait ? Math.min(wait, x.wait) : wait || x.wait
      const next = followed(a, x, allRead)
      store.updateSent(a.id, () => next)
      showLost(i, next?.lost)
    }
    if (wait) lookAgain = setTimeout(lookAtExits, wait)
  })
}

const news = new OrderNews({
  seen: () => (listed ? { accounts: [...accounts.values()].filter((s) => liveAccounts.has(s.accountNumber!)), intents: [...intents.values()] } : undefined),
  reported: (n) =>
    orderResults(resultsHere(), intents).some((r) => r.kind === 'bad' && r.accountNumber === n.accountNumber &&
      r.ids.some((id) => intents.get(id)?.broker?.orders.some((o) => o.id === n.orderId))),
  env: () => link.connectionStatus().env,
  // A Mac that shows its lock screen keeps its front window. Just started and locked, someone is about to unlock it.
  away: () => screenLocked || (lock.isLocked && lock.state().reason !== 'launch') || !BrowserWindow.getFocusedWindow(),
  changed: (state) => broadcast(EVT.news, state),
  sound: () => {
    const all = windows.all().filter((w) => !w.isDestroyed() && !reloading.has(w.webContents))
    ;(all.find((w) => w.isFocused()) ?? all[0])?.webContents.send(EVT.newsSound)
  },
  open: (items) => void openNews(items)
})
let screenLocked = false

/** Shows the orders of one account, or the alerts: what the first is of. The rest stays in the line. */
async function openNews(items: NewsItem[], from?: number) {
  const shown = ofFirst(items)
  news.dismiss(shown.map((n) => n.id))
  if (shown[0].kind === 'alert') showAlerts(from)
  else await showOrders({ accountNumber: shown[0].accountNumber, orderIds: shown.map((n) => n.orderId) }, from)
}

/** asked for behind the lock: shown once it opens */
let showUnlocked: (() => void) | undefined
/** Bring a window with an Orders panel to the front, on these orders. `from`: the window that asks. */
async function showOrders(to: OrdersToShow, from?: number) {
  showUnlocked = lock.isLocked ? () => void showOrders(to) : undefined
  if (showUnlocked) void lock.unlock()
  // An account that cannot be read now stays as it is: its orders are then not found, and Orders opens all the same.
  else if (to.accountNumber !== selected) await selectAccount(to.accountNumber).catch(() => {})
  bringUp(windows.withPanel('orders', from), EVT.showOrders, to)
}

/** Bring a window to the front with the list of price alerts open. */
function showAlerts(from?: number) {
  showUnlocked = lock.isLocked ? () => showAlerts() : undefined
  if (showUnlocked) void lock.unlock()
  const all = windows.all()
  bringUp(all.find((w) => w.webContents.id === from) ?? all.find((w) => w.isFocused()) ?? all[0], EVT.showAlerts)
}

function bringUp(w: BrowserWindow | undefined, channel: string, payload?: unknown) {
  if (!w) return
  if (w.isMinimized()) w.restore()
  w.show()
  w.focus()
  if (process.platform === 'darwin') app.focus({ steal: true })
  if (!lock.isLocked) w.webContents.send(channel, payload)
}

/** The exits `i` lost, as shown everywhere. */
function showLost(i: OrderIntent, lost: OrderIntent['lostExits']) {
  const lostExits = lost?.length ? lost : undefined
  if (JSON.stringify(lostExits) === JSON.stringify(i.lostExits)) return
  const next = { ...i, lostExits }
  intents.set(i.id, next)
  broadcast(EVT.intent, next)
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

/** Results across servers, newest first. Failures after dispatch are already kept in store.sent. */
let results: OrderResult[] = store.failed
const RESULTS = 50
function setResults(next: OrderResult[]) {
  // Unknown outcomes and cancel warnings come from intents. This receipt is
  // the only warning for an accepted order that is still unconfirmed.
  const keep = (r: OrderResult) => {
    const { kind } = resultVerdict(r)
    return kind === 'bad' || (kind === 'warn' && r.intent?.outcome === 'accepted' && r.intent.operation !== 'cancel')
  }
  results = next
    .map((r) => {
      const now = r.intent && intents.get(r.intent.id)
      if (!now || now === r.intent) return r
      return { ...r, intent: now, unseen: r.unseen && resultVerdict(r, now).kind !== 'bad' }
    })
    .filter((r, n) => n < RESULTS || r.unseen || keep(r) || (resultFadeAt(r) ?? 0) > (lockedAt ?? Date.now()))
  store.setFailed(results.filter((r) => r.unseen || (keep(r) && !(r.intent && sendFailure(r.intent)))))
  broadcast(EVT.results, resultsHere())
}
/** On restart give the server a chance to replace a saved success with a later fill or rejection before showing it. */
const offline = () => link.client?.state === 'offline' || link.client?.state === 'failed'
function resultsHere() {
  if (!store.server) return []
  return sentTo(results, store.server.serverId).filter((r) => !r.unseen || intents.has(r.id) || listed || offline())
}
/** A receipt the server no longer lists, or cannot be reached to check, still belongs to this desk. */
function showSavedResults() {
  const here = resultsHere()
  if (here.some((r) => r.unseen && !intents.has(r.id))) broadcast(EVT.results, here)
}
/** Is known what became of it? */
const known = (i: OrderIntent) => !['reviewed', 'pending', 'unknown'].includes(i.outcome) && !(i.operation === 'cancel' && cancelWaiting(i))
/** Only a new answer can be unseen. Locking during an existing success never saves it again. */
function received(r: OrderResult): OrderResult {
  return lock.isLocked && r.intent && known(r.intent) && resultVerdict(r).kind !== 'bad' ? { ...r, unseen: true } : r
}
/** `server`: the one paired when it was asked. The newest result of an order takes the place of an earlier one, also of a quick send that had no intent yet. */
function report(server: typeof store.server, ...add: Omit<OrderResult, 'at' | 'serverId'>[]) {
  if (!server) return
  const ids = add.flatMap((r) => [r.id, r.intent?.clientRequestId])
  setResults([...add.map((r) => received({ ...r, serverId: server.serverId, at: Date.now() })), ...results.filter((r) => !ids.includes(r.id))])
}
/** `i` as it is now, after `prev`. What it came to is news from the moment that is known here, however long ago it was asked; hearing the same again is not. */
function noteResult(prev: OrderIntent | undefined, i: OrderIntent) {
  const news = !!prev && !known(prev) && known(i)
  if (results.some((r) => r.intent?.id === i.id)) {
    setResults(news ? results.map((r) => (r.intent?.id === i.id ? received({ ...r, intent: i, at: Date.now() }) : r)) : results)
  } else if (news && (i.wasUnknown || (lock.isLocked && i.followed))) {
    // A lost answer, or a result behind the lock even before the whole batch answers.
    report(store.server, { id: i.id, accountNumber: i.accountNumber, intent: i })
  }
}
const dropResults = (ids: string[]) => setResults(results.filter((r) => !ids.includes(r.id) && !ids.includes(r.intent?.clientRequestId ?? '')))

/** Dismissed where they were read. A failure of a send is then no longer to be reported either. */
function dismissResults(ids: string[]) {
  dropResults(ids)
  for (const i of [...intents.values()]) {
    if (!unseenFailure(i) || !(ids.includes(i.id) || ids.includes(i.clientRequestId ?? ''))) continue
    const seen = { ...i, acknowledgedAt: Date.now() }
    intents.set(i.id, seen)
    store.updateSent(i.id, (a) => keptSend(a, seen))
    broadcast(EVT.intent, seen)
  }
  for (const a of sentHere()) {
    const i = intents.get(a.id)
    const seen = seenLost(a, ids)
    if (!i || seen === a) continue
    store.updateSent(a.id, () => seen)
    showLost(i, seen.lost)
  }
  lookAtExits()
}

/** Hide a stand-in for good: the server has no such intent. */
function dropStandIn(id: string): OrderIntent | undefined {
  const i = intents.get(id)
  const hidden = i && noteStandIn(i, { acknowledgedAt: Date.now() })
  intents.delete(id)
  store.dropSent(id)
  return hidden
}

store.onUnsaved = (unsaved) => broadcast(EVT.unsaved, unsaved)

/** What the server says about an intent, by the id it gave it. */
async function ask(c: TastyDeskClient, id: string, method: 'intents.get' | 'intents.recheck'): Promise<OrderIntent> {
  try {
    const old = store.sent.find((a) => a.id === id && oldRequest(id))
    if (!old) return noteFrom(c, await c.call(method, { intentId: id }))
    const found = await c.call('intents.get', { accountNumber: old.accountNumber, clientRequestId: oldRequest(id)! })
    if (!sameServer(c)) return found
    // The server's record takes the stand-in's place: it was unknown here until now.
    const shown = intents.get(found.id)
    intents.set(found.id, standIn({ ...old, id: found.id }))
    store.addSent({ ...old, id: found.id })
    dropStandIn(id)
    return noteIntent(shown && shown.updatedAt > found.updatedAt ? shown : found)
  } catch (e) {
    const unknown = sameServer(c) && (e as RpcError).code === ERR.notFound
    if (unknown) store.updateSent(id, (a) => keptSend(a, 'not found'))
    const i = intents.get(id)
    if (!i || !unknown) throw new Error((e as Error).message)
    return noteStandIn(i, noRecord(i, link.connectionStatus().env))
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

const alerts = new AlertSync({ notify: (v) => broadcast(EVT.alerts, v), heard: (list) => news.alerts(list) })
const serverUpdates = new ServerUpdateSync({ notify: () => pushUpdates() })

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

let lockedAt: number | undefined
const lock = new AppLock(
  { ...DEFAULT_LOCK, ...(store.lock ?? {}) },
  (s: LockSettings) => store.setLock(s),
  (s) => {
    // Prompt changes and another lock while hidden must not move the start of the lock.
    if (s.locked) lockedAt ??= Date.now()
    else if (lockedAt !== undefined) {
      const start = lockedAt
      lockedAt = undefined
      const unlockedAt = Date.now()
      const visible = results.filter((r) => (resultFadeAt(r) ?? 0) > start)
      for (const r of visible) r.unlockedAt = unlockedAt
      if (visible.length) broadcast(EVT.results, resultsHere())
      askAgain()
    }
    for (const item of deskCommands) item.enabled = !s.locked
    broadcast(EVT.lock, s)
    // after the windows know that they are open
    if (s.locked) return
    if (showUnlocked) showUnlocked()
    else if (BrowserWindow.getFocusedWindow()) news.seen()
  }
)

// A renderer owns local tickets, charts, quote IDs and pending approvals. Only
// the next document in each window may interact with the new server.
const reloading = new WeakSet<Electron.WebContents>()
if (cached.account) noteAccount(cached.account, false)

function resetDesk() {
  accounts.clear()
  takenOn.clear()
  intents.clear()
  listed = false
  news.reset()
  cancelPlans.clear()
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
  alerts.reset()
  serverUpdates.reset()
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

/** The look of what the system draws, and of every window. */
function showLook() {
  const { id, ground, light } = lookOf(store.look)
  if (process.platform === 'darwin') nativeTheme.themeSource = light ? 'light' : 'dark'
  for (const w of windows.all()) w.setBackgroundColor(ground)
  broadcast(EVT.look, id)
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
  if (offline()) showSavedResults()
}

/**
 * Call the server. Errors keep their message so the renderer can show it.
 * Order actions (send, change, cancel) pass the app lock first: Touch ID,
 * every time or once per unlock. Enforced here in main, for every caller.
 */
async function call<M extends MethodName>(method: M, ...args: Params<M> extends void ? [] : [Params<M>]): Promise<Result<M>> {
  const c = link.client
  if (!c) throw new Error('Not paired with a Tasty Desk server. Pair in Settings > Connection.')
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
async function authorize(scope: string, what: string, pressed?: Press): Promise<OrderGrant> {
  const c = client()
  const grant = await lock.authorize(scope, what, tradingEnv(), pressed)
  if (c !== link.client) throw new Error('The server connection changed.')
  return grant
}

/** Is `c` a connection to the server this app is paired with (it may have reconnected, or been paired again, since)? */
const sameServer = (c: TastyDeskClient) => !!link.client && !!c.server && c.server.id === store.server?.serverId

/** Store an intent `c` answered with, unless the app moved to another server meanwhile. */
const noteFrom = (c: TastyDeskClient, i: OrderIntent) => (sameServer(c) ? noteIntent(i) : i)

/** Sends that are tried again because every attempt so far surely came back unsent: how to give each up, by intent id. */
const waiting = new Map<string, () => void>()
/** Sends the owner pressed Stop for: what is under way is not tried again, and what has not started does not start. */
const givenUp = new Set<string>()

/**
 * Send a reviewed intent through `c`, the connection it was authorized on. It
 * is written down first, so its result is still looked for after a restart. A
 * definite refusal is an error (nothing was sent); after anything else it may
 * have gone out, so it is shown as unknown.
 */
async function send(c: TastyDeskClient, i: OrderIntent, grant: OrderGrant): Promise<OrderIntent> {
  grant.assertValid()
  assertStaying()
  if (!sameServer(c)) throw new Error('This app was paired with another server meanwhile. Nothing was sent.')
  givenUp.delete(i.id)
  store.addSent(sentAction(i, c.server?.id, c.deviceId ?? '', Date.now()))
  try {
    // The SDK retries with the same intent id across reconnects (never sends
    // twice), and only while the grant holds (locking stops it).
    const onHeld = (stop?: () => void) => {
      if (stop && givenUp.has(i.id)) return stop()
      if (stop) waiting.set(i.id, stop)
      else waiting.delete(i.id)
      broadcast(EVT.waiting, [...waiting.keys()])
    }
    const beforeRetry = () => {
      grant.assertValid()
      assertStaying()
      // of a list whose Stop was pressed: this one may have gone out before
      if (givenUp.has(i.id)) throw new Error('Stopped.')
    }
    return noteFrom(c, await c.submitIntent({ intentId: i.id, accountNumber: i.accountNumber }, { beforeRetry, onHeld }))
  } catch (e) {
    const message = (e as Error).message
    if (notSent(e)) {
      store.dropSent(i.id)
      throw new Error(message)
    }
    const shown = noteFrom(c, afterLostAnswer(intents.get(i.id) ?? i, message))
    // connected again already: the server may know
    if (c.state === 'ready') void ask(c, i.id, 'intents.get').catch(() => {})
    return shown
  }
}

/** order actions on their way, from the press to the answer */
let sending = 0
async function whileSending<T>(run: () => Promise<T>): Promise<T> {
  sending++
  try {
    return await run()
  } finally {
    sending--
  }
}

/** windows that hold order input that was not sent */
const drafts = new Set<WebContents>()
/** the app is quitting to open again as the new version */
let restarting = false
const assertStaying = () => {
  if (restarting) throw new Error('Tasty Desk is restarting. Nothing was sent.')
  if (serverUpdates.restarting) throw new Error('The server is updating. Nothing was sent.')
}

let updates: Updater
/** the first window says that the restart did not bring the new version */
let tellKept = false
let installUpdate = () => autoUpdater.quitAndInstall()

/** a press of the button is being carried out */
let both = false

const updatesNow = (): Updates => ({ app: updates.state, server: store.server && serverUpdates.view(), both })
const pushUpdates = () => updates && broadcast(EVT.update, updatesNow())

/**
 * Both halves look now, each by its own clock otherwise. What kept one from
 * being installed stays said, unless looking is what was asked for (`check`).
 * `open`: nothing was asked for, so with automatic updates off the app only looks.
 */
async function lookForUpdates(why: 'check' | 'open' | 'press', only?: UpdateHalf) {
  const { server, ...u } = updatesNow()
  const keep = why !== 'check'
  const serverStays = keep && server && (server.busy || serverFailed(server))
  await Promise.all([only === 'server' || (keep && stuck(u)) ? undefined : updates.check(why !== 'open'), only === 'app' || serverStays ? undefined : serverUpdates.check()])
}

/** What a restart would cut into now, beyond what the owner accepted. */
function restartHolds(accepted: RestartHold[]): RestartHold[] {
  const holds: RestartHold[] = []
  if (sending) holds.push('sending')
  if (store.unsaved) holds.push('unsaved')
  if ([...drafts].some((w) => !w.isDestroyed())) holds.push('draft')
  return holds.filter((h) => !accepted.includes(h))
}

/** The server first; the app only once that runs. What was accepted counts for what is done at once, not for what comes up while something is waited for. */
async function updateNow(accepted: RestartHold[], only?: UpdateHalf): Promise<RestartHold[]> {
  const { version, busy, able, may, update } = serverUpdates.view()
  if (both || busy) return []
  const pairedWith = store.server?.serverId
  const known = only !== 'app' && toUpdate(updatesNow()).server
  const unsure = () => only !== 'app' && serverUnsure(updatesNow().server)
  /** it can be updated from here, so it has its say before the app goes alone */
  const counts = only !== 'app' && able && may && update?.canUpdate !== false
  both = true
  pushUpdates()
  try {
    // One half may not know yet what the other found, and the app's may still be on its way. After a question both have looked.
    if (!accepted.length || (only !== 'server' && ['idle', 'checking', 'downloading'].includes(updates.state.step)) || unsure()) {
      await lookForUpdates('press', only)
      accepted = []
      // that can take as long as a download: this was about the server of then
      if (store.server?.serverId !== pairedWith) return []
    }
    const now = serverUpdates.view()
    if (counts && !toUpdate(updatesNow()).server) {
      // still there, but it could not look, or is no longer to be updated from here: its own line says why
      if (now.connected && (unsure() || (known ? now.version === version : !now.may && now.update?.state !== 'current'))) return []
      if (!now.connected) throw new Error('The connection to the server was lost before its update began. Nothing was updated or restarted. Try again once it is connected, or update the app alone now.')
    }
    if (only !== 'app' && toUpdate(updatesNow()).server) {
      // one that is tried again and again would end with the server's restart; the server knows only what reached it
      const open = restartHolds(accepted).filter((h) => h === 'sending')
      if (open.length) return open
      // as was said: what has not gone out yet does not, however long the server still waits or downloads
      if (sending) lock.revoke()
      if (!(await serverUpdates.press())) return []
      accepted = []
    }
    return only === 'server' ? [] : restartToUpdate(accepted)
  } finally {
    both = false
    pushUpdates()
  }
}

function restartToUpdate(accepted: RestartHold[]): RestartHold[] {
  if (updates.state.step !== 'ready' || restarting) return []
  const open = restartHolds(accepted)
  if (open.length) return open
  restarting = true
  store.setInstalling({ version: updates.state.next!, asked: true })
  // It closes the windows before it quits: they are saved as they are now.
  windows.setQuitting()
  installUpdate()
  return []
}

/** The reviewed cancels each window is confirming: exactly these are sent, once. */
const cancelPlans = new Map<number, CancelPlan>()

function client() {
  const c = link.client
  if (!c) throw new Error('Not paired with a Tasty Desk server. Pair in Settings > Connection.')
  return c
}

/** Is there nothing to show of this send until its server says something new of it? */
const nothingToShow = (a: SentAction) => !!a.settledAt && !a.lost?.length

function setupLink() {
  link = new ServerLink(pushStatus, resetDesk)
  // Sends of an earlier run whose result nobody has seen: unknown again, and looked up on `ready`. Never sent again.
  if (store.server) for (const a of sentHere()) if (!nothingToShow(a)) intents.set(a.id, standIn(a))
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
    alerts.attach(c)
    serverUpdates.attach(c)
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
      listed = false
      broadcast(EVT.results, resultsHere())
      const recent = call('intents.list', { limit: 100 }).then(
        (list) => {
          for (const i of list.reverse()) noteIntent(i)
          return true
        },
        () => false
      )
      const open = call('intents.list', { unresolved: true }).then(
        (list) => {
          for (const i of list) noteIntent(i)
          return true
        },
        () => false
      )
      void Promise.all([recent, open]).then((read) => {
        if (c !== link.client) return
        listed = true
        allRead = read.every(Boolean)
        showSavedResults()
        lookAtExits()
        news.look()
      })
      // Sent to this server before the app was paired again, or paired with another one.
      for (const a of sentHere())
        if (!intents.has(a.id)) {
          if (nothingToShow(a)) void ask(c, a.id, 'intents.get').catch(() => {})
          else noteIntent(standIn(a))
        }
      // What this app still shows as open, asked for one by one: it may have
      // ended while we were away, behind any number of newer intents.
      // Wake replaces the SDK client, so it may not know our working orders.
      const tracked = new Set(c.pendingIntents)
      for (const i of [...intents.values()])
        if (i.outcome === 'unknown' || i.outcome === 'pending' || (i.operation === 'cancel' && cancelWaiting(i)) || unseenFailure(i) || ((ownWorkingOrder(i) || (i.followed && i.operation === 'bracket')) && !tracked.has(i.id)))
          void ask(c, i.id, 'intents.get').catch(() => {})
      askAgain()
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
    look: store.look,
    account: shown(),
    link: linkState,
    agent: link.ready ? null : offlineAgentStatus(),
    quotes: [...quotes],
    userState: userState.all(),
    watchlists: watchlists.view(),
    alerts: alerts.view(),
    freshness,
    lock: lock.state(),
    results: resultsHere(),
    news: news.state(),
    unsaved: store.unsaved,
    updates: updatesNow(),
    showUpdate: false,
    testHooks: testHooksEnabled()
  }
}

async function selectAccount(acct: string) {
  // The server checks the account is on the login and remembers this device's choice.
  await call('account.select', { accountNumber: acct })
  selected = acct
  if (!accounts.has(acct) || !liveAccounts.has(acct)) noteAccount(await call('account.snapshot', { accountNumber: acct }))
  broadcast(EVT.account, shown())
  updateFreshness()
}

function registerIpc() {
  handle(IPC.init, (e): DesktopInit => {
    const showUpdate = tellKept
    tellKept = false
    return { ...windows.initFor(e.sender.id), boot: { ...bootState(), showUpdate } }
  })
  ipcMain.on(IPC.saveLayout, (e, layout: unknown) => {
    windows.saveLayout(e.sender.id, layout)
    const panels = (layout as { panels?: Record<string, unknown> } | null)?.panels
    if (panels && Object.keys(panels).length === 0) windows.closeIfEmpty(e.sender.id)
  })
  handle(IPC.popout, (e, seed: PanelSeed, x: number, y: number, place?: PanelPlace) => windows.popout(e.sender.id, seed, x, y, place))
  handle(IPC.moveBack, (e, seed: PanelSeed, alone: boolean) => windows.moveBack(e.sender.id, seed, alone))
  handle(IPC.askOtherWindow, (e, kind: PanelKind, command: DeskCommand) => windows.askOther(e.sender.id, kind, command))
  ipcMain.on(SEND.deskDone, (e, id: number) => windows.done(e.sender.id, id))
  ipcMain.on(SEND.panelClosed, (e, panel: PlacedPanel, last: boolean) => windows.panelClosed(e.sender.id, panel, last))
  handle(IPC.newWindow, () => {
    windows.create(undefined, [{ component: 'watchlist' }])
  })
  handle(IPC.showPanel, (e, kind: PanelKind, color: LinkColor) => windows.showPanel(e.sender.id, kind, color))
  ipcMain.on(SEND.edit, (e, what: unknown) => {
    if (what === 'cut' || what === 'copy' || what === 'paste') e.sender[what]()
  })
  ipcMain.on(SEND.copyText, (_e, text: unknown) => typeof text === 'string' && clipboard.writeText(text))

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

  handle(IPC.lookSet, (_e, look: unknown) => {
    store.setLook(asLook(look))
    showLook()
  })

  handle(IPC.serverStatus, () => link.status())
  handle(IPC.serverPair, whileUnlocked(lock, (_e: IpcMainInvokeEvent, input: PairInput) => link.pair(input ?? {})))
  handle(IPC.serverForget, whileUnlocked(lock, () => {
    market.detach()
    analytics.detach()
    userState.detach()
    watchlists.detach()
    alerts.detach()
    serverUpdates.detach()
    link.forget()
    return link.status()
  }))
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
  handle(IPC.selectAccount, (_e, accountNumber: string) => selectAccount(String(accountNumber)))

  // Orders (protocol v2): preview into a server-stored intent, then submit
  // that intent. Every call names its account; nothing is rebuilt here.
  const review = async (p: Omit<PreviewParams, 'submit'>) => {
    const i = noteIntent(await call('orders.preview', p))
    // An older server would send it whatever is held by then.
    if (p.closes && i.outcome === 'reviewed' && !i.effects) throw new Error('This server cannot check that the order still closes the position. Nothing was sent. Update the server.')
    return i
  }
  handle(IPC.preview, async (_e, { submit, ...p }: PreviewParams, said?: string) => {
    return submit ? whileSending(() => quickSend(p, said)) : review(p)
  })
  const quickSend = async (p: Omit<PreviewParams, 'submit'>, said?: string) => {
    // the review takes a moment: a lock meanwhile ends this send
    const pressed = lock.press()
    const server = store.server
    const i = await review(p).catch((e: Error) => {
      // the account is said beside it
      report(server, { id: p.clientRequestId ?? crypto.randomUUID(), accountNumber: p.accountNumber, said: said?.replace(` · ${p.accountNumber}`, ''), error: e.message })
      throw e
    })
    // Quick send (simulator and sandbox only): the stored order goes out if it is what the button said. A retry finds it already sent.
    if (i.outcome === 'reviewed' && (i.env === 'mock' || i.env === 'sandbox') && intentTerms(i) === said) return submitIntent({ intentId: i.id, accountNumber: i.accountNumber }, said, pressed)
    report(server, { id: i.id, accountNumber: i.accountNumber, intent: i, error: 'the order differs from what the button said.' })
    return i
  }
  /** What the button stood for when it was pressed must be what goes out now. (Every button says it; only a script may leave it out.) */
  const assertSaid = (said: string | undefined, now: string) => {
    if (said !== undefined && said !== now) throw new Error(CHANGED)
  }
  /** The review to send, asked from the server if it is not at hand. */
  const reviewed = async (id: string): Promise<OrderIntent> => {
    const at = intents.get(id)
    if (at) return at
    const c = client()
    try {
      return noteFrom(c, await c.call('intents.get', { intentId: id }))
    } catch (e) {
      throw new Error((e as RpcError).code === ERR.notFound ? 'The server has no record of this review. Nothing was sent. Review it again.' : 'This review could not be checked with the server. Nothing was sent. Try again.')
    }
  }
  const submitIntent = async (p: SubmitParams, said?: string, pressed = lock.press()) => {
    const target = { intentId: String(p.intentId), accountNumber: String(p.accountNumber) }
    const server = store.server
    let known: OrderIntent | undefined
    try {
      const c = client()
      known = await reviewed(target.intentId)
      if (c !== link.client) throw new Error('The server connection changed.')
      assertSaid(said, intentTerms(known))
      // Same gate as every order action: refused while locked, Touch ID per
      // policy, and the grant is for THIS intent only.
      const grant = await authorize(`intent:${target.intentId}`, orderPrompt('orders.submit', p, new Map([[known.id, known]])), pressed)
      const sent = await send(c, known, grant)
      report(server, { id: sent.id, accountNumber: sent.accountNumber, intent: sent })
      news.ask()
      return sent
    } catch (e) {
      report(server, { id: target.intentId, accountNumber: known?.accountNumber ?? target.accountNumber, intent: known, said, error: (e as Error).message })
      throw e
    }
  }
  handle(IPC.submitIntent, (_e, p: SubmitParams, said?: string) => whileSending(() => submitIntent(p, said)))
  handle(IPC.stopSends, (_e, ids: string[]) => {
    for (const id of ids) {
      givenUp.add(id)
      waiting.get(id)?.()
      // pressed: an attempt under way decides now
      waiting.delete(id)
    }
    broadcast(EVT.waiting, [...waiting.keys()])
  })
  // Every cancel, step 1: the server reviews each target. Its lists are what the dialog and Touch ID show, and all that is cancelled.
  handle(IPC.planCancels, async (e, raw: unknown): Promise<CancelPlan> => {
    const items: CancelItem[] = cancelTargets(raw).map((target) => ({ target }))
    if (!items.length) throw new Error('Nothing to cancel.')
    const c = client()
    const plan = { id: crypto.randomUUID(), items }
    cancelPlans.set(e.sender.id, plan)
    await fourAtATime(items, async (item) => {
      try {
        const i = noteFrom(c, await c.prepareCancel({ ...item.target, clientRequestId: crypto.randomUUID() }))
        if (i.outcome === 'reviewed') item.intent = i
        else item.error = i.error ?? `Cancel ${i.outcome}`
      } catch (err) {
        item.error = (err as Error).message
      }
    })
    return plan
  })
  // Step 2: the confirmed reviews, once. One prompt with the same lists, one grant for exactly that batch.
  handle(IPC.cancelOrders, (e, planId: string) => whileSending(async (): Promise<CancelItem[]> => {
    const plan = cancelPlans.get(e.sender.id)
    if (!plan || plan.id !== planId) throw new Error('This list of cancels is out of date. Nothing was sent; try again.')
    cancelPlans.delete(e.sender.id)
    const c = client()
    const server = store.server
    const reviewed = plan.items.flatMap((item) => (item.intent ? [{ item, intent: item.intent }] : []))
    if (!reviewed.length) throw new Error('Nothing to cancel.')
    // An order the server has no review of is named as Orders shows it.
    const tell = (items: CancelItem[]) =>
      report(
        server,
        ...items.map(({ target: t, intent, error }) => {
          const o = accounts.get(t.accountNumber)?.orders.find((x) => (t.orderId ? x.id === t.orderId : x.complexOrderId === t.complexOrderId))
          return { id: intent?.id ?? crypto.randomUUID(), accountNumber: t.accountNumber, intent, said: `Cancel ${cancelLabel({ target: t })}${o ? ` ${orderWords(o)}${unconfirmedText(o)}` : ''}`, error }
        })
      )
    const grant = await authorize(`cancel-batch:${reviewed.map((r) => r.intent.id).join(',')}`, cancelPrompt(reviewed.map((r) => r.intent))).catch((err: Error) => {
      tell(reviewed.map(({ item }) => ({ ...item, error: err.message })))
      throw err
    })
    await fourAtATime(reviewed, async ({ item, intent }) => {
      try {
        // Stop is for the whole list: it also ends the ones whose turn had not come.
        if (givenUp.has(intent.id)) throw new Error(STOPPED)
        item.intent = await send(c, intent, grant)
      } catch (err) {
        item.error = (err as Error).message
      }
    })
    // one that may have gone out is still looked up
    for (const { intent } of reviewed) if (intents.get(intent.id)?.outcome !== 'unknown') givenUp.delete(intent.id)
    // as they are now: the first may have changed while the last was sent
    const now = plan.items.map((r) => ({ ...r, intent: r.intent && (intents.get(r.intent.id) ?? r.intent) }))
    tell(now)
    return now
  }))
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
  handle(IPC.recheckIntent, (_e, id: string) => ask(client(), String(id), 'intents.recheck'))
  handle(IPC.acknowledgeIntent, async (_e, id: string, seen: number, outcome?: IntentOutcome) => {
    const c = client()
    dropResults([String(id)])
    try {
      return noteFrom(c, await c.call('intents.acknowledge', { intentId: String(id), seen: Number(seen), outcome }))
    } catch (e) {
      if (!intents.has(String(id)) || !sameServer(c) || (e as RpcError).code !== ERR.notFound) throw new Error((e as Error).message)
      // The server keeps no record of it, so it is only this app's to hide, and to stop looking for.
      return dropStandIn(String(id))!
    }
  })
  handle(IPC.dismissResults, (_e, ids: string[]) => dismissResults(ids))
  ipcMain.on(SEND.resultsShown, (e, ids: string[]) => {
    if (lock.isLocked || reloading.has(e.sender) || !Array.isArray(ids)) return
    const shown = resultsHere().filter((r) => r.unseen && ids.includes(r.id))
    if (!shown.length) return
    const unlockedAt = Date.now()
    setResults(results.map((r) => (shown.includes(r) ? { ...r, unseen: undefined, unlockedAt } : r)))
  })
  handle(IPC.openNews, async (e, ids: string[]) => {
    const items = news.state().items.filter((n) => ids.includes(n.id))
    if (!items.length || lock.isLocked) return
    await openNews(items, e.sender.id)
  })
  ipcMain.on(SEND.newsMute, (_e, muted: boolean) => news.mute(muted === true))
  handle(IPC.remoteWatchlists, () => call('watchlists.remote'))
  handle(IPC.editWatchlists, (_e, edit: WatchlistEdit) => watchlists.edit(edit))
  handle(IPC.addAlert, async (_e, { symbol, instrumentType, streamerSymbol, price }: PriceAlert) => {
    const set = await alerts.add({ symbol, instrumentType, streamerSymbol, price })
    news.ask()
    return set
  })
  handle(IPC.moveAlert, (_e, id: string, price: number) => alerts.move(id, price))
  handle(IPC.removeAlerts, (_e, ids: string[]) => alerts.remove(ids))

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
  handle(IPC.agentRespond, (_e, id: string, approved: boolean, said?: string) => whileSending(async () => {
    // Approving an agent's order is placing it.
    if (approved === true) {
      const a = approvals.get(String(id))
      if (!a) throw new Error('This request is no longer waiting for an answer.')
      assertSaid(said, approvalTerms(a))
      await authorize(`approval:${a.id}`, `approve an agent's order action: ${a.title}: ${a.lines.join('; ')}`)
    }
    assertStaying()
    await call('approvals.respond', { id: String(id), approved: approved === true })
  }))

  ipcMain.on(SEND.updateCheck, (_e, opened: unknown) => void lookForUpdates(opened === true ? 'open' : 'check'))
  ipcMain.on(SEND.updateAuto, (_e, on: unknown) => {
    store.setAutoUpdate(on === true)
    updates.setAuto(on === true)
  })
  handle(IPC.updateNow, (_e, accepted: RestartHold[], only: unknown) => updateNow(Array.isArray(accepted) ? accepted : [], only === 'app' || only === 'server' ? only : undefined))
  // by the steps of View > Zoom In and Out, and between sizes the desk still works at
  ipcMain.on(SEND.zoomStep, (e, by: unknown) => {
    const at = e.sender.getZoomLevel()
    e.sender.setZoomLevel(by === 1 ? Math.min(3, at + 0.5) : by === -1 ? Math.max(-2, at - 0.5) : 0)
  })
  ipcMain.on(SEND.draft, (e, held: unknown) => {
    if (held === true) drafts.add(e.sender)
    else drafts.delete(e.sender)
  })

  handle(IPC.linkGet, () => linkState)
  ipcMain.on(SEND.linkSet, (e, color: LinkColor, inst: Instrument) => {
    if (reloading.has(e.sender) || color === 'none') return
    linkState[color] = inst
    broadcast(EVT.link, { links: linkState } satisfies LinkUpdate, e.sender.id)
    e.sender.send(EVT.link, { links: linkState, answers: color } satisfies LinkUpdate)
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

  ipcMain.on(SEND.mark, (e, name: StartupMark, at: number) => {
    if (name === 'first-content') windows.ready(e.sender.id)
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
 * pairs at startup unless this app is already paired with that server. A release
 * build that is paired with any server ignores it.
 */
async function autoPair() {
  const linkText = startupPairingLink(!!store.server)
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
const stagedInTests: string[] = []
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
    resume: () => powerMonitor.emit('resume'),
    staged: stagedInTests,
    news: { log: news.log, asked: () => news.asked, click: () => news.openMissed() }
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

function setupUpdates() {
  let system: Pick<UpdaterDeps, 'fetch' | 'obstacle' | 'stage'> = systemUpdates()
  const source = updateSource()
  let version = app.getVersion()
  if (testHooksEnabled()) {
    // unpackaged, it has none
    version = process.env.TASTY_DESK_TEST_VERSION ?? '1.0.0'
    // Squirrel takes only a signed app: e2e sees what it would be given, and quits as it does.
    system = { ...system, obstacle: () => undefined, stage: async (zip) => void stagedInTests.push(readFileSync(zip, 'utf8')) }
    installUpdate = () => {
      app.once('window-all-closed', () => app.quit())
      for (const w of BrowserWindow.getAllWindows()) w.close()
    }
  } else if (source) {
    // after Restart, with the windows gone: open again as the version there is
    autoUpdater.on('error', () => {
      if (!restarting) return
      app.relaunch()
      app.quit()
    })
  }
  // one was ready, yet this is still the old version: macOS did not install it
  const due = store.installing
  const kept = due && isNewer(due.version, version) ? due.version : undefined
  store.setInstalling(undefined)
  // after an ordinary quit, only the item in the status bar says so
  tellKept = !!kept && due!.asked
  const changed = (s: UpdateState) => {
    if (s.step === 'ready' && !restarting) store.setInstalling({ version: s.next!, asked: false })
    pushUpdates()
  }
  updates = new Updater({ version, arch: process.arch, source, auto: store.autoUpdate, kept, changed, ...system })
}

// The menu is shared by every window, just like the app lock.
let deskCommands: Electron.MenuItem[] = []

/** In a text field this takes back typing, elsewhere what the selected panel takes back (the renderer's undo.ts). */
const undoItem = (what: 'undo' | 'redo', label: string, accelerator: string): MenuItemConstructorOptions => ({
  label,
  accelerator,
  click: (_item, win) => {
    if (!(win instanceof BrowserWindow)) return
    win.webContents[what]()
    win.webContents.send(EVT.undo, what)
  }
})

function showUpdate() {
  if (lock.isLocked) return
  void lookForUpdates('check')
  windows.command({ do: 'settings', section: 'updates' })
}

function buildMenu() {
  const dev: MenuItemConstructorOptions[] = app.isPackaged ? [] : [
    { role: 'reload' }, { role: 'forceReload' }, { role: 'toggleDevTools' }, { type: 'separator' }
  ]
  const template: MenuItemConstructorOptions[] = [
    // the role's own menu, and Check for Updates… where a Mac app has it
    {
      role: 'appMenu',
      submenu: [
        { role: 'about' },
        { id: 'update', label: 'Check for Updates…', click: showUpdate },
        { type: 'separator' },
        { id: 'settings', label: 'Settings…', accelerator: MENU_KEYS.settings, click: () => !lock.isLocked && windows.command({ do: 'settings' }) },
        { type: 'separator' },
        { role: 'services' },
        { type: 'separator' },
        { role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit' }
      ]
    },
    {
      label: 'File',
      submenu: [
        { id: 'newWindow', label: 'New Window', accelerator: MENU_KEYS.newWindow, click: () => !lock.isLocked && windows.create(undefined, [{ component: 'watchlist' }]) },
        { id: 'reopen', label: 'Reopen Last Closed', accelerator: MENU_KEYS.reopen, click: () => !lock.isLocked && windows.reopen() },
        { type: 'separator' },
        { id: 'lock', label: 'Lock Tasty Desk', accelerator: MENU_KEYS.lock, click: () => !lock.isLocked && lock.lockNow('manual') },
        { type: 'separator' },
        { id: 'closeTab', label: 'Close Tab', accelerator: MENU_KEYS.closeTab, click: (_item, window) => !lock.isLocked && windows.closeTab(window) },
        { role: 'close', label: 'Close Window', accelerator: MENU_KEYS.closeWindow }
      ]
    },
    {
      label: 'Edit',
      submenu: [
        undoItem('undo', 'Undo', MENU_KEYS.undo),
        undoItem('redo', 'Redo', MENU_KEYS.redo),
        { type: 'separator' },
        { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'pasteAndMatchStyle' }, { role: 'delete' }, { role: 'selectAll' }
      ]
    },
    {
      id: 'panels',
      label: 'Panels',
      submenu: [
        ...PANEL_KEYS.map(([kind, label], i): MenuItemConstructorOptions => ({
          label: label.replace('&', '&&'),
          accelerator: `CmdOrCtrl+${i + 1}`,
          click: () => !lock.isLocked && windows.command({ do: 'go', kind })
        })),
        { type: 'separator' },
        { label: 'Order Quantity', accelerator: MENU_KEYS.quantity, click: () => !lock.isLocked && windows.command({ do: 'quantity' }) }
      ]
    },
    {
      id: 'view',
      label: 'View',
      submenu: [...dev, { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { type: 'separator' }, { role: 'togglefullscreen' }]
    },
    { role: 'windowMenu' },
    {
      role: 'help',
      submenu: [{ id: 'shortcuts', label: 'Keyboard Shortcuts', accelerator: MENU_KEYS.shortcuts, click: () => !lock.isLocked && windows.command({ do: 'settings', section: 'shortcuts' }) }]
    }
  ]
  const menu = Menu.buildFromTemplate(template)
  deskCommands = [
    menu.getMenuItemById('update')!,
    menu.getMenuItemById('settings')!,
    menu.getMenuItemById('newWindow')!,
    menu.getMenuItemById('reopen')!,
    menu.getMenuItemById('lock')!,
    menu.getMenuItemById('closeTab')!,
    menu.getMenuItemById('shortcuts')!,
    ...menu.getMenuItemById('panels')!.submenu!.items,
    ...menu.getMenuItemById('view')!.submenu!.items.slice(0, dev.length)
  ]
  for (const item of deskCommands) item.enabled = !lock.isLocked
  // Not for a shortcut. The item chosen runs in the same step as the close, before the next key.
  menu.on('menu-will-show', () => (windows.menuOpen = true))
  menu.on('menu-will-close', () => (windows.menuOpen = false))
  Menu.setApplicationMenu(menu)
}

app.whenReady().then(async () => {
  // Packaged builds get the icon from the bundle; show it in dev too.
  if (!app.isPackaged && process.platform === 'darwin') {
    const icon = join(import.meta.dirname, '../../../../assets/icon.png')
    if (existsSync(icon)) app.dock?.setIcon(icon)
  }
  windows = new WindowManager()
  showLook()
  setupLink()
  setupUpdates()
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
  // Install our shortcuts before the first window can use Electron's default menu.
  buildMenu()
  // Start key decryption + WebSocket connect in parallel with window creation.
  const linkBoot = autoPair().then((paired) => (paired ? undefined : link.start()))
  windows.restore()
  updates.start()
  await linkBoot

  powerMonitor.on('lock-screen', () => (screenLocked = true))
  powerMonitor.on('unlock-screen', () => (screenLocked = false))
  // in front again: the status bar has all of it
  app.on('browser-window-focus', () => !lock.isLocked && news.seen())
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
  // Trading desks are usually closed on purpose; quit fully like TWS. The updater quits by itself, to open the app again.
  if (!restarting) app.quit()
})
