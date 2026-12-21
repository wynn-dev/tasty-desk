import { enableCompileCache } from 'node:module'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { app, BrowserWindow, clipboard, ipcMain, Menu, powerMonitor, type IpcMainInvokeEvent, type MenuItemConstructorOptions } from 'electron'
import type { BootState, DesktopInit, Freshness, LockSettings, StartupMark, StartupTimes } from '@shared/desktop'
import { EVT, IPC, SEND } from '@shared/ipc'
import type {
  AccountSnapshot,
  AgentSettings,
  AgentStatus,
  BracketRequest,
  Instrument,
  LinkColor,
  LinkState,
  OrderRequest,
  PanelKind,
  PanelSeed,
  PerfStats,
  Quote,
  Settings,
  StagedOrder
} from '@shared/types'
import { ORDER_ACTIONS, RpcError, type MethodName, type Params, type Result } from '@tasty-desk/protocol'
import { benchEnabled, runBench } from './bench'
import { StartupCache } from './cache'
import { AppLock, DEFAULT_LOCK, orderPrompt, testHooksEnabled, type Authenticator } from './lock'
import { DesktopMarket } from './market'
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
let linkState: LinkState = {}
const rendererPerf = new Map<number, { fps: number; longTasks: number; patchApplyMs: number }>()

// ------------------------------------------------------------------ startup cache

const cache = new StartupCache(() => ({
  serverUrl: store.server?.url,
  env: link?.ready ? link.connectionStatus().env : cache.data.env,
  account: account.accounts.length || account.positions.length ? account : cache.data.account,
  ...market.cacheSnapshot(),
  userState: userState.all(),
  pendingUserState: userState.pendingKeys(),
  link: linkState
}))
const cached = cache.forServer(store.server?.url)
linkState = { ...(cached.link ?? {}) }
let account: AccountSnapshot = cached.account ?? EMPTY_ACCOUNT
let resumeAt = 0
const market = new DesktopMarket(store.settings.flushIntervalMs, {
  cachedCandles: (key) => cache.forServer(store.server?.url).candles.find((c) => c.key === key)?.bars,
  onDirty: () => cache.touch()
})
const userState = new UserStateSync(
  { entries: cached.userState, pending: cached.pendingUserState },
  (e, except) => {
    for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed() && w.webContents.id !== except) w.webContents.send(EVT.userState, e)
  },
  () => cache.touch()
)

// ------------------------------------------------------------------ freshness

let freshness: Freshness = { live: false, asOf: cached.savedAt || undefined }
let accountLive = false
let lastLiveAt = 0

function updateFreshness() {
  const live = !!link?.ready && accountLive
  if (live) lastLiveAt = Date.now()
  if (live === freshness.live) return
  freshness = live ? { live: true } : { live: false, asOf: lastLiveAt || cached.savedAt || undefined }
  broadcast(EVT.freshness, freshness)
}

// ------------------------------------------------------------------ app lock

const lock = new AppLock(
  { ...DEFAULT_LOCK, ...(store.lock ?? {}) },
  (s: LockSettings) => store.setLock(s),
  (s) => broadcast(EVT.lock, s)
)

function broadcast(channel: string, payload: unknown) {
  for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send(channel, payload)
}

/** Settings as the renderers see them: local preferences plus the server's env and read-only. */
function settingsView(): Settings {
  const st = link.connectionStatus()
  return { ...store.settings, env: st.env, readOnly: st.readOnly }
}

let lastStatusJson = ''
function pushStatus() {
  const st = link.connectionStatus()
  if (!link.ready) accountLive = false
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
  if (ORDER_ACTIONS.includes(method)) await lock.authorizeOrder(orderPrompt(method, args[0], account.orders))
  try {
    return await c.call(method, ...args)
  } catch (e) {
    throw new Error((e as Error).message)
  }
}

/** Cancel-style calls answer {ok, error} instead of throwing, as they always did. */
async function okOrError(fn: () => Promise<{ ok: boolean; error?: string }>) {
  try {
    return await fn()
  } catch (e) {
    return { ok: false, error: e instanceof RpcError || e instanceof Error ? e.message : String(e) }
  }
}

function setupLink() {
  link = new ServerLink(() => pushStatus())
  link.cachedEnv = cached.env
  link.onClient((c) => {
    // Wake → live: the first quotes from a connection made after the wake.
    const born = Date.now()
    c.on('quotes', () => {
      if (!resumeAt || born < resumeAt) return
      startup.marks['resume-live'] = Date.now()
      console.log(`[startup] wake → live quotes ${Date.now() - resumeAt} ms`)
      resumeAt = 0
    })
    market.attach(c)
    userState.attach(c)
    c.on('ready', () => {
      accountLive = false
      void c.call('account.snapshot').then(
        (a) => {
          account = a
          accountLive = true
          broadcast(EVT.account, a)
          updateFreshness()
          cache.touch()
        },
        () => {}
      )
      void c.call('agent.status').then(
        (a) => broadcast(EVT.agentStatus, a),
        () => {}
      )
      pushStatus()
    })
    c.on('account', (a) => {
      account = a
      accountLive = true
      broadcast(EVT.account, a)
      updateFreshness()
      cache.touch()
    })
    c.on('agentStatus', (a) => broadcast(EVT.agentStatus, a))
    c.on('approval', (a) => {
      broadcast(EVT.agentApproval, a)
      const w = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows().find((x) => !x.isDestroyed() && x.isVisible())
      if (w && !w.isDestroyed()) {
        if (w.isMinimized()) w.restore()
        w.flashFrame(true)
        setTimeout(() => !w.isDestroyed() && w.flashFrame(false), 10_000)
      }
    })
    c.on('approvalDone', ({ id }) => broadcast(EVT.agentApprovalDone, id))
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
      maxActionsPerMinute: 10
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
  ipcMain.handle(channel, async (e, ...args) => fn(e, ...(args as A)))
}

function bootState(): BootState {
  const quotes = new Map<string, Quote>(Object.entries(cache.forServer(store.server?.url).quotes))
  for (const [s, q] of Object.entries(market.cacheSnapshot().quotes)) quotes.set(s, q)
  return {
    status: link.connectionStatus(),
    settings: settingsView(),
    account,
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
    if (Object.keys(rest).length) store.updateSettings(rest)
    if (rest.flushIntervalMs) market.setFlushInterval(rest.flushIntervalMs)
    try {
      if (typeof readOnly === 'boolean' && readOnly !== link.connectionStatus().readOnly) await call('server.setReadOnly', { readOnly })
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
    userState.detach()
    link.forget()
    account = EMPTY_ACCOUNT
    accountLive = false
    broadcast(EVT.account, account)
    return link.status()
  })
  handle(IPC.serverReconnect, async () => {
    await link.reconnect()
    return link.status()
  })

  handle(IPC.resolve, (_e, input: string) => call('symbols.resolve', { input }))
  handle(IPC.search, (_e, query: string) => call('symbols.search', { query }))
  handle(IPC.chain, (_e, underlying: Instrument) => call('chain.get', { underlying }))
  handle(IPC.accountSnapshot, () => (link.ready ? call('account.snapshot') : account))
  handle(IPC.selectAccount, async (_e, accountNumber: string) => {
    await call('account.select', { accountNumber })
  })

  handle(IPC.dryRun, (_e, order: OrderRequest) => call('orders.dryRun', { order }))
  handle(IPC.submit, (_e, order: OrderRequest) => call('orders.submit', { order }))
  handle(IPC.dryRunBracket, (_e, bracket: BracketRequest) => call('orders.dryRunBracket', { bracket }))
  handle(IPC.submitBracket, (_e, bracket: BracketRequest) => call('orders.submitBracket', { bracket }))
  handle(IPC.cancel, (_e, orderId: string) => okOrError(() => call('orders.cancel', { orderId: String(orderId) })))
  handle(IPC.cancelComplex, (_e, complexOrderId: string) => okOrError(() => call('orders.cancelComplex', { complexOrderId: String(complexOrderId) })))
  handle(IPC.replace, (_e, orderId: string, order: OrderRequest) => call('orders.replace', { orderId: String(orderId), order }))
  handle(IPC.remoteWatchlists, () => call('watchlists.remote'))

  handle(IPC.agentStatus, () => (link.ready ? call('agent.status') : offlineAgentStatus()))
  handle(IPC.agentUpdate, (_e, patch: Partial<AgentSettings>) => call('agent.update', { patch: patch ?? {} }))
  handle(IPC.agentRegenerateToken, () => call('agent.regenerateToken'))
  handle(IPC.agentCopy, async (_e, kind: 'token' | 'command') => {
    // The token goes from the server straight to the clipboard; never to a renderer.
    const { token, url } = await call('agent.token')
    clipboard.writeText(kind === 'token' ? token : `claude mcp add --transport http tasty-desk ${url} --header "Authorization: Bearer ${token}"`)
  })
  handle(IPC.agentRespond, async (_e, id: string, approved: boolean) => {
    // Approving an agent's order is placing it.
    if (approved === true) await lock.authorizeOrder("approve the agent's order action")
    await call('approvals.respond', { id: String(id), approved: approved === true })
  })

  handle(IPC.linkGet, () => linkState)
  ipcMain.on(SEND.linkSet, (_e, color: LinkColor, inst: Instrument) => {
    if (color === 'none') return
    linkState[color] = inst
    broadcast(EVT.link, linkState)
    cache.touch()
  })
  ipcMain.on(SEND.stage, (e, order: StagedOrder) => {
    // Staged orders go to the sender's window first (ticket in same window),
    // and to all windows so a ticket on another monitor in the same color picks it up.
    broadcast(EVT.stage, { ...order, origin: e.sender.id })
  })

  ipcMain.on(SEND.quoteSub, (e, syms: string[]) => market.subscribeQuotes(e.sender, syms))
  ipcMain.on(SEND.quoteUnsub, (e, syms: string[]) => market.unsubscribeQuotes(e.sender, syms))
  ipcMain.on(SEND.candleSub, (e, sym: string, period: string, from: number, rth: boolean) => market.subscribeCandles(e.sender, sym, period, from, rth))
  ipcMain.on(SEND.candleUnsub, (e, sym: string, period: string, rth: boolean) => market.unsubscribeCandles(e.sender, sym, period, rth))
  ipcMain.on(SEND.tsSub, (e, sym: string) => market.subscribeTimeSales(e.sender, sym))
  ipcMain.on(SEND.tsUnsub, (e, sym: string) => market.unsubscribeTimeSales(e.sender, sym))

  ipcMain.on(SEND.userStateSet, (e, key: unknown, value: unknown) => {
    if (typeof key !== 'string' || !/^[A-Za-z0-9._:/-]{1,128}$/.test(key)) return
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
    const { parsePairingLink } = await import('@tasty-desk/protocol')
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
    settle: null as null | ((ok: boolean) => void),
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
  ['timesales', 'Time & Sales', 'CmdOrCtrl+8']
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
    if (!(await autoPair())) await link.start()
    process.env.TASTY_PERF = '1'
    void runBench(windows, () => market)
    return
  }
  lock.start()
  // Windows first: they paint the cached desk while the device key is read
  // from the keychain and the socket connects.
  windows.restore()
  buildMenu()
  if (!(await autoPair())) await link.start()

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
