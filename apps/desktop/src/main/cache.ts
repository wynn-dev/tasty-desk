import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { UserStateEntry } from '@shared/desktop'
import type { AccountSnapshot, Candle, Env, LinkState, Quote } from '@shared/types'
import { dataDir } from './settings'

/**
 * What the last session showed, so the next launch can paint it on the first
 * frame (marked stale) instead of waiting for the server. Written every few
 * seconds while something changed and on quit; mode 0600 next to state.json.
 * It holds what the windows displayed (account line, positions, orders,
 * quotes, recent bars) and never anything that authenticates.
 */
export interface CacheFile {
  v: 1
  savedAt: number
  /** the server these values came from; a different server ignores the cache */
  serverUrl?: string
  env?: Env
  account?: AccountSnapshot
  quotes: Record<string, Quote>
  /** most recent bars per candle key, newest key first */
  candles: { key: string; at: number; bars: Candle[] }[]
  userState: UserStateEntry[]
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
        if (d?.v === 1) this.data = { ...empty(), ...d }
      }
    } catch (e) {
      console.error('[cache] unreadable, ignoring', (e as Error).message)
    }
  }

  /** Cached values only count for the server they came from. */
  forServer(url: string | undefined): CacheFile {
    if (!url || (this.data.serverUrl && this.data.serverUrl !== url)) return empty()
    return this.data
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
    const now = Date.now()
    const candles = [...(s.candles ?? []), ...this.data.candles.filter((c) => !(s.candles ?? []).some((x) => x.key === c.key))]
      .sort((a, b) => b.at - a.at)
      .slice(0, MAX_KEYS)
      .map((c) => ({ ...c, bars: c.bars.slice(-MAX_BARS) }))
    const quotes = Object.fromEntries(Object.entries({ ...this.data.quotes, ...(s.quotes ?? {}) }).slice(-MAX_QUOTES))
    this.data = { ...this.data, ...s, v: 1, savedAt: now, candles, quotes }
    return JSON.stringify(this.data)
  }

  async write(sync: boolean) {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    if (!this.dirty && !sync) return
    this.dirty = false
    const path = join(dataDir(), FILE)
    const tmp = `${path}.tmp`
    try {
      const json = this.collect()
      if (sync) {
        writeFileSync(tmp, json, { mode: 0o600 })
        renameSync(tmp, path)
      } else if (!this.writing) {
        this.writing = true
        try {
          await writeFile(tmp, json, { mode: 0o600 })
          await rename(tmp, path)
        } finally {
          this.writing = false
        }
      } else this.dirty = true
    } catch (e) {
      console.error('[cache] write failed', (e as Error).message)
    }
  }
}
