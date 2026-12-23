import type { Account, AccountSnapshot, Balances, Order, OrderLeg, OrderStatus, Position } from './types'
import { mapBalances, mapOrder, mapPosition, type TastyApi } from './api/tasty'
import { executedLeg, executedOf, isDone, isTerminal, orderStatus, QTY_EPS, type OrderVersion } from './orderStatus'
import type { AccountMessage } from './stream/accountStreamer'
import type { SymbolResolver } from './symbolResolver'

/** Keep terminal orders this long, and at most this many. */
const KEEP_TERMINAL_MS = 24 * 3600_000
const MAX_TERMINAL = 500
/** A deleted position stays deleted against older updates for this long. */
const TOMBSTONE_MS = 15 * 60_000
/** Stream messages held while a REST resync is in flight; overflow forces another resync. */
const MAX_BUFFER = 5000

const RANK: Record<string, number> = {
  Received: 1,
  Routed: 2,
  'In Flight': 3,
  Contingent: 3,
  Live: 4,
  'Replace Requested': 5,
  'Cancel Requested': 5
}
const rank = (s: string) => (isTerminal(s) ? 10 : (RANK[s] ?? 0))

const ts = (v: unknown): number | undefined => {
  if (typeof v === 'number' && Number.isFinite(v)) return v
  if (typeof v === 'string' && v) {
    const n = Number(v)
    if (Number.isFinite(n) && /^\d+$/.test(v)) return n
    const p = Date.parse(v)
    return Number.isFinite(p) ? p : undefined
  }
  return undefined
}

export type OrderSource = 'stream' | 'rest' | 'ack'

/** How much of an order's leg (named "action symbol") executed. */
export interface LegFilled {
  leg: string
  filled: number
}

const legName = (l: OrderLeg) => `${l.action} ${l.symbol}`

/** What an order version shows as executed, per leg. */
export function executedLegs(o: Order): LegFilled[] {
  const legs = new Map<string, number>()
  for (const l of o.legs) legs.set(legName(l), (legs.get(legName(l)) ?? 0) + executedLeg(o.status, l))
  return [...legs].map(([leg, filled]) => ({ leg, filled }))
}

/** An order version with the executions on record, where the version itself shows less. */
export function withFills(o: Order, record: readonly LegFilled[]): Order {
  const shows = executedLegs(o)
  const missing = new Map(record.map((r) => [r.leg, r.filled - (shows.find((x) => x.leg === r.leg)?.filled ?? 0)]))
  let changed = false
  const legs = o.legs.map((l, i) => {
    const name = legName(l)
    const executed = executedLeg(o.status, l)
    // Two legs of the same name share what is on record.
    const shared = o.legs.some((x, n) => n > i && legName(x) === name)
    const more = Math.min(missing.get(name) ?? 0, shared ? l.quantity - executed : Infinity)
    if (more <= QTY_EPS) return l
    changed = true
    missing.set(name, missing.get(name)! - more)
    return { ...l, remainingQuantity: Math.max(0, l.quantity - executed - more), filled: executed + more }
  })
  return changed ? { ...o, legs } : o
}

/** Does a version show at least the executions of the other? */
const showsAll = (a: Order, b: Order) => {
  const shows = executedLegs(a)
  return executedLegs(b).every((x) => x.filled <= (shows.find((y) => y.leg === x.leg)?.filled ?? 0) + QTY_EPS)
}

/** A newer version that leaves out a leg: the legs of an order never change. */
function withLegs(o: Order, prev: Order): Order {
  const left = prev.legs.filter((l) => !o.legs.some((x) => legName(x) === legName(l)))
  return left.length ? { ...o, legs: [...o.legs, ...left] } : o
}

/**
 * The one record of what each order leg executed; it only goes up. The
 * server's is its database, which hears every answer itself. This one is for
 * a store without a server.
 */
class FillMemory {
  private orders = new Map<string, Map<string, number>>()
  of(orderId: string): LegFilled[] {
    return [...(this.orders.get(orderId) ?? [])].map(([leg, filled]) => ({ leg, filled }))
  }
  /** true when it grew */
  raise(o: Order): boolean {
    const known = this.orders.get(o.id) ?? new Map<string, number>()
    const more = executedLegs(o).filter((l) => l.filled > (known.get(l.leg) ?? 0))
    for (const { leg, filled } of more) known.set(leg, filled)
    this.orders.set(o.id, known)
    return more.length > 0
  }
}

/** An order as everyone sees it (`orderStatus`), without what only this store needs. One that filled was not rejected. */
function shown({ localAt: _l, settled: _s, ...o }: Order): Order {
  const status = orderStatus(o) as OrderStatus
  return { ...o, status, rejectReason: status === 'Filled' ? undefined : o.rejectReason }
}

/** Do two versions of an order show the same status and the same fills? */
const sameState = (a: Order, b: Order) => a.status === b.status && showsAll(a, b) && showsAll(b, a)

/**
 * THE order-version merge policy, shared by the account store and intent
 * reconciliation (finding H9). Monotonic:
 * 1. terminal (Filled, Cancelled, Expired, Rejected, Removed, Partially
 *    Removed) never regresses to working, whatever the timestamps say;
 * 2. otherwise a newer `updated-at` wins and an older one loses;
 * 3. equal or missing timestamps: the further-along status wins (working
 *    ranks Received < Routed < In Flight/Contingent < Live < Cancel/Replace
 *    Requested < any terminal); with the same status, the version showing
 *    more execution wins, because fills never go backwards;
 * 4. two different terminal statuses (e.g. Rejected vs Filled) with equal or
 *    missing timestamps, or two different same-rank working statuses, are a
 *    conflict: keep what we have and refetch the order from tastytrade.
 * Applies to anything with a status and an optional `updatedAt`.
 */
export function compareVersions(prev: OrderVersion | undefined, next: OrderVersion): 'take' | 'keep' | 'conflict' {
  if (!prev) return 'take'
  if (isTerminal(prev.status) && !isTerminal(next.status)) return 'keep'
  const a = prev.updatedAt
  const b = next.updatedAt
  if (a !== undefined && b !== undefined && a !== b) return b > a ? 'take' : 'keep'
  if (prev.status === next.status) {
    const more = executedOf(next) - executedOf(prev)
    if (Math.abs(more) > QTY_EPS) return more > 0 ? 'take' : 'keep'
    return b !== undefined || a === undefined ? 'take' : 'keep'
  }
  const ra = rank(prev.status)
  const rb = rank(next.status)
  if (rb > ra) return 'take'
  if (rb < ra) return 'keep'
  return 'conflict'
}

/** Decide whether an incoming order version may replace the cached one (see compareVersions). */
export function compareOrder(prev: Order | undefined, next: Order): 'take' | 'keep' | 'conflict' {
  return compareVersions(prev, next)
}

interface Tomb {
  at: number
  /** updated-at of the deleting message */
  version?: number
}

/**
 * Live state of one account. Streamer messages patch it in place; a REST
 * resync installs a fresh snapshot without losing stream updates that
 * arrived while it was in flight (they are buffered and replayed after the
 * install, and every merge is version-checked).
 */
export class AccountStore {
  balances?: Balances
  /** bumps every time a REST snapshot is installed */
  generation = 0
  /** bumps on every emitted change */
  seq = 0
  /** a resync finished at least once */
  loaded = false
  /** the brokerage session this store belongs to (see AccountSnapshot.epoch) */
  epoch = ''
  lastError?: string
  private positions = new Map<string, Position>()
  private tombstones = new Map<string, Tomb>()
  /** positions whose stream history is ambiguous (closed, then reopened without timestamps): key -> when */
  private conflicts = new Map<string, number>()
  /** Tastytrade's own last report of each order. What executed is `fills`: read an order with `known`. */
  private orders = new Map<string, Order>()
  /**
   * Orders not listed: id -> the last version, so a late or stale answer cannot
   * undo what it showed. `left`: when it left the list (markSeq); undefined for
   * one that never was on it, which only a late read has shown so far.
   */
  private dropped = new Map<string, { order: Order; at: number; left?: number }>()
  /** the newest updated-at in any version of an order, taken or not: id -> it */
  private newest = new Map<string, number>()
  /**
   * Orders reported in two states with nothing to order them: id -> the two,
   * when (markSeq), and the last read made since. Only mergeOrder settles one:
   * it outlives the order's removal from the list.
   */
  private orderConflicts = new Map<string, { kept: string; other: string; seq: number; read?: Order }>()
  /** counts conflicts, removals and complete resyncs (see readMark) */
  private markSeq = 0
  /** markSeq of the latest complete resync: a read asked for before it cannot list an order it left out */
  private listedSeq = 0
  /** when the stream or an acknowledgement last changed an order: id -> it */
  private heard = new Map<string, number>()
  private emitTimer: ReturnType<typeof setTimeout> | null = null
  private resyncing: Promise<void> | null = null
  private resyncAgain = false
  private buffer: AccountMessage[] | null = null
  private disposed = false
  /** called once when an order's versions start to conflict (equal timestamps, different status) */
  onConflict?: (orderId: string) => void
  /** the record of what executed; whoever replaces it calls fillsGrew */
  fills: { of(orderId: string): LegFilled[]; raise?(o: Order): boolean } = new FillMemory()
  /** every accepted order change (used by the reconciler) */
  onOrder?: (o: Order, source: OrderSource) => void

  constructor(
    readonly accountNumber: string,
    private api: TastyApi,
    private resolver: SymbolResolver,
    private accountsList: () => Account[],
    private onChange: (s: AccountSnapshot) => void
  ) {}

  /** Fetch balances, positions and orders over REST; coalesces concurrent calls. */
  resync(): Promise<void> {
    if (this.resyncing) {
      this.resyncAgain = true
      return this.resyncing
    }
    this.resyncing = (async () => {
      do {
        this.resyncAgain = false
        await this.doResync()
      } while (this.resyncAgain && !this.disposed)
    })().finally(() => {
      this.resyncing = null
    })
    return this.resyncing
  }

  get resyncInFlight() {
    return this.resyncing !== null
  }

  private async doResync() {
    const acct = this.accountNumber
    const started = Date.now()
    const asOf = this.readMark
    this.buffer = []
    try {
      const [balances, positions, orders] = await Promise.all([this.api.balances(acct), this.api.positions(acct), this.api.liveOrders(acct)])
      if (this.disposed) return
      const buffered = this.buffer
      this.buffer = null
      this.install(balances, positions, orders.orders, started, asOf)
      // Conflicts seen before this snapshot was requested are settled by it.
      for (const [k, at] of this.conflicts) if (at <= started) this.conflicts.delete(k)
      // Stream messages that arrived while REST was in flight were applied
      // already; replay them over the fresh snapshot so none is lost. Not the
      // orders: the snapshot was merged into those, and a version heard twice
      // would count as new evidence in a conflict.
      for (const m of buffered) if (m.type !== 'Order') this.applyNow(m)
      this.generation++
      this.loaded = true
      this.lastError = undefined
      await this.annotate([...this.positions.values()])
      this.emit()
    } catch (e) {
      this.lastError = (e as Error).message
      throw e
    } finally {
      this.buffer = null
    }
  }

  private install(balances: Balances, positions: Position[], orders: Order[], started: number, asOf: number) {
    if (!this.balances || (ts(balances.updatedAt) ?? Infinity) >= (ts(this.balances.updatedAt) ?? 0)) this.balances = balances
    const next = new Map<string, Position>()
    for (const p of positions) {
      // Only a deletion seen while this snapshot was in flight can outrank it;
      // an older one is already reflected in it (REST is authoritative).
      if (this.deadByTombstone(p, started)) continue
      const prev = this.positions.get(p.key)
      if (prev && (prev.updatedAt ?? 0) > (p.updatedAt ?? 0)) {
        next.set(p.key, prev)
        continue
      }
      p.streamerSymbol = prev?.streamerSymbol
      next.set(p.key, p)
    }
    // Positions the stream opened after the REST request started survive.
    for (const [k, p] of this.positions) if (!next.has(k) && (p.updatedAt ?? 0) > started) next.set(k, p)
    this.positions = next
    const seen = new Set<string>()
    for (const o of orders) {
      seen.add(o.id)
      this.mergeOrder(o, 'rest', asOf)
    }
    this.listedSeq = ++this.markSeq
    // Working orders the live list no longer has, not heard of since before the
    // resync started, are stale; a read that came in meanwhile does not keep
    // them. Terminal ones age out in prune().
    for (const [id, o] of this.orders) {
      if (seen.has(id) || isTerminal(o.status)) continue
      if ((this.heard.get(id) ?? 0) < started) this.dropOrder(id)
    }
  }

  /**
   * Is this position version older than a deletion we saw? With `since`
   * (a REST snapshot requested then), only deletions seen after it count.
   * Callers handle the ambiguous case (no versions to compare) themselves.
   */
  private deadByTombstone(p: Position, since?: number): boolean {
    const t = this.tombstones.get(p.key)
    if (!t) return false
    if (Date.now() - t.at > TOMBSTONE_MS || (since !== undefined && t.at < since)) {
      this.tombstones.delete(p.key)
      return false
    }
    // Reopened later than the deletion: alive. Unknown versions: trust the tombstone.
    return !(p.updatedAt !== undefined && t.version !== undefined && p.updatedAt > t.version)
  }

  /**
   * Why this account's state cannot be relied on for trading right now
   * (an ambiguous position being resynced, H12, or an order in two states
   * at once), or undefined.
   */
  get unavailable(): string | undefined {
    for (const [id, c] of this.orderConflicts) return `Order ${id} was reported as both ${c.kept} and ${c.other}, and tastytrade has not settled which is right`
    if (!this.conflicts.size) return undefined
    const keys = [...this.conflicts.keys()].map((k) => k.split('|')[1]).join(', ')
    return `Position ${keys} is ambiguous (closed and reopened without timestamps); resyncing it from tastytrade`
  }

  /** Attach streamer symbols so clients can subscribe marks. */
  private async annotate(ps: Position[]) {
    await Promise.all(
      ps.map(async (p) => {
        if (p.streamerSymbol) return
        try {
          p.streamerSymbol = (await this.resolver.resolveTyped(p.symbol, p.instrumentType)).streamerSymbol
        } catch {
          p.streamerSymbol = p.symbol
        }
      })
    )
  }

  /** A streamer message for this account. */
  apply(m: AccountMessage) {
    if (this.buffer) {
      if (this.buffer.length >= MAX_BUFFER) {
        this.buffer.shift()
        this.resyncAgain = true
      }
      this.buffer.push(m)
    }
    if (this.applyNow(m)) this.emit()
  }

  private applyNow(m: AccountMessage): boolean {
    switch (m.type) {
      case 'Order':
        return this.mergeOrder(mapOrder(m.data), 'stream')
      case 'CurrentPosition': {
        const p = mapPosition(m.data)
        const prev = this.positions.get(p.key)
        if (prev && prev.updatedAt !== undefined && p.updatedAt !== undefined && p.updatedAt < prev.updatedAt) return false
        if (p.quantity === 0) {
          this.tombstones.set(p.key, { at: Date.now(), version: p.updatedAt })
          return this.positions.delete(p.key)
        }
        const t = this.tombstones.get(p.key)
        if (t && Date.now() - t.at <= TOMBSTONE_MS && (p.updatedAt === undefined || t.version === undefined)) {
          // Closed, then reopened, with nothing to order the two: neither
          // version can be trusted. Ask tastytrade (REST) at once; until it
          // answers, the account is unavailable for trading (H12).
          this.conflicts.set(p.key, Date.now())
          this.tombstones.delete(p.key)
          void this.resync().catch(() => {})
          return true
        }
        if (this.deadByTombstone(p)) return false
        this.tombstones.delete(p.key)
        p.streamerSymbol = prev?.streamerSymbol
        this.positions.set(p.key, p)
        if (!p.streamerSymbol) void this.annotate([p]).then(() => this.emit())
        return true
      }
      case 'AccountBalance': {
        const b = mapBalances(m.data)
        const a = ts(this.balances?.updatedAt)
        const c = ts(b.updatedAt)
        if (a !== undefined && c !== undefined && c < a) return false
        this.balances = b
        return true
      }
      default:
        return false
    }
  }

  private dropOrder(id: string) {
    const order = this.orders.get(id)
    if (order) this.dropped.set(id, { order, at: Date.now(), left: ++this.markSeq })
    this.orders.delete(id)
  }

  /** Is this order still reported in two states at once? */
  inConflict(id: string): boolean {
    return this.orderConflicts.has(id)
  }

  /** Take it before asking for an order and pass it to observeOrder: the answer then counts as newer than every conflict, removal and resync so far. */
  get readMark(): number {
    return this.markSeq
  }

  /**
   * Merge one version of an order. `asOf`: the readMark when it was asked for;
   * without one, an answer proves nothing about the time since a conflict or
   * a removal.
   */
  private mergeOrder(o: Order, source: OrderSource, asOf = 0): boolean {
    if (o.accountNumber && o.accountNumber !== this.accountNumber) return false
    if (!o.id || o.id === 'undefined') return false
    const listed = this.orders.get(o.id)
    const gone = listed ? undefined : this.dropped.get(o.id)
    const prev = listed ?? gone?.order
    const grew = this.fills.raise?.(o) ?? false
    const before = this.newest.get(o.id) ?? 0
    const newest = Math.max(before, o.updatedAt ?? 0)
    if (newest) this.newest.set(o.id, newest)
    // Known to be older than something tastytrade already said about this order,
    // also when the version we hold has no timestamp: only its fills count.
    const older = (v: Order) => v.updatedAt !== undefined && v.updatedAt < newest
    const conflict = this.orderConflicts.get(o.id)
    // Read on purpose since the conflict; `agreed`: the read before it said the same.
    const read = !!conflict && conflict.seq <= asOf && !older(o)
    const agreed = read && !!conflict.read && !older(conflict.read) && sameState(conflict.read, o)
    const compared = prev && older(o) ? 'keep' : compareOrder(prev, o)
    // Two reads that agree are tastytrade's answer, also for the version we did not keep.
    const verdict = compared === 'conflict' && agreed ? 'take' : compared
    let merged = !prev ? o : verdict === 'take' ? withLegs(o, prev) : prev
    let settled = false
    if (prev && conflict) {
      // Settled by a version that moved on, by two reads that agree, or by a
      // first read confirming the version we kept (all its fills included).
      const movedOn = verdict === 'take' && (o.status !== prev.status || (o.updatedAt ?? 0) > (prev.updatedAt ?? Infinity))
      const confirmed = read && o.status === prev.status && (agreed || (!conflict.read && showsAll(o, this.known(prev))))
      settled = movedOn || confirmed
      if (settled) this.orderConflicts.delete(o.id)
      else if (read) conflict.read = o
      // Anything else that does not agree with the last read starts the count
      // again, except an answer asked for earlier with a version we know of.
      else if (!older(o) && !(conflict.read && sameState(conflict.read, o)) && (source !== 'rest' || newest > before || (o.status !== conflict.kept && o.status !== conflict.other)))
        this.orderConflicts.set(o.id, { kept: prev.status, other: o.status === prev.status ? conflict.other : o.status, seq: ++this.markSeq })
    } else if (prev && verdict === 'conflict') {
      this.orderConflicts.set(o.id, { kept: prev.status, other: o.status, seq: ++this.markSeq })
      this.onConflict?.(o.id)
    }
    // Everyone who follows the order hears how a conflict ended, also when the kept version was right.
    if (settled) merged = { ...merged, settled: true }
    else if (merged.settled && this.orderConflicts.has(o.id)) merged = { ...merged, settled: undefined }
    // The apps get only how an order is now: that a change's new order was taken on, and so ended the old one, stays on it.
    if (merged.replacesOrderId && !merged.takenOn && isDone(merged) && (prev?.takenOn || [prev, o].some((v) => v && !isDone(v)))) merged = { ...merged, takenOn: true }
    // An order that is not listed gets there only by news: the stream, or a read
    // asked for since it left and since the last resync, and once it left only by
    // a version that is not older. Tastytrade's answer to our own request always
    // lists it, unless it is known to be finished.
    const news = source === 'stream' || asOf >= Math.max(this.listedSeq, gone?.left ?? 0)
    const list = !!listed || (source === 'ack' ? !(gone && isTerminal(merged.status)) : news && !(gone?.left && older(o)))
    if (merged === prev && (listed || !list)) return grew && !!listed
    merged.localAt = Date.now()
    if (source !== 'rest') this.heard.set(o.id, merged.localAt)
    if (list) {
      this.dropped.delete(o.id)
      this.orders.set(o.id, merged)
    } else if (gone) gone.order = merged
    else this.dropped.set(o.id, { order: merged, at: merged.localAt })
    this.onOrder?.(merged, source)
    return true
  }

  /** An order returned by an HTTP call (submit/replace/cancel ack). Never overrides newer stream state. */
  upsertOrder(o: Order): Order | undefined {
    if (this.mergeOrder(o, 'ack')) this.emit()
    return this.order(o.id)
  }

  /** An order fetched on purpose (reconciliation): same merge rules. `asOf`: readMark when it was requested. */
  observeOrder(o: Order, asOf?: number) {
    if (this.mergeOrder(o, 'rest', asOf)) this.emit()
  }

  /** The record of what an order executed grew, whoever heard it. */
  fillsGrew(orderId: string) {
    if (this.orders.has(orderId)) this.emit()
  }

  /** A report of an order with everything on record as executed. */
  private known(o: Order): Order {
    return withFills(o, this.fills.of(o.id))
  }

  private prune(now = Date.now()) {
    let terminal: Order[] = []
    // An order in conflict stays until that is settled: it blocks the account.
    for (const o of this.orders.values()) if (isTerminal(o.status) && !this.orderConflicts.has(o.id)) terminal.push(o)
    for (const o of terminal) if ((o.updatedAt ?? o.localAt ?? now) < now - KEEP_TERMINAL_MS) this.dropOrder(o.id)
    terminal = terminal.filter((o) => this.orders.has(o.id))
    if (terminal.length > MAX_TERMINAL) {
      terminal.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
      for (const o of terminal.slice(MAX_TERMINAL)) this.dropOrder(o.id)
    }
    for (const [id, x] of this.dropped) if (now - x.at > KEEP_TERMINAL_MS && !this.orderConflicts.has(id)) {
      this.dropped.delete(id)
      this.newest.delete(id)
      this.heard.delete(id)
    }
    for (const [k, t] of this.tombstones) if (now - t.at > TOMBSTONE_MS) this.tombstones.delete(k)
  }

  snapshot(): AccountSnapshot {
    this.prune()
    const orders = [...this.orders.values()].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0) || Number(b.id) - Number(a.id))
    return {
      accountNumber: this.accountNumber,
      selected: this.accountNumber,
      accounts: this.accountsList(),
      balances: this.balances,
      positions: [...this.positions.values()],
      orders: orders.map((o) => shown(this.known(o))),
      epoch: this.epoch || undefined,
      seq: this.seq,
      generation: this.generation,
      loaded: this.loaded
    }
  }

  /** An order just observed, as everyone sees it: the newest version known, listed or not, with everything on record as executed. */
  shown(o: Order): Order {
    return shown(this.known(this.orders.get(o.id) ?? this.dropped.get(o.id)?.order ?? o))
  }

  order(id: string): Order | undefined {
    const o = this.orders.get(id)
    return o && this.known(o)
  }

  workingOrders(): Order[] {
    return [...this.orders.values()].filter((o) => !isTerminal(o.status)).map((o) => this.known(o))
  }

  findOrderByExternalId(ext: string): Order[] {
    const out: Order[] = []
    for (const o of this.orders.values()) if (o.externalIdentifier === ext) out.push(this.known(o))
    return out
  }

  positionList(): Position[] {
    return [...this.positions.values()]
  }

  quantityOf(symbol: string): number {
    for (const p of this.positions.values()) if (p.symbol === symbol) return p.quantity
    return 0
  }

  private emit() {
    this.seq++
    if (this.emitTimer || this.disposed) return
    this.emitTimer = setTimeout(() => {
      this.emitTimer = null
      if (!this.disposed) this.onChange(this.snapshot())
    }, 50)
  }

  dispose() {
    this.disposed = true
    if (this.emitTimer) clearTimeout(this.emitTimer)
  }
}

export const ORDER_STATUS_RANK = (s: OrderStatus | string) => rank(s)
