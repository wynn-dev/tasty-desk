import { app, safeStorage } from 'electron'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { PanelPlace, PlacedPanel } from '@shared/desk'
import type { LockSettings } from '@shared/desktop'
import type { PanelKind, Settings, Watchlist } from '@shared/types'
import { asLook, type Look } from '@shared/looks'
import { readBook, type NewsBook } from '@shared/orderNews'
import { readResults, type OrderResult } from '@shared/results'
import { readSent, type SentAction } from './uncertain'

export interface WindowRecord {
  id: string
  bounds: { x: number; y: number; width: number; height: number }
  maximized?: boolean
  fullscreen?: boolean
  layout?: unknown
  /** the window its panel was moved out of, and where it was there */
  from?: { window: string; component: PanelKind; place?: PanelPlace }
}

/** What Reopen brings back: a tab with the window it was in, or a whole window. */
export type Closed = { window: string; panel: PlacedPanel } | { record: WindowRecord }

export interface LayoutProfile {
  updatedAt: number
  windows: WindowRecord[]
}

/** The server this desktop is paired with. The device key is not here: it is encrypted in device-key.bin. */
export interface ServerRecord {
  /** Stable across address changes. Older pairings learn it on first authentication. */
  serverId?: string
  url: string
  deviceId: string
  /** SHA-256 of a pinned self-signed certificate (hex) */
  fingerprint?: string
  name?: string
}

/** A version macOS was given to install. */
interface Installing {
  version: string
  /** with Restart, not just on quit */
  asked: boolean
}

interface StateFile {
  settings: Settings
  /** this computer's lists from before the server kept them (then in `settings.watchlists`), until a server has taken them */
  ownLists?: Watchlist[]
  /** keyed by display-configuration fingerprint */
  layouts: Record<string, LayoutProfile>
  /** the last closed tabs and windows, newest last */
  closed?: Closed[]
  server?: ServerRecord
  /** order actions of this computer, to any server, whose order has not ended or whose result is not known and seen yet */
  sent?: SentAction[]
  /** Undismissed failures before dispatch and successes still hidden by the lock. */
  failed?: OrderResult[]
  /** app lock (Touch ID) preferences for this Mac */
  lock?: LockSettings
  look?: Look
  /** what was told of the orders of a server, and is still to be clicked */
  news?: NewsBook
  /** order news makes no sound */
  muted?: boolean
  /** does not look for updates by itself */
  updatesOff?: boolean
  installing?: Installing
}

const DEFAULT_SETTINGS: Settings = {
  env: 'mock',
  readOnly: false,
  confirmOrders: true,
  flushIntervalMs: 33
}

export function dataDir() {
  return dir()
}

function dir() {
  const d = process.env.TASTY_DESK_HOME || app.getPath('userData')
  if (!existsSync(d)) mkdirSync(d, { recursive: true })
  return d
}

function atomicWrite(path: string, data: string | Buffer) {
  const tmp = `${path}.tmp`
  writeFileSync(tmp, data, { mode: 0o600 })
  renameSync(tmp, path)
}

class Store {
  private state: StateFile
  private saveTimer: NodeJS.Timeout | null = null
  private saving = false
  /** how many saves could not wait; one written meanwhile is older than those */
  private writes = 0
  /** an order action could not be written before it went out, and nothing was saved since */
  unsaved = false
  onUnsaved = (_unsaved: boolean) => {}

  constructor() {
    const path = join(dir(), 'state.json')
    let parsed: Partial<StateFile> = {}
    try {
      if (existsSync(path)) parsed = JSON.parse(readFileSync(path, 'utf8'))
    } catch (e) {
      console.error('state.json unreadable, starting fresh', e)
    }
    const { watchlists, ...settings } = (parsed.settings ?? {}) as Partial<Settings> & { watchlists?: Watchlist[] }
    // An older version kept the sends with the pairing they went out through.
    const { sent: old, ...server } = (parsed.server ?? {}) as Partial<ServerRecord> & { sent?: unknown }
    this.state = {
      settings: { ...DEFAULT_SETTINGS, ...settings },
      ownLists: parsed.ownLists ?? watchlists,
      layouts: parsed.layouts ?? {},
      closed: Array.isArray(parsed.closed) ? parsed.closed : [],
      server: parsed.server && (server as ServerRecord),
      sent: [...readSent(old).map((a) => ({ ...a, serverId: server.serverId })), ...readSent(parsed.sent)],
      failed: readResults(parsed.failed),
      lock: parsed.lock,
      look: parsed.look && asLook(parsed.look),
      news: readBook(parsed.news),
      muted: parsed.muted === true,
      updatesOff: parsed.updatesOff === true,
      installing: typeof parsed.installing?.version === 'string' ? parsed.installing : undefined
    }
  }

  get settings(): Settings {
    return this.state.settings
  }

  /** Local preferences. `env` and `readOnly` mirror the server and are set by main only. */
  updateSettings(patch: Partial<Settings>) {
    this.state.settings = { ...this.state.settings, ...patch }
    this.scheduleSave()
    return this.state.settings
  }

  get look(): Look {
    return this.state.look ?? 'graphite'
  }

  setLook(look: Look) {
    this.state.look = look
    this.scheduleSave()
  }

  get news(): NewsBook | undefined {
    return this.state.news
  }

  setNews(news: NewsBook, now: boolean) {
    this.state.news = news
    if (now) this.flush()
    else this.scheduleSave()
  }

  get muted(): boolean {
    return !!this.state.muted
  }

  setMuted(muted: boolean) {
    this.state.muted = muted
    this.scheduleSave()
  }

  get autoUpdate(): boolean {
    return !this.state.updatesOff
  }

  setAutoUpdate(on: boolean) {
    this.state.updatesOff = !on
    this.scheduleSave()
  }

  /** The version the next start should be. */
  get installing(): Installing | undefined {
    return this.state.installing
  }

  setInstalling(next: Installing | undefined) {
    const had = this.state.installing
    if (next?.version === had?.version && next?.asked === had?.asked) return
    this.state.installing = next
    this.flush()
  }

  get ownLists(): Watchlist[] | undefined {
    return this.state.ownLists
  }

  /** Undefined once a server has them: never merged again, so what is removed there stays removed. */
  keepOwnLists(own: Watchlist[] | undefined) {
    this.state.ownLists = own
    this.flush()
  }

  get server(): ServerRecord | undefined {
    return this.state.server
  }

  setServer(rec: ServerRecord | undefined) {
    this.state.server = rec
    this.flushSoon()
  }

  get sent(): SentAction[] {
    return this.state.sent ?? []
  }

  /** Written to disk before the action goes out. If that fails the action still goes out (never hold back a cancel for it), and `unsaved` says so until a save works. */
  addSent(a: SentAction) {
    this.state.sent = [...this.sent.filter((x) => x.id !== a.id), a]
    this.flush(true)
  }

  get failed(): OrderResult[] {
    return this.state.failed ?? []
  }

  setFailed(failed: OrderResult[]) {
    if (failed.length === this.failed.length && failed.every((r, n) => r === this.failed[n])) return
    this.state.failed = failed
    this.scheduleSave()
  }

  private setUnsaved(v: boolean) {
    if (v === this.unsaved) return
    this.unsaved = v
    this.onUnsaved(v)
  }

  /** Store what `next` makes of a send (undefined: nothing is stored of it). */
  updateSent(id: string, next: (a: SentAction | undefined) => SentAction | undefined) {
    const a = this.sent.find((x) => x.id === id)
    const b = next(a)
    if (a === b) return
    this.state.sent = [...this.sent.filter((x) => x !== a), ...(b ? [b] : [])]
    this.scheduleSave()
  }

  dropSent(id: string) {
    this.updateSent(id, () => undefined)
  }

  get lock(): LockSettings | undefined {
    return this.state.lock
  }

  /** On disk when this returns; throws, with nothing changed, when it cannot be saved. */
  setLock(lock: LockSettings) {
    const before = this.state.lock
    this.state.lock = lock
    try {
      this.write()
    } catch (e) {
      this.state.lock = before
      console.error('app lock settings not saved', e)
      throw new Error(`Not changed: the setting could not be saved (${(e as NodeJS.ErrnoException).code ?? 'unknown error'}).`)
    }
  }

  private flushSoon() {
    this.scheduleSave()
  }

  get layouts() {
    return this.state.layouts
  }

  setLayoutProfile(key: string, profile: LayoutProfile) {
    this.state.layouts[key] = profile
    this.scheduleSave()
  }

  get closed(): Closed[] {
    return this.state.closed ?? []
  }

  setClosed(closed: Closed[]) {
    this.state.closed = closed
    this.scheduleSave()
  }

  scheduleSave(ms = 500) {
    if (this.saveTimer) return
    // An order action that is not on disk yet comes before everything else.
    this.saveTimer = setTimeout(() => (this.unsaved ? this.flush() : void this.save()), ms)
  }

  /** What can wait is written without holding up the app: on a busy disk that takes seconds, and clicks in one panel meant for another pass through here. */
  private async save() {
    this.saveTimer = null
    if (this.saving) return this.scheduleSave()
    this.saving = true
    const { writes } = this
    try {
      const path = join(dir(), 'state.json')
      await writeFile(`${path}.next`, JSON.stringify(this.state), { mode: 0o600 })
      if (writes === this.writes) renameSync(`${path}.next`, path)
      else this.scheduleSave()
    } catch (e) {
      console.error('state.json not saved', e)
    } finally {
      this.saving = false
    }
  }

  flush(sending = false) {
    if (this.saveTimer) clearTimeout(this.saveTimer)
    this.saveTimer = null
    try {
      this.write()
    } catch (e) {
      // Uncaught, Electron shows a box that holds up everything, a quit included, until someone clicks it.
      // The state stays in memory: the next change, or quitting, writes it again.
      console.error('state.json not saved', e)
      if (sending) this.setUnsaved(true)
      if (this.unsaved) this.scheduleSave(2000)
    }
  }

  private write() {
    this.writes++
    atomicWrite(join(dir(), 'state.json'), JSON.stringify(this.state))
    this.setUnsaved(false)
  }

  // ------------------------------------------------------- device key
  // The P-256 private key that identifies this desktop to its server, as
  // PKCS#8 encrypted with the OS keychain (safeStorage). It never leaves main.

  private keyPath() {
    return join(dir(), 'device-key.bin')
  }

  // The async keychain calls keep the main thread free while macOS answers.
  async loadDeviceKey(): Promise<{ privateKeyPkcs8: Uint8Array; publicKey: string } | null> {
    const p = this.keyPath()
    if (!existsSync(p)) return null
    try {
      if (!(await safeStorage.isAsyncEncryptionAvailable())) return null
      const { result } = await safeStorage.decryptStringAsync(readFileSync(p))
      const j = JSON.parse(result) as { pkcs8: string; publicKey: string }
      return { privateKeyPkcs8: new Uint8Array(Buffer.from(j.pkcs8, 'base64')), publicKey: j.publicKey }
    } catch (e) {
      console.error('could not decrypt the device key', e)
      return null
    }
  }

  async encryptDeviceKey(k: { privateKeyPkcs8: Uint8Array; publicKey: string }) {
    if (!(await safeStorage.isAsyncEncryptionAvailable())) throw new Error('OS encryption is unavailable; refusing to store the device key')
    return safeStorage.encryptStringAsync(JSON.stringify({ pkcs8: Buffer.from(k.privateKeyPkcs8).toString('base64'), publicKey: k.publicKey }))
  }

  saveDeviceKey(encrypted: Buffer) {
    atomicWrite(this.keyPath(), encrypted)
  }

  clearDeviceKey() {
    rmSync(this.keyPath(), { force: true })
  }
}

export const store = new Store()
