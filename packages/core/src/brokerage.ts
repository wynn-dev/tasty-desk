import type {
  Account,
  AccountSnapshot,
  ConnectionStatus,
  DryRunResult,
  Env,
  Instrument,
  OptionChain,
  Order,
  Watchlist
} from './types'
import { AccountStore, type OrderSource } from './account'
import { ApiError, type Transport } from './api/http'
import { TastyApi, mapOrder, type ScanResult } from './api/tasty'
import { easternDate } from './orders'
import { AccountStreamer, type AccountStreamerOptions } from './stream/accountStreamer'
import { SymbolResolver } from './symbolResolver'

export interface BrokerageOptions {
  env: Env
  transport: Transport
  /** account streamer websocket URL */
  streamerUrl: string
  onStatus(p: Partial<ConnectionStatus>): void
  /** one account's state changed */
  onAccount(s: AccountSnapshot): void
  /** every accepted order version, per account (the reconciler listens) */
  onOrder?(account: string, o: Order, source: OrderSource): void
  /** an account finished a REST resync after a (re)subscription */
  onResynced?(account: string): void
  streamer?: AccountStreamerOptions
}

/** A state-changing broker call. Bodies are the exact JSON sent; nothing is rebuilt here. */
export type TransmitOp =
  | { kind: 'place'; account: string; body: Record<string, unknown> }
  | { kind: 'bracket'; account: string; body: Record<string, unknown> }
  | { kind: 'replace'; account: string; orderId: string; body: Record<string, unknown> }
  | { kind: 'cancel'; account: string; orderId: string }
  | { kind: 'cancelComplex'; account: string; complexOrderId: string }

export type TransmitResult =
  /** the broker answered 2xx with a well-formed body */
  | { kind: 'acknowledged'; orderId?: string; complexOrderId?: string; orders: Order[]; warnings?: { code: string; message: string }[] }
  /** the broker definitely refused (4xx): nothing happened */
  | { kind: 'rejected'; status: number; errors: { code: string; message: string }[]; message: string }
  /** we cannot know: network error, timeout, 5xx, redirect, or a 2xx we cannot read */
  | { kind: 'unknown'; reason: string }

const n = (v: unknown) => {
  const x = Number(v)
  return Number.isFinite(x) ? x : undefined
}
const signed = (v: unknown, effect: unknown) => {
  const x = n(v)
  return x === undefined ? undefined : effect === 'Debit' ? -x : x
}
const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v)

/**
 * Parse a dry-run response. A 2xx without a buying-power effect and an order
 * is malformed and throws: a dry-run we cannot read never counts as passing.
 */
export function mapDryRun(raw: any): DryRunResult {
  const d = raw?.data
  if (!isObj(d) || !isObj(d['buying-power-effect']) || !(isObj(d.order) || isObj(d['complex-order'])))
    throw new ApiError('Malformed dry-run response from tastytrade', 200, 'malformed_response')
  const bpe = d['buying-power-effect']
  const fee = isObj(d['fee-calculation']) ? d['fee-calculation'] : {}
  const list = (v: unknown) => (Array.isArray(v) ? v : []).map((e: any) => ({ code: String(e?.code ?? ''), message: String(e?.message ?? e?.code ?? '') }))
  const errors = list(d.errors)
  return {
    ok: errors.length === 0,
    errors,
    warnings: list(d.warnings),
    buyingPowerChange: signed(bpe['change-in-buying-power'], bpe['change-in-buying-power-effect']),
    newBuyingPower: signed(bpe['new-buying-power'], bpe['new-buying-power-effect']),
    marginChange: signed(bpe['change-in-margin-requirement'], bpe['change-in-margin-requirement-effect']),
    fees: n(fee['total-fees']),
    raw: d
  }
}

export function dryRunError(e: unknown): DryRunResult {
  if (e instanceof ApiError)
    return { ok: false, errors: e.errors.length ? e.errors : [{ code: e.code ?? String(e.status), message: e.message }], warnings: [] }
  return { ok: false, errors: [{ code: 'client', message: (e as Error).message }], warnings: [] }
}

/**
 * Validate a 2xx answer to a state-changing call. A placement acknowledged
 * without an order id is NOT a success: we cannot tell which order it was,
 * so the outcome is unknown and goes to reconciliation.
 */
export function classifyAck(op: TransmitOp, res: any): TransmitResult {
  const d = res?.data
  try {
    switch (op.kind) {
      case 'place': {
        const o = d?.order
        if (!isObj(o) || o.id === undefined || o.id === null || o.id === '') return { kind: 'unknown', reason: 'tastytrade acknowledged the order without an order id' }
        return { kind: 'acknowledged', orderId: String(o.id), orders: [mapOrder(o)], warnings: Array.isArray(d.warnings) ? d.warnings : undefined }
      }
      case 'bracket': {
        const co = d?.['complex-order']
        const trig = co?.['trigger-order']
        if (!isObj(co) || co.id === undefined || co.id === null || !isObj(trig) || trig.id === undefined || trig.id === null)
          return { kind: 'unknown', reason: 'tastytrade acknowledged the bracket without its ids' }
        const orders = [trig, ...(Array.isArray(co.orders) ? co.orders : [])].filter(isObj).map(mapOrder)
        return { kind: 'acknowledged', complexOrderId: String(co.id), orderId: String(trig.id), orders }
      }
      case 'replace': {
        // PUT returns the replacement order itself in `data`.
        if (!isObj(d) || d.id === undefined || d.id === null || d.id === '') return { kind: 'unknown', reason: 'tastytrade acknowledged the change without the new order id' }
        return { kind: 'acknowledged', orderId: String(d.id), orders: [mapOrder(d)] }
      }
      case 'cancel': {
        // Cancels are asynchronous: usually `Cancel Requested` comes back.
        if (isObj(d) && d.id !== undefined && d.id !== null) return { kind: 'acknowledged', orderId: String(d.id), orders: [mapOrder(d)] }
        return { kind: 'acknowledged', orderId: op.orderId, orders: [] }
      }
      case 'cancelComplex':
        return { kind: 'acknowledged', complexOrderId: op.complexOrderId, orders: isObj(d) && Array.isArray(d.orders) ? d.orders.filter(isObj).map(mapOrder) : [] }
    }
  } catch (e) {
    return { kind: 'unknown', reason: `Unreadable acknowledgement: ${(e as Error).message}` }
  }
}

/**
 * Everything bound to one tastytrade login: REST, symbol resolver, one
 * AccountStore per account, and ONE account streamer subscribed to every
 * account (messages are routed by account number). There is no "selected
 * account" here: every order call names its account.
 */
export class Brokerage {
  readonly env: Env
  readonly api: TastyApi
  readonly resolver: SymbolResolver
  accounts: Account[] = []
  private stores = new Map<string, AccountStore>()
  private acctStream: AccountStreamer | null = null
  private disposed = false
  private ready = false

  constructor(private opts: BrokerageOptions) {
    this.env = opts.env
    this.api = new TastyApi(opts.transport)
    this.resolver = new SymbolResolver(this.api)
  }

  get transport() {
    return this.opts.transport
  }

  get isReady() {
    return this.ready && !this.disposed
  }

  get isDisposed() {
    return this.disposed
  }

  /** Authenticate, load accounts and their state, then start the account streamer. */
  async start() {
    this.opts.onStatus({ api: 'connecting' })
    try {
      await this.opts.transport.accessToken()
      this.accounts = await this.api.accounts()
      if (this.disposed) return
      for (const a of this.accounts) {
        const store = new AccountStore(a.accountNumber, this.api, this.resolver, () => this.accounts, (s) => !this.disposed && this.opts.onAccount(s))
        store.onOrder = (o, source) => !this.disposed && this.opts.onOrder?.(a.accountNumber, o, source)
        store.onConflict = (id) => void this.refetchOrder(a.accountNumber, id)
        this.stores.set(a.accountNumber, store)
      }
      const results = await Promise.allSettled([...this.stores.values()].map((s) => s.resync()))
      if (this.disposed) return
      const failed = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[]
      if (failed.length && failed.length === results.length) throw failed[0].reason
      this.ready = true
      this.opts.onStatus({ api: 'connected', apiError: failed.length ? `Some accounts failed to load: ${(failed[0].reason as Error).message}` : undefined })
    } catch (e) {
      this.opts.onStatus({ api: 'error', apiError: (e as Error).message })
      throw e
    }
    const t = this.opts.transport
    this.acctStream = new AccountStreamer(
      this.opts.streamerUrl,
      () => t.accessToken(),
      (m) => {
        const acct = m.data?.['account-number']
        if (typeof acct === 'string') this.stores.get(acct)?.apply(m)
      },
      (s, err) => !this.disposed && this.opts.onStatus({ account: s, accountError: err }),
      (accts) => {
        // Resync after every acknowledged (re)subscription: anything could
        // have happened while the stream was down.
        for (const acct of accts)
          void this.stores
            .get(acct)
            ?.resync()
            .then(
              () => !this.disposed && this.opts.onResynced?.(acct),
              () => {}
            )
      },
      this.opts.streamer
    )
    this.acctStream.start(this.accounts.map((a) => a.accountNumber))
  }

  stop() {
    this.disposed = true
    this.ready = false
    this.acctStream?.stop()
    for (const s of this.stores.values()) s.dispose()
    this.opts.transport.close()
  }

  quoteToken() {
    return this.api.quoteToken()
  }

  private need<T>(v: T): T {
    if (!this.isReady) throw new Error('Not connected to tastytrade yet')
    return v
  }

  // ------------------------------------------------------------ accounts

  account(acct: string): Account | undefined {
    return this.accounts.find((a) => a.accountNumber === acct)
  }

  /** The store for an account of this login. Throws for anything else. */
  store(acct: string): AccountStore {
    const s = this.stores.get(acct)
    if (!s) throw new Error(`Account ${acct} is not on this tastytrade login`)
    return s
  }

  snapshot(acct: string): AccountSnapshot {
    return this.store(acct).snapshot()
  }

  snapshots(): AccountSnapshot[] {
    return [...this.stores.values()].map((s) => s.snapshot())
  }

  private async refetchOrder(acct: string, id: string) {
    try {
      this.stores.get(acct)?.observeOrder(await this.api.order(acct, id))
    } catch {
      /* the next resync settles it */
    }
  }

  // ------------------------------------------------------------ lookups

  resolve(input: string): Promise<Instrument> {
    return this.need(this.resolver).resolve(input)
  }

  search(q: string) {
    return this.need(this.api).search(q)
  }

  async chain(u: Instrument): Promise<OptionChain> {
    const api = this.need(this.api)
    if (u.instrumentType === 'Future' || u.symbol.startsWith('/')) {
      const product = u.underlying ?? u.symbol.replace(/[FGHJKMNQUVXZ]\d{1,2}$/, '')
      return api.futuresChain(product)
    }
    return api.equityChain(u.symbol)
  }

  async remoteWatchlists(): Promise<Watchlist[]> {
    const lists = await this.need(this.api).watchlists()
    const resolver = this.need(this.resolver)
    for (const wl of lists) {
      const out = []
      for (const item of wl.items) {
        try {
          const inst = await resolver.resolve(item.symbol)
          out.push({ symbol: inst.symbol, instrumentType: inst.instrumentType, streamerSymbol: inst.streamerSymbol })
        } catch {
          /* skip symbols that no longer resolve */
        }
      }
      wl.items = out
    }
    return lists
  }

  /** Every order in an account since midnight ET, all pages (fetched, not cached). */
  async todayOrders(acct: string): Promise<Order[]> {
    this.store(acct)
    const r = await this.need(this.api).ordersSince(acct, easternDate())
    if (!r.complete) throw new Error(`Could not load every order for today: ${r.error ?? 'incomplete'}`)
    return r.orders
  }

  // ------------------------------------------------------------ orders

  /** Dry-run exactly this body. Throws ApiError on transport errors or a malformed response. */
  async dryRun(acct: string, kind: 'place' | 'bracket' | 'replace', body: Record<string, unknown>, orderId?: string): Promise<DryRunResult> {
    this.store(acct)
    const api = this.need(this.api)
    const raw =
      kind === 'bracket' ? await api.dryRunComplex(acct, body) : kind === 'replace' ? await api.dryRunReplace(acct, orderId!, body) : await api.dryRun(acct, body)
    return mapDryRun(raw)
  }

  /**
   * Send one state-changing request exactly once and classify the answer.
   * Never retries and never rebuilds the body. Orders in the answer are
   * merged into the account store (older than the stream's copy: ignored).
   */
  async transmit(op: TransmitOp): Promise<TransmitResult> {
    const store = this.store(op.account)
    const api = this.need(this.api)
    let res: any
    try {
      switch (op.kind) {
        case 'place':
          res = await api.submit(op.account, op.body)
          break
        case 'bracket':
          res = await api.submitComplex(op.account, op.body)
          break
        case 'replace':
          res = await api.replace(op.account, op.orderId, op.body)
          break
        case 'cancel':
          res = await api.cancel(op.account, op.orderId)
          break
        case 'cancelComplex':
          res = await api.cancelComplex(op.account, op.complexOrderId)
          break
      }
    } catch (e) {
      if (e instanceof ApiError && !e.uncertain && e.status >= 400 && e.status < 500)
        return {
          kind: 'rejected',
          status: e.status,
          errors: e.errors.length ? e.errors : [{ code: e.code ?? String(e.status), message: e.message }],
          message: e.errors.length ? e.errors.map((x) => x.message).join('; ') : e.message
        }
      return { kind: 'unknown', reason: (e as Error).message || 'unknown transport error' }
    }
    const out = classifyAck(op, res)
    if (out.kind === 'acknowledged') for (const o of out.orders) store.observeOrder(o)
    return out
  }

  getOrder(acct: string, id: string): Promise<Order> {
    this.store(acct)
    return this.need(this.api).order(acct, id)
  }

  getComplexOrder(acct: string, id: string) {
    this.store(acct)
    return this.need(this.api).complexOrder(acct, id)
  }

  /** Live orders and history since `startDate`, each list independently, all pages. */
  async scanOrders(acct: string, startDate: string): Promise<{ live: ScanResult; history: ScanResult }> {
    this.store(acct)
    const api = this.need(this.api)
    const [live, history] = await Promise.all([
      api.orderPages(`/accounts/${encodeURIComponent(acct)}/orders/live`, {}),
      api.ordersSince(acct, startDate)
    ])
    return { live, history }
  }
}
