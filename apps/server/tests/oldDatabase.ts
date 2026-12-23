import { Database } from 'bun:sqlite'
import { join } from 'node:path'
import type { Order } from '@tasty-desk/core/types'
import { DB_FILE } from '../src/paths'
import written from './golden/main-b0ef85e9.json'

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

type SaveIntent = (id: string, operation: string, target: { order?: string; group?: string }, request: unknown, context: unknown, broker: unknown, updated?: number, dispatch?: string | null) => unknown

const saveIntent = (db: Database, at: number): SaveIntent => (id, operation, target, request, context, broker, updated = at, dispatch = broker ? 'acknowledged' : 'unknown') =>
  db
    .query("INSERT INTO intents (id, env, account, operation, principal_kind, principal_id, target_order_id, target_complex_id, external_id, request, view, context, brokerage_gen, review, dispatch, broker, created_at, expires_at, dispatched_at, updated_at) VALUES (?, 'mock', 'A1', ?, 'device', 'dev_a', ?, ?, ?, ?, ?, ?, 1, 'reviewed', ?, ?, ?, ?, ?, ?)")
    .run(id, operation, target.order ?? null, target.group ?? null, request ? `td-${id}` : null, request ? JSON.stringify(request) : null, '{"summary":[],"warnings":[]}', JSON.stringify(context), dispatch, broker ? JSON.stringify(broker) : null, at - 50, at + 120_000, at - 40, updated)

/** Such a database in `dir`, of account A1, whose orders tastytrade last updated at `at`: with what `save` puts there, or something of everything. */
export function oldDatabase(dir: string, at: number, save?: (intent: SaveIntent, fills: (id: string, leg: string, filled: number) => unknown) => void) {
  const db = new Database(join(dir, DB_FILE), { create: true })
  db.exec(TABLES)
  const buys = (quantity: number) => ({ legs: [{ symbol: 'AAPL', instrumentType: 'Equity', streamerSymbol: 'AAPL', multiplier: 1, action: 'Buy to Open', quantity }], orderType: 'Limit' })
  const order = (id: string, status: string, role: string, quantity = 1, over = {}) => ({ id, status, role, quantity, updatedAt: at, ...over })
  const cancels = (components: string[], group?: string) => ({ components, targetTypes: components.map(() => 'Equity'), done: [], group })
  const intent = saveIntent(db, at)
  const fills = (id: string, leg: string, filled: number) => db.query("INSERT INTO order_fills VALUES ('mock', 'A1', ?, ?, ?)").run(id, leg, filled)
  if (save) {
    save(intent, fills)
    return db.close()
  }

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
  for (const [id, filled] of [['201', 1], ['301', 2]] as const) fills(id, 'Buy to Open AAPL', filled)
  db.close()
}

/**
 * The database that main's own server (b0ef85e9) wrote in `dir`, by running it
 * on the account of these tests: whoever used it reviewed a cancel of group 88
 * while tastytrade listed just the shares of #5000, which had filled, and of
 * group 89 while it listed the 1 of 2 options of #5101 that had, and of group
 * 91, where #5810 was to replace #5800 and was only ever reported
 * Cancelled; reviewed one of #5200 beside the option #5201 in group 90, and a
 * change of #5400; had #5300 cancelled; placed #5500; and changed #5700, now
 * #5701. #5600 came from elsewhere and had filled in part.
 */
export function mainDatabase(dir: string) {
  const db = new Database(join(dir, DB_FILE), { create: true })
  db.exec(TABLES)
  for (const [table, rows] of Object.entries(written))
    for (const r of rows) db.query(`INSERT INTO ${table} (${Object.keys(r)}) VALUES (${Object.keys(r).map(() => '?')})`).run(...Object.values(r).map((x) => (typeof x === 'object' ? JSON.stringify(x) : x)))
  db.close()
}

/** What main kept with a request, as far as it says something of an order. */
export interface OldRequest {
  id: string
  operation: string
  dispatch: string | null
  target_order_id: string | null
  target_complex_id: string | null
  broker: { orderId?: string; complexOrderId?: string; orders: { id: string; status: string; role?: string; quantity?: number; filledQuantity?: number; updatedAt?: number }[] } | null
  context: {
    legs?: { symbol: string; action: string; quantity: number }[]
    components?: string[]
    group?: string
    done?: string[]
    original?: { status: string; updatedAt?: number; legs: { symbol: string; action: string; quantity: number }[] }
    listed?: { orders: { id: string; meaning: { legs: { symbol: string; action: string; quantity: number }[] } }[]; entries: { id: string }[] }
  }
}

/**
 * Turns the database in `dir` into what main would have left there: no records
 * of orders, and with each request what main kept instead. `originals`: the
 * order that each change was reviewed on. `dateless`: the orders tastytrade
 * never dated. `groups`: those whose cancel was reviewed last of all, with
 * what main then took for open and for done. What it then says of any order,
 * for a test to judge by.
 */
export function madeOld(dir: string, originals: Map<string, Order>, dateless: (id: string) => boolean, groups: Map<string, { open: string[]; done: string[] }>) {
  const db = new Database(join(dir, DB_FILE))
  for (const [group, { open, done }] of groups) saveIntent(db, Date.now())(crypto.randomUUID(), 'cancel', { group }, null, { components: open, targetTypes: [], done }, { complexOrderId: group, orders: [] }, undefined, null)
  const at = (id: string, x?: number) => (dateless(id) ? undefined : x)
  for (const { id, target_order_id: target, broker, context } of db.query('SELECT id, target_order_id, broker, context FROM intents').all() as { id: string; target_order_id: string; broker: string | null; context: string }[]) {
    const { around, read, orders, members, entries, listed, ...c } = JSON.parse(context)
    const b = JSON.parse(broker ?? 'null')
    for (const o of b?.orders ?? []) Object.assign(o, { uncertain: undefined, updatedAt: at(o.id, o.updatedAt) })
    if (typeof listed === 'object') c.listed = listed // made old before
    else if (listed) c.listed = { orders: orders.map(({ id, meaning, filled }: any) => ({ id, meaning: { ...meaning, uncertain: undefined, types: meaning.legs.map((l: any) => (l.symbol.includes(' ') ? 'Equity Option' : 'Equity')) }, filled })), entries }
    const o = originals.get(id)
    if (o) c.original = { status: o.status, updatedAt: at(target, o.updatedAt), filled: [], remaining: o.legs.map((l) => l.remainingQuantity), legs: o.legs.map(({ symbol, quantity, action }) => ({ symbol, quantity, action })) }
    db.query('UPDATE intents SET broker = ?, context = ? WHERE id = ?').run(b && JSON.stringify(b), JSON.stringify(c), id)
  }
  db.exec('DROP TABLE order_records; DROP TABLE order_legs')
  const requests = (db.query('SELECT * FROM intents').all() as { broker: string | null; context: string }[]).map((r) => ({ ...r, broker: JSON.parse(r.broker ?? 'null'), context: JSON.parse(r.context) }) as OldRequest)
  const fills = db.query('SELECT order_id AS id, leg, filled FROM order_fills').all() as { id: string; leg: string; filled: number }[]
  db.close()
  return { requests, fills }
}
