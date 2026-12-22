import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import { EVT, IPC, SEND, type TastyApi } from '@shared/ipc'

const events: Record<string, string> = {
  quotes: EVT.quotes,
  candles: EVT.candles,
  timesales: EVT.timesales,
  account: EVT.account,
  status: EVT.status,
  link: EVT.link,
  stage: EVT.stage,
  settings: EVT.settings,
  addPanel: EVT.addPanel,
  agentStatus: EVT.agentStatus,
  agentApproval: EVT.agentApproval,
  agentApprovalDone: EVT.agentApprovalDone,
  lock: EVT.lock,
  userState: EVT.userState,
  freshness: EVT.freshness,
  intent: EVT.intent,
  alarm: EVT.alarm,
  metrics: EVT.metrics,
  surface: EVT.surface
}

const invoke = (ch: string, ...args: unknown[]) => ipcRenderer.invoke(ch, ...args)

// Prefetch initial window state immediately in preload so it runs in parallel
// with parsing the renderer CSS/JS bundles.
let prefetchedInit: Promise<unknown> | null = invoke(IPC.init)
prefetchedInit.catch(() => {})

const api: TastyApi = {
  init: () => {
    if (prefetchedInit) {
      const p = prefetchedInit
      prefetchedInit = null
      return p
    }
    return invoke(IPC.init)
  },
  saveLayout: (layout) => ipcRenderer.send(IPC.saveLayout, layout),
  popout: (seed, x, y) => invoke(IPC.popout, seed, x, y),
  newWindow: () => invoke(IPC.newWindow),

  status: () => invoke(IPC.status),
  settings: () => invoke(IPC.settingsGet),
  updateSettings: (p) => invoke(IPC.settingsSet, p),
  server: () => invoke(IPC.serverStatus),
  pairServer: (input) => invoke(IPC.serverPair, input),
  forgetServer: () => invoke(IPC.serverForget),
  reconnectServer: () => invoke(IPC.serverReconnect),

  resolve: (input) => invoke(IPC.resolve, input),
  search: (q) => invoke(IPC.search, q),
  chain: (u) => invoke(IPC.chain, u),
  metrics: (s) => invoke(IPC.metrics, s),
  subscribeMetrics: (s) => ipcRenderer.send(SEND.metricsSub, s),
  unsubscribeMetrics: (s) => ipcRenderer.send(SEND.metricsUnsub, s),
  subscribeSurface: (s) => ipcRenderer.send(SEND.surfaceSub, s),
  unsubscribeSurface: (s) => ipcRenderer.send(SEND.surfaceUnsub, s),

  accountSnapshot: () => invoke(IPC.accountSnapshot),
  selectAccount: (a) => invoke(IPC.selectAccount, a),

  preview: (p) => invoke(IPC.preview, p),
  submitIntent: (p) => invoke(IPC.submitIntent, p),
  cancelOrder: (p) => invoke(IPC.cancelOrder, p),
  cancelOrders: (jobs) => invoke(IPC.cancelOrders, jobs),
  intents: () => invoke(IPC.intents),
  recheckIntent: (id) => invoke(IPC.recheckIntent, id),
  acknowledgeIntent: (id) => invoke(IPC.acknowledgeIntent, id),

  remoteWatchlists: () => invoke(IPC.remoteWatchlists),

  linkState: () => invoke(IPC.linkGet),
  setLink: (color, inst) => ipcRenderer.send(SEND.linkSet, color, inst),
  stage: (order) => ipcRenderer.send(SEND.stage, order),

  subscribeQuotes: (s) => ipcRenderer.send(SEND.quoteSub, s),
  unsubscribeQuotes: (s) => ipcRenderer.send(SEND.quoteUnsub, s),
  subscribeCandles: (sym, period, from, rth) => ipcRenderer.send(SEND.candleSub, sym, period, from, rth),
  unsubscribeCandles: (sym, period, rth) => ipcRenderer.send(SEND.candleUnsub, sym, period, rth),
  subscribeTimeSales: (sym) => ipcRenderer.send(SEND.tsSub, sym),
  unsubscribeTimeSales: (sym) => ipcRenderer.send(SEND.tsUnsub, sym),

  agentStatus: () => invoke(IPC.agentStatus),
  updateAgent: (p) => invoke(IPC.agentUpdate, p),
  regenerateAgentToken: () => invoke(IPC.agentRegenerateToken),
  copyAgent: (kind) => invoke(IPC.agentCopy, kind),
  respondApproval: (id, ok) => invoke(IPC.agentRespond, id, ok),

  perf: () => invoke(IPC.perf),
  reportRendererPerf: (s) => ipcRenderer.send(SEND.rendererPerf, s),
  mark: (name, at) => ipcRenderer.send(SEND.mark, name, at),

  unlock: () => invoke(IPC.unlock),
  lockNow: () => ipcRenderer.send(SEND.lockNow),
  updateLock: (p) => invoke(IPC.lockUpdate, p),

  setUserState: (key, value) => ipcRenderer.send(SEND.userStateSet, key, value),

  on: ((evt: string, cb: (p: unknown) => void) => {
    const ch = events[evt]
    if (!ch) throw new Error(`unknown event ${evt}`)
    const listener = (_e: IpcRendererEvent, payload: unknown) => cb(payload)
    ipcRenderer.on(ch, listener)
    return () => ipcRenderer.removeListener(ch, listener)
  }) as TastyApi['on']
}

contextBridge.exposeInMainWorld('tasty', api)
