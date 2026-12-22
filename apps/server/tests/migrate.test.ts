import { Database } from 'bun:sqlite'
import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../src/db'
import { IntentStore } from '../src/orders/intents'
import { DB_FILE } from '../src/paths'

// Databases as earlier versions left them. The tables are written out here on
// purpose: they must not follow the current schema.

const DEVICES = `
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE devices (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, public_key TEXT NOT NULL UNIQUE, permissions TEXT NOT NULL,
  created_at TEXT NOT NULL, last_seen_at TEXT, last_ip TEXT, revoked_at TEXT
);
INSERT INTO devices (id, name, public_key, permissions, created_at) VALUES ('dev_desk', 'Desk', 'pk-desk', 'read,trade', '2026-10-01T00:00:00Z');
INSERT INTO devices (id, name, public_key, permissions, created_at, revoked_at) VALUES ('dev_old', 'Old', 'pk-old', 'read', '2026-10-01T00:00:00Z', '2026-10-02T00:00:00Z');
`

const INTENTS = `
CREATE TABLE intents (
  id TEXT PRIMARY KEY, env TEXT NOT NULL, account TEXT NOT NULL, operation TEXT NOT NULL, principal_kind TEXT NOT NULL,
  principal_id TEXT NOT NULL, principal_name TEXT, client_request_id TEXT, target_order_id TEXT, target_complex_id TEXT,
  external_id TEXT UNIQUE, request TEXT, view TEXT NOT NULL, context TEXT, brokerage_gen INTEGER NOT NULL, review TEXT NOT NULL,
  dispatch TEXT, broker TEXT, error TEXT, approval TEXT, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
  dispatched_at INTEGER, updated_at INTEGER NOT NULL, last_check_at INTEGER, last_check_complete INTEGER,
  checks INTEGER NOT NULL DEFAULT 0, ack_by TEXT, ack_at INTEGER, alarm TEXT,
  UNIQUE (principal_kind, principal_id, client_request_id)
);
INSERT INTO intents (id, env, account, operation, principal_kind, principal_id, external_id, request, view, brokerage_gen, review, dispatch, created_at, expires_at, dispatched_at, updated_at)
VALUES ('i-unknown', 'mock', 'A1', 'place', 'device', 'dev_desk', 'td-i-unknown', '{"price":"1.0"}', '{"summary":["BUY 1 AAPL"],"warnings":[]}', 1, 'reviewed', 'unknown', 1000, 2000, 1500, 1600);
`

let dir: string
afterEach(() => rmSync(dir, { recursive: true, force: true }))

function old(...sql: string[]) {
  dir = mkdtempSync(join(tmpdir(), 'td-migrate-'))
  const db = new Database(join(dir, DB_FILE), { create: true })
  for (const s of sql) db.exec(s)
  db.close()
}

function open<T>(fn: (s: Store) => T): T {
  const s = new Store(dir)
  try {
    return fn(s)
  } finally {
    s.close()
  }
}

/** Devices survive without a trade key, and can get one that is still there after a restart. */
function checkDevices() {
  open((s) => {
    expect(s.device('dev_desk')).toMatchObject({ name: 'Desk', publicKey: 'pk-desk', permissions: ['read', 'trade'], tradeKeyPublic: undefined, needsTradeKey: false })
    expect(s.device('dev_old')?.revokedAt).toBe('2026-10-02T00:00:00Z')
    expect(s.setTradeKey('dev_desk', 'tk-1').tradeKeyPublic).toBe('tk-1')
  })
  open((s) => {
    expect(s.device('dev_desk')?.tradeKeyPublic).toBe('tk-1')
    // once a device traded with a key, clearing it does not let it trade without one
    expect(s.setTradeKey('dev_desk', null)).toMatchObject({ tradeKeyPublic: undefined, needsTradeKey: true })
    expect(s.device('dev_old')?.needsTradeKey).toBe(false)
  })
  open((s) => expect(s.device('dev_desk')).toMatchObject({ tradeKeyPublic: undefined, needsTradeKey: true }))
}

describe('upgrading a database', () => {
  it('from before order intents', () => {
    old(DEVICES)
    checkDevices()
    open((s) => expect(new IntentStore(s.db).list('mock')).toEqual([]))
  })

  it('from the first version with order intents, keeping an unknown outcome', () => {
    old(DEVICES, INTENTS)
    checkDevices()
    open((s) => {
      const [row] = new IntentStore(s.db).list('mock', { unresolved: true })
      expect(row).toMatchObject({ id: 'i-unknown', account: 'A1', dispatch: 'unknown', externalId: 'td-i-unknown', request: { price: '1.0' } })
    })
  })

  it('from the iPhone test server, keeping its trade keys', () => {
    old(DEVICES, "ALTER TABLE devices ADD COLUMN trade_key TEXT; UPDATE devices SET trade_key = 'tk-phone' WHERE id = 'dev_desk';")
    open((s) => {
      expect(s.device('dev_desk')).toMatchObject({ tradeKeyPublic: 'tk-phone', needsTradeKey: true })
      expect(s.device('dev_old')?.needsTradeKey).toBe(false)
    })
    open((s) => expect(new IntentStore(s.db).list('mock')).toEqual([]))
  })
})
