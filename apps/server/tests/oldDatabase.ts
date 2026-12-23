import { Database } from 'bun:sqlite'
import { join } from 'node:path'
import { DB_FILE } from '../src/paths'

// What the servers before the records of orders left behind (0.2.0, and main up
// to 79f79e9c: the same tables). Written out here on purpose, as those versions
// made it: it must not follow the current schema.

const TABLES = `
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE devices (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, public_key TEXT NOT NULL UNIQUE, permissions TEXT NOT NULL,
  created_at TEXT NOT NULL, last_seen_at TEXT, last_ip TEXT, revoked_at TEXT
, trade_key TEXT, needs_trade_key INTEGER NOT NULL DEFAULT 0);
CREATE TABLE intents (
  id TEXT PRIMARY KEY, env TEXT NOT NULL, account TEXT NOT NULL, operation TEXT NOT NULL, principal_kind TEXT NOT NULL,
  principal_id TEXT NOT NULL, principal_name TEXT, client_request_id TEXT, target_order_id TEXT, target_complex_id TEXT,
  external_id TEXT UNIQUE, request TEXT, view TEXT NOT NULL, context TEXT, brokerage_gen INTEGER NOT NULL, review TEXT NOT NULL,
  dispatch TEXT, broker TEXT, error TEXT, approval TEXT, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
  dispatched_at INTEGER, updated_at INTEGER NOT NULL, last_check_at INTEGER, last_check_complete INTEGER,
  checks INTEGER NOT NULL DEFAULT 0, ack_by TEXT, ack_at INTEGER, alarm TEXT,
  request_fingerprint TEXT, acks TEXT, working_ids TEXT,
  UNIQUE (principal_kind, principal_id, client_request_id)
);
CREATE INDEX intents_account ON intents (env, account, created_at);
CREATE INDEX intents_open ON intents (env, dispatch);
CREATE TABLE order_fills (
  env TEXT NOT NULL, account TEXT NOT NULL, order_id TEXT NOT NULL, leg TEXT NOT NULL, filled REAL NOT NULL,
  PRIMARY KEY (env, account, order_id, leg)
) WITHOUT ROWID;
`

/** Such a database in `dir`, of account A1, whose orders tastytrade last updated at `at`. */
export function oldDatabase(dir: string, at: number) {
  const db = new Database(join(dir, DB_FILE), { create: true })
  db.exec(TABLES)
  const buys = (quantity: number) => ({ legs: [{ symbol: 'AAPL', instrumentType: 'Equity', streamerSymbol: 'AAPL', multiplier: 1, action: 'Buy to Open', quantity }], orderType: 'Limit' })
  const order = (id: string, status: string, role: string, quantity = 1, over = {}) => ({ id, status, role, quantity, updatedAt: at, ...over })
  const cancels = (components: string[], group?: string) => ({ components, targetTypes: components.map(() => 'Equity'), done: [], group })
  const intent = (id: string, operation: string, target: { order?: string; group?: string }, request: unknown, context: unknown, broker: unknown, updated = at) =>
    db
      .query("INSERT INTO intents (id, env, account, operation, principal_kind, principal_id, target_order_id, target_complex_id, external_id, request, view, context, brokerage_gen, review, dispatch, broker, created_at, expires_at, dispatched_at, updated_at) VALUES (?, 'mock', 'A1', ?, 'device', 'dev_a', ?, ?, ?, ?, ?, ?, 1, 'reviewed', ?, ?, ?, ?, ?, ?)")
      .run(id, operation, target.order ?? null, target.group ?? null, request ? `td-${id}` : null, request ? JSON.stringify(request) : null, '{"summary":[],"warnings":[]}', JSON.stringify(context), broker ? 'acknowledged' : 'unknown', broker ? JSON.stringify(broker) : null, at - 50, at + 120_000, at - 40, updated)

  // Orders that we did not place: one that our cancel ended, one that may still work, and a bracket whose entry had filled in part.
  intent('cancelled', 'cancel', { order: '101' }, null, cancels(['101']), { orderId: '101', status: 'Cancelled', orders: [order('101', 'Cancelled', 'target')], updatedAt: at, cancelResult: 'cancelled' })
  intent('requested', 'cancel', { order: '102' }, null, cancels(['102']), { orderId: '102', status: 'Cancel Requested', orders: [order('102', 'Cancel Requested', 'target')], updatedAt: at, cancelResult: 'requested' })
  intent('group', 'cancel', { group: '88' }, null, cancels(['201', '202'], '88'), { complexOrderId: '88', status: 'Cancelled', orders: [order('201', 'Cancelled', 'target', 2, { filledQuantity: 1 }), order('202', 'Cancelled', 'target', 2)], updatedAt: at, cancelResult: 'cancelled' })
  // Our own: one that filled, one that was changed, and a bracket. Its row was written after that of the cancel of its stop, and still has that as it was.
  intent('filled', 'place', {}, { 'order-type': 'Limit' }, buys(2), { orderId: '301', status: 'Filled', orders: [order('301', 'Filled', 'order', 2, { filledQuantity: 2 })], updatedAt: at })
  intent('placed', 'place', {}, { 'order-type': 'Limit' }, buys(1), { orderId: '401', status: 'Live', orders: [order('401', 'Live', 'order')], updatedAt: at })
  intent('changed', 'replace', { order: '401' }, { 'order-type': 'Limit' }, buys(1), { orderId: '402', originalOrderId: '401', status: 'Live', orders: [order('402', 'Live', 'replacement'), { id: '401', status: 'Replace Requested', role: 'original' }], updatedAt: at })
  intent('stop', 'cancel', { order: '503' }, null, cancels(['503']), { orderId: '503', status: 'Cancelled', orders: [order('503', 'Cancelled', 'target', 1, { updatedAt: at + 5 })], updatedAt: at + 5, cancelResult: 'cancelled' }, at + 5)
  intent('bracket', 'bracket', {}, { type: 'OTOCO' }, buys(1), { orderId: '501', complexOrderId: '77', status: 'Live', orders: [order('501', 'Live', 'trigger'), order('502', 'Contingent', 'exit'), order('503', 'Contingent', 'exit')], updatedAt: at }, at + 10)
  // Nobody knows whether this one got there.
  intent('unknown', 'place', {}, { 'order-type': 'Limit' }, buys(1), null)
  for (const [id, filled] of [['201', 1], ['301', 2]] as const) db.query("INSERT INTO order_fills VALUES ('mock', 'A1', ?, 'Buy to Open AAPL', ?)").run(id, filled)
  db.close()
}
