import type {
  Account,
  AccountSnapshot,
  ConnectionStatus,
  DryRunResult,
  Env,
  Instrument,
  OptionChain,
  Order,
  OrderRequest,
  Position,
  Watchlist
} from './types'
import { AccountStore, type OrderBook, type OrderSource } from './account'
import { ApiError, type Transport } from './api/http'
import { TastyApi, mapOrder, mapPositions, type ScanResult } from './api/tasty'
import { easternDate } from './orders'
import { AccountStreamer, type AccountStreamerOptions } from './stream/accountStreamer'
import { SymbolResolver } from './symbolResolver'
import { spell } from './symbols'

export interface BrokerageOptions {
  env: Env
  transport: Transport
  /** account streamer websocket URL */
  streamerUrl: string
  onStatus(p: Partial<ConnectionStatus>): void
  /** one account's state changed */
  onAccount(s: AccountSnapshot): void
  /** every order of an account in any answer or stream message, as it was reported and once the account's state has it */
  onOrders?(account: string, orders: Order[]): void
  /** the orders in an answer that came after stop(): give them to the session that runs now (`hearLate`), or this one if none does */
  onLate?(account: string, orders: Order[]): void
  /** every accepted order version, per account (the reconciler listens) */
  onOrder?(account: string, o: Order, source: OrderSource): void
  /** what is known of an account's orders in any session */
  orderBook?(account: string): OrderBook
  /** an account finished a REST resync after a (re)subscription */
  onResynced?(account: string): void
  streamer?: AccountStreamerOptions
  /** first retry delay after a failed post-subscription resync or conflict read (doubles; default 2 s) */
  resyncRetryMs?: number
}

// Multiples of the first retry delay (2 seconds). After the quick tries, wait a minute.
const RESYNC_WAITS = [1, 2, 4, 8]
const RESYNC_MAX_WAIT = 30
/** The least time from the end of one account load that a cancel asked for to the start of the next. */
const CANCEL_LOAD_WAIT = 5000
/** The wait between two reads of an order that is not clear doubles up to this many times the first one (2 s to 1 min). */
const CONFLICT_MAX_WAIT = 30
/** Orders in doubt that are asked for at the same time. */
const MAX_READS = 4
const LIST_INTERVAL = 60_000
const LIST_FAILURES = 3

/**
 * The orders of account `acct` in a broker payload: a list, one order, or, for
 * `groups`, a complex order with its members. Whatever is not one is skipped.
 */
function ordersIn(d: any, acct: string, groups = false): Order[] {
  // An order nested in a complex order belongs to it, also when it does not say so itself.
  const group = (x: any) =>
    isObj(x) ? [x['trigger-order'], ...(Array.isArray(x.orders) ? x.orders : [])].map((o) => (isObj(o) && hasId(x) ? { ...o, 'complex-order-id': o['complex-order-id'] ?? x.id } : o)) : []
  const found = !isObj(d) ? [] : groups ? [...group(d), ...group(d['complex-order'])] : [d, d.order, ...(Array.isArray(d.items) ? d.items : [])]
  return found.flatMap((o) => {
    if (!isObj(o) || !hasId(o) || o['account-number'] !== acct) return []
    try {
      return [mapOrder(o)]
    } catch {
      return []
    }
  })
}

/**
 * The transport, handing over the orders or positions in every answer before
 * the caller gets it. `asking` is called as a request goes out, with whether it
 * only reads; what it returns gets the answer. Dry-runs create no order. The
 * read of closed positions is for display only: no decision hears of it.
 */
function watched(t: Transport, asking: (acct: string, what: string, reads: boolean) => (d: unknown) => void): Transport {
  return {
    request: async (method, path, opts) => {
      const [, acct, what] = /^\/accounts\/([^/]+)\/((?:complex-)?orders|positions)(?!.*\/dry-run$)/.exec(path) ?? []
      const seen = acct && !opts?.query?.['include-closed-positions'] && asking(decodeURIComponent(acct), what, method === 'GET')
      const r: any = await t.request(method, path, opts)
      if (seen) seen(r?.data)
      return r
    },
    accessToken: () => t.accessToken(),
    prepareMutation: t.prepareMutation && (() => t.prepareMutation!()),
    get retryAt() {
      return t.retryAt
    },
    close: () => t.close()
  }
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
  /** definitely never left this process (e.g. no fresh token at send time) */
  | { kind: 'not_sent'; reason: string }

const n = (v: unknown) => {
  const x = Number(v)
  return Number.isFinite(x) ? x : undefined
}
const EFFECTS: ReadonlySet<unknown> = new Set(['Debit', 'Credit', 'None'])
/** Without a known effect the sign, and so the amount, is unknown. */
const signed = (v: unknown, effect: unknown) => {
  const x = n(v)
  return x === undefined || !EFFECTS.has(effect) ? undefined : effect === 'Debit' ? -x : x
}
const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v)

const hasId = (o: Record<string, any>) => o.id !== undefined && o.id !== null && o.id !== ''
const finite = (v: unknown) => (typeof v === 'number' || (typeof v === 'string' && v.trim() !== '')) && Number.isFinite(Number(v))
/** The same amount, however it is written ('1', '1.0', 1). */
const same = (a: unknown, b: unknown) => finite(a) && finite(b) && Number(a) === Number(b)
/** Looks like an order: an order type and at least one leg. */
const isOrderShape = (o: unknown): o is Record<string, any> => isObj(o) && typeof o['order-type'] === 'string' && Array.isArray(o.legs) && o.legs.length > 0

export interface DryRunExpect {
  account: string
  kind: 'place' | 'bracket' | 'replace'
  /** the frozen request the dry-run is for */
  body: Record<string, unknown>
  /** replace: the legs of the original order (the request carries none) */
  legs?: OrderRequest['legs']
}

/** The echoed legs are exactly the legs sent, in any order, each standing for one. `intent`: what a bracket's legs do. */
function sameLegs(got: unknown, sent: unknown, intent?: 'Open' | 'Close'): boolean {
  // A plain futures Buy/Sell may come back with its open/close intent.
  const action = (g: unknown, s: unknown) => g === s || ((s === 'Buy' || s === 'Sell') && (intent ? [intent] : ['Open', 'Close']).some((i) => g === `${s} to ${i}`))
  if (!Array.isArray(got) || !Array.isArray(sent) || got.length !== sent.length) return false
  const left = [...got]
  return sent.every((s) => {
    const i = left.findIndex((g) => isObj(g) && spell(g.symbol) === spell(s.symbol) && g['instrument-type'] === s['instrument-type'] && same(g.quantity, s.quantity) && action(g.action, s.action))
    return i >= 0 && left.splice(i, 1).length === 1
  })
}

/** Which term of an order echoed by a dry-run is not the one sent, if any (S10). */
function wrongTerm(got: unknown, sent: Record<string, any>, intent?: 'Open' | 'Close'): string | undefined {
  if (!isObj(got)) return 'order'
  if (got['order-type'] !== sent['order-type']) return 'order type'
  if (got['time-in-force'] !== sent['time-in-force']) return 'time in force'
  if (!sameLegs(got.legs, sent.legs, intent)) return 'legs'
  if (sent.price !== undefined && !same(got.price, sent.price)) return 'price'
  // An even-money price has no direction.
  if (sent.price !== undefined && Number(sent.price) !== 0 && got['price-effect'] !== sent['price-effect']) return 'price effect'
  if (sent['stop-trigger'] !== undefined && !same(got['stop-trigger'], sent['stop-trigger'])) return 'stop trigger'
  // These may be left out of an answer; the terms above identify the order.
  if (sent['gtc-date'] !== undefined && String(got['gtc-date'] ?? sent['gtc-date']).slice(0, 10) !== sent['gtc-date']) return 'GTD date'
  if (sent['external-identifier'] !== undefined && (got['external-identifier'] ?? sent['external-identifier']) !== sent['external-identifier']) return 'external id'
  return undefined
}

/**
 * Parse a dry-run response. It must carry a real buying-power effect (a
 * numeric change and its effect) and the order (or, for a bracket, the
 * complex order with its trigger) it was computed for, on the expected
 * account and with the terms of the frozen request. Anything less is
 * malformed and throws: a dry-run we cannot read, or of something else,
 * never counts as passing (findings H11, S10).
 */
export function mapDryRun(raw: any, expect: DryRunExpect): DryRunResult {
  const d = raw?.data
  const malformed = (why: string) => new ApiError(`Malformed dry-run response from tastytrade (${why})`, 200, 'malformed_response')
  if (!isObj(d)) throw malformed('no data')
  const bpe = d['buying-power-effect']
  if (!isObj(bpe) || !finite(bpe['change-in-buying-power']) || !EFFECTS.has(bpe['change-in-buying-power-effect'])) throw malformed('no buying-power effect')
  if (bpe['change-in-buying-power-effect'] === 'None' && Number(bpe['change-in-buying-power']) !== 0) throw malformed('a buying-power change without a direction')
  // Left out when there are none.
  if (!Array.isArray(d.errors ?? [])) throw malformed('unreadable errors')
  let order: Record<string, any>
  let sent = expect.body as Record<string, any>
  let group: Record<string, any> | undefined
  let exits: any[] = []
  if (expect.kind === 'bracket') {
    group = isObj(d['complex-order']) ? d['complex-order'] : {}
    if (!isOrderShape(group['trigger-order'])) throw malformed('no complex order')
    order = group['trigger-order']
    if ((group.type ?? sent.type) !== sent.type) throw malformed(`a ${group.type}, not the ${sent.type} sent`)
    // The exits, when returned, are exactly the ones sent (a limit and/or a stop).
    if (group.orders !== undefined && group.orders !== null) {
      exits = group.orders
      const want = sent.orders as Record<string, any>[]
      if (!Array.isArray(exits) || exits.length !== want.length || !want.every((w) => exits.some((x) => !wrongTerm(x, w, 'Close')))) throw malformed('its exits are not the ones sent')
    } else if ((order['external-identifier'] ?? undefined) === undefined) {
      // Only this review's own external id then ties the answer to its exits.
      throw malformed('neither its exits nor its external id')
    }
    sent = sent['trigger-order']
  } else {
    if (!isOrderShape(d.order)) throw malformed('no order')
    order = d.order
    if (expect.kind === 'replace') sent = { ...sent, legs: expect.legs?.map((l) => ({ 'instrument-type': l.instrumentType, symbol: l.symbol, quantity: l.quantity, action: l.action })) }
  }
  const accounts = [order, group, ...exits].map((o) => o?.['account-number'] ?? undefined)
  const other = accounts.find((a) => a !== undefined && a !== expect.account)
  if (other !== undefined) throw new ApiError(`tastytrade answered the dry-run for another account (${other}, not ${expect.account})`, 200, 'malformed_response')
  if ((accounts[0] ?? accounts[1]) === undefined) throw malformed('no account')
  const wrong = wrongTerm(order, sent, expect.kind === 'bracket' ? 'Open' : undefined)
  if (wrong) throw malformed(`its ${wrong} is not the one sent`)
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

/** Why an order in an acknowledgement is not the one we sent, if it is not. */
function mismatch(o: Record<string, any>, account: string, ext: unknown): string | undefined {
  if (o['account-number'] !== account) return `it names account ${o['account-number'] ?? '(none)'}, not ${account}`
  if (typeof ext === 'string' && ext && o['external-identifier'] !== ext) return `it carries external id ${o['external-identifier'] ?? '(none)'}, not ${ext}`
  return undefined
}

/**
 * Validate a 2xx answer to a state-changing call against what was sent:
 * the endpoint's shape, the account, our external identifier and the order
 * ids. An acknowledgement that does not correlate is NOT a success: we cannot
 * tell what happened, so the outcome is unknown and goes to reconciliation
 * (findings #5, H11).
 */
export function classifyAck(op: TransmitOp, res: any): TransmitResult {
  const d = res?.data
  const unknown = (reason: string): TransmitResult => ({ kind: 'unknown', reason })
  try {
    switch (op.kind) {
      case 'place': {
        const o = d?.order
        if (!isObj(o) || !hasId(o)) return unknown('tastytrade acknowledged the order without an order id')
        const bad = mismatch(o, op.account, op.body['external-identifier'])
        if (bad) return unknown(`tastytrade acknowledged an order that is not the one sent: ${bad}`)
        return { kind: 'acknowledged', orderId: String(o.id), orders: [mapOrder(o)], warnings: Array.isArray(d.warnings) ? d.warnings : undefined }
      }
      case 'bracket': {
        const co = d?.['complex-order']
        const trig = co?.['trigger-order']
        if (!isObj(co) || !hasId(co) || !isObj(trig) || !hasId(trig)) return unknown('tastytrade acknowledged the bracket without its ids')
        const sent = isObj(op.body['trigger-order']) ? op.body['trigger-order'] : {}
        const bad = mismatch(trig, op.account, sent['external-identifier'])
        if (bad) return unknown(`tastytrade acknowledged a bracket that is not the one sent: ${bad}`)
        if (trig['complex-order-id'] !== undefined && trig['complex-order-id'] !== null && String(trig['complex-order-id']) !== String(co.id))
          return unknown('tastytrade acknowledged a bracket whose trigger belongs to another group')
        const kids = (Array.isArray(co.orders) ? co.orders : []).filter(isObj)
        if (kids.some((k: Record<string, any>) => k['account-number'] !== undefined && k['account-number'] !== op.account)) return unknown('tastytrade acknowledged a bracket with exits on another account')
        return { kind: 'acknowledged', complexOrderId: String(co.id), orderId: String(trig.id), orders: [trig, ...kids].map(mapOrder) }
      }
      case 'replace': {
        // PUT returns the replacement order itself in `data`.
        if (!isObj(d) || !hasId(d)) return unknown('tastytrade acknowledged the change without the new order id')
        if (String(d.id) === op.orderId) return unknown('tastytrade answered the change with the original order, not a replacement')
        const bad = mismatch(d, op.account, op.body['external-identifier'])
        if (bad) return unknown(`tastytrade acknowledged a change that is not the one sent: ${bad}`)
        return { kind: 'acknowledged', orderId: String(d.id), orders: [mapOrder(d)] }
      }
      case 'cancel': {
        // Cancels are asynchronous: usually `Cancel Requested` comes back. It must be OUR order.
        if (!isObj(d) || !hasId(d)) return unknown('tastytrade answered the cancel without the order')
        if (String(d.id) !== op.orderId) return unknown(`tastytrade answered the cancel with order ${d.id}, not ${op.orderId}`)
        const bad = mismatch(d, op.account, undefined)
        if (bad) return unknown(`tastytrade answered the cancel for another order: ${bad}`)
        return { kind: 'acknowledged', orderId: String(d.id), orders: [mapOrder(d)] }
      }
      case 'cancelComplex': {
        if (!isObj(d) || !hasId(d)) return unknown('tastytrade answered the cancel without the complex order')
        if (String(d.id) !== op.complexOrderId) return unknown(`tastytrade answered the cancel with complex order ${d.id}, not ${op.complexOrderId}`)
        const orders = [d['trigger-order'], ...(Array.isArray(d.orders) ? d.orders : [])].filter(isObj)
        if (orders.some((o: Record<string, any>) => o['account-number'] !== undefined && o['account-number'] !== op.account)) return unknown('tastytrade answered the cancel with orders of another account')
        return { kind: 'acknowledged', complexOrderId: op.complexOrderId, orders: orders.map(mapOrder) }
      }
    }
  } catch (e) {
    return unknown(`Unreadable acknowledgement: ${(e as Error).message}`)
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
  /** unique per brokerage session: snapshots carry it so clients never compare seq across sessions (H2) */
  readonly epoch = typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`
  private stores = new Map<string, AccountStore>()
  private acctStream: AccountStreamer | null = null
  /** accounts whose resync landed on the current stream connection; cleared on disconnect */
  private synced = new Set<string>()
  private retries = new Map<string, { timer?: ReturnType<typeof setTimeout>; error: string }>()
  /** when the last load that a cancel asked for ended, by account */
  private cancelLoads = new Map<string, number>()
  /** the running refetch of each order in conflict; a new conflict starts a new one */
  private refetches = new Map<string, symbol>()
  /** the read of each of those that is out now */
  private refetching = new Map<string, Promise<void>>()
  /** those out now, and those waiting for one to end */
  private reads = { running: 0, waiting: [] as (() => void)[] }
  private disposed = false
  private ready = false
  private nextList = 0
  private listIndex = 0
  private lists = new Map<string, { reading: number; failures: number; last: number | null }>()
  private accountState: ConnectionStatus['account'] = 'disconnected'
  private accountError?: string

  constructor(private opts: BrokerageOptions) {
    this.env = opts.env
    this.api = new TastyApi(watched(opts.transport, this.asking), (acct) => this.startList(acct))
    this.resolver = new SymbolResolver(this.api)
  }

  /**
   * Every order in any answer reaches the account's state the moment it
   * arrives: each page of a list, a group, one order. So do the positions.
   * Nothing decides on less while a longer read goes on. The whole read still
   * settles by itself what only a complete one can (absence, a conflict). The
   * answer to a request that changes something is no read: it settles nothing.
   */
  private asking = (acct: string, what: string, reads: boolean) => {
    const store = this.stores.get(acct)
    if (what === 'positions') {
      const heard = store?.askPositions()
      return (d: any) => Array.isArray(d?.items) && d.items.every((p: any) => p?.['account-number'] === acct) && heard?.(mapPositions(d.items))
    }
    const asOf = store?.readMark
    return (d: unknown) => {
      const orders = ordersIn(d, acct, what === 'complex-orders')
      if (!orders.length) return
      if (this.disposed) return this.opts.onLate?.(acct, orders)
      for (const o of orders) reads ? this.stores.get(acct)?.hearOrder(o, asOf) : this.stores.get(acct)?.upsertOrder(o)
      this.opts.onOrders?.(acct, orders)
    }
  }

  /**
   * Orders in an answer that an earlier session asked for: what they say counts
   * as from before everything known here, and settles nothing. An account that
   * no session has now takes them into what is saved, by the same rules.
   */
  hearLate(acct: string, orders: Order[]) {
    const here = this.disposed ? undefined : this.stores.get(acct)
    const store = here ?? this.newStore(acct)
    for (const o of orders) store.hearOrder(o)
    if (!here) store.dispose()
    this.opts.onOrders?.(acct, orders)
  }

  private newStore(acct: string): AccountStore {
    const store = new AccountStore(acct, this.api, this.resolver, () => this.accounts, (s) => !this.disposed && this.opts.onAccount(s))
    store.epoch = this.epoch
    store.fills = this.opts.orderBook?.(acct) ?? store.fills
    return store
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
        const store = this.newStore(a.accountNumber)
        store.onOrder = (o, source) => !this.disposed && this.opts.onOrder?.(a.accountNumber, o, source)
        store.onList = (o) => !this.disposed && this.opts.onOrders?.(a.accountNumber, [o])
        store.onUnclear = (id) => void this.refetchOrder(a.accountNumber, id)
        this.stores.set(a.accountNumber, store)
      }
      const results = await Promise.allSettled([...this.stores.values()].map((s) => s.resync()))
      if (this.disposed) return
      // A refused refresh applies to every account, even if some reads already succeeded.
      if (this.transport.loginError) throw this.transport.loginError
      // In doubt since an earlier session, and nothing told of them now.
      for (const [acct, store] of this.stores) for (const o of store.records()) if (o.uncertain && !this.refetches.has(`${acct}|${o.id}`)) void this.refetchOrder(acct, o.id)
      const failed = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[]
      if (failed.length && failed.length === results.length) throw failed[0].reason
      this.ready = true
      this.nextList = Date.now() + LIST_INTERVAL / this.accounts.length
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
        if (typeof acct !== 'string') return
        this.stores.get(acct)?.apply(m)
        const orders = m.type === 'Order' ? ordersIn(m.data, acct) : []
        if (orders.length) this.opts.onOrders?.(acct, orders)
      },
      (s, err) => {
        if (s !== 'connected') {
          this.synced.clear()
          for (const retry of this.retries.values()) clearTimeout(retry.timer)
          this.retries.clear()
          for (const store of this.stores.values()) store.onResync = undefined
        }
        this.accountState = s
        this.accountError = err
        this.reportAccount()
      },
      (accts) => {
        // Resync after every acknowledged (re)subscription: anything could
        // have happened while the stream was down.
        accts.forEach((acct, i) => this.resyncAfterSubscribe(acct, i / accts.length))
      },
      this.opts.streamer
    )
    this.acctStream.start(this.accounts.map((a) => a.accountNumber))
  }

  /** Count whole lists, including resyncs and reconciliation, never individual pages. */
  private startList(acct: string) {
    const state = this.lists.get(acct) ?? { reading: 0, failures: 0, last: null }
    this.lists.set(acct, state)
    state.reading++
    return (complete: boolean) => {
      state.reading--
      const stale = state.failures >= LIST_FAILURES
      state.failures = complete ? 0 : state.failures + 1
      if (complete) state.last = Date.now()
      if (stale !== (state.failures >= LIST_FAILURES)) this.reportAccount()
    }
  }

  /** A list warning is for display only. Keep the stream's own state for recovery. */
  private reportAccount() {
    if (this.disposed) return
    const stale = [...this.lists].filter(([, s]) => s.failures >= LIST_FAILURES)
    const warning = stale.length > 0 && this.accountState === 'connected'
    const retry = this.retries.values().next().value
    this.opts.onStatus({
      account: warning ? 'error' : this.accountState,
      accountError: this.accountError ?? retry?.error ?? (warning ? `Orders may not be current for ${stale.map(([acct]) => acct).join(', ')}` : undefined),
      staleOrders: stale.length ? Object.fromEntries(stale.map(([acct, s]) => [acct, s.last])) : undefined
    })
  }

  /** The reconciler clock also covers accounts with no local orders. Spread them over the minute. */
  pollLiveOrders(now: number) {
    if (!this.isReady || !this.accounts.length || now < this.nextList) return
    const interval = LIST_INTERVAL / this.accounts.length
    // Keep the cadence across tick rounding, without a burst after a pause.
    this.nextList = Math.max(this.nextList, now - 1000)
    do {
      const acct = this.accounts[this.listIndex].accountNumber
      this.listIndex = (this.listIndex + 1) % this.accounts.length
      this.nextList += interval
      const store = this.store(acct)
      // The stream can be down or a full resync still pending while the list works.
      if (store.resyncInFlight || this.lists.get(acct)?.reading) continue
      const asOf = store.readMark
      void this.api.liveOrders(acct).then(
        ({ orders }) => store.installOrders(orders, asOf),
        () => {} // startList counts incomplete reads and reports persistent failures
      )
    } while (now >= this.nextList)
  }

  /** Follow one full refresh at a time for the life of this subscription.
   * A manual refresh takes over the pending retry. A disconnect detaches watch,
   * so even a late answer cannot arm a timer or clear a newer warning. */
  private resyncAfterSubscribe(acct: string, offset: number) {
    const store = this.stores.get(acct)
    if (!store || this.disposed) return
    let attempt = 0
    const watch = (run: Promise<void>) => {
      clearTimeout(this.retries.get(acct)?.timer)
      run.then(
        () => {
          if (store.onResync !== watch) return
          attempt = 0
          this.synced.add(acct)
          if (this.retries.delete(acct)) this.reportAccount()
          this.opts.onResynced?.(acct)
        },
        (e) => {
          if (store.onResync !== watch) return
          const error = `Account ${acct} did not load its latest state (${(e as Error).message})`
          const refused = () => {
            store.onResync = undefined
            this.retries.set(acct, { error })
            this.reportAccount()
          }
          if (this.transport.loginError) return refused()
          // HTTP has already backed off and retried a rate-limited read.
          if (e instanceof ApiError && e.status === 429) attempt = RESYNC_WAITS.length
          const delay = RESYNC_WAITS[attempt++] ?? RESYNC_MAX_WAIT
          // Stagger the accounts over the next second.
          const timer = setTimeout(() => {
            if (store.onResync !== watch) return
            if (this.transport.loginError) return refused()
            void store.resync()
          }, (this.opts.resyncRetryMs ?? 2000) * (delay + offset / 2))
          this.retries.set(acct, { timer, error: `${error}. Retrying.` })
          this.reportAccount()
        }
      )
    }
    // A read already in flight must run again after this acknowledgement.
    const run = store.resync()
    store.onResync = watch
    watch(run)
  }

  /**
   * Someone wants to cancel an order: when the account's last load failed, load
   * it now rather than after a wait of up to a minute. Not again right after
   * the last such load, nor before tastytrade's Retry-After is over.
   */
  loadForCancel(acct: string) {
    const store = this.stores.get(acct)
    if (!this.isReady || !store || store.resyncInFlight || !this.retries.get(acct)?.timer || this.transport.loginError) return
    if (Date.now() < Math.max(this.transport.retryAt ?? 0, (this.cancelLoads.get(acct) ?? 0) + CANCEL_LOAD_WAIT)) return
    // It takes over the pending retry, which also says what became of it (see resyncAfterSubscribe).
    void store
      .resync()
      .catch(() => {})
      .then(() => this.cancelLoads.set(acct, Date.now()))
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

  /** Before an order's dispatch claim: a token good for the mutation (H5). */
  async prepareMutation(): Promise<void> {
    await this.opts.transport.prepareMutation?.()
  }

  /**
   * Why an account is not synchronized enough to trade (H7): its state never
   * loaded (or the last resync failed), its account stream is not
   * acknowledged, or the resync after that acknowledgement has not landed
   * yet, so fills and new orders could be missing. undefined = ok.
   */
  accountUnavailable(acct: string): string | undefined {
    const s = this.stores.get(acct)
    if (!s) return `Account ${acct} is not on this tastytrade login`
    if (!this.isReady) return 'Not connected to tastytrade'
    if (!s.loaded) return `Account ${acct} did not load${s.lastError ? ` (${s.lastError})` : ''}`
    if (s.lastError) return `Account ${acct} did not load its latest state (${s.lastError})`
    if (s.unavailable) return s.unavailable
    if (!this.acctStream?.subscribed.includes(acct)) return `The account stream for ${acct} is not connected`
    if (!this.synced.has(acct)) return `Account ${acct} is still loading its orders and positions after its stream (re)connected`
    return undefined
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

  /**
   * Ask tastytrade what an order is whose reports conflict or disagree, ever
   * more slowly, until that is clear. A conflict makes the account unavailable
   * meanwhile, any other disagreement holds what depends on the order.
   */
  private async refetchOrder(acct: string, id: string) {
    const store = this.store(acct)
    const key = `${acct}|${id}`
    const mine = Symbol()
    this.refetches.set(key, mine)
    const wanted = () => !this.disposed && this.refetches.get(key) === mine && store.unclear(id)
    for (let i = 0; wanted(); i++) {
      await this.refetchOnce(acct, id, wanted)
      if (wanted()) await new Promise((r) => setTimeout(r, (this.opts.resyncRetryMs ?? 2000) * Math.min(2 ** i, CONFLICT_MAX_WAIT)))
    }
    if (this.refetches.get(key) === mine) this.refetches.delete(key)
  }

  /** One read of an order that is not clear, unless it is when its turn comes. A failed one says nothing. */
  private refetchOnce(acct: string, id: string, wanted: () => boolean): Promise<void> {
    const store = this.store(acct)
    const key = `${acct}|${id}`
    const read = async () => {
      // A list may leave out many at once.
      if (this.reads.running < MAX_READS) this.reads.running++
      else await new Promise<void>((r) => this.reads.waiting.push(r))
      const asOf = store.readMark
      try {
        if (wanted()) store.observeOrder(await this.api.order(acct, id), asOf)
      } catch (e) {
        // Anything else is read again.
        if (e instanceof ApiError && e.status === 404) store.notFound(id, asOf)
      } finally {
        const next = this.reads.waiting.shift()
        if (next) next()
        else this.reads.running--
      }
    }
    const mine = read().finally(() => {
      if (this.refetching.get(key) === mine) this.refetching.delete(key)
    })
    this.refetching.set(key, mine)
    return mine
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

  /** Every order in an account since midnight ET, all pages: fetched, and merged like any other read. */
  async todayOrders(acct: string): Promise<Order[]> {
    const store = this.store(acct)
    const asOf = store.readMark
    const r = await this.need(this.api).ordersSince(acct, easternDate())
    if (!r.complete) throw new Error(`Could not load every order for today: ${r.error ?? 'incomplete'}`)
    for (const o of r.orders) store.observeOrder(o, asOf, true)
    return r.orders.map((o) => store.inList(o))
  }

  // ------------------------------------------------------------ orders

  /**
   * Dry-run exactly this body (for a replace, with the original order's legs
   * to check the answer against). Throws ApiError on transport errors, or a
   * response that is malformed or about anything else.
   */
  async dryRun(acct: string, kind: 'place' | 'bracket' | 'replace', body: Record<string, unknown>, orderId?: string, legs?: OrderRequest['legs']): Promise<DryRunResult> {
    this.store(acct)
    const api = this.need(this.api)
    const raw =
      kind === 'bracket' ? await api.dryRunComplex(acct, body) : kind === 'replace' ? await api.dryRunReplace(acct, orderId!, body) : await api.dryRun(acct, body)
    return mapDryRun(raw, { account: acct, kind, body, legs })
  }

  /**
   * Send one state-changing request exactly once and classify the answer.
   * Never retries and never rebuilds the body.
   */
  async transmit(op: TransmitOp): Promise<TransmitResult> {
    this.store(op.account)
    const api = this.need(this.api)
    let res: any
    try {
      // `prepared`: the token was readied before the claim; the request starts in this turn.
      switch (op.kind) {
        case 'place':
          res = await api.submit(op.account, op.body, true)
          break
        case 'bracket':
          res = await api.submitComplex(op.account, op.body, true)
          break
        case 'replace':
          res = await api.replace(op.account, op.orderId, op.body, true)
          break
        case 'cancel':
          res = await api.cancel(op.account, op.orderId, true)
          break
        case 'cancelComplex':
          res = await api.cancelComplex(op.account, op.complexOrderId, true)
          break
      }
    } catch (e) {
      if (e instanceof ApiError && e.code === 'token_not_ready') return { kind: 'not_sent', reason: e.message }
      if (e instanceof ApiError && !e.uncertain && e.status >= 400 && e.status < 500)
        return {
          kind: 'rejected',
          status: e.status,
          errors: e.errors.length ? e.errors : [{ code: e.code ?? String(e.status), message: e.message }],
          message: e.errors.length ? e.errors.map((x) => x.message).join('; ') : e.message
        }
      return { kind: 'unknown', reason: (e as Error).message || 'unknown transport error' }
    }
    return classifyAck(op, res)
  }

  /**
   * One order, asked for now. The answer goes into the account's record of the
   * order, and that is what the caller gets: an answer may leave out what
   * tastytrade said before.
   */
  async getOrder(acct: string, id: string): Promise<Order> {
    const store = this.store(acct)
    const asOf = store.readMark
    const o = await this.need(this.api).order(acct, id)
    store.observeOrder(o, asOf)
    return store.shown(o)
  }

  /** The account's positions as tastytrade has them now. */
  async positions(acct: string): Promise<Position[]> {
    this.store(acct)
    const positions = await this.need(this.api).positions(acct)
    if (positions.some((p) => p.accountNumber !== acct)) throw new Error('tastytrade answered with positions of another account')
    return positions
  }

  /** The orders of a group, asked for now: the account's record of each, like `getOrder`. */
  async getComplexOrder(acct: string, id: string): Promise<{ id: string; type?: string; orders: Order[] }> {
    const store = this.store(acct)
    const asOf = store.readMark
    const group = await this.need(this.api).complexOrder(acct, id)
    for (const o of group.orders) store.observeOrder(o, asOf)
    return { ...group, orders: group.orders.map((o) => store.shown(o)) }
  }

  /**
   * The complete list of live orders, asked for now and merged into the
   * account's record: for a send in `symbols` that depends on the other orders
   * there. Throws unless all of it was read. The list may be behind an order
   * just sent or changed, and leave it out: one in `symbols` that is not clear
   * after it is asked for by itself before this returns, so that the send is
   * held no longer than that read takes.
   */
  async readLiveOrders(acct: string, symbols: string[]): Promise<void> {
    const store = this.store(acct)
    const asOf = store.readMark
    const { orders } = await this.need(this.api).liveOrders(acct)
    for (const o of orders) store.observeOrder(o, asOf)
    store.checkList(orders, asOf)
    const unclear = new Set(symbols.flatMap((s) => store.uncertainIn(s).map((o) => o.id)))
    const wanted = (id: string) => !this.disposed && store.unclear(id)
    await Promise.all(
      [...unclear].map(async (id) => {
        await this.refetching.get(`${acct}|${id}`)
        // That one may have been asked for before this list, and then settles nothing.
        if (wanted(id)) await this.refetchOnce(acct, id, () => wanted(id))
      })
    )
  }

  /** Live orders and history since `startDate`, each list independently, all pages. */
  async scanOrders(acct: string, startDate: string): Promise<{ live: ScanResult; history: ScanResult }> {
    const store = this.store(acct)
    const asOf = store.readMark
    const api = this.need(this.api)
    const [live, history] = await Promise.all([
      api.orderPages(acct, 'orders/live'),
      api.ordersSince(acct, startDate)
    ])
    if (live.complete) store.checkList(live.orders, asOf)
    return { live, history }
  }
}
