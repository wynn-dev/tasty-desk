import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { app, BrowserWindow, ipcMain, Menu, powerMonitor, type IpcMainInvokeEvent, type MenuItemConstructorOptions } from 'electron'
import { EVT, IPC, SEND } from '@shared/ipc'
import type {
  AgentSettings,
  BracketRequest,
  CredentialsInput,
  Env,
  Instrument,
  LinkColor,
  LinkState,
  OrderRequest,
  PanelKind,
  PanelSeed,
  PerfStats,
  Settings,
  StagedOrder
} from '@shared/types'
import { benchEnabled, runBench } from './bench'
import { AgentAccess } from './mcp/agentAccess'
import { Session } from './session'
import { store } from './settings'
import { WindowManager } from './windows'

// Snappier UI on macOS: keep the GPU compositor busy-free and avoid
// renderer throttling for windows on secondary monitors.
app.commandLine.appendSwitch('disable-renderer-backgrounding')
app.setName('Tasty Desk')
app.setAboutPanelOptions({
  applicationName: 'Tasty Desk',
  credits: 'Market data and brokerage by tastytrade. Charts by TradingView Lightweight Charts™ (https://www.tradingview.com).'
})

let windows: WindowManager
let session: Session
let agents: AgentAccess
const linkState: LinkState = {}
const rendererPerf = new Map<number, { fps: number; longTasks: number; patchApplyMs: number }>()

function broadcast(channel: string, payload: unknown) {
  for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send(channel, payload)
}

function startSession() {
  session?.stop()
  session = new Session({
    status: (s) => broadcast(EVT.status, s),
    account: (s) => broadcast(EVT.account, s)
  })
  broadcast(EVT.status, session.status)
  void session.start()
}

/** Restart streams after a network change or sleep, keeping windows intact. */
function restartSessionPreservingSubscriptions() {
  // Renderers re-subscribe when they see a fresh status with a new session.
  startSession()
  broadcast(EVT.settings, store.settings)
}

function handle<A extends unknown[], R>(channel: string, fn: (e: IpcMainInvokeEvent, ...args: A) => R | Promise<R>) {
  ipcMain.handle(channel, async (e, ...args) => fn(e, ...(args as A)))
}

function registerIpc() {
  handle(IPC.init, (e) => windows.initFor(e.sender.id))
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

  handle(IPC.status, () => session.status)
  handle(IPC.settingsGet, () => store.settings)
  handle(IPC.settingsSet, (_e, patch: Partial<Settings>) => {
    const { env: _ignored, ...rest } = patch
    const s = store.updateSettings(rest)
    if (rest.flushIntervalMs) session.md.setFlushInterval(rest.flushIntervalMs)
    if (rest.readOnly !== undefined) session.status = { ...session.status, readOnly: s.readOnly }
    broadcast(EVT.settings, s)
    broadcast(EVT.status, session.status)
    return s
  })
  handle(IPC.setCredentials, (_e, c: CredentialsInput) => {
    if (!c.clientSecret?.trim() || !c.refreshToken?.trim()) throw new Error('Client secret and refresh token are required')
    store.saveCredentials(c.env, { clientSecret: c.clientSecret.trim(), refreshToken: c.refreshToken.trim() })
    store.updateSettings({ env: c.env })
    restartSessionPreservingSubscriptions()
    return session.status
  })
  handle(IPC.clearCredentials, () => {
    if (session.env !== 'mock') store.clearCredentials(session.env)
    restartSessionPreservingSubscriptions()
    return session.status
  })
  handle(IPC.setEnv, (_e, env: Env) => {
    store.updateSettings({ env })
    restartSessionPreservingSubscriptions()
    return session.status
  })

  handle(IPC.resolve, (_e, input: string) => session.resolve(input))
  handle(IPC.search, (_e, q: string) => session.search(q))
  handle(IPC.chain, (_e, u: Instrument) => session.chain(u))
  handle(IPC.accountSnapshot, () => session.account?.snapshot() ?? { accounts: [], positions: [], orders: [] })
  handle(IPC.selectAccount, (_e, acct: string) => session.selectAccount(acct))

  handle(IPC.dryRun, (_e, o: OrderRequest) => session.dryRun(o))
  handle(IPC.submit, (_e, o: OrderRequest) => session.submit(o))
  handle(IPC.dryRunBracket, (_e, b: BracketRequest) => session.dryRunBracket(b))
  handle(IPC.submitBracket, (_e, b: BracketRequest) => session.submitBracket(b))
  handle(IPC.cancel, (_e, id: string) => session.cancel(id))
  handle(IPC.cancelComplex, (_e, id: string) => session.cancelComplex(id))
  handle(IPC.replace, (_e, id: string, o: OrderRequest) => session.replace(id, o))
  handle(IPC.remoteWatchlists, () => session.remoteWatchlists())

  handle(IPC.agentStatus, () => agents.status())
  handle(IPC.agentUpdate, (_e, patch: Partial<AgentSettings>) => agents.update(patch ?? {}))
  handle(IPC.agentRegenerateToken, () => agents.regenerateToken())
  handle(IPC.agentCopy, (_e, kind: 'token' | 'command') => agents.copy(kind === 'token' ? 'token' : 'command'))
  handle(IPC.agentRespond, (e, id: string, approved: boolean) => agents.respond(String(id), approved === true, e.sender.id))

  handle(IPC.linkGet, () => linkState)
  ipcMain.on(SEND.linkSet, (_e, color: LinkColor, inst: Instrument) => {
    if (color === 'none') return
    linkState[color] = inst
    broadcast(EVT.link, linkState)
  })
  ipcMain.on(SEND.stage, (e, order: StagedOrder) => {
    // Staged orders go to the sender's window first (ticket in same window),
    // and to all windows so a ticket on another monitor in the same color picks it up.
    broadcast(EVT.stage, { ...order, origin: e.sender.id })
  })

  ipcMain.on(SEND.quoteSub, (e, syms: string[]) => session.md.subscribeQuotes(e.sender, syms))
  ipcMain.on(SEND.quoteUnsub, (e, syms: string[]) => session.md.unsubscribeQuotes(e.sender, syms))
  ipcMain.on(SEND.candleSub, (e, sym: string, period: string, from: number, rth: boolean) =>
    session.md.subscribeCandles(e.sender, sym, period, from, rth)
  )
  ipcMain.on(SEND.candleUnsub, (e, sym: string, period: string, rth: boolean) => session.md.unsubscribeCandles(e.sender, sym, period, rth))
  ipcMain.on(SEND.tsSub, (e, sym: string) => session.md.subscribeTimeSales(e.sender, sym))
  ipcMain.on(SEND.tsUnsub, (e, sym: string) => session.md.unsubscribeTimeSales(e.sender, sym))

  ipcMain.on(SEND.rendererPerf, (e, s: { fps: number; longTasks: number; patchApplyMs: number }) => rendererPerf.set(e.sender.id, s))
  handle(IPC.perf, (): PerfStats => {
    const metrics = app.getAppMetrics()
    const procs = metrics.map((m) => ({ type: m.type, cpu: m.cpu.percentCPUUsage, memMB: m.memory.workingSetSize / 1024 }))
    const main = metrics.find((m) => m.type === 'Browser')
    const md = session.md.stats
    return {
      ...md,
      subscriptions: session.md.subscriptionCount,
      mainCpu: main?.cpu.percentCPUUsage ?? 0,
      mainMemMB: (main?.memory.workingSetSize ?? 0) / 1024,
      totalMemMB: procs.reduce((a, p) => a + p.memMB, 0),
      processes: procs
    }
  })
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

app.whenReady().then(() => {
  // Packaged builds get the icon from the bundle; show it in dev too.
  if (!app.isPackaged && process.platform === 'darwin') {
    const icon = join(import.meta.dirname, '../../assets/icon.png')
    if (existsSync(icon)) app.dock?.setIcon(icon)
  }
  windows = new WindowManager()
  agents = new AgentAccess(() => session, broadcast)
  registerIpc()
  buildMenu()
  if (benchEnabled()) {
    process.env.TASTY_PERF = '1'
    store.updateSettings({ env: 'mock', readOnly: false })
    startSession()
    void runBench(windows, () => session.md)
    return
  }
  startSession()
  void agents.apply()
  windows.restore()

  powerMonitor.on('resume', () => {
    // Sockets are usually dead after sleep; reconnect promptly.
    restartSessionPreservingSubscriptions()
  })

  app.on('activate', () => {
    if (!BrowserWindow.getAllWindows().length) windows.restore()
  })
})

app.on('before-quit', () => {
  agents?.stop()
  windows?.setQuitting()
  store.flush()
})

app.on('window-all-closed', () => {
  // Trading desks are usually closed on purpose; quit fully like TWS.
  app.quit()
})
