import { BrowserWindow, screen, shell, type Rectangle } from 'electron'
import { join } from 'node:path'
import { EVT } from '@shared/ipc'
import type { PanelSeed, WindowInit } from '@shared/types'
import { store, type LayoutProfile, type WindowRecord } from './settings'

const DEFAULT_SEED: PanelSeed[] = [
  { component: 'watchlist' },
  { component: 'chart' },
  { component: 'ticket' },
  { component: 'positions' },
  { component: 'orders' },
  { component: 'account' }
]

/** Fingerprint of the current monitor arrangement; layouts are stored per fingerprint. */
export function displayKey(displays = screen.getAllDisplays()): string {
  return displays
    .map((d) => `${d.bounds.x},${d.bounds.y},${d.bounds.width}x${d.bounds.height}@${d.scaleFactor}`)
    .sort()
    .join('|')
}

function visibleOnSomeDisplay(b: Rectangle): boolean {
  return screen.getAllDisplays().some((d) => {
    const a = d.workArea
    const ix = Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x))
    const iy = Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y))
    return ix >= 120 && iy >= 80
  })
}

/** Smallest windows: several panels need a desk's room; one alone, a popout, works in less. */
export const DESK_MIN = { width: 720, height: 480 }
export const POPOUT_MIN = { width: 480, height: 380 }

/** The minimum for a window with this saved layout, or these panels to open. */
function minimumFor(layout: unknown, seed: PanelSeed[] = []) {
  const panels = (layout as { panels?: Record<string, unknown> } | undefined)?.panels
  return (panels ? Object.keys(panels).length : seed.length) > 1 ? DESK_MIN : POPOUT_MIN
}

/** `b`, no smaller than `min`; when that makes it grow, moved to stay inside its display. */
function atLeast(b: Rectangle, min: typeof DESK_MIN): Rectangle {
  if (b.width >= min.width && b.height >= min.height) return b
  const width = Math.max(b.width, min.width)
  const height = Math.max(b.height, min.height)
  const a = screen.getDisplayMatching(b).workArea
  return { x: Math.max(a.x, Math.min(b.x, a.x + a.width - width)), y: Math.max(a.y, Math.min(b.y, a.y + a.height - height)), width, height }
}

function clampToPrimary(b: Rectangle): Rectangle {
  const a = screen.getPrimaryDisplay().workArea
  const width = Math.min(b.width, a.width)
  const height = Math.min(b.height, a.height)
  return { x: a.x + Math.max(0, (a.width - width) / 2), y: a.y + Math.max(0, (a.height - height) / 2), width, height }
}

interface Managed {
  id: string
  win: BrowserWindow
  visible?: boolean
  record: WindowRecord
  seed?: PanelSeed[]
}

export class WindowManager {
  private windows = new Map<string, Managed>()
  private byWebContents = new Map<number, Managed>()
  private quitting = false
  private profileKey = displayKey()
  private counter = 0
  private saveTimer: NodeJS.Timeout | null = null

  constructor() {
    screen.on('display-added', () => this.onDisplaysChanged())
    screen.on('display-removed', () => this.onDisplaysChanged())
    screen.on('display-metrics-changed', () => this.onDisplaysChanged())
  }

  setQuitting() {
    this.quitting = true
    this.persist()
  }

  all(): BrowserWindow[] {
    return [...this.windows.values()].map((m) => m.win)
  }

  /** Restore windows for the current monitor setup (or the most recent layout). */
  restore() {
    const profile = this.pickProfile()
    if (profile?.windows.length) for (const rec of profile.windows) this.create(rec)
    else this.create(undefined, DEFAULT_SEED)
  }

  private pickProfile(): LayoutProfile | undefined {
    const layouts = store.layouts
    if (layouts[this.profileKey]) return layouts[this.profileKey]
    // Different monitors than any saved setup: fall back to the most recent and clamp.
    return Object.values(layouts).sort((a, b) => b.updatedAt - a.updatedAt)[0]
  }

  create(record?: WindowRecord, seed?: PanelSeed[], at?: { x: number; y: number }): BrowserWindow {
    const id = record?.id && !this.windows.has(record.id) ? record.id : this.newId()
    let bounds: Rectangle = record?.bounds ?? { ...clampToPrimary({ x: 0, y: 0, width: 1500, height: 920 }) }
    if (at) bounds = { x: Math.round(at.x - 40), y: Math.round(at.y - 20), width: 720, height: 520 }
    if (!visibleOnSomeDisplay(bounds)) bounds = clampToPrimary(bounds)
    const min = minimumFor(record?.layout, seed)
    bounds = atLeast(bounds, min)

    const win = new BrowserWindow({
      ...bounds,
      minWidth: min.width,
      minHeight: min.height,
      show: false,
      backgroundColor: '#0a0a0a',
      titleBarStyle: 'hiddenInset',
      trafficLightPosition: { x: 10, y: 9 },
      title: 'Tasty Desk',
      webPreferences: {
        preload: join(import.meta.dirname, '../preload/index.cjs'),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        spellcheck: false,
        v8CacheOptions: 'bypassHeatCheck'
      }
    })
    const m: Managed = {
      id,
      win,
      record: { id, bounds, maximized: record?.maximized, fullscreen: record?.fullscreen, layout: record?.layout },
      seed
    }
    this.windows.set(id, m)
    this.byWebContents.set(win.webContents.id, m)

    if (record?.maximized) win.maximize()
    if (record?.fullscreen) win.setFullScreen(true)
    const wcId = win.webContents.id
    const syncVisibility = () => this.syncVisibility(wcId)
    win.once('ready-to-show', () => {
      win.show()
      syncVisibility()
    })
    win.on('show', syncVisibility)
    win.on('hide', syncVisibility)
    win.on('minimize', syncVisibility)
    win.on('restore', syncVisibility)
    win.on('focus', syncVisibility)
    win.webContents.on('did-navigate', () => { m.visible = undefined })

    const track = () => {
      if (win.isDestroyed()) return
      m.record.maximized = win.isMaximized()
      m.record.fullscreen = win.isFullScreen()
      if (!m.record.maximized && !m.record.fullscreen) m.record.bounds = win.getBounds()
      this.schedulePersist()
    }
    win.on('moved', track)
    win.on('resized', track)
    win.on('maximize', track)
    win.on('unmaximize', track)
    win.on('enter-full-screen', track)
    win.on('leave-full-screen', track)
    if (process.platform === 'darwin') {
      const syncFullScreen = () => win.webContents.send(EVT.fullScreen, win.isFullScreen())
      win.webContents.on('dom-ready', syncFullScreen)
      win.on('enter-full-screen', syncFullScreen)
      win.on('leave-full-screen', syncFullScreen)
    }
    win.on('closed', () => {
      this.windows.delete(id)
      this.byWebContents.delete(wcId)
      // A window the user closes is gone from the layout; on quit we keep everything.
      if (!this.quitting) this.persist()
    })

    // External links open in the browser, never inside the app.
    win.webContents.setWindowOpenHandler(({ url }) => {
      if (/^https?:/.test(url)) void shell.openExternal(url)
      return { action: 'deny' }
    })
    win.webContents.on('will-navigate', (e, url) => {
      if (!url.startsWith(process.env.ELECTRON_RENDERER_URL ?? 'file://')) e.preventDefault()
    })

    if (process.env.ELECTRON_RENDERER_URL) void win.loadURL(process.env.ELECTRON_RENDERER_URL)
    else void win.loadFile(join(import.meta.dirname, '../renderer/index.html'))
    return win
  }

  private newId() {
    let id: string
    do id = `w${Date.now().toString(36)}${(this.counter++).toString(36)}`
    while (this.windows.has(id))
    return id
  }

  syncVisibility(webContentsId: number) {
    const m = this.byWebContents.get(webContentsId)
    if (!m || m.win.isDestroyed()) return
    const visible = !m.win.isMinimized() && (m.win.isVisible() || m.win.isFocused())
    if (m.visible === visible) return
    m.visible = visible
    m.win.webContents.send(EVT.windowVisible, visible)
  }

  initFor(webContentsId: number): WindowInit {
    const m = this.byWebContents.get(webContentsId)
    const perf = process.env.TASTY_PERF === '1'
    const perfHud = process.env.TASTY_PERF_HUD === '1'
    if (!m) return { windowId: 'unknown', seed: DEFAULT_SEED, perf, perfHud }
    return { windowId: m.id, layout: m.record.layout, seed: m.record.layout ? undefined : m.seed ?? DEFAULT_SEED, perf, perfHud }
  }

  saveLayout(webContentsId: number, layout: unknown) {
    const m = this.byWebContents.get(webContentsId)
    if (!m) return
    m.record.layout = layout
    // A second panel makes a popout a desk; back to one, it may shrink again.
    const min = minimumFor(layout)
    m.win.setMinimumSize(min.width, min.height)
    const now = m.win.getBounds()
    const next = atLeast(now, min)
    if (next !== now) {
      m.win.setBounds(next)
      m.record.bounds = next
    }
    this.schedulePersist()
  }

  /** Close an emptied window (all its panels were popped out or closed). */
  closeIfEmpty(webContentsId: number) {
    const m = this.byWebContents.get(webContentsId)
    if (m && this.windows.size > 1) m.win.close()
  }

  sendToFocused(channel: string, payload: unknown) {
    const w = BrowserWindow.getFocusedWindow() ?? this.all()[0]
    w?.webContents.send(channel, payload)
  }

  addPanelToFocused(seed: PanelSeed) {
    if (!this.windows.size) this.create(undefined, [seed])
    else this.sendToFocused(EVT.addPanel, seed)
  }

  private schedulePersist() {
    if (this.saveTimer) return
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null
      this.persist()
    }, 400)
  }

  private persist() {
    if (this.saveTimer) clearTimeout(this.saveTimer)
    this.saveTimer = null
    const windows = [...this.windows.values()].map((m) => m.record)
    if (!windows.length) return
    store.setLayoutProfile(this.profileKey, { updatedAt: Date.now(), windows })
    if (this.quitting) store.flush()
  }

  private onDisplaysChanged() {
    const key = displayKey()
    if (key === this.profileKey) return
    this.persist()
    this.profileKey = key
    const saved = store.layouts[key]
    for (const m of this.windows.values()) {
      const rec = saved?.windows.find((w) => w.id === m.id)
      if (rec) {
        m.record.bounds = atLeast(rec.bounds, minimumFor(m.record.layout, m.seed))
        m.win.setBounds(m.record.bounds)
      } else if (!visibleOnSomeDisplay(m.win.getBounds())) {
        const b = clampToPrimary(m.win.getBounds())
        m.win.setBounds(b)
        m.record.bounds = b
      }
    }
    this.schedulePersist()
  }
}
