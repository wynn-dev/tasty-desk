import { Database } from 'bun:sqlite'
import { chmodSync, existsSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { blankSecrets } from '@tasty-desk/core'
import type { AgentAuditEntry, Candle, DeviceInfo, DevicePermission } from '@tasty-desk/core/types'
import type { UserStateEntry } from '@tasty-desk/protocol'
import { DEVICE_PERMISSIONS } from '@tasty-desk/core/types'
import { ensureDir } from './config'
import { IntentStore } from './orders/intents'
import { DB_FILE } from './paths'
import { DiskReserve } from './reserve'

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
-- Reviewed order intents: the frozen request, who reviewed it, and what
-- happened when (if) it was sent. See apps/server/src/orders/.
CREATE TABLE IF NOT EXISTS intents (
  id TEXT PRIMARY KEY,
  env TEXT NOT NULL,
  account TEXT NOT NULL,
  operation TEXT NOT NULL,
  principal_kind TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  principal_name TEXT,
  client_request_id TEXT,
  target_order_id TEXT,
  target_complex_id TEXT,
  external_id TEXT UNIQUE,
  request TEXT,
  view TEXT NOT NULL,
  context TEXT,
  brokerage_gen INTEGER NOT NULL,
  review TEXT NOT NULL,
  dispatch TEXT,
  broker TEXT,
  error TEXT,
  approval TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  dispatched_at INTEGER,
  updated_at INTEGER NOT NULL,
  last_check_at INTEGER,
  last_check_complete INTEGER,
  checks INTEGER NOT NULL DEFAULT 0,
  ack_by TEXT,
  ack_at INTEGER,
  alarm TEXT,
  request_fingerprint TEXT,
  acks TEXT,
  working_ids TEXT,
  released_at INTEGER,
  UNIQUE (principal_kind, principal_id, client_request_id)
);
CREATE INDEX IF NOT EXISTS intents_open ON intents (env, dispatch);
CREATE INDEX IF NOT EXISTS intents_account ON intents (env, account, created_at);
-- The most each order leg was ever seen to have executed, in any broker answer.
CREATE TABLE IF NOT EXISTS order_fills (
  env TEXT NOT NULL,
  account TEXT NOT NULL,
  order_id TEXT NOT NULL,
  leg TEXT NOT NULL,
  filled REAL NOT NULL,
  PRIMARY KEY (env, account, order_id, leg)
) WITHOUT ROWID;
-- The legs each order was ever seen with, in any broker answer, each for the most it was ever for (0: never read). One without a symbol, from a database before this table: what all of them are for.
CREATE TABLE IF NOT EXISTS order_legs (
  env TEXT NOT NULL,
  account TEXT NOT NULL,
  order_id TEXT NOT NULL,
  action TEXT NOT NULL,
  symbol TEXT NOT NULL,
  instrument_type TEXT NOT NULL,
  quantity REAL NOT NULL,
  PRIMARY KEY (env, account, order_id, action, symbol)
) WITHOUT ROWID;
-- A copy of what the account's state holds of each order (JSON: SavedOrder in packages/core). To find it: its group, the order it took the place of, and whether by it other sends depend on it (it was uncertain or had not ended). A database from before this table gets them from its intents, once (IntentStore.fillRecords).
CREATE TABLE IF NOT EXISTS order_records (
  env TEXT NOT NULL,
  account TEXT NOT NULL,
  order_id TEXT NOT NULL,
  complex_order_id TEXT,
  replaces_order_id TEXT,
  open INTEGER NOT NULL,
  record TEXT NOT NULL,
  PRIMARY KEY (env, account, order_id)
) WITHOUT ROWID;
`

const CANDLE_SCHEMA = `
CREATE TABLE IF NOT EXISTS candles (
  key TEXT NOT NULL,
  time INTEGER NOT NULL,
  open REAL, high REAL, low REAL, close REAL, volume REAL, iv REAL,
  PRIMARY KEY (key, time)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS coverage (key TEXT PRIMARY KEY, from_time INTEGER NOT NULL, updated_at INTEGER NOT NULL);
`

/** Candle bars kept per series, and how far back. */
const CANDLE_MAX_ROWS = 4000
const CANDLE_MAX_AGE_S = 6 * 366 * 86400

/**
 * Candle cache for ONE market-data source (production, sandbox or the
 * simulator), in its own file so simulated bars can never be read back as
 * real ones, and heavy candle writes never contend with order bookkeeping.
 * Tracks coverage: a cached series only answers for the range it was
 * actually fetched for.
 */
export class CandleCache {
  readonly db: Database
  constructor(path: string) {
    const fresh = !existsSync(path)
    this.db = new Database(path, { create: true })
    try {
      if (fresh) chmodSync(path, 0o600)
      this.db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA synchronous = NORMAL;')
      this.db.exec(CANDLE_SCHEMA)
    } catch (e) {
      this.db.close()
      throw e
    }
  }

  close() {
    this.db.close()
  }

  /** Save bars fetched for a request that started at `fromTime` (seconds). */
  save(key: string, candles: (Candle & { iv?: number })[], fromTime?: number) {
    if (!candles.length) return
    const ins = this.db.query('INSERT OR REPLACE INTO candles (key, time, open, high, low, close, volume, iv) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    const from = Math.min(fromTime ?? candles[0].time, candles[0].time)
    const now = Math.floor(Date.now() / 1000)
    this.db.transaction(() => {
      for (const c of candles) ins.run(key, c.time, c.open, c.high, c.low, c.close, c.volume, Number.isFinite(c.iv) ? c.iv! : null)
      const cov = this.db.query('SELECT from_time FROM coverage WHERE key = ?').get(key) as { from_time: number } | null
      // Coverage only grows backwards when this fetch reached further back.
      const next = cov ? Math.min(cov.from_time, from) : from
      this.db.query('INSERT INTO coverage (key, from_time, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET from_time = excluded.from_time, updated_at = excluded.updated_at').run(key, next, now)
      // Retention: bounded rows and age per series.
      this.db.query('DELETE FROM candles WHERE key = ? AND time < ?').run(key, now - CANDLE_MAX_AGE_S)
      this.db
        .query('DELETE FROM candles WHERE key = ? AND time < (SELECT time FROM candles WHERE key = ? ORDER BY time DESC LIMIT 1 OFFSET ?)')
        .run(key, key, CANDLE_MAX_ROWS - 1)
      const oldest = this.db.query('SELECT MIN(time) AS t FROM candles WHERE key = ?').get(key) as { t: number | null }
      if (oldest.t !== null && oldest.t > next) this.db.query('UPDATE coverage SET from_time = ? WHERE key = ?').run(oldest.t, key)
    })()
  }

  /** Bars since `fromTime` (seconds), or [] when the cache does not cover that far back. */
  load(key: string, fromTime: number): (Candle & { iv?: number })[] {
    const cov = this.db.query('SELECT from_time FROM coverage WHERE key = ?').get(key) as { from_time: number } | null
    if (!cov || cov.from_time > fromTime) return []
    const rows = this.db.query('SELECT time, open, high, low, close, volume, iv FROM candles WHERE key = ? AND time >= ? ORDER BY time').all(key, fromTime) as (Candle & { iv: number | null })[]
    return rows.map((r) => ({ ...r, iv: r.iv ?? undefined }))
  }

  coverage(key: string): number | undefined {
    return (this.db.query('SELECT from_time FROM coverage WHERE key = ?').get(key) as { from_time: number } | null)?.from_time
  }
}

/** SQLite says the file itself is broken (not full, locked or read-only). */
const damaged = (e: unknown) => /^SQLITE_(CORRUPT|NOTADB)/.test(String((e as { code?: unknown } | null)?.code))

export interface AuditRow {
  actor: 'device' | 'agent' | 'cli' | 'server'
  deviceId?: string
  action: string
  permission?: string
  args?: string
  outcome: 'ok' | 'error' | 'denied' | 'rejected' | 'unknown'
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
  trade_key: string | null
  needs_trade_key: number
}

export interface DeviceRecord extends DeviceInfo {
  publicKey: string
  /** biometric trade key (SPKI base64url) */
  tradeKeyPublic?: string
  /** order actions must be signed with the trade key, also while there is none (then they are refused); never cleared */
  needsTradeKey: boolean
}

function toDevice(r: DeviceRow): DeviceRecord {
  return {
    id: r.id,
    name: r.name,
    publicKey: r.public_key,
    permissions: parsePermissions(r.permissions),
    createdAt: r.created_at,
    lastSeenAt: r.last_seen_at ?? undefined,
    revokedAt: r.revoked_at ?? undefined,
    tradeKeyPublic: r.trade_key ?? undefined,
    needsTradeKey: r.needs_trade_key === 1
  }
}

const REMOVED_DEVICES = 'removed_devices'

type World = 'live' | 'simulator'

export class Store {
  readonly db: Database
  readonly reserve: DiskReserve
  private candleCaches = new Map<string, CandleCache>()

  /** `world`: who opens it, when it must be allowed to (see `refuseOther`) before anything in it changes. */
  constructor(readonly dataDir: string, world?: World) {
    ensureDir(dataDir)
    this.reserve = new DiskReserve(dataDir)
    const path = join(dataDir, DB_FILE)
    const fresh = !existsSync(path)
    this.db = new Database(path, { create: true })
    if (fresh) chmodSync(path, 0o600)
    // synchronous = FULL: an intent claimed for dispatch is on disk before
    // the order goes out. This file only holds low-volume bookkeeping; the
    // candle cache lives in its own files.
    // The simulator's store is made by whichever command comes first, `start`
    // and `pair` at once too: wait for each other, and add columns one by one.
    try {
      this.db.exec('PRAGMA busy_timeout = 5000')
      this.useWal()
      // secure_delete: a deleted row (a login removed by `tdsrv logout`) is
      // overwritten with zeros in the file, not just unlinked.
      this.db.exec('PRAGMA synchronous = FULL; PRAGMA secure_delete = ON')
      this.exclusive(() => {
        const empty = !this.db.query('SELECT 1 FROM sqlite_master LIMIT 1').get()
        if (world && !empty) this.refuseOther(world)
        const records = this.db.query("SELECT 1 FROM sqlite_master WHERE name = 'order_records'").get()
        this.db.exec(SCHEMA)
        this.migrate()
        if (!records) new IntentStore(this.db).fillRecords()
        if (empty) this.setMeta('world', 'new')
      })
    } catch (e) {
      this.db.close()
      throw e
    }
    // Before 0.3 the candle cache lived here with no record of which market
    // data source (simulator or real) produced it. Drop it: it cannot be trusted.
    this.db.exec('DROP TABLE IF EXISTS candles')
  }

  /** Switch to WAL. While another process sets the new file up, SQLite can refuse this at once: busy_timeout doesn't cover it. */
  private useWal() {
    const deadline = performance.now() + 5000
    for (;;)
      try {
        return this.db.exec('PRAGMA journal_mode = WAL')
      } catch (e) {
        if ((e as { code?: string }).code !== 'SQLITE_BUSY' || performance.now() >= deadline) throw e
        Bun.sleepSync(10)
      }
  }

  /** Additive column migrations for databases created by older versions. */
  private migrate() {
    const cols = (table: string) => new Set((this.db.query(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name))
    const intents = cols('intents')
    // The canonical fingerprint an idempotency key is bound to (operation, account, target, payload).
    if (!intents.has('request_fingerprint')) this.db.exec('ALTER TABLE intents ADD COLUMN request_fingerprint TEXT')
    // Per-device acknowledgements of an unknown outcome (JSON list); they never hide it from anyone else.
    if (!intents.has('acks')) this.db.exec('ALTER TABLE intents ADD COLUMN acks TEXT')
    // An unknown cancel: the orders the last complete recheck showed working (JSON list), less those that anything since says otherwise of.
    if (!intents.has('working_ids')) this.db.exec('ALTER TABLE intents ADD COLUMN working_ids TEXT')
    // When a device that could trade right then stopped an unknown order from counting as a close. Older servers let any
    // device do that, in ack_by and ack_at, which don't say what it could do: nothing reads those any more.
    if (!intents.has('released_at')) this.db.exec('ALTER TABLE intents ADD COLUMN released_at INTEGER')
    // The biometric trade key a device signs its order actions with (NULL: it has none, e.g. the desktop).
    const devices = cols('devices')
    if (!devices.has('trade_key')) this.db.exec('ALTER TABLE devices ADD COLUMN trade_key TEXT')
    // Set for the phone app, and for any device that ever registered a trade key: it never trades without one.
    if (!devices.has('needs_trade_key')) {
      this.db.exec('ALTER TABLE devices ADD COLUMN needs_trade_key INTEGER NOT NULL DEFAULT 0')
      this.db.exec('UPDATE devices SET needs_trade_key = 1 WHERE trade_key IS NOT NULL')
    }
    // Who has seen the current agent token was only in the audit log, which is pruned.
    if (this.getKv('agent_token_seen') === undefined)
      this.db.exec(`INSERT OR IGNORE INTO kv (key, value) SELECT 'agent_token_seen', json_group_array(DISTINCT a.device_id)
        FROM audit a JOIN secrets s ON s.name = 'mcp_token' AND a.time >= s.updated_at WHERE a.action = 'agent.token' AND a.device_id IS NOT NULL`)
  }

  /** Run a check and the change it allows under one write lock: no other process can write in between. */
  exclusive<T>(fn: () => T): T {
    return this.db.transaction(fn).immediate()
  }

  close() {
    for (const c of this.candleCaches.values()) c.close()
    this.candleCaches.clear()
    this.db.close()
  }

  /**
   * The candle cache for one data source: 'production', 'sandbox' or 'simulator'.
   * A file SQLite cannot read is set aside and a new one started: it holds
   * only bars that can be fetched again.
   */
  candles(source: 'production' | 'sandbox' | 'simulator' | 'mock'): CandleCache {
    const name = source === 'mock' ? 'simulator' : source
    let c = this.candleCaches.get(name)
    if (c) return c
    const path = join(this.dataDir, `candles-${name}.db`)
    try {
      c = new CandleCache(path)
    } catch (e) {
      if (!damaged(e)) throw e
      c = this.rebuildCandles(name, e)
    }
    this.candleCaches.set(name, c)
    return c
  }

  /** Where a problem with a cache is reported (the server's log). `kind` is the same for lines that can repeat. */
  onCacheProblem: (kind: string, line: string) => void = () => {}

  private rebuildCandles(name: string, why: unknown): CandleCache {
    const path = join(this.dataDir, `candles-${name}.db`)
    this.candleCaches.get(name)?.close()
    this.candleCaches.delete(name)
    // One copy is kept, for whoever wants to know what happened to it.
    renameSync(path, `${path}.damaged`)
    for (const side of ['-wal', '-shm']) rmSync(path + side, { force: true })
    this.onCacheProblem(`candles rebuilt ${name}`, `The chart cache ${path} was damaged (${(why as Error).message}). It was moved to ${path}.damaged and a new one started; daily bars are fetched again.`)
    const c = new CandleCache(path)
    this.candleCaches.set(name, c)
    return c
  }

  /**
   * Keep daily bars for later. Only a cache: a full disk or a damaged file
   * costs these bars, never the caller (the stream that delivered them).
   */
  keepCandles(source: Parameters<Store['candles']>[0], key: string, candles: Parameters<CandleCache['save']>[1], fromTime?: number) {
    const name = source === 'mock' ? 'simulator' : source
    try {
      try {
        this.candles(source).save(key, candles, fromTime)
      } catch (e) {
        if (!damaged(e)) throw e
        this.rebuildCandles(name, e).save(key, candles, fromTime)
      }
    } catch (e) {
      this.onCacheProblem(`candles ${name}`, `Could not save daily bars to the chart cache: ${(e as Error).message}`)
    }
  }

  /** Daily bars kept earlier. A cache that cannot be read has none: the caller fetches them. */
  keptCandles(source: Parameters<Store['candles']>[0], key: string, fromTime: number): ReturnType<CandleCache['load']> {
    const name = source === 'mock' ? 'simulator' : source
    try {
      return this.candles(source).load(key, fromTime)
    } catch (e) {
      try {
        if (damaged(e)) this.rebuildCandles(name, e)
        else this.onCacheProblem(`candles read ${name}`, `Could not read daily bars from the chart cache: ${(e as Error).message}`)
      } catch (again) {
        this.onCacheProblem(`candles read ${name}`, `Could not replace the damaged chart cache: ${(again as Error).message}`)
      }
      return []
    }
  }

  // ------------------------------------------------------------ meta / kv

  meta(key: string): string | undefined {
    return (this.db.query('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | null)?.value
  }

  setMeta(key: string, value: string) {
    this.db.query('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value)
  }

  /**
   * The simulator's next order or group number: from 1,000,000 up, and it only grows, over restarts too.
   * Servers from before this count start at #1000 and #50 in every run and write nothing here. They can
   * run on this database in between, so everything below 1,000,000 is theirs.
   */
  next(key: 'sim_order' | 'sim_complex'): number {
    const r = this.db.query("INSERT INTO meta (key, value) VALUES (?, '1000000') ON CONFLICT(key) DO UPDATE SET value = CAST(value AS INTEGER) + 1 RETURNING value").get(key) as { value: string }
    return Number(r.value)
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

  // ------------------------------------------------------------ whose store it is

  /**
   * `meta.world` says whose store this is: 'new' until someone claims it, and
   * nothing at all in one of an earlier version. That one may be a live
   * server's, also in a folder named `simulator`, so the simulator never takes it.
   */
  private refuseOther(world: World) {
    const is = this.meta('world')
    if (is === world || is === 'new' || (!is && world === 'live')) return
    if (!is) throw new Error(`${this.dataDir} holds data of an earlier version, which may be a live server's. The simulator doesn't use it: give the simulator another data folder.`)
    throw new Error(`${this.dataDir} is ${is === 'live' ? "a live server's" : "a simulator's"} data folder. Use another one for ${world === 'live' ? 'the live server' : 'the simulator'}.`)
  }

  /**
   * Called before the CLI uses this store: from the first time on it is the
   * live server's or the simulator's, never the other's. In earlier versions
   * both used the same one, and nothing in it says what was allowed where. So
   * the first time it is used for live, its devices, pairing codes, agent token
   * and agent settings are removed, once; everything else stays. (A device
   * only revoked could not pair again: an app does so with the key it has.)
   * `before` runs before the store is claimed, and may throw to stop it.
   * Returns whether anything was removed.
   */
  claim(world: World, before: () => void): boolean {
    return this.exclusive(() => {
      if (this.meta('world') === world) return false
      this.refuseOther(world)
      before()
      this.setMeta('world', world)
      const has = (sql: string) => this.db.query(`SELECT 1 FROM ${sql} LIMIT 1`).get() !== null
      if (world === 'simulator' || !(has('devices') || has('pairing_codes') || has("secrets WHERE name = 'mcp_token'") || has("kv WHERE key = 'agent'"))) return false
      // Their apps are told why (see authenticate).
      this.setKv(REMOVED_DEVICES, this.devices().map((d) => d.id))
      this.db.exec("DELETE FROM devices; DELETE FROM pairing_codes; DELETE FROM kv WHERE key IN ('agent', 'agent_token_seen')")
      this.deleteSecret('mcp_token')
      this.bump('devices_rev')
      return true
    })
  }

  /** The devices `claim` removed; undefined when it removed nothing. */
  removedDevices(): string[] | undefined {
    return this.getKv<string[]>(REMOVED_DEVICES)
  }

  // ------------------------------------------------------------ secrets (ciphertext only)

  getSecret(name: string): string | undefined {
    return (this.db.query('SELECT value FROM secrets WHERE name = ?').get(name) as { value: string } | null)?.value
  }

  /** When a secret was last written (ISO time). */
  secretTime(name: string): string | undefined {
    return (this.db.query('SELECT updated_at FROM secrets WHERE name = ?').get(name) as { updated_at: string } | null)?.updated_at
  }

  setSecret(name: string, ciphertext: string) {
    this.db
      .query('INSERT INTO secrets (name, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at')
      .run(name, ciphertext, new Date().toISOString())
    this.bump('secrets_rev')
  }

  /** The slots that hold a secret whose name starts with `prefix`. */
  secretNames(prefix: string): string[] {
    return (this.db.query('SELECT name FROM secrets ORDER BY name').all() as { name: string }[]).map((r) => r.name).filter((n) => n.startsWith(prefix))
  }

  deleteSecret(name: string) {
    this.db.query('DELETE FROM secrets WHERE name = ?').run(name)
    this.bump('secrets_rev')
  }

  /**
   * Makes what was deleted unreadable in the files too. `secure_delete` has
   * zeroed the rows deleted by this version; the rebuild drops the free space,
   * which may hold a login deleted by a version before it, and the checkpoint
   * moves all of that into the database file and empties the write-ahead log,
   * which held a copy. False when it could not finish: the disk is full, or
   * another connection kept reading.
   */
  eraseDeleted(): boolean {
    let done = true
    try {
      this.db.exec('PRAGMA temp_store = MEMORY; VACUUM;')
    } catch {
      done = false
    }
    try {
      const r = this.db.query('PRAGMA wal_checkpoint(TRUNCATE)').get() as { busy: number } | null
      return done && !r?.busy
    } catch {
      return false
    }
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

  /** Register (or clear) the trade key. A device that ever had one keeps needing one. */
  setTradeKey(id: string, publicKey: string | null): DeviceRecord {
    this.db.query('UPDATE devices SET trade_key = ?, needs_trade_key = MAX(needs_trade_key, ?) WHERE id = ?').run(publicKey, publicKey === null ? 0 : 1, id)
    this.bump('devices_rev')
    return this.device(id)!
  }

  /** From now on this device trades only with a trade key. There is no way back but pairing again. */
  requireTradeKey(id: string): DeviceRecord {
    // Part of signing in, and only a device that is signed in can cancel.
    this.reserve.forCancel(() => this.db.query('UPDATE devices SET needs_trade_key = 1 WHERE id = ?').run(id))
    return this.device(id)!
  }

  touchDevice(id: string, ip: string) {
    this.db.query('UPDATE devices SET last_seen_at = ?, last_ip = ? WHERE id = ?').run(new Date().toISOString(), ip, id)
  }

  // ------------------------------------------------------------ audit

  audit(row: AuditRow) {
    this.db
      .query('INSERT INTO audit (time, actor, device_id, action, permission, args, outcome, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(new Date().toISOString(), row.actor, row.deviceId ?? null, row.action, row.permission ?? null, row.args != null ? blankSecrets(row.args) : null, row.outcome, row.detail != null ? blankSecrets(row.detail).slice(0, 500) : null)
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

  /** The entries after a key, in key order, up to `maxBytes` serialized (but at least one). `next`: more follow that key. */
  getStatePart(after: string, maxBytes: number): { entries: UserStateEntry[]; next?: string } {
    const q = this.db.query('SELECT key FROM user_state WHERE key > ? ORDER BY key LIMIT 1')
    const entries: UserStateEntry[] = []
    let bytes = 0
    for (let last = after; ; ) {
      const row = q.get(last) as { key: string } | null
      if (!row) return { entries }
      const e = this.getState({ keys: [row.key] })[0]
      bytes += Buffer.byteLength(JSON.stringify(e)) + 1
      if (entries.length && bytes > maxBytes) return { entries, next: last }
      entries.push(e)
      last = row.key
    }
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

  /** Delete audit rows older than `days` (intents keep their own retention). */
  pruneAudit(days = 365) {
    this.db.query('DELETE FROM audit WHERE time < ?').run(new Date(Date.now() - days * 86400_000).toISOString())
  }
}
