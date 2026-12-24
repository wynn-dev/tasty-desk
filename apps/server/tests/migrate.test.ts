import { Database } from 'bun:sqlite'
import { afterEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { UNREAD } from '@tasty-desk/core'
import type { Order } from '@tasty-desk/core/types'
import { Store } from '../src/db'
import { IntentStore } from '../src/orders/intents'
import { DB_FILE, SIMULATOR_DIR } from '../src/paths'
import { cancelOrder, pairClient, startServer, waitFor } from './helpers'
import { oldDatabase } from './oldDatabase'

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

/** What the versions between the first with order intents and main at a0c39b2 (22 December 2026) added. */
const A0C39B2 = `
ALTER TABLE intents ADD COLUMN request_fingerprint TEXT;
ALTER TABLE intents ADD COLUMN acks TEXT;
ALTER TABLE intents ADD COLUMN working_seen_at INTEGER;
ALTER TABLE devices ADD COLUMN trade_key TEXT;
ALTER TABLE devices ADD COLUMN needs_trade_key INTEGER NOT NULL DEFAULT 0;
`

let dir: string
afterEach(() => rmSync(dirname(dir), { recursive: true, force: true }))

function old(...sql: string[]) {
  dir = join(mkdtempSync(join(tmpdir(), 'td-migrate-')), SIMULATOR_DIR)
  mkdirSync(dir)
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

  it('from before only a device that may trade lifted the block of an unknown order: what any other lifted counts again, once', () => {
    const at = 1700
    const ack = (id: string, by: string, ...acks: string[]) =>
      `INSERT INTO intents (id, env, account, operation, principal_kind, principal_id, view, brokerage_gen, review, dispatch, created_at, expires_at, updated_at, ack_by, ack_at, acks)
       VALUES ('${id}', 'mock', 'A1', 'place', 'device', 'dev_t', '{}', 1, 'reviewed', 'unknown', 1, 2, 3, '${by}', ${at}, ${acks.length ? `'${JSON.stringify(acks.map((by) => ({ by, at })))}'` : 'NULL'});`
    const device = (id: string, permissions: string, revoked = 'NULL') => `INSERT INTO devices (id, name, public_key, permissions, created_at, revoked_at) VALUES ('${id}', '${id}', 'pk-${id}', '${permissions}', 'x', ${revoked});`
    old(DEVICES, INTENTS, A0C39B2,
      device('dev_t', 'read,preview,trade'), device('dev_r', 'read,preview'), device('dev_gone', 'read,preview,trade', "'x'"), device('dev_p', 'read,preview,trade'), device('dev_k', 'read,preview,trade'),
      "UPDATE devices SET needs_trade_key = 1 WHERE id IN ('dev_p', 'dev_k'); UPDATE devices SET trade_key = 'k' WHERE id = 'dev_k';",
      ack('trader', 'dev_t', 'dev_t'), ack('first-version', 'dev_t'), ack('trader-then-reader', 'dev_r', 'dev_t', 'dev_r'),
      ack('reader', 'dev_r', 'dev_r'), ack('reader-first-version', 'dev_r'), ack('no-preview', 'dev_desk', 'dev_desk'), ack('revoked', 'dev_gone', 'dev_gone'), ack('nobody', 'dev_x', 'dev_x'),
      ack('phone-without-key', 'dev_p', 'dev_p'), ack('phone', 'dev_k', 'dev_k'))
    const lifted = (s: Store) => new IntentStore(s.db).list('mock').filter((r) => r.ackAt).map((r) => r.id).sort()
    const kept = ['first-version', 'phone', 'trader', 'trader-then-reader']
    open((s) => {
      expect(lifted(s)).toEqual(kept)
      expect(new IntentStore(s.db).get('reader')?.acks).toEqual([{ by: 'dev_r', at }])
      s.setPermissions('dev_t', ['read'])
    })
    open((s) => expect(lifted(s)).toEqual(kept))
  })

  // Servers from before the count hand out #1000 and #50 in every run, and leave no count behind.
  for (const [name, setup] of [
    ['from before the simulator kept its order numbers', () => old(DEVICES, INTENTS, A0C39B2)],
    ['made by this version, then run by such an older server', () => ((dir = join(mkdtempSync(join(tmpdir(), 'td-migrate-')), SIMULATOR_DIR)), open(() => {}))]
  ] as const) it(`${name}: none it can have used comes back, and an old cancel is refused`, async () => {
    setup()
    const h = await startServer({ dataDir: dirname(dir) })
    try {
      await waitFor(() => h.server.session.brokerage?.isReady, 10_000, 'the simulator')
      const accountNumber = '5WT00001'
      const { client } = await pairClient(h, ['read', 'preview', 'trade', 'modify'])
      const entry = (symbol: string) => ({ orderType: 'Limit' as const, timeInForce: 'Day' as const, price: 1, priceEffect: 'Debit' as const, legs: [{ instrumentType: 'Equity' as const, symbol, quantity: 1, action: 'Buy to Open' as const }] })
      const send = async (p: { id: string }) => (await client.submitIntent({ accountNumber, intentId: p.id })).broker!
      const one = await send(await client.call('orders.preview', { accountNumber, operation: 'place', order: entry('MSFT') }))
      const group = await send(await client.call('orders.preview', { accountNumber, operation: 'bracket', bracket: { entry: entry('AAPL'), takeProfit: 2, stopLoss: 0.5, exitTif: 'GTC' } }))
      expect(Number(one.orderId)).toBeGreaterThanOrEqual(1_000_000)
      expect(Number(group.complexOrderId)).toBeGreaterThanOrEqual(1_000_000)
      for (const target of [{ orderId: '1000' }, { complexOrderId: '50' }]) await expect(cancelOrder(client, { accountNumber, ...target, clientRequestId: crypto.randomUUID() })).rejects.toThrow(/not found/i)
      expect(h.server.session.sim!.mutations.filter((m) => m.method === 'DELETE')).toEqual([])
      client.close()
    } finally {
      await h.close()
    }
    // and it goes on from there after a restart
    open((s) => expect(Math.min(s.next('sim_order'), s.next('sim_complex'))).toBeGreaterThan(1_000_000))
  }, 20_000)

  it('from before the legs and the records of orders were kept, keeping its fills', () => {
    old(DEVICES, INTENTS, A0C39B2, `
CREATE TABLE order_fills (env TEXT NOT NULL, account TEXT NOT NULL, order_id TEXT NOT NULL, leg TEXT NOT NULL, filled REAL NOT NULL, PRIMARY KEY (env, account, order_id, leg)) WITHOUT ROWID;
INSERT INTO order_fills VALUES ('mock', 'A1', '7', 'Buy to Open AAPL', 2);`)
    const leg = { action: 'Buy to Open' as const, symbol: 'AAPL', instrumentType: 'Equity' as const }
    const order = { id: '7', accountNumber: 'A1', status: 'Contingent', complexOrderId: '88', complexOrderTag: 'OCO', orderType: 'Limit', legs: [{ ...leg, quantity: 5 }], cancellable: true, editable: true, localAt: 1, [UNREAD]: ['price'] } as unknown as Order
    open((s) => {
      const intents = new IntentStore(s.db)
      expect(intents.get('i-unknown')).toMatchObject({ dispatch: 'unknown' })
      expect(intents.fills('mock', 'A1', '7')).toEqual([{ leg: 'Buy to Open AAPL', filled: 2 }])
      expect(intents.legs('mock', 'A1', '7')).toEqual([{ ...leg, instrumentType: '' as never, quantity: 2 }])
      for (const quantity of [3, 5, 4]) intents.raiseLeg({ env: 'mock', account: 'A1', orderId: '7', leg: { ...leg, quantity } })
      expect(intents.savedOrder('mock', 'A1', '7')).toMatchObject({ order: { status: '', beforeUpgrade: true } })
      expect(intents.openOrders('mock', 'A1')).toEqual([])
      for (const o of [{ ...order, status: 'Live' as const }, order]) intents.saveOrder('mock', 'A1', { order: o, newest: 5, sized: true })
    })
    // and it stays, for that order only
    open((s) => {
      const intents = new IntentStore(s.db)
      expect(intents.legs('mock', 'A1', '7')).toEqual([{ ...leg, instrumentType: '' as never, quantity: 5 }])
      const { localAt: _, ...last } = order
      expect(intents.savedOrder('mock', 'A1', '7')).toEqual({ order: last, newest: 5, sized: true })
      expect(intents.openOrders('mock', 'A1')).toEqual(['7'])
      for (const [env, account, id] of [['production', 'A1', '7'], ['mock', 'B2', '7'], ['mock', 'A1', '8']] as const) expect([intents.legs(env, account, id), intents.savedOrder(env, account, id)]).toEqual([[], undefined])
      for (const [env, account] of [['production', 'A1'], ['mock', 'B2']] as const) expect(intents.openOrders(env, account)).toEqual([])
      // Open: each that had not ended, in a group or not.
      for (const [o, open] of [[{ ...order, status: 'Cancelled' as const }, []], [{ ...order, complexOrderId: undefined }, ['7']]] as const) {
        intents.saveOrder('mock', 'A1', { order: o })
        expect([intents.savedOrder('mock', 'A1', '7')?.order.status, intents.openOrders('mock', 'A1')]).toEqual([o.status, open] as never)
      }
      // One saved before that counted, and reported again the same.
      s.db.run('UPDATE order_records SET open = 0')
      intents.saveOrder('mock', 'A1', { order: { ...order, complexOrderId: undefined } })
      expect(intents.openOrders('mock', 'A1')).toEqual(['7'])
      intents.forgetSimulator()
      expect([intents.legs('mock', 'A1', '7'), intents.savedOrder('mock', 'A1', '7')]).toEqual([[], undefined])
    })
  })

  it('from before the records of orders were kept: an order ended if tastytrade said so there, any other is in doubt, and that is done once', () => {
    dir = join(mkdtempSync(join(tmpdir(), 'td-migrate-')), SIMULATOR_DIR)
    mkdirSync(dir)
    const at = Date.now() - 60_000
    oldDatabase(dir, at)
    const buy = { action: 'Buy to Open', symbol: 'AAPL', instrumentType: 'Equity', quantity: 1 }
    const nameless = { action: '', symbol: '', instrumentType: '', quantity: 1 }
    const doubt = (...missingLegs: object[]) => ({ uncertain: 'none since this server was upgraded says all of it', missingLegs })
    const records: Record<string, { status: string; updatedAt?: number; [field: string]: unknown }> = {
      '101': { status: 'Cancelled' },
      '102': { status: 'Cancel Requested', ...doubt(nameless) },
      '201': { status: 'Cancelled', complexOrderId: '88' },
      '202': { status: 'Cancelled', complexOrderId: '88' },
      '301': { status: 'Filled', externalIdentifier: 'td-filled' },
      '401': { status: 'Live', externalIdentifier: 'td-placed', ...doubt(buy) },
      '402': { status: 'Live', externalIdentifier: 'td-changed', replacesOrderId: '401', ...doubt(buy) },
      '501': { status: 'Live', externalIdentifier: 'td-bracket', complexOrderId: '77', complexOrderTag: 'OTOCO::trigger-order', ...doubt(buy) },
      '502': { status: 'Contingent', complexOrderId: '77', ...doubt(nameless) },
      '503': { status: 'Cancelled', updatedAt: at + 5, complexOrderId: '77' }
    }
    const ids = (s: Store) => (s.db.query('SELECT order_id AS id FROM order_records').all() as { id: string }[]).map((x) => x.id)
    open((s) => {
      const intents = new IntentStore(s.db)
      expect(ids(s)).toEqual(Object.keys(records))
      for (const [id, has] of Object.entries(records)) {
        const order = { id, accountNumber: 'A1', updatedAt: at, orderType: '', timeInForce: '', underlying: '', legs: [], beforeUpgrade: true, ...has }
        expect(intents.savedOrder('mock', 'A1', id)).toEqual({ order, newest: order.updatedAt } as never)
      }
      expect(intents.openOrders('mock', 'A1')).toEqual(['102', '401', '402', '501', '502'])
      expect(intents.fills('mock', 'A1', '301')).toEqual([{ leg: 'Buy to Open AAPL', filled: 2 }])
      // What is heard from here on is what counts.
      intents.saveOrder('mock', 'A1', { order: { ...intents.savedOrder('mock', 'A1', '402')!.order, status: 'Cancelled' } })
      s.db.exec("DELETE FROM order_records WHERE order_id = '101'")
    })
    open((s) => {
      expect(new IntentStore(s.db).savedOrder('mock', 'A1', '402')?.order.status).toBe('Cancelled')
      expect(ids(s)).not.toContain('101')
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
