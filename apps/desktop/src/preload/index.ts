import { contextBridge, ipcRenderer, webFrame, type IpcRendererEvent } from 'electron'
import { EVT, IPC, SEND, type TastyApi } from '@shared/ipc'
import { LOOK_ARG } from '@shared/looks'

// The look is on the page before anything is painted. The page has no root element yet when this runs early.
const look = process.argv.find((a) => a.startsWith(LOOK_ARG))?.slice(LOOK_ARG.length)
if (look) {
  const put = () => {
    if (!document.documentElement) return false
    document.documentElement.dataset.look = look
    return true
  }
  if (!put()) {
    const wait = new MutationObserver(() => put() && wait.disconnect())
    wait.observe(document, { childList: true })
  }
}

// Chromium shares page zoom across windows, including changes from the View menu.
// The Mac window buttons stay the same size when the page zooms.
let fullScreen = false
let zoom = 0
function updateZoom() {
  const factor = webFrame.getZoomFactor()
  if (factor !== zoom) {
    zoom = factor
    ipcRenderer.send(SEND.zoomChanged)
  }
  if (process.platform === 'darwin') {
    const style = document.documentElement.style
    style.setProperty('--titlebar-zoom', String(fullScreen ? 1 : zoom))
    style.setProperty('--window-buttons-height', fullScreen ? '0px' : `${30 / zoom}px`)
  }
}
window.addEventListener('DOMContentLoaded', updateZoom)
window.addEventListener('resize', updateZoom)
ipcRenderer.on(EVT.fullScreen, (_, full: boolean) => {
  fullScreen = full
  updateZoom()
})

const events: Record<string, string> = {
  quotes: EVT.quotes,
  candles: EVT.candles,
  timesales: EVT.timesales,
  account: EVT.account,
  status: EVT.status,
  link: EVT.link,
  linkPick: EVT.linkPick,
  stage: EVT.stage,
  stageTaken: EVT.stageTaken,
  settings: EVT.settings,
  look: EVT.look,
  undo: EVT.undo,
  desk: EVT.desk,
  canMoveBack: EVT.canMoveBack,
  showPanel: EVT.showPanel,
  dockLayout: EVT.dockLayout,
  windowVisible: EVT.windowVisible,
  agentStatus: EVT.agentStatus,
  agentApproval: EVT.agentApproval,
  agentApprovalDone: EVT.agentApprovalDone,
  lock: EVT.lock,
  userState: EVT.userState,
  watchlists: EVT.watchlists,
  alerts: EVT.alerts,
  freshness: EVT.freshness,
  unsaved: EVT.unsaved,
  intent: EVT.intent,
  results: EVT.results,
  news: EVT.news,
  newsSound: EVT.newsSound,
  showOrders: EVT.showOrders,
  showAlerts: EVT.showAlerts,
  waiting: EVT.waiting,
  alarm: EVT.alarm,
  metrics: EVT.metrics,
  surface: EVT.surface,
  update: EVT.update
}

const invoke = (ch: string, ...args: unknown[]) => ipcRenderer.invoke(ch, ...args)

const api: TastyApi = {
  // Snapshot when the renderer is ready to subscribe. Pairing can finish
  // while its bundles load, before any status listener exists.
  init: () => invoke(IPC.init),
  saveLayout: (layout) => ipcRenderer.send(IPC.saveLayout, layout),
  popout: (seed, x, y, place) => invoke(IPC.popout, seed, x, y, place),
  newWindow: () => invoke(IPC.newWindow),
  moveBack: (seed, alone) => invoke(IPC.moveBack, seed, alone),
  askOtherWindow: (kind, command) => invoke(IPC.askOtherWindow, kind, command),
  panelClosed: (panel, last) => ipcRenderer.send(SEND.panelClosed, panel, last),
  showPanel: (kind, link) => invoke(IPC.showPanel, kind, link),
  edit: (what) => ipcRenderer.send(SEND.edit, what),
  copyText: (text) => ipcRenderer.send(SEND.copyText, text),

  status: () => invoke(IPC.status),
  settings: () => invoke(IPC.settingsGet),
  updateSettings: (p) => invoke(IPC.settingsSet, p),
  setLook: (look) => invoke(IPC.lookSet, look),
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

  preview: (p, said) => invoke(IPC.preview, p, said),
  submitIntent: (p, said) => invoke(IPC.submitIntent, p, said),
  stopSends: (ids) => invoke(IPC.stopSends, ids),
  planCancels: (targets) => invoke(IPC.planCancels, targets),
  cancelOrders: (planId) => invoke(IPC.cancelOrders, planId),
  reviewCancelAgain: (id, orderId) => invoke(IPC.reviewCancelAgain, id, orderId),
  intents: () => invoke(IPC.intents),
  recheckIntent: (id) => invoke(IPC.recheckIntent, id),
  acknowledgeIntent: (id, seen, outcome) => invoke(IPC.acknowledgeIntent, id, seen, outcome),
  dismissResults: (ids) => invoke(IPC.dismissResults, ids),
  resultsShown: (ids) => ipcRenderer.send(SEND.resultsShown, ids),
  openNews: (ids) => invoke(IPC.openNews, ids),
  muteNews: (muted) => ipcRenderer.send(SEND.newsMute, muted),

  remoteWatchlists: () => invoke(IPC.remoteWatchlists),
  editWatchlists: (e) => invoke(IPC.editWatchlists, e),
  addAlert: (on) => invoke(IPC.addAlert, on),
  moveAlert: (id, price) => invoke(IPC.moveAlert, id, price),
  removeAlerts: (ids) => invoke(IPC.removeAlerts, ids),

  linkState: () => invoke(IPC.linkGet),
  setLink: (color, inst) => ipcRenderer.send(SEND.linkSet, color, inst),
  pickLink: (color) => ipcRenderer.send(SEND.linkPick, color),
  stage: (order) => ipcRenderer.send(SEND.stage, order),
  stageTaken: (id) => ipcRenderer.send(SEND.stageTaken, id),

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
  respondApproval: (id, ok, said) => invoke(IPC.agentRespond, id, ok, said),

  perf: () => invoke(IPC.perf),
  reportRendererPerf: (s) => ipcRenderer.send(SEND.rendererPerf, s),
  mark: (name, at) => ipcRenderer.send(SEND.mark, name, at),

  unlock: () => invoke(IPC.unlock),
  lockNow: () => ipcRenderer.send(SEND.lockNow),
  updateLock: (p) => invoke(IPC.lockUpdate, p),

  checkUpdate: (opened) => ipcRenderer.send(SEND.updateCheck, opened),
  setAutoUpdate: (on) => ipcRenderer.send(SEND.updateAuto, on),
  updateNow: (accepted, only) => invoke(IPC.updateNow, accepted, only),
  zoom: () => webFrame.getZoomFactor(),
  stepZoom: (by) => ipcRenderer.send(SEND.zoomStep, by),
  setDraft: (held) => ipcRenderer.send(SEND.draft, held),

  setUserState: (key, value, source) => ipcRenderer.send(SEND.userStateSet, key, value, source),

  deskDone: (id) => ipcRenderer.send(SEND.deskDone, id),

  on: ((evt: string, cb: (...payload: unknown[]) => void) => {
    const ch = events[evt]
    if (!ch) throw new Error(`unknown event ${evt}`)
    const listener = (_e: IpcRendererEvent, ...payload: unknown[]) => cb(...payload)
    ipcRenderer.on(ch, listener)
    return () => ipcRenderer.removeListener(ch, listener)
  }) as TastyApi['on']
}

contextBridge.exposeInMainWorld('tasty', api)
