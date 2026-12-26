import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { AgentSettings, Env } from '@tasty-desk/core/types'
import { CONFIG_FILE, defaultDataDir, SIMULATOR_DIR } from './paths'

export type ServerEnv = 'production' | 'sandbox' | 'simulator'

export interface ServerConfig {
  version: 1
  /** random id; part of every signed device challenge */
  serverId: string
  /** shown to clients */
  name: string
  env: ServerEnv
  /** locked read-only: no client can switch it off */
  readOnly: boolean
  listen: { host: string; port: number }
  /** allow plain HTTP on a private LAN or tailnet address (never on a public one) */
  allowPrivateHttp: boolean
  tls?: {
    cert: string
    key: string
    /** put the certificate fingerprint in pairing links even if it is CA-signed */
    pin?: boolean
  }
  /** reverse-proxy mode: trust X-Forwarded-For / -Proto only from these peers */
  proxy: { trustForwarded: boolean; trustedProxies: string[] }
  /** URL clients use to reach the server (pairing links). Derived from `listen` when empty. */
  publicUrl?: string
  dataDir: string
  flushIntervalMs: number
  limits: {
    /** pairing attempts and refused sign-ins per minute per client address; a sign-in with a paired key is never counted */
    authPerMinute: number
    /** order submits and changes per minute per device */
    orderActionsPerMinute: number
    /** cancels per minute per device (separate, so cancelling is never starved by placements) */
    cancelsPerMinute?: number
  }
  /** order safety settings */
  orders?: {
    /** how long a reviewed intent may be submitted (default 120) */
    intentTtlSeconds?: number
    /** max age of the bid/ask used to value a market order (default 5000) */
    quoteMaxAgeMs?: number
  }
  /** pairing code lifetime */
  pairingTtlMinutes: number
  /** as a service: install new releases by itself, while markets are closed (default true) */
  autoUpdate: boolean
}

export const DEFAULT_AGENT_SETTINGS: AgentSettings = {
  enabled: false,
  port: 0,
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
  maxActionsPerMinute: 10,
  accounts: []
}

export const DEFAULT_PORT = 7420

export function defaultConfig(configDir: string, patch: Partial<ServerConfig> = {}): ServerConfig {
  return {
    version: 1,
    serverId: crypto.randomUUID(),
    name: 'Tasty Desk',
    env: 'simulator',
    readOnly: false,
    listen: { host: '127.0.0.1', port: DEFAULT_PORT },
    allowPrivateHttp: false,
    proxy: { trustForwarded: false, trustedProxies: ['127.0.0.1', '::1'] },
    dataDir: defaultDataDir(configDir),
    flushIntervalMs: 33,
    limits: { authPerMinute: 20, orderActionsPerMinute: 30, cancelsPerMinute: 120 },
    pairingTtlMinutes: 10,
    autoUpdate: true,
    ...patch
  }
}

export function toCoreEnv(e: ServerEnv): Env {
  return e === 'simulator' ? 'mock' : e
}

/**
 * The server a config describes, or with `simulator` the simulator beside it.
 * The simulator, configured or asked for, has its own data folder, so its
 * devices, agent settings, token and read-only switch are never the live
 * server's. To clients it is another server: they tell servers apart by id.
 * Beside a live server it is not at that one's public URL either.
 */
export function serverFor(c: ServerConfig, simulator = false): ServerConfig {
  if (!simulator && c.env !== 'simulator') return c
  return { ...c, publicUrl: c.env === 'simulator' ? c.publicUrl : undefined, env: 'simulator', serverId: `${c.serverId}-simulator`, dataDir: join(c.dataDir, SIMULATOR_DIR) }
}

export const ENV_LABEL: Record<Env, string> = { mock: 'SIMULATOR', sandbox: 'SANDBOX', production: 'LIVE' }

/** Validate a parsed config. Returns readable problems (empty when fine). */
export function validateConfig(c: ServerConfig): string[] {
  const errs: string[] = []
  if (c.version !== 1) errs.push(`unsupported config version ${c.version}`)
  if (!c.serverId) errs.push('serverId is missing')
  if (!['production', 'sandbox', 'simulator'].includes(c.env)) errs.push(`env must be production, sandbox or simulator (got ${c.env})`)
  if (typeof c.listen?.host !== 'string' || !c.listen.host) errs.push('listen.host must be a non-empty string')
  if (!Number.isInteger(c.listen?.port) || c.listen.port < 0 || c.listen.port > 65535) errs.push('listen.port must be 0-65535')
  if (c.tls && (typeof c.tls.cert !== 'string' || !c.tls.cert || typeof c.tls.key !== 'string' || !c.tls.key)) errs.push('tls needs both cert and key paths')
  if (typeof c.dataDir !== 'string' || !c.dataDir) errs.push('dataDir must be a non-empty path')
  // "false" as text would count as on.
  if (typeof c.autoUpdate !== 'boolean') errs.push(`autoUpdate must be true or false (got ${JSON.stringify(c.autoUpdate)})`)
  if (c.publicUrl && !/^https?:\/\//.test(c.publicUrl)) errs.push('publicUrl must start with http:// or https://')
  // A limit of 0 refuses everything it counts (every cancel, every sign-in). Text, or a number
  // too large for JSON, never compares as reached: that switches the limit off.
  const number = (name: string, v: unknown, min: number) => {
    if (typeof v !== 'number' || !Number.isFinite(v) || v < min) errs.push(`${name} must be a number of at least ${min} (got ${JSON.stringify(v) ?? 'nothing'})`)
  }
  number('limits.authPerMinute', c.limits?.authPerMinute, 1)
  number('limits.orderActionsPerMinute', c.limits?.orderActionsPerMinute, 1)
  if (c.limits?.cancelsPerMinute != null) number('limits.cancelsPerMinute', c.limits.cancelsPerMinute, 1)
  // As text, the first made every review fail and the second never found a quote too old.
  if (c.orders?.intentTtlSeconds != null) number('orders.intentTtlSeconds', c.orders.intentTtlSeconds, 0)
  if (c.orders?.quoteMaxAgeMs != null) number('orders.quoteMaxAgeMs', c.orders.quoteMaxAgeMs, 0)
  return errs
}

export function configPath(configDir: string) {
  return join(configDir, CONFIG_FILE)
}

export function loadConfig(configDir: string): ServerConfig {
  const p = configPath(configDir)
  if (!existsSync(p)) throw new Error(`No config at ${p}. Run: tdsrv init${configDir ? ` --config ${JSON.stringify(configDir)}` : ''}`)
  let raw: Partial<ServerConfig>
  try {
    raw = JSON.parse(readFileSync(p, 'utf8'))
  } catch (e) {
    throw new Error(`${p} is not valid JSON: ${(e as Error).message}`)
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`Config ${p} must be a JSON object`)
  const base = defaultConfig(configDir)
  const c: ServerConfig = {
    ...base,
    ...raw,
    listen: { ...base.listen, ...(raw.listen ?? {}) },
    proxy: { ...base.proxy, ...(raw.proxy ?? {}) },
    limits: { ...base.limits, ...(raw.limits ?? {}) },
    serverId: raw.serverId ?? ''
  }
  const errs = validateConfig(c)
  if (errs.length) throw new Error(`Config ${p} has problems:\n  - ${errs.join('\n  - ')}`)
  c.dataDir = resolve(configDir, c.dataDir)
  if (c.tls) c.tls = { ...c.tls, cert: resolve(configDir, c.tls.cert), key: resolve(configDir, c.tls.key) }
  return c
}

export function ensureDir(dir: string) {
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 })
}

/** Atomic write with owner-only permissions. */
export function writeSecretFile(path: string, data: string | Uint8Array) {
  const tmp = `${path}.tmp-${process.pid}`
  writeFileSync(tmp, data, { mode: 0o600 })
  chmodSync(tmp, 0o600)
  renameSync(tmp, path)
}

export function saveConfig(configDir: string, c: ServerConfig) {
  ensureDir(configDir)
  writeSecretFile(configPath(configDir), `${JSON.stringify(c, null, 2)}\n`)
}
