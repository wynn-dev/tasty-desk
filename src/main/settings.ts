import { app, safeStorage } from 'electron'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { AgentSettings, Env, Settings } from '@shared/types'

export interface StoredCredentials {
  clientSecret: string
  refreshToken: string
}

export interface WindowRecord {
  id: string
  bounds: { x: number; y: number; width: number; height: number }
  maximized?: boolean
  fullscreen?: boolean
  layout?: unknown
}

export interface LayoutProfile {
  updatedAt: number
  windows: WindowRecord[]
}

interface StateFile {
  settings: Settings
  /** keyed by display-configuration fingerprint */
  layouts: Record<string, LayoutProfile>
  selectedAccount?: Partial<Record<Env, string>>
  /** Agent access (MCP). The token is not here: it is encrypted in mcp-token.bin. */
  agent?: AgentSettings
}

export const DEFAULT_AGENT_SETTINGS: AgentSettings = {
  enabled: false,
  port: 7457,
  permissions: {
    'market:read': true,
    'account:read': true,
    'orders:read': true,
    'orders:preview': true,
    'orders:place': false,
    'orders:modify': false
  },
  requireApproval: true,
  maxNotional: 1000,
  allowedInstrumentTypes: ['Equity'],
  maxActionsPerMinute: 10
}

const DEFAULT_SETTINGS: Settings = {
  env: 'mock',
  readOnly: false,
  confirmOrders: true,
  flushIntervalMs: 33,
  watchlists: [
    {
      name: 'Main',
      items: ['SPY', 'QQQ', 'IWM', 'AAPL', 'MSFT', 'NVDA', 'TSLA', 'AMZN', 'META', 'GOOGL'].map((s) => ({
        symbol: s,
        instrumentType: 'Equity' as const,
        streamerSymbol: s
      }))
    }
  ]
}

/**
 * Hard read-only switch (TASTY_FORCE_READONLY=1): read-only cannot be turned
 * off from the UI for the life of the process. Used for live e2e runs.
 */
export const FORCE_READ_ONLY = process.env.TASTY_FORCE_READONLY === '1'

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

  constructor() {
    const path = join(dir(), 'state.json')
    let parsed: Partial<StateFile> = {}
    try {
      if (existsSync(path)) parsed = JSON.parse(readFileSync(path, 'utf8'))
    } catch (e) {
      console.error('state.json unreadable, starting fresh', e)
    }
    this.state = {
      settings: { ...DEFAULT_SETTINGS, ...(parsed.settings ?? {}) },
      layouts: parsed.layouts ?? {},
      selectedAccount: parsed.selectedAccount ?? {},
      agent: {
        ...DEFAULT_AGENT_SETTINGS,
        ...(parsed.agent ?? {}),
        permissions: { ...DEFAULT_AGENT_SETTINGS.permissions, ...(parsed.agent?.permissions ?? {}) }
      }
    }
    if (process.env.TASTY_ENV === 'mock' || process.env.TASTY_ENV === 'sandbox' || process.env.TASTY_ENV === 'production')
      this.state.settings.env = process.env.TASTY_ENV
    if (FORCE_READ_ONLY) this.state.settings.readOnly = true
  }

  get settings(): Settings {
    return this.state.settings
  }

  updateSettings(patch: Partial<Settings>) {
    this.state.settings = { ...this.state.settings, ...patch }
    if (FORCE_READ_ONLY) this.state.settings.readOnly = true
    this.scheduleSave()
    return this.state.settings
  }

  get agent(): AgentSettings {
    return this.state.agent ?? DEFAULT_AGENT_SETTINGS
  }

  updateAgent(patch: Partial<AgentSettings>) {
    const cur = this.agent
    this.state.agent = { ...cur, ...patch, permissions: { ...cur.permissions, ...(patch.permissions ?? {}) } }
    this.scheduleSave()
    return this.state.agent
  }

  get layouts() {
    return this.state.layouts
  }

  setLayoutProfile(key: string, profile: LayoutProfile) {
    this.state.layouts[key] = profile
    this.scheduleSave()
  }

  selectedAccount(env: Env) {
    return this.state.selectedAccount?.[env]
  }

  setSelectedAccount(env: Env, acct: string) {
    this.state.selectedAccount = { ...this.state.selectedAccount, [env]: acct }
    this.scheduleSave()
  }

  scheduleSave() {
    if (this.saveTimer) return
    this.saveTimer = setTimeout(() => this.flush(), 500)
  }

  flush() {
    if (this.saveTimer) clearTimeout(this.saveTimer)
    this.saveTimer = null
    atomicWrite(join(dir(), 'state.json'), JSON.stringify(this.state))
  }

  // ------------------------------------------------------- credentials
  // Secrets are encrypted with the macOS keychain-backed safeStorage key and
  // never leave the main process.

  private credPath(env: Exclude<Env, 'mock'>) {
    return join(dir(), `credentials.${env}.bin`)
  }

  loadCredentials(env: Env): StoredCredentials | null {
    if (env === 'mock') return null
    const p = this.credPath(env)
    if (!existsSync(p)) return null
    try {
      const raw = readFileSync(p)
      const json = safeStorage.isEncryptionAvailable() ? safeStorage.decryptString(raw) : raw.toString('utf8')
      return JSON.parse(json)
    } catch (e) {
      console.error('could not decrypt credentials', e)
      return null
    }
  }

  saveCredentials(env: Exclude<Env, 'mock'>, c: StoredCredentials) {
    if (!safeStorage.isEncryptionAvailable()) throw new Error('OS encryption is unavailable; refusing to store secrets')
    atomicWrite(this.credPath(env), safeStorage.encryptString(JSON.stringify(c)))
  }

  clearCredentials(env: Exclude<Env, 'mock'>) {
    rmSync(this.credPath(env), { force: true })
  }

  // ------------------------------------------------------- agent token
  // The MCP bearer token is stored the same way and never sent to a renderer.

  loadAgentToken(): string | null {
    const p = join(dir(), 'mcp-token.bin')
    if (!existsSync(p)) return null
    try {
      if (!safeStorage.isEncryptionAvailable()) return null
      return safeStorage.decryptString(readFileSync(p)) || null
    } catch (e) {
      console.error('could not decrypt agent token', e)
      return null
    }
  }

  saveAgentToken(token: string) {
    if (!safeStorage.isEncryptionAvailable()) throw new Error('OS encryption is unavailable; refusing to store the agent token')
    atomicWrite(join(dir(), 'mcp-token.bin'), safeStorage.encryptString(token))
  }
}

export const store = new Store()
