import { enableCompileCache } from 'node:module'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { app, BrowserWindow, clipboard, ipcMain, Menu, powerMonitor, type IpcMainInvokeEvent, type MenuItemConstructorOptions } from 'electron'
import type { BootState, DesktopInit, Freshness, LockSettings, StartupMark, StartupTimes } from '@shared/desktop'
import { acknowledgement, unseenCancelResult } from '@shared/cancels'
import { EVT, IPC, SEND, type CancelJob, type CancelJobResult } from '@shared/ipc'
import type {
  AccountSnapshot,
  AgentApproval,
  AgentSettings,
  AgentStatus,
  Instrument,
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
import { ORDER_ACTIONS, parsePairingLink, type MethodName, type Params, type PreviewParams, type Result, type SubmitParams } from '@tasty-desk/protocol'
import { DesktopAnalytics } from './analytics'
import { benchEnabled, pairBench, runBench } from './bench'
import { StartupCache } from './cache'
import { AppLock, DEFAULT_LOCK, orderPrompt, testHooksEnabled, type Authenticator, type OrderGrant } from './lock'
import { DesktopMarket } from './market'
import { setServerReadOnly, updateAgentSettings } from './protection'
import { ServerLink, type PairInput } from './serverLink'
import { store } from './settings'
import { UserStateSync } from './userState'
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
  } else {
    const sameEpoch = !!prev && !fromCache.has(acct) && prev.epoch === s.epoch
    if (sameEpoch && (prev!.seq ?? 0) > (s.seq ?? 0)) return
    fromCache.delete(acct)
    if (s.loaded !== false) liveAccounts.add(acct)
  }
  accounts.set(acct, s)
  if (acct === selected) broadcast(EVT.account, s)
  if (live) {
    updateFreshness()
    cache.touch()
  }
}

/** Unresolved intents (unknown or in flight) and cancel results nobody has seen are never evicted from the desk's list (H10). */
const unresolved = (i: OrderIntent) => i.outcome === 'unknown' || i.outcome === 'pending' || unseenCancelResult(i, link?.client?.deviceId)

function noteIntent(raw: OrderIntent): OrderIntent {
  // Acknowledging an unknown outcome is per device: only this device's own
  // acknowledgement hides the warning here; the server never erases it.
  const me = link?.client?.deviceId
  const ack = acknowledgement(raw, me)
  const i: OrderIntent = { ...raw, acknowledgedAt: ack?.at, acknowledgedBy: ack?.by }
  const prev = intents.get(i.id)
  if (prev && prev.updatedAt > i.updatedAt) return prev
  intents.set(i.id, i)
  if (intents.size > MAX_INTENTS) {
    const oldest = [...intents.values()]
      .filter((x) => !unresolved(x))
      .sort((a, b) => a.updatedAt - b.updatedAt)
      .slice(0, intents.size - MAX_INTENTS)
    for (const o of oldest) intents.delete(o.id)
  }
  broadcast(EVT.intent, i)
  return i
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
  ...market.cacheSnapshot(),
  userState: userState.all(),
  pendingUserState: userState.pendingKeys(),
  link: linkState
}))
const cached = cache.data
linkState = { ...(cached.link ?? {}) }
let resumeAt = 0
const market = new DesktopMarket(store.settings.flushIntervalMs, {
  cachedCandles: (key) => cache.candles(key),
  onDirty: () => cache.touch()
})
const analytics = new DesktopAnalytics()
const userState = new UserStateSync(
  { entries: cached.userState, pending: cached.pendingUserState },
  (e, except) => broadcast(EVT.userState, e, except),
  () => cache.touch()
)

// ------------------------------------------------------------------ freshness

let freshness: Freshness = { live: false, asOf: cached.savedAt || undefined }
let lastLiveAt = 0

function updateFreshness() {
  const live = !!link?.ready && !!selected && liveAccounts.has(selected) && !fromCache.has(selected)
  if (live) lastLiveAt = Date.now()
  if (live === freshness.live) return
  freshness = live ? { live: true } : { live: false, asOf: lastLiveAt || freshness.asOf || undefined }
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
  lastLiveAt = 0
  linkState = {}
  market.reset()
  analytics.reset()
  userState.reset()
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
  if (ORDER_ACTIONS.includes(method)) await authorize(`${method}:${JSON.stringify(args[0] ?? null)}`, orderPrompt(method, args[0], shown().orders, intents))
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
const cancelKey = (p: { accountNumber: string; orderId?: string; complexOrderId?: string }) => `${p.accountNumber}|${p.orderId ?? ''}|${p.complexOrderId ?? ''}`

async function runCancel(p: { accountNumber: string; orderId?: string; complexOrderId?: string }, grant: OrderGrant): Promise<OrderIntent> {
  const c = client()
  const k = cancelKey(p)
  if (cancelsInFlight.has(k)) throw new Error('This order is already being cancelled.')
  cancelsInFlight.add(k)
  try {
    grant.assertValid()
    const i = await c.cancelOrder(
      {
        accountNumber: String(p.accountNumber),
        orderId: p.orderId !== undefined ? String(p.orderId) : undefined,
        complexOrderId: p.complexOrderId !== undefined ? String(p.complexOrderId) : undefined,
        clientRequestId: crypto.randomUUID()
      },
      { beforeRetry: () => grant.assertValid() }
    )
    noteIntent(i)
    return i
  } catch (e) {
    throw new Error((e as Error).message)
  } finally {
    cancelsInFlight.delete(k)
  }
}

function client() {
  const c = link.client
  if (!c) throw new Error('Not paired with a Tasty Desk server. Open Server settings to pair.')
  return c
}

function setupLink() {
  link = new ServerLink(pushStatus, resetDesk)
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
      void call('agent.status').then(
        (a) => broadcast(EVT.agentStatus, a),
        () => {}
      )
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
    freshness,
    lock: lock.state(),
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
  handle(IPC.preview, async (_e, p: PreviewParams) => {
    // `submit: true` (simulator/sandbox quick send) sends at once: same gate as a submit.
    if (p?.submit) await authorize(`quick:${p.clientRequestId ?? crypto.randomUUID()}`, `send an order on ${p.accountNumber}`)
    const i = await call('orders.preview', p)
    noteIntent(i)
    return i
  })
  handle(IPC.submitIntent, async (_e, p: SubmitParams) => {
    const c = client()
    // Same gate as every order action: refused while locked, Touch ID per
    // policy, and the grant is for THIS intent only.
    const grant = await authorize(`intent:${String(p.intentId)}`, orderPrompt('orders.submit', p, shown().orders, intents))
    try {
      // The SDK retries with the same intent id across reconnects (never sends
      // twice), and only while the grant holds (locking stops it).
      grant.assertValid()
      const i = await c.submitIntent({ intentId: String(p.intentId), accountNumber: String(p.accountNumber) }, { beforeRetry: () => grant.assertValid() })
      noteIntent(i)
      return i
    } catch (e) {
      throw new Error((e as Error).message)
    }
  })
  handle(IPC.cancelOrder, async (_e, p: { accountNumber: string; orderId?: string; complexOrderId?: string }) => {
    client()
    if (cancelsInFlight.has(cancelKey(p))) throw new Error('This order is already being cancelled.')
    const grant = await authorize(`cancel:${cancelKey(p)}`, orderPrompt('orders.cancel', p, shown().orders, intents))
    return runCancel(p, grant)
  })
  // Cancel All: one prompt that lists every order, one grant for exactly that batch.
  handle(IPC.cancelOrders, async (_e, jobs: CancelJob[]): Promise<CancelJobResult[]> => {
    client()
    const list = (Array.isArray(jobs) ? jobs : []).slice(0, 500)
    if (!list.length) return []
    const accts = [...new Set(list.map((j) => j.accountNumber))].join(', ')
    const what = `cancel ${list.length} order${list.length > 1 ? 's' : ''} on ${accts}: ${list.map((j) => j.label).join('; ')}`
    const grant = await authorize(`cancel-batch:${list.map(cancelKey).sort().join(',')}`, what)
    const out: CancelJobResult[] = list.map((j) => ({ label: j.label }))
    let next = 0
    const worker = async () => {
      while (next < list.length) {
        const n = next++
        try {
          out[n].intent = await runCancel(list[n], grant)
        } catch (e) {
          out[n].error = (e as Error).message
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(4, list.length) }, worker))
    return out
  })
  // Another cancel after an unknown one: the server reviews it (nothing is
  // sent), the owner confirms its summary, then it goes through submitIntent.
  handle(IPC.reviewCancelAgain, async (_e, id: string, orderId?: string) => {
    const first = intents.get(String(id))
    // one of the server's choices, exactly: the whole group has no orderId
    if (!first?.cancelAgain?.some((c) => c.orderId === orderId)) throw new Error('Another cancel is not possible right now. Recheck the first one.')
    const i = await call('orders.cancelAgain', { accountNumber: first.accountNumber, intentId: first.id, orderId, clientRequestId: crypto.randomUUID() })
    noteIntent(i)
    return i
  })
  handle(IPC.intents, () => [...intents.values()].sort((a, b) => b.createdAt - a.createdAt))
  handle(IPC.recheckIntent, async (_e, id: string) => {
    const i = await call('intents.recheck', { intentId: String(id) })
    return noteIntent(i)
  })
  handle(IPC.acknowledgeIntent, async (_e, id: string, seen: number) => {
    const i = await call('intents.acknowledge', { intentId: String(id), seen: Number(seen) })
    return noteIntent(i)
  })
  handle(IPC.remoteWatchlists, () => call('watchlists.remote'))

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
  handle(IPC.agentRespond, async (_e, id: string, approved: boolean) => {
    // Approving an agent's order is placing it.
    if (approved === true) {
      const a = approvals.get(String(id))
      if (!a) throw new Error('This request is no longer waiting for an answer.')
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

  ipcMain.on(SEND.userStateSet, (e, key: unknown, value: unknown) => {
    if (reloading.has(e.sender) || typeof key !== 'string' || !/^[A-Za-z0-9._:/-]{1,128}$/.test(key)) return
    userState.set(key, value === undefined ? null : value, e.sender.id)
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
