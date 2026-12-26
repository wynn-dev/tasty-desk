import { BrowserWindow, screen, shell, type BaseWindow, type Input, type Rectangle } from 'electron'
import { join } from 'node:path'
import type { DeskCommand, PanelPlace, PlacedPanel } from '@shared/desk'
import { EVT } from '@shared/ipc'
import { LOOK_ARG, lookOf } from '@shared/looks'
import { MENU_KEYS, MOVING_KEYS } from '@shared/shortcuts'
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

/** How many closed tabs and windows Reopen goes back. */
const KEEP_CLOSED = 20

const panelsIn = (layout: unknown) => (layout as { panels?: Record<string, { contentComponent?: string }> } | undefined)?.panels ?? {}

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

/** How far a new window is moved from the one it would cover: that one's window buttons stay in sight. */
const STEP = 32

/** Docking, undocking and waking up change the screens in several steps. They have settled once nothing changed for this long. */
const SCREENS_SETTLE_MS = 1000

/** How often a window that has not said that its keyboard has moved is asked again. */
const ASK_KEYS_MS = 250

/** The menu's shortcut this key is, when it is one that moves the keyboard. */
function movingKey(i: Input): string | undefined {
  const [mod, other] = process.platform === 'darwin' ? [i.meta, i.control] : [i.control, i.meta]
  if (!mod || other || i.alt) return undefined
  const key = /^Digit(\d)$/.exec(i.code)?.[1] ?? i.key.toUpperCase()
  const shortcut = `${i.shift ? 'Shift+' : ''}CmdOrCtrl+${key}`
  return MOVING_KEYS.has(shortcut) ? shortcut : undefined
}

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
  /** runs while its keyboard is on its way somewhere else and no key gets in: asks whether it is there */
  moving?: NodeJS.Timeout
  /** which move that is */
  move?: number
  /** its last panel moved to another window: nothing to reopen */
  movedBack?: boolean
}

export class WindowManager {
  private windows = new Map<string, Managed>()
  private byWebContents = new Map<number, Managed>()
  private quitting = false
  private profileKey = displayKey()
  private counter = 0
  /** counts the moves of the keyboard: only the answer to a window's last one counts */
  private moves = 0
  /** the shortcuts pressed, oldest first, that the menu has not done anything with so far */
  private presses: { m: Managed; shortcut: string; move: number }[] = []
  /** the move of the last one it did something with, or of a later change of window: one from before that is too late */
  private outdated = 0
  /** the window that had the focus last */
  private front?: Managed
  private saveTimer: NodeJS.Timeout | null = null
  /** runs while the screens are changing: nothing is saved, as the system moves windows then */
  private screensSettling?: NodeJS.Timeout

  constructor() {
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
    const min = minimumFor(record?.layout, seed)
    let bounds: Rectangle =
      record?.bounds ?? (at ? this.beside({ ...at, width: 720, height: 520 }, min, at) : this.beside(clampToPrimary({ x: 0, y: 0, width: 1500, height: 920 })))
    if (!visibleOnSomeDisplay(bounds)) bounds = clampToPrimary(bounds)
    bounds = atLeast(bounds, min)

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
        if (!m.record.maximized && !m.record.fullscreen) m.record.bounds = win.getBounds()
        this.schedulePersist()
      },
      seed
    }
    this.windows.set(id, m)
    this.byWebContents.set(win.webContents.id, m)

    if (record?.maximized) win.maximize()
    if (record?.fullscreen) win.setFullScreen(true)
    const wcId = win.webContents.id
    const syncVisibility = () => this.syncVisibility(wcId)
    win.once('ready-to-show', () => {
      if (quietly) win.showInactive()
      else win.show()
      syncVisibility()
    })
    win.on('show', syncVisibility)
    win.on('hide', syncVisibility)
    win.on('minimize', syncVisibility)
    win.on('restore', syncVisibility)
    win.on('focus', syncVisibility)
    // Gone to by a click or by the system, another window outdates what was asked for before, as a shortcut does.
    win.on('focus', () => {
      if (this.front !== m) this.outdated = ++this.moves
      this.front = m
    })
    win.webContents.on('did-navigate', () => {
      m.visible = undefined
      // what had the keyboard is gone, and so is the answer
      this.releaseKeys(m)
    })
    win.webContents.on('render-process-gone', () => this.releaseKeys(m))
    // Main sees every key first. After a shortcut that moves the keyboard none goes on to what had it.
    win.webContents.on('before-input-event', (e, input) => {
      const shortcut = movingKey(input)
      if (shortcut) return void (input.type === 'keyDown' && this.holdKeys(m, shortcut))
      if (m.moving) e.preventDefault()
    })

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
    win.on('enter-full-screen', track)
    win.on('leave-full-screen', track)
    if (process.platform === 'darwin') {
      const syncFullScreen = () => win.webContents.send(EVT.fullScreen, win.isFullScreen())
      win.webContents.on('dom-ready', syncFullScreen)
      win.on('enter-full-screen', syncFullScreen)
      win.on('leave-full-screen', syncFullScreen)
    }
    win.on('closed', () => {
      this.releaseKeys(m)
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

  /**
   * Keeps every key out of a window until the page has answered. The order in which a message and a key get
   * to a page is not certain, and a key that comes first could send the order in the ticket just left. Keys
   * pressed meanwhile are dropped. It ends with the page's answer, which a busy page gives once it has caught
   * up and one the shortcut did nothing in gives too, or with the page itself.
   */
  private holdKeys(m: Managed, pressed?: string): number {
    clearInterval(m.moving)
    const move = (m.move = ++this.moves)
    if (pressed) this.presses.push({ m, shortcut: pressed, move })
    m.moving = setInterval(() => m.win.webContents.send(EVT.keysMoved, move), ASK_KEYS_MS)
    return move
  }

  private releaseKeys(m: Managed) {
    clearInterval(m.moving)
    m.moving = undefined
    this.presses = this.presses.filter((p) => p.m !== m)
  }

  /**
   * The menu acts on this shortcut. It can get a key late, from a window that was busy, but does not say which one:
   * false when only one is left that something newer has outdated. Without any, it was chosen with the pointer.
   */
  private take(shortcut: string) {
    const all = this.presses.filter((p) => p.shortcut === shortcut)
    const press = all.find((p) => p.move > this.outdated) ?? all[0]
    if (!press) return true
    this.presses.splice(this.presses.indexOf(press), 1)
    if (press.move < this.outdated) return false
    this.outdated = press.move
    return true
  }

  keysMoved(webContentsId: number, move: unknown) {
    const m = this.byWebContents.get(webContentsId)
    if (!m || m.move !== move) return
    if (!this.presses.some((p) => p.m === m)) return this.releaseKeys(m)
    // The page gets the shortcut first and only then the menu, which can still be about to act on it.
    setTimeout(() => m.move === move && this.releaseKeys(m), ASK_KEYS_MS)
  }

  get keysHeld() {
    return [...this.windows.values()].some((m) => m.moving)
  }

  /** Sends a window something that moves its keyboard: no key gets in before that is done. */
  moveKeys(w: BrowserWindow, channel: string, payload?: unknown) {
    const m = this.byWebContents.get(w.webContents.id)
    const move = m && this.holdKeys(m)
    w.webContents.send(channel, channel === EVT.desk ? { ...(payload as DeskCommand), move } : payload)
    if (m) w.webContents.send(EVT.keysMoved, move)
  }

  sendToFocused(channel: string, payload: unknown) {
    const w = BrowserWindow.getFocusedWindow() ?? this.all()[0]
    if (w) this.moveKeys(w, channel, payload)
  }

  /** Another window comes to the front: until it has the keyboard, no key does anything in this one. */
  private leaveFront(to?: BrowserWindow) {
    const front = BrowserWindow.getFocusedWindow()
    // with none known to be in front, it can be any of them
    for (const w of front ? [front] : this.all()) if (w !== to) this.moveKeys(w, EVT.desk, { do: 'leave' } satisfies DeskCommand)
  }

  newWindow() {
    if (!this.take(MENU_KEYS.newWindow)) return
    this.leaveFront()
    this.create(undefined, [{ component: 'watchlist' }])
  }

  /** The window to show a panel of this kind in: `from` or else the one in front, unless only another has one. */
  withPanel(kind: PanelKind, from?: number): BrowserWindow | undefined {
    const all = [...this.windows.values()]
    const front = all.find((m) => m.win.webContents.id === from) ?? all.find((m) => m.win.isFocused()) ?? all[0]
    const has = (m?: Managed) => Object.values(panelsIn(m?.record.layout)).some((p) => p.contentComponent === kind)
    return (has(front) ? front : (all.find(has) ?? front))?.win
  }

  command(command: DeskCommand, shortcut: string) {
    if (this.take(shortcut)) this.sendToFocused(EVT.desk, command)
  }

  /** Only in the window in front: with none there, nothing closes unseen. */
  closeTab(front: BaseWindow | undefined) {
    if (this.take(MENU_KEYS.closeTab) && front instanceof BrowserWindow) this.moveKeys(front, EVT.desk, { do: 'closeTab' } satisfies DeskCommand)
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
    this.leaveFront(m.win)
    if (m.win.isMinimized()) m.win.restore()
    m.win.show()
    this.moveKeys(m.win, EVT.desk, command)
  }

  askOther(webContentsId: number, kind: PanelKind, command: DeskCommand & { move?: number }): boolean {
    // the keyboard was sent somewhere else since, here or in another window: nothing more is to be done for this one
    if (command.move !== this.moves) return true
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
    if (!this.take(MENU_KEYS.reopen)) return
    const closed = [...store.closed]
    for (let c = closed.pop(); c; c = closed.pop()) {
      if ('record' in c) {
        // docking the screens may have brought it back by itself
        if (this.windows.has(c.record.id)) continue
        this.leaveFront()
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
      if (displayKey() === this.profileKey) return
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
      const min = minimumFor(m.record.layout, m.seed)
      m.win.setMinimumSize(min.width, min.height)
      m.record.bounds = atLeast(visibleOnSomeDisplay(rec.bounds) ? rec.bounds : clampToPrimary(rec.bounds), min)
      m.win.setBounds(m.record.bounds)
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
