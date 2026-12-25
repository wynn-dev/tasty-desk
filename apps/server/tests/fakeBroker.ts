import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ApiError, compareVersions, mapOrder, UNREAD, type ExecutableQuote, type OrderBook, type ScanResult, type TransmitOp, type TransmitResult } from '@tasty-desk/core'
import type { Account, DryRunResult, Instrument, Order, OrderIntent, Position, ServerAlarm } from '@tasty-desk/core/types'
import { Store, type AuditRow } from '../src/db'
import { OrderEngine, type BrokerPort, type EnginePrincipal } from '../src/orders/engine'
import { IntentStore, type IntentRow } from '../src/orders/intents'
import { openCloseCorrection } from '../src/sim/transport'

// A scriptable broker for order-engine tests: no network, no simulator.
// Every transmit is recorded; the test decides what the "broker" does.

export type TransmitScript = (op: TransmitOp, broker: FakeBroker) => Promise<TransmitResult> | TransmitResult

let nextId = 5000

export function rawOrder(over: Record<string, unknown> = {}) {
  return {
    id: nextId++,
    'account-number': 'A1',
    status: 'Live',
    'order-type': 'Limit',
    'time-in-force': 'Day',
    price: '1.0',
    'price-effect': 'Debit',
    'underlying-symbol': 'AAPL',
    'updated-at': Date.now(),
    'received-at': new Date().toISOString(),
    cancellable: true,
    editable: true,
    legs: [{ 'instrument-type': 'Equity', symbol: 'AAPL', quantity: '1', 'remaining-quantity': '1', action: 'Buy to Open', fills: [] }],
    ...over
  }
}

class FakeStore {
  positions = new Map<string, number>()
  orders = new Map<string, Order>()
  workingOrders(): Order[] {
    return [...this.orders.values()].filter((o) => !['Filled', 'Cancelled', 'Rejected', 'Expired'].includes(o.status ?? ''))
  }
  openOrders() {
    return this.workingOrders()
  }
  positionClaims(symbol: string) {
    return [this.positions.get(symbol) ?? 0]
  }
  unreadIn(symbol: string) {
    return [...this.orders.values()].filter((o) => o[UNREAD] && o.legs.some((l) => l.symbol === symbol))
  }
  /** what the server keeps of its orders, read and written as core's store does */
  book?: OrderBook
  observeOrder(o: Order) {
    if (compareVersions(this.recordOf(o.id), o) === 'take') this.orders.set(o.id, o)
    this.book?.save!({ order: this.recordOf(o.id)! })
  }
  /** `onOrders` is always told of an order the store knows already; a test that calls it itself need not do that first. */
  record(o: Order): Order {
    this.book?.raise(o)
    this.observeOrder(o)
    return this.recordOf(o.id)!
  }
  recordOf(id: string): Order | undefined {
    return this.orders.get(id) ?? this.book?.load!(id)?.order
  }
  records() {
    return [...this.orders.values(), ...(this.book?.open!() ?? []).filter((id) => !this.orders.has(id)).map((id) => this.recordOf(id)!)]
  }
  shown(o: Order) {
    return this.recordOf(o.id) ?? o
  }
  inList(o: Order) {
    return this.shown(o)
  }
  lineage(id: string): Map<string, Order | undefined> {
    const o = this.recordOf(id)
    return new Map([[id, o], ...(o?.replacesOrderId ? this.lineage(o.replacesOrderId) : [])])
  }
  groupIdOf(id: string) {
    return [...this.lineage(id).values()].find((o) => o?.complexOrderId)?.complexOrderId
  }
  uncertainIn(): Order[] {
    return []
  }
  findOrderByExternalId(ext: string) {
    return [...this.orders.values()].filter((o) => o.externalIdentifier === ext)
  }
  order(id: string) {
    return this.orders.get(id)
  }
}

export class FakeBroker implements BrokerPort {
  env = 'mock' as const
  isReady = true
  accounts: Account[] = [
    { accountNumber: 'A1', authorityLevel: 'owner', canTrade: true },
    { accountNumber: 'B2', authorityLevel: 'owner', canTrade: true },
    { accountNumber: 'R3', authorityLevel: 'read-only', canTrade: false }
  ]
  stores = new Map(this.accounts.map((a) => [a.accountNumber, new FakeStore()]))
  /** what the broker really holds (raw JSON), per account */
  held = new Map<string, any[]>(this.accounts.map((a) => [a.accountNumber, []]))
  transmits: TransmitOp[] = []
  dryRuns: { acct: string; kind: string; body: Record<string, unknown> }[] = []
  script: TransmitScript | null = null
  scanScript: ((acct: string) => { live: ScanResult; history: ScanResult }) | null = null
  dryRunResult: DryRunResult = { ok: true, errors: [], warnings: [], buyingPowerChange: -100 }
  /** accounts whose state is not synchronized (failed load, stream down) */
  unsynced = new Set<string>()
  /** token preparation before a mutation (tests may slow it down) */
  prepare: () => Promise<void> = async () => {}

  async prepareMutation() {
    await this.prepare()
  }
  accountUnavailable(acct: string): string | undefined {
    return this.unsynced.has(acct) ? `Account ${acct} is not synchronized with tastytrade` : undefined
  }

  account(acct: string) {
    return this.accounts.find((a) => a.accountNumber === acct)
  }
  async resolve(input: string): Promise<Instrument> {
    const s = input.trim().toUpperCase()
    if (s === '/ES') return { symbol: '/ESZ6', instrumentType: 'Future', streamerSymbol: '/ESZ26:XCME', multiplier: 50 }
    if (s.startsWith('./')) return { symbol: input, instrumentType: 'Future Option', streamerSymbol: s, multiplier: 50 }
    if (s.startsWith('/')) return { symbol: s, instrumentType: 'Future', streamerSymbol: s, multiplier: 50 }
    if (s.length > 10) return { symbol: input, instrumentType: 'Equity Option', streamerSymbol: `.${s}`, multiplier: 100 }
    return { symbol: s, instrumentType: 'Equity', streamerSymbol: s, multiplier: 1 }
  }
  store(acct: string) {
    const s = this.stores.get(acct)
    if (!s) throw new Error(`no account ${acct}`)
    return s
  }
  async dryRun(acct: string, kind: 'place' | 'bracket' | 'replace', body: Record<string, unknown>): Promise<DryRunResult> {
    this.dryRuns.push({ acct, kind, body })
    const { errors, warnings } = this.corrected(acct, body)
    if (errors.length) throw new ApiError('One or more preflight checks failed', 422, 'preflight_check_failure', errors)
    return { ...this.dryRunResult, warnings: [...this.dryRunResult.warnings, ...warnings] }
  }
  /** What becomes of the "to Close" legs of an order that is placed, by what the account holds. A bracket and a change have no legs of their own. */
  private corrected(acct: string, body: Record<string, unknown>) {
    return openCloseCorrection(body, (symbol) => this.store(acct).positions.get(symbol) ?? 0)
  }

  /** Default broker behavior: accept and hold the order (with our external id). */
  accept(op: TransmitOp): TransmitResult {
    if (op.kind === 'place' || op.kind === 'replace') {
      const { errors, legs } = this.corrected(op.account, op.body as Record<string, unknown>)
      if (errors.length) return { kind: 'rejected', status: 422, errors, message: errors.map((e) => e.message).join('; ') }
      const body = op.body as any
      const raw = rawOrder({ 'account-number': op.account, 'external-identifier': body['external-identifier'], status: 'Received', 'order-type': body['order-type'], price: body.price })
      if (body.legs) raw.legs = legs.map((l: any) => ({ ...l, quantity: String(l.quantity), 'remaining-quantity': String(l.quantity), fills: [] }))
      this.held.get(op.account)!.push(raw)
      if (op.kind === 'replace') {
        const orig = this.held.get(op.account)!.find((o) => String(o.id) === op.orderId)
        if (orig) Object.assign(orig, { status: 'Cancelled', 'updated-at': Date.now() + 1 })
      }
      return { kind: 'acknowledged', orderId: String(raw.id), orders: [mapOrder(raw)] }
    }
    if (op.kind === 'bracket') {
      const trig = rawOrder({ 'account-number': op.account, 'external-identifier': (op.body as any)['trigger-order']['external-identifier'], 'complex-order-id': 77, 'complex-order-tag': 'OTOCO::trigger-order' })
      this.held.get(op.account)!.push(trig)
      return { kind: 'acknowledged', orderId: String(trig.id), complexOrderId: '77', orders: [mapOrder(trig)] }
    }
    const target = this.held.get(op.account)!.find((o) => String(o.id) === (op.kind === 'cancel' ? op.orderId : ''))
    // never earlier than the order's own last change, which a test may have put a few ms ahead
    if (target) Object.assign(target, { status: 'Cancel Requested', 'updated-at': Math.max(Date.now(), Number(target['updated-at'] ?? 0) + 1) })
    return { kind: 'acknowledged', orderId: op.kind === 'cancel' ? op.orderId : undefined, orders: target ? [mapOrder(target)] : [] }
  }

  async transmit(op: TransmitOp): Promise<TransmitResult> {
    this.transmits.push(op)
    if (this.script) return this.script(op, this)
    return this.accept(op)
  }

  async getOrder(acct: string, id: string): Promise<Order> {
    const raw = this.held.get(acct)?.find((o) => String(o.id) === id)
    if (!raw) throw new ApiError('Order not found', 404)
    return mapOrder(raw)
  }
  /** GET positions: the same as the store's, unless a test says otherwise */
  async positions(acct: string): Promise<Position[]> {
    return [...this.store(acct).positions].map(([symbol, quantity]) => ({ accountNumber: acct, symbol, quantity }) as Position)
  }
  async getComplexOrder(acct: string, id: string) {
    const orders = (this.held.get(acct) ?? []).filter((o) => String(o['complex-order-id']) === id).map(mapOrder)
    if (!orders.length) throw new Error('not found')
    return { id, orders }
  }
  /** the live orders tastytrade lists before a send: none that the store has not heard of, unless a test says otherwise */
  async readLiveOrders(_acct: string): Promise<{ orders: Order[] }> {
    return { orders: [] }
  }
  async scanOrders(acct: string): Promise<{ live: ScanResult; history: ScanResult }> {
    if (this.scanScript) return this.scanScript(acct)
    const orders = (this.held.get(acct) ?? []).map(mapOrder)
    return { live: { orders, complete: true }, history: { orders, complete: true } }
  }
  /** Put an order the broker holds (a working order for replace/cancel tests). */
  hold(acct: string, over: Record<string, unknown> = {}) {
    const raw = rawOrder({ 'account-number': acct, ...over })
    this.held.get(acct)!.push(raw)
    this.store(acct).observeOrder(mapOrder(raw))
    return raw
  }
}

/** Like core `Brokerage`: every order in an answer is in the account's state and handed over (`onOrders`) before the caller gets the answer. */
function watched(broker: FakeBroker, seen: (acct: string, orders: Order[]) => void): BrokerPort {
  const answers = new Set<PropertyKey>(['getOrder', 'getComplexOrder', 'scanOrders', 'readLiveOrders', 'transmit'])
  return new Proxy(broker, {
    get(b, key) {
      const v = Reflect.get(b, key)
      if (typeof v !== 'function') return v
      if (!answers.has(key)) return v.bind(b)
      return async (what: string | TransmitOp, ...rest: unknown[]) => {
        const r = await v.call(b, what, ...rest)
        const acct = typeof what === 'string' ? what : what.account
        const orders: Order[] = 'live' in r ? [...r.live.orders, ...r.history.orders] : 'legs' in r ? [r] : (r.orders ?? [])
        for (const o of orders) if (o.accountNumber === acct) b.store(acct).observeOrder(o)
        seen(acct, orders)
        // A read gives the account's record of an order.
        if (key === 'getOrder') return b.store(acct).shown(r)
        if (key === 'getComplexOrder') return { ...r, orders: orders.map((o) => b.store(acct).shown(o)) }
        return r
      }
    }
  })
}

export interface Fixture {
  store: Store
  broker: FakeBroker
  engine: OrderEngine
  published: OrderIntent[]
  alarms: Omit<ServerAlarm, 'time'>[]
  audits: AuditRow[]
  readOnly: { on: boolean }
  quotes: Map<string, ExecutableQuote>
  gen: { value: number }
  /** Nothing is known of an order any more, nor saved. */
  forget(id: unknown): void
  /** a new engine on the same database (a server restart), or on it opened again; that one keeps disk space for cancels */
  restart(reopened?: Store): OrderEngine
  close(): void
}

export function device(id = 'dev_a', opts: { can?: () => boolean; take?: () => boolean } = {}): EnginePrincipal {
  return {
    ref: { kind: 'device', id, name: id },
    take: () => (opts.take ? opts.take() : true),
    owns: (r: IntentRow) => r.principal.kind === 'device' && r.principal.id === id,
    authorize: () => {
      if (opts.can && !opts.can()) throw new Error('This device lost the trade permission; nothing was sent')
    }
  }
}

export function fixture(reconcile = { fastMs: 30, slowMs: 200, fastForMs: 5000 }): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'td-engine-'))
  const store = new Store(dir)
  const broker = new FakeBroker()
  const published: OrderIntent[] = []
  const alarms: Omit<ServerAlarm, 'time'>[] = []
  const audits: AuditRow[] = []
  const readOnly = { on: false }
  const quotes = new Map<string, ExecutableQuote>()
  const gen = { value: 1 }
  const engines: OrderEngine[] = []
  const make = (reopened?: Store) => {
    const port = watched(broker, (acct, orders) => e.onOrders(acct, orders))
    const e: OrderEngine = new OrderEngine({
      intents: new IntentStore((reopened ?? store).db, reopened?.reserve),
      env: 'mock',
      broker: () => ({ port, gen: gen.value }),
      quotes: { executable: (s, side) => quotes.get(`${s}:${side}`) ?? { reason: 'missing' }, snapshotQuotes: async () => new Map() },
      guardTrading: () => {
        if (readOnly.on) throw new Error('Read-only mode is on.')
      },
      publish: (v) => published.push(v),
      mayTrade: () => true,
      alarm: (a) => alarms.push(a),
      audit: (r) => audits.push(r),
      reconcile
    })
    engines.push(e)
    for (const [acct, s] of broker.stores) s.book = e.orderBook(acct)
    e.start()
    return e
  }
  const engine = make()
  return {
    store,
    broker,
    engine,
    published,
    alarms,
    audits,
    readOnly,
    quotes,
    gen,
    forget(id) {
      for (const s of broker.stores.values()) s.orders.delete(String(id))
      forgetSaved(store, id)
    },
    restart: make,
    close() {
      for (const e of engines) e.stop()
      store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  }
}

/** Nothing is saved of what an order was, as if no server ever heard of it. */
export const forgetSaved = (store: Store, id: unknown) => {
  for (const table of ['order_records', 'order_legs', 'order_fills']) store.db.query(`DELETE FROM ${table} WHERE order_id = ?`).run(String(id))
}

export const limitBuy = (symbol = 'AAPL', qty = 1, price = 1) => ({
  orderType: 'Limit' as const,
  timeInForce: 'Day' as const,
  price,
  priceEffect: 'Debit' as const,
  legs: [{ instrumentType: 'Equity' as const, symbol, quantity: qty, action: 'Buy to Open' as const }]
})

export const until = async <T>(fn: () => T | undefined | null | false, ms = 4000, what = 'condition'): Promise<T> => {
  const t0 = Date.now()
  for (;;) {
    const v = fn()
    if (v) return v
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`)
    await new Promise((r) => setTimeout(r, 10))
  }
}
