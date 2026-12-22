import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { UserStateEntry } from '@shared/desktop'
import type { AccountSnapshot, Candle, Env, LinkState, Quote, Watchlist } from '@shared/types'
import { dataDir, store } from './settings'

/**
 * What the last session showed, so the next launch can paint it on the first
 * frame (marked stale) instead of waiting for the server. Written every few
 * seconds while something changed and on quit; mode 0600 next to state.json.
 * It holds what the windows displayed (account line, positions, orders,
 * quotes, recent bars) and never anything that authenticates.
 */
export interface CacheFile {
  v: 1
  /** Last refresh of the account shown, independent of when this file was written. */
  savedAt: number
  /** the server these values came from; a different server ignores the cache */
  serverId?: string
  env?: Env
  account?: AccountSnapshot
  quotes: Record<string, Quote>
  /** most recent bars per candle key, newest key first */
  candles: { key: string; at: number; bars: Candle[] }[]
  userState: UserStateEntry[]
  watchlists?: Watchlist[]
  /** which instrument each link colour showed (charts, tickets and chains follow it) */
  link?: LinkState
  /** user-state keys written while offline, not yet on the server */
  pendingUserState: string[]
}

const FILE = 'cache.json'
const MAX_KEYS = 24
const MAX_BARS = 400
const MAX_QUOTES = 3000

function empty(): CacheFile {
  return { v: 1, savedAt: 0, quotes: {}, candles: [], userState: [], pendingUserState: [] }
}

export class StartupCache {
  data: CacheFile
  private dirty = false
  private timer: NodeJS.Timeout | null = null
  private writing = false

  constructor(private snapshot: () => Partial<CacheFile>) {
    this.data = empty()
    const path = join(dataDir(), FILE)
    try {
      if (existsSync(path)) {
        const d = JSON.parse(readFileSync(path, 'utf8')) as CacheFile
        // URL-only caches from older versions may already contain another server's data.
        if (d?.v === 1 && d.serverId && d.serverId === store.server?.serverId) this.data = { ...empty(), ...d }
        // The lists are the owner's, not a server's: they go to the next one if it has none.
        else if (d?.v === 1) this.data.watchlists = d.watchlists
      }
    } catch (e) {
      console.error('[cache] unreadable, ignoring', (e as Error).message)
    }
  }

  reset() {
    this.data = empty()
    this.touch()
  }

  candles(key: string): Candle[] | undefined {
    return this.data.candles.find((c) => c.key === key)?.bars
  }

  /** Something worth remembering changed; written within a few seconds. */
  touch() {
    this.dirty = true
    if (this.timer) return
    this.timer = setTimeout(() => {
      this.timer = null
      void this.write(false)
    }, 5000)
    this.timer.unref?.()
  }

  private collect(): string {
    const s = this.snapshot()
    const candles = [...(s.candles ?? []), ...this.data.candles.filter((c) => !(s.candles ?? []).some((x) => x.key === c.key))]
      .sort((a, b) => b.at - a.at)
      .slice(0, MAX_KEYS)
      .map((c) => ({ ...c, bars: c.bars.slice(-MAX_BARS) }))
    const quotes = Object.fromEntries(Object.entries({ ...this.data.quotes, ...(s.quotes ?? {}) }).slice(-MAX_QUOTES))
    this.data = { ...this.data, ...s, serverId: store.server?.serverId, v: 1, candles, quotes }
    return JSON.stringify(this.data)
  }

  async write(sync: boolean) {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    if (!this.dirty && !sync) return
    this.dirty = false
    const path = join(dataDir(), FILE)
    // Quitting may interrupt an async write from the previous server.
    const tmp = sync ? `${path}.quit.tmp` : `${path}.tmp`
    try {
      const json = this.collect()
      if (sync) {
        writeFileSync(tmp, json, { mode: 0o600 })
        renameSync(tmp, path)
      } else if (!this.writing) {
        this.writing = true
        const snapshot = this.data
        try {
          await writeFile(tmp, json, { mode: 0o600 })
          if (this.data === snapshot) await rename(tmp, path)
        } finally {
          this.writing = false
        }
      } else this.dirty = true
    } catch (e) {
      console.error('[cache] write failed', (e as Error).message)
    }
  }
}
