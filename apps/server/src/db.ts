import { Database } from 'bun:sqlite'
import { chmodSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import type { AgentAuditEntry, Candle, DeviceInfo, DevicePermission } from '@tasty-desk/core/types'
import type { UserStateEntry } from '@tasty-desk/protocol'
import { DEVICE_PERMISSIONS } from '@tasty-desk/core/types'
import { ensureDir } from './config'
import { DB_FILE } from './paths'

// All server state lives in one SQLite file (WAL mode, so the CLI and a
// running server can share it). The server polls `meta.devices_rev` and
// `meta.secrets_rev` to see changes the CLI makes (revocations, new logins).

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS devices (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  public_key TEXT NOT NULL UNIQUE,
  permissions TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_seen_at TEXT,
  last_ip TEXT,
  revoked_at TEXT
);
CREATE TABLE IF NOT EXISTS pairing_codes (
  code_hash TEXT PRIMARY KEY,
  permissions TEXT NOT NULL,
  label TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER,
  device_id TEXT
);
CREATE TABLE IF NOT EXISTS secrets (name TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  time TEXT NOT NULL,
  actor TEXT NOT NULL,
  device_id TEXT,
  action TEXT NOT NULL,
  permission TEXT,
  args TEXT,
  outcome TEXT NOT NULL,
  detail TEXT
);
CREATE INDEX IF NOT EXISTS audit_actor ON audit (actor, id);
CREATE TABLE IF NOT EXISTS user_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  rev INTEGER NOT NULL,
  updated_at TEXT NOT NULL,
  device_id TEXT
);
CREATE TABLE IF NOT EXISTS candles (
  key TEXT NOT NULL,
  time INTEGER NOT NULL,
  open REAL, high REAL, low REAL, close REAL, volume REAL, iv REAL,
  PRIMARY KEY (key, time)
) WITHOUT ROWID;
`

export interface AuditRow {
  actor: 'device' | 'agent' | 'cli' | 'server'
  deviceId?: string
  action: string
  permission?: string
  args?: string
  outcome: 'ok' | 'error' | 'denied' | 'rejected'
  detail?: string
}

const sha256 = (s: string) => new Bun.CryptoHasher('sha256').update(s).digest('hex')

export function parsePermissions(s: string): DevicePermission[] {
  const set = new Set(s.split(',').map((x) => x.trim()))
  return DEVICE_PERMISSIONS.filter((p) => set.has(p))
}

interface DeviceRow {
  id: string
  name: string
  public_key: string
  permissions: string
  created_at: string
  last_seen_at: string | null
  revoked_at: string | null
}

export interface DeviceRecord extends DeviceInfo {
  publicKey: string
}

function toDevice(r: DeviceRow): DeviceRecord {
  return {
    id: r.id,
    name: r.name,
    publicKey: r.public_key,
    permissions: parsePermissions(r.permissions),
    createdAt: r.created_at,
    lastSeenAt: r.last_seen_at ?? undefined,
    revokedAt: r.revoked_at ?? undefined
  }
}

export class Store {
  readonly db: Database

  constructor(readonly dataDir: string) {
    ensureDir(dataDir)
    const path = join(dataDir, DB_FILE)
    const fresh = !existsSync(path)
    this.db = new Database(path, { create: true })
    if (fresh) chmodSync(path, 0o600)
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA synchronous = NORMAL;')
    this.db.exec(SCHEMA)
  }

  close() {
    this.db.close()
  }

  // ------------------------------------------------------------ meta / kv

  meta(key: string): string | undefined {
    return (this.db.query('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | null)?.value
  }

  setMeta(key: string, value: string) {
    this.db.query('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value)
  }

  bump(key: 'devices_rev' | 'secrets_rev') {
    this.db.query("INSERT INTO meta (key, value) VALUES (?, '1') ON CONFLICT(key) DO UPDATE SET value = CAST(value AS INTEGER) + 1").run(key)
  }

  rev(key: 'devices_rev' | 'secrets_rev'): number {
    return Number(this.meta(key) ?? 0)
  }

  getKv<T>(key: string): T | undefined {
    const r = this.db.query('SELECT value FROM kv WHERE key = ?').get(key) as { value: string } | null
    if (!r) return undefined
    try {
      return JSON.parse(r.value) as T
    } catch {
      return undefined
    }
  }

  setKv(key: string, value: unknown) {
    this.db.query('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, JSON.stringify(value))
  }

  // ------------------------------------------------------------ secrets (ciphertext only)

  getSecret(name: string): string | undefined {
    return (this.db.query('SELECT value FROM secrets WHERE name = ?').get(name) as { value: string } | null)?.value
  }

  setSecret(name: string, ciphertext: string) {
    this.db
      .query('INSERT INTO secrets (name, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at')
      .run(name, ciphertext, new Date().toISOString())
    this.bump('secrets_rev')
  }

  deleteSecret(name: string) {
    this.db.query('DELETE FROM secrets WHERE name = ?').run(name)
    this.bump('secrets_rev')
  }

  // ------------------------------------------------------------ pairing codes

  addPairingCode(code: string, permissions: DevicePermission[], ttlMs: number, label?: string) {
    const now = Date.now()
    this.db.query('DELETE FROM pairing_codes WHERE expires_at < ? AND used_at IS NULL').run(now - 86400_000)
    this.db
      .query('INSERT INTO pairing_codes (code_hash, permissions, label, created_at, expires_at) VALUES (?, ?, ?, ?, ?)')
      .run(sha256(code), permissions.join(','), label ?? null, now, now + ttlMs)
    this.setMeta('pair_failures', '0')
  }

  /**
   * Atomically claim a code: succeeds once, only before it expires, and only
   * while fewer than `maxFailures` wrong codes were tried since the last
   * `tdsrv pair` (a brute-force lockout).
   */
  claimPairingCode(code: string, maxFailures = 20): { permissions: DevicePermission[]; label?: string } | null {
    const now = Date.now()
    if (Number(this.meta('pair_failures') ?? 0) >= maxFailures) return null
    const row = this.db
      .query('UPDATE pairing_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL AND expires_at > ? RETURNING permissions, label')
      .get(now, sha256(code), now) as { permissions: string; label: string | null } | null
    if (!row) {
      this.db.query("INSERT INTO meta (key, value) VALUES ('pair_failures', '1') ON CONFLICT(key) DO UPDATE SET value = CAST(value AS INTEGER) + 1").run()
      return null
    }
    return { permissions: parsePermissions(row.permissions), label: row.label ?? undefined }
  }

  pairingLockedOut(maxFailures = 20) {
    return Number(this.meta('pair_failures') ?? 0) >= maxFailures
  }

  activePairingCodes(): number {
    return (this.db.query('SELECT COUNT(*) AS n FROM pairing_codes WHERE used_at IS NULL AND expires_at > ?').get(Date.now()) as { n: number }).n
  }

  // ------------------------------------------------------------ devices

  addDevice(d: { name: string; publicKey: string; permissions: DevicePermission[] }): DeviceRecord {
    const id = `dev_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`
    this.db
      .query('INSERT INTO devices (id, name, public_key, permissions, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(id, d.name, d.publicKey, d.permissions.join(','), new Date().toISOString())
    this.bump('devices_rev')
    return this.device(id)!
  }

  device(id: string): DeviceRecord | undefined {
    const r = this.db.query('SELECT * FROM devices WHERE id = ?').get(id) as DeviceRow | null
    return r ? toDevice(r) : undefined
  }

  deviceByKey(publicKey: string): DeviceRecord | undefined {
    const r = this.db.query('SELECT * FROM devices WHERE public_key = ?').get(publicKey) as DeviceRow | null
    return r ? toDevice(r) : undefined
  }

  devices(includeRevoked = true): DeviceRecord[] {
    const rows = this.db.query(`SELECT * FROM devices ${includeRevoked ? '' : 'WHERE revoked_at IS NULL'} ORDER BY created_at`).all() as DeviceRow[]
    return rows.map(toDevice)
  }

  /** Find by full id or a unique prefix (CLI convenience). */
  resolveDevice(idOrPrefix: string): DeviceRecord {
    const exact = this.device(idOrPrefix)
    if (exact) return exact
    const hits = this.devices().filter((d) => d.id.startsWith(idOrPrefix) || d.id.startsWith(`dev_${idOrPrefix}`))
    if (hits.length === 1) return hits[0]
    throw new Error(hits.length ? `"${idOrPrefix}" matches ${hits.length} devices; use the full id` : `No device "${idOrPrefix}"`)
  }

  setPermissions(id: string, permissions: DevicePermission[]): DeviceRecord {
    this.db.query('UPDATE devices SET permissions = ? WHERE id = ?').run(permissions.join(','), id)
    this.bump('devices_rev')
    return this.device(id)!
  }

  revokeDevice(id: string): DeviceRecord {
    this.db.query('UPDATE devices SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(new Date().toISOString(), id)
    this.bump('devices_rev')
    return this.device(id)!
  }

  touchDevice(id: string, ip: string) {
    this.db.query('UPDATE devices SET last_seen_at = ?, last_ip = ? WHERE id = ?').run(new Date().toISOString(), ip, id)
  }

  // ------------------------------------------------------------ audit

  audit(row: AuditRow) {
    this.db
      .query('INSERT INTO audit (time, actor, device_id, action, permission, args, outcome, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(new Date().toISOString(), row.actor, row.deviceId ?? null, row.action, row.permission ?? null, row.args ?? null, row.outcome, row.detail?.slice(0, 500) ?? null)
  }

  recentAudit(actor: AuditRow['actor'] | undefined, limit = 20): (AgentAuditEntry & { actor: string; deviceId?: string })[] {
    const rows = (
      actor
        ? this.db.query('SELECT * FROM audit WHERE actor = ? ORDER BY id DESC LIMIT ?').all(actor, limit)
        : this.db.query('SELECT * FROM audit ORDER BY id DESC LIMIT ?').all(limit)
    ) as { time: string; actor: string; device_id: string | null; action: string; permission: string | null; args: string | null; outcome: string; detail: string | null }[]
    return rows.map((r) => ({
      time: r.time,
      actor: r.actor,
      deviceId: r.device_id ?? undefined,
      tool: r.action,
      permission: (r.permission ?? undefined) as AgentAuditEntry['permission'],
      args: r.args ?? '',
      outcome: r.outcome as AgentAuditEntry['outcome'],
      detail: r.detail ?? undefined
    }))
  }

  // ------------------------------------------------------------ user state
  // Small JSON documents shared by the owner's devices (chart drawings, …).

  stateRev(): number {
    return Number(this.meta('state_rev') ?? 0)
  }

  private nextStateRev(): number {
    const r = this.db
      .query("INSERT INTO meta (key, value) VALUES ('state_rev', '1') ON CONFLICT(key) DO UPDATE SET value = CAST(value AS INTEGER) + 1 RETURNING value")
      .get() as { value: string }
    return Number(r.value)
  }

  getState(opts: { prefix?: string; keys?: string[] } = {}): UserStateEntry[] {
    type Row = { key: string; value: string; rev: number; updated_at: string; device_id: string | null }
    let rows: Row[]
    if (opts.keys) {
      const q = this.db.query('SELECT * FROM user_state WHERE key = ?')
      rows = opts.keys.map((k) => q.get(k) as Row | null).filter((r): r is Row => !!r)
    } else if (opts.prefix) {
      // Prefix match without LIKE wildcards: keys are [A-Za-z0-9._:/-], so the range trick is exact.
      rows = this.db.query('SELECT * FROM user_state WHERE key >= ? AND key < ? ORDER BY key').all(opts.prefix, `${opts.prefix}\uffff`) as Row[]
    } else rows = this.db.query('SELECT * FROM user_state ORDER BY key').all() as Row[]
    return rows.map((r) => ({ key: r.key, value: JSON.parse(r.value), rev: r.rev, updatedAt: r.updated_at, deviceId: r.device_id ?? undefined }))
  }

  stateCount(): number {
    return (this.db.query('SELECT COUNT(*) AS n FROM user_state').get() as { n: number }).n
  }

  setState(key: string, json: string, deviceId?: string): UserStateEntry {
    const updatedAt = new Date().toISOString()
    let rev = 0
    this.db.transaction(() => {
      rev = this.nextStateRev()
      this.db
        .query(
          'INSERT INTO user_state (key, value, rev, updated_at, device_id) VALUES (?, ?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, rev = excluded.rev, updated_at = excluded.updated_at, device_id = excluded.device_id'
        )
        .run(key, json, rev, updatedAt, deviceId ?? null)
    })()
    return { key, value: JSON.parse(json), rev, updatedAt, deviceId }
  }

  deleteState(key: string, deviceId?: string): UserStateEntry {
    let rev = 0
    this.db.transaction(() => {
      rev = this.nextStateRev()
      this.db.query('DELETE FROM user_state WHERE key = ?').run(key)
    })()
    return { key, value: null, rev, updatedAt: new Date().toISOString(), deviceId, deleted: true }
  }

  // ------------------------------------------------------------ candle cache

  saveCandles(key: string, candles: (Candle & { iv?: number })[]) {
    const ins = this.db.query('INSERT OR REPLACE INTO candles (key, time, open, high, low, close, volume, iv) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    this.db.transaction(() => {
      for (const c of candles) ins.run(key, c.time, c.open, c.high, c.low, c.close, c.volume, Number.isFinite(c.iv) ? c.iv! : null)
    })()
  }

  loadCandles(key: string, fromTime: number): (Candle & { iv?: number })[] {
    const rows = this.db.query('SELECT time, open, high, low, close, volume, iv FROM candles WHERE key = ? AND time >= ? ORDER BY time').all(key, fromTime) as (Candle & { iv: number | null })[]
    return rows.map((r) => ({ ...r, iv: r.iv ?? undefined }))
  }
}
