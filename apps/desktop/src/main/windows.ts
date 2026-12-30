import { BrowserWindow, screen, shell, type BaseWindow, type Input, type Rectangle } from 'electron'
import { join } from 'node:path'
import type { DeskCommand, PanelPlace, PlacedPanel } from '@shared/desk'
import { EVT, SEND } from '@shared/ipc'
import { LOOK_ARG, lookOf } from '@shared/looks'
import type { LinkColor, PanelKind, PanelSeed, WindowInit } from '@shared/types'
import { devRendererUrl, isOwnPage } from './release'
import { store, type Closed, type LayoutProfile, type WindowRecord } from './settings'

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

/** The keys that send, change or cancel an order: ⌘↵ in a ticket, and what presses a button. */
const acts = ({ key, code }: Input) => key === 'Enter' || key === ' ' || code === 'Space'

/** The first half of a shortcut, such as ⌘↵: it does nothing by itself. */
const MODIFIERS = new Set(['Alt', 'AltGraph', 'CapsLock', 'Control', 'Fn', 'FnLock', 'Hyper', 'Meta', 'NumLock', 'ScrollLock', 'Shift', 'Super', 'Symbol', 'SymbolLock'])

/** A key pressed on purpose. One still down from the menu, such as an arrow, goes on repeating into the page. */
const typed = ({ type, key, isAutoRepeat }: Input) => type === 'keyDown' && !isAutoRepeat && !MODIFIERS.has(key)

/** Return or Space alone: on the lock screen they unlock. */
const unlocks = (input: Input) => acts(input) && !input.meta && !input.control && !input.alt

/** How many closed tabs and windows Reopen goes back. */
const KEEP_CLOSED = 20

const panelsIn = (layout: unknown) => (layout as { panels?: Record<string, { contentComponent?: string }> } | undefined)?.panels ?? {}

/** Keep at least the same page area as at actual size, as far as the display allows. */
function minimumFor(layout: unknown, seed: PanelSeed[] = [], zoom = 1) {
  const panels = (layout as { panels?: Record<string, unknown> } | undefined)?.panels
  const base = (panels ? Object.keys(panels).length : seed.length) > 1 ? DESK_MIN : POPOUT_MIN
  const scale = Math.max(1, zoom)
  return { width: Math.ceil(base.width * scale), height: Math.ceil(base.height * scale) }
}

/** Cap the minimum on this display and move a window that has to grow back inside it. */
function fit(b: Rectangle, wanted: typeof DESK_MIN) {
  const a = screen.getDisplayMatching(b).workArea
  const min = { width: Math.min(wanted.width, a.width), height: Math.min(wanted.height, a.height) }
  if (b.width >= min.width && b.height >= min.height) return { min, bounds: b }
  const width = Math.max(b.width, min.width)
  const height = Math.max(b.height, min.height)
  const x = Math.max(a.x, Math.min(b.x, a.x + a.width - width))
  const y = Math.max(a.y, Math.min(b.y, a.y + a.height - height))
  return { min, bounds: { x, y, width, height } }
}

function clampToPrimary(b: Rectangle): Rectangle {
  const a = screen.getPrimaryDisplay().workArea
  const width = Math.min(b.width, a.width)
  const height = Math.min(b.height, a.height)
  return { x: a.x + Math.max(0, (a.width - width) / 2), y: a.y + Math.max(0, (a.height - height) / 2), width, height }
}

/** How far a new window is moved from the one it would cover: that one's window buttons stay in sight. */
const STEP = 32

/** Docking, undocking and waking up change the screens in several steps. They have settled once nothing changed for this long. */
const SCREENS_SETTLE_MS = 1000

interface Managed {
  id: string
  win: BrowserWindow
  visible?: boolean
  record: WindowRecord
  /** reads the window's size and place into `record` */
  track: () => void
  /** runs while a move or resize is not read yet */
  settling?: NodeJS.Timeout
  seed?: PanelSeed[]
  /** its desk is there and takes commands */
  ready?: boolean
  /** what the person asked for that is not done yet: until it is, no key that acts reaches the page */
  waiting: Set<number>
  /** its last panel moved to another window: nothing to reopen */
  movedBack?: boolean
}

export class WindowManager {
  private windows = new Map<string, Managed>()
  private byWebContents = new Map<number, Managed>()
  private quitting = false
  private profileKey = displayKey()
  private counter = 0
  private asks = 0
  /**
   * A menu was opened, and nobody clicked or typed in a window since. macOS
   * hands the page the keys pressed while the menu goes before it runs the item
   * chosen, and a search in Help closes every menu once while Help stays open.
   * So a menu closing does not end it: that only lets the next typing end it.
   */
  menu?: 'open' | 'closed'
  private saveTimer: NodeJS.Timeout | null = null
  /** runs while the screens are changing: nothing is saved, as the system moves windows then */
  private screensSettling?: NodeJS.Timeout

  /** `locked`: the app is, and nothing is sent, changed or cancelled whatever the keys do */
  constructor(private locked: () => boolean) {
    screen.on('display-added', () => this.onDisplaysChanged())
    screen.on('display-removed', () => this.onDisplaysChanged())
    screen.on('display-metrics-changed', () => this.onDisplaysChanged())
  }

  setQuitting() {
    this.quitting = true
    for (const m of this.windows.values()) if (m.settling) m.track()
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

  /**
   * Where a new window goes: steps down and right of the one in front, or of `from` when that is
   * said, else from the corner, the first place that hides no other window; whole on that display.
   */
  private beside(size: Rectangle, min = DESK_MIN, from?: { x: number; y: number }): Rectangle {
    const all = this.all()
    const front = all.find((w) => w.isFocused()) ?? all.at(-1)
    if (!front && !from) return size
    const others = all.map((w) => w.getBounds())
    const start = from ? { ...from, width: 1, height: 1 } : front!.getBounds()
    const a = screen.getDisplayMatching(start).workArea
    const [right, bottom] = [a.x + a.width, a.y + a.height]
    const fits = (x: number, y: number) => x + min.width <= right && y + min.height <= bottom
    const at = (x: number, y: number, s = size) => ({ x, y, width: Math.min(s.width, right - x), height: Math.min(s.height, bottom - y) })
    const hides = (n: Rectangle) => others.some((b) => b.x >= n.x && b.y >= n.y && b.x + b.width <= n.x + n.width && b.y + b.height <= n.y + n.height)
    const over = (x: number, y: number) => others.some((b) => Math.abs(b.x - x) < STEP && Math.abs(b.y - y) < STEP)
    // under the pointer that moved it there, as far as all of it is on the screen
    let x = Math.max(a.x, from ? Math.min(Math.round(from.x - 40), right - size.width) : start.x + STEP)
    let y = Math.max(a.y, from ? Math.min(Math.round(from.y - 20), bottom - size.height) : start.y + STEP)
    for (; fits(x, y) && (hides(at(x, y)) || over(x, y)); x += STEP) y += STEP
    if (fits(x, y)) return at(x, y)
    // no room left below it: the first place that hides no other window whole, if need be at its smallest size, and
    // not over the corner of one unless they are everywhere; down before right, which leaves a title bar in sight
    for (const apart of [over, () => false])
      for (const s of [size, { ...size, ...min }])
        for (x = a.x; fits(x, a.y); x += STEP)
          for (y = a.y; fits(x, y); y += STEP) if (!hides(at(x, y, s)) && !apart(x, y)) return at(x, y, s)
    return at(a.x, a.y)
  }

  /** `quietly`: without taking the focus from the window, or the app, being typed in. */
  create(record?: WindowRecord, seed?: PanelSeed[], at?: { x: number; y: number }, quietly = false): BrowserWindow {
    const id = record?.id && !this.windows.has(record.id) ? record.id : this.newId()
    const wanted = minimumFor(record?.layout, seed, this.all()[0]?.webContents.getZoomFactor())
    const start =
      record?.bounds ?? (at ? this.beside({ ...at, width: 720, height: 520 }, wanted, at) : this.beside(clampToPrimary({ x: 0, y: 0, width: 1500, height: 920 })))
    const { bounds, min } = fit(visibleOnSomeDisplay(start) ? start : clampToPrimary(start), wanted)

    const win = new BrowserWindow({
      ...bounds,
      minWidth: min.width,
      minHeight: min.height,
      show: false,
      backgroundColor: lookOf(store.look).ground,
      titleBarStyle: 'hiddenInset',
      trafficLightPosition: { x: 10, y: 9 },
      title: 'Tasty Desk',
      webPreferences: {
        preload: join(import.meta.dirname, '../preload/index.cjs'),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        spellcheck: false,
        // the sound of order news also comes before the first click in a window
        autoplayPolicy: 'no-user-gesture-required',
        additionalArguments: [LOOK_ARG + store.look],
        v8CacheOptions: 'bypassHeatCheck'
      }
    })
    const m: Managed = {
      id,
      win,
      record: { id, bounds, maximized: record?.maximized, fullscreen: record?.fullscreen, layout: record?.layout, from: record?.from },
      track: () => {
        clearTimeout(m.settling)
        m.settling = undefined
        if (win.isDestroyed() || win.isMinimized()) return
        // Moved by the system, not by the person: no place to keep for the screens that were there.
        if (this.screensSettling || displayKey() !== this.profileKey) return
        m.record.maximized = win.isMaximized()
        m.record.fullscreen = win.isFullScreen()
        if (!m.record.maximized && !m.record.fullscreen) this.sizeWindow(m)
        this.schedulePersist()
      },
      seed,
      waiting: new Set()
    }
    // The window in front still has the keys until this one is there.
    const front = quietly ? undefined : this.front()
    const ask = ++this.asks
    front?.waiting.add(ask)
    const there = () => front?.waiting.delete(ask)
    this.windows.set(id, m)
    this.byWebContents.set(win.webContents.id, m)
    // Includes Chromium restoring the page zoom at startup.
    win.webContents.ipc.on(SEND.zoomChanged, () => {
      this.sizeWindow(m)
      this.schedulePersist()
    })

    if (record?.maximized) win.maximize()
    if (record?.fullscreen) win.setFullScreen(true)
    const wcId = win.webContents.id
    const syncVisibility = () => this.syncVisibility(wcId)
    win.once('ready-to-show', () => {
      if (quietly) win.showInactive()
      else win.show()
      there()
      syncVisibility()
    })
    win.on('show', syncVisibility)
    win.on('hide', syncVisibility)
    win.on('minimize', syncVisibility)
    win.on('restore', syncVisibility)
    win.on('focus', syncVisibility)
    win.webContents.on('did-navigate', () => {
      m.visible = undefined
      m.ready = false
      m.waiting.clear()
    })
    win.webContents.on('before-input-event', (e, input) => {
      if (this.menu === 'closed' && typed(input) && (!acts(input) || (this.locked() && unlocks(input)))) this.menu = undefined
      if (acts(input) && (this.menu || m.waiting.size)) e.preventDefault()
    })
    win.webContents.on('before-mouse-event', (_, mouse) => mouse.type === 'mouseDown' && (this.menu = undefined))
    win.webContents.once('render-process-gone', there)
    // It gets keys until it is gone, and nothing stops it from going.
    win.on('close', () => m.waiting.add(++this.asks))

    const { track } = m
    // A window tool sets a size in one step, which ends without `resized`. It is
    // read once it settled: on its way to full screen a window is no size of its own.
    const settle = () => {
      clearTimeout(m.settling)
      m.settling = setTimeout(track, 1000)
    }
    win.on('move', settle)
    win.on('resize', settle)
    win.on('moved', track)
    win.on('resized', track)
    win.on('maximize', track)
    win.on('unmaximize', track)
    win.on('restore', track)
    win.on('enter-full-screen', track)
    win.on('leave-full-screen', track)
    if (process.platform === 'darwin') {
      const syncFullScreen = () => win.webContents.send(EVT.fullScreen, win.isFullScreen())
      win.webContents.on('dom-ready', syncFullScreen)
      win.on('enter-full-screen', syncFullScreen)
      win.on('leave-full-screen', syncFullScreen)
    }
    win.on('closed', () => {
      there()
      this.windows.delete(id)
      this.byWebContents.delete(wcId)
      // A window the user closes is gone from the layout; on quit we keep everything.
      if (this.quitting) return
      // The last one stays in the layout, and opens again by itself.
      if (this.windows.size && !m.movedBack && Object.keys(panelsIn(m.record.layout)).length) this.keepClosed({ record: { ...m.record } })
      this.persist()
      this.tellMoveBack()
    })

    // External links open in the browser, never inside the app.
    win.webContents.setWindowOpenHandler(({ url }) => {
      if (/^https?:/.test(url)) void shell.openExternal(url)
      return { action: 'deny' }
    })
    // The window shows the app's own page and never leaves it.
    const dev = devRendererUrl()
    const page = join(import.meta.dirname, '../renderer/index.html')
    win.webContents.on('will-navigate', (e, url) => {
      if (!isOwnPage(url, dev ?? page)) e.preventDefault()
    })

    if (dev) void win.loadURL(dev)
    else void win.loadFile(page)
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
    // Emptied, it closes: what it had last is what Reopen brings back.
    if (this.windows.size > 1 && !Object.keys(panelsIn(layout)).length) return
    m.record.layout = layout
    this.sizeWindow(m)
    this.schedulePersist()
  }

  /** Recheck after a zoom, a move between displays, or a panel joining or leaving a window. */
  private sizeWindow(m: Managed, restore?: Rectangle) {
    const { win, record } = m
    const now = restore ?? win.getBounds()
    const { min, bounds } = fit(now, minimumFor(record.layout, m.seed, win.webContents.getZoomFactor()))
    const [width, height] = win.getMinimumSize()
    if (width !== min.width || height !== min.height) win.setMinimumSize(min.width, min.height)
    if (!restore && (win.isMaximized() || win.isFullScreen() || win.isMinimized())) return
    if (restore || bounds !== now) win.setBounds(bounds)
    record.bounds = bounds
  }

  /** Close an emptied window (all its panels were popped out or closed). */
  closeIfEmpty(webContentsId: number) {
    const m = this.byWebContents.get(webContentsId)
    if (m && this.windows.size > 1) m.win.close()
  }

  private front(): Managed | undefined {
    const w = BrowserWindow.getFocusedWindow()
    return w ? this.byWebContents.get(w.webContents.id) : undefined
  }

  /**
   * Asks something of a window's desk. The next key can reach the page before this does, and would still act on what
   * has the focus there, so the keys that act wait until the page says it is done. A page still loading takes no commands.
   */
  private tell(m: Managed, command: DeskCommand) {
    const id = ++this.asks
    if (m.ready) m.waiting.add(id)
    m.win.webContents.send(EVT.desk, command, id)
  }

  /** The page did what it was asked, or will not. */
  done(webContentsId: number, id: number) {
    this.byWebContents.get(webContentsId)?.waiting.delete(id)
  }

  /** The window to show a panel of this kind in: `from` or else the one in front, unless only another has one. */
  withPanel(kind: PanelKind, from?: number): BrowserWindow | undefined {
    const all = [...this.windows.values()]
    const front = all.find((m) => m.win.webContents.id === from) ?? all.find((m) => m.win.isFocused()) ?? all[0]
    const has = (m?: Managed) => Object.values(panelsIn(m?.record.layout)).some((p) => p.contentComponent === kind)
    return (has(front) ? front : (all.find(has) ?? front))?.win
  }

  command(command: DeskCommand) {
    const m = this.front() ?? [...this.windows.values()][0]
    if (m) this.tell(m, command)
  }

  /** Only in the window in front: with none there, nothing closes unseen. */
  closeTab(front: BaseWindow | undefined) {
    const m = front instanceof BrowserWindow && this.byWebContents.get(front.webContents.id)
    if (m) this.tell(m, { do: 'closeTab' })
  }

  /** The window's desk has been drawn. */
  ready(webContentsId: number) {
    const m = this.byWebContents.get(webContentsId)
    if (!m) return
    m.ready = true
    this.tellMoveBack()
  }

  popout(from: number, seed: PanelSeed, x: number, y: number, place?: PanelPlace) {
    const window = this.byWebContents.get(from)?.id
    const win = this.create(undefined, [seed], { x, y })
    if (window) this.byWebContents.get(win.webContents.id)!.record.from = { window, component: seed.component, place }
  }

  /** The window `m` was moved out of; once that is closed, another. */
  private homeOf(m: Managed): Managed | undefined {
    const from = m.record.from
    if (!from) return undefined
    return this.windows.get(from.window) ?? [...this.windows.values()].find((o) => o !== m && !o.record.from) ?? [...this.windows.values()].find((o) => o !== m)
  }

  private tellMoveBack() {
    for (const m of this.windows.values()) if (m.record.from && !m.win.isDestroyed()) m.win.webContents.send(EVT.canMoveBack, !!this.homeOf(m))
  }

  moveBack(webContentsId: number, seed: PanelSeed, alone: boolean): boolean {
    const m = this.byWebContents.get(webContentsId)
    const home = m && this.homeOf(m)
    if (!m || !home?.ready) return false
    const from = m.record.from!
    this.show(home, { do: 'put', panel: { seed, place: from.component === seed.component && home.id === from.window ? from.place : undefined } })
    if (alone) {
      m.movedBack = true
      m.win.close()
    }
    return true
  }

  private show(m: Managed, command: DeskCommand) {
    if (m.win.isMinimized()) m.win.restore()
    m.win.show()
    this.tell(m, command)
  }

  askOther(webContentsId: number, kind: PanelKind, command: DeskCommand): boolean {
    const m = [...this.byWebContents].find(([id, o]) => id !== webContentsId && o.ready && Object.values(panelsIn(o.record.layout)).some((p) => p.contentComponent === kind))?.[1]
    if (m) this.show(m, command)
    return !!m
  }

  panelClosed(webContentsId: number, panel: PlacedPanel, last: boolean) {
    const m = this.byWebContents.get(webContentsId)
    // The window closes with its last panel, and comes back with it.
    if (!m || (last && this.windows.size > 1)) return
    this.keepClosed({ window: m.id, panel })
  }

  private keepClosed(c: Closed) {
    store.setClosed([...store.closed, c].slice(-KEEP_CLOSED))
  }

  /** The last closed tab or window again, with its settings. Asked again, the one before it. */
  reopen() {
    const closed = [...store.closed]
    for (let c = closed.pop(); c; c = closed.pop()) {
      if ('record' in c) {
        // docking the screens may have brought it back by itself
        if (this.windows.has(c.record.id)) continue
        this.create(c.record)
      } else {
        const front = BrowserWindow.getFocusedWindow()
        const m = this.windows.get(c.window) ?? (front && this.byWebContents.get(front.webContents.id)) ?? [...this.windows.values()][0]
        if (c.panel.id && panelsIn(m?.record.layout)[c.panel.id]) continue
        if (!m) this.create(undefined, [c.panel.seed])
        // still opening: the next press brings it back
        else if (!m.ready) return
        else this.show(m, { do: 'put', panel: c.panel })
      }
      break
    }
    store.setClosed(closed)
  }

  /** Brings a panel of this kind and link group to the front in the first other window that has one. */
  showPanel(from: number, kind: PanelKind, link: LinkColor): boolean {
    for (const [id, m] of this.byWebContents) {
      if (id === from || m.win.isDestroyed()) continue
      const panels = Object.values((m.record.layout as { panels?: Record<string, { params?: Record<string, unknown> }> } | undefined)?.panels ?? {})
      if (!panels.some((p) => p.params?.kind === kind && (p.params.link ?? 'red') === link)) continue
      if (m.win.isMinimized()) m.win.restore()
      m.win.moveTop()
      m.win.webContents.send(EVT.showPanel, { kind, link })
      return true
    }
    return false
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
    if (this.screensSettling) return
    // Copies: what changes on these screens from now on is not to change what is saved for others.
    const windows = [...this.windows.values()].map((m) => ({ ...m.record }))
    if (!windows.length) return
    store.setLayoutProfile(this.profileKey, { updatedAt: Date.now(), windows })
    if (this.quitting) store.flush()
  }

  private onDisplaysChanged() {
    if (!this.screensSettling) {
      if (displayKey() === this.profileKey) {
        // The Dock can change the work area without changing the displays.
        for (const m of this.windows.values()) this.sizeWindow(m)
        return
      }
      // as it was left on the screens that were there
      this.persist()
    }
    clearTimeout(this.screensSettling)
    this.screensSettling = setTimeout(() => this.arrange(), SCREENS_SETTLE_MS)
  }

  /**
   * The desk as it was last left on these screens, before anything is saved for them: places, dock
   * layouts and closed windows. Windows opened since stay open. The renderer keeps every open ticket.
   */
  private arrange() {
    this.screensSettling = undefined
    const key = displayKey()
    // The same screens again after a flicker: only what the system moved goes back.
    const flicker = key === this.profileKey
    this.profileKey = key
    // With every window closed on purpose none opens by itself: the next one asked for restores them.
    const saved = this.windows.size ? (store.layouts[key]?.windows ?? []) : []
    for (const rec of saved) {
      const m = this.windows.get(rec.id)
      if (!m) {
        if (!flicker) this.create(rec, undefined, undefined, true)
        continue
      }
      if (!flicker && rec.layout) {
        m.record.layout = rec.layout
        m.win.webContents.send(EVT.dockLayout, rec.layout)
      }
      this.sizeWindow(m, visibleOnSomeDisplay(rec.bounds) ? rec.bounds : clampToPrimary(rec.bounds))
      m.record.maximized = rec.maximized
      if (rec.maximized) m.win.maximize()
    }
    for (const m of this.windows.values()) {
      if (saved.some((rec) => rec.id === m.id)) continue
      if (!visibleOnSomeDisplay(m.win.getBounds())) m.win.setBounds(clampToPrimary(m.win.getBounds()))
      // here, or where the system put it when its screen went away
      m.track()
    }
    this.schedulePersist()
  }
}
