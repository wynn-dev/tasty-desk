import type { Account, AccountSnapshot, Balances, Order, OrderLeg, OrderStatus, Position } from './types'
import { mapBalances, mapOrder, mapPosition, type TastyApi } from './api/tasty'
import type { AccountMessage } from './stream/accountStreamer'
import type { SymbolResolver } from './symbolResolver'

export const TERMINAL_STATUSES: ReadonlySet<string> = new Set(['Filled', 'Cancelled', 'Expired', 'Rejected', 'Removed', 'Partially Removed'])
export const isTerminal = (s: string | undefined) => !!s && TERMINAL_STATUSES.has(s)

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

const filledOf = (l: OrderLeg) => (l.fills ?? []).reduce((a, f) => a + f.quantity, 0)

/** The quantity of a leg known to have executed, from its fills or its remaining quantity. */
export function executedLeg(status: string, l: OrderLeg): number {
  if (status === 'Filled') return Math.max(l.quantity, filledOf(l))
  // An order that ended with nothing remaining may have dropped the rest instead of filling it.
  const useRemaining = l.remainingQuantity !== undefined && (l.remainingQuantity > 0 || !isTerminal(status))
  return Math.max(filledOf(l), useRemaining ? l.quantity - l.remainingQuantity! : 0)
}

/**
 * THE order-version merge policy, shared by the account store and intent
 * reconciliation (finding H9). Monotonic:
 * 1. terminal (Filled, Cancelled, Expired, Rejected, Removed, Partially
 *    Removed) never regresses to working, whatever the timestamps say;
 * 2. otherwise a newer `updated-at` wins and an older one loses;
 * 3. equal or missing timestamps: the further-along status wins (working
 *    ranks Received < Routed < In Flight/Contingent < Live < Cancel/Replace
 *    Requested < any terminal);
 * 4. two different terminal statuses (e.g. Rejected vs Filled) with equal or
 *    missing timestamps, or two different same-rank working statuses, are a
 *    conflict: keep what we have and refetch the order from tastytrade.
 * Applies to anything with a status and an optional `updatedAt`.
 */
export function compareVersions(prev: { status: string; updatedAt?: number } | undefined, next: { status: string; updatedAt?: number }): 'take' | 'keep' | 'conflict' {
  if (!prev) return 'take'
  if (isTerminal(prev.status) && !isTerminal(next.status)) return 'keep'
  const a = prev.updatedAt
  const b = next.updatedAt
  if (a !== undefined && b !== undefined && a !== b) return b > a ? 'take' : 'keep'
  if (prev.status === next.status) return b !== undefined || a === undefined ? 'take' : 'keep'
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
  private orders = new Map<string, Order>()
  private emitTimer: ReturnType<typeof setTimeout> | null = null
  private resyncing: Promise<void> | null = null
  private resyncAgain = false
  private buffer: AccountMessage[] | null = null
  private disposed = false
  /** called when an order version conflicts (equal timestamps, different status) */
  onConflict?: (orderId: string) => void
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
    this.buffer = []
    try {
      const [balances, positions, orders] = await Promise.all([this.api.balances(acct), this.api.positions(acct), this.api.liveOrders(acct)])
      if (this.disposed) return
      const buffered = this.buffer
      this.buffer = null
      this.install(balances, positions, orders.orders, started)
      // Conflicts seen before this snapshot was requested are settled by it.
      for (const [k, at] of this.conflicts) if (at <= started) this.conflicts.delete(k)
      // Stream messages that arrived while REST was in flight were applied
      // already; replay them over the fresh snapshot so none is lost.
      for (const m of buffered) this.applyNow(m)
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

  private install(balances: Balances, positions: Position[], orders: Order[], started: number) {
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
      this.mergeOrder(o, 'rest')
    }
    // Working orders the live list no longer has, untouched since before the
    // resync started, are stale. Terminal ones age out in prune().
    for (const [id, o] of this.orders) {
      if (seen.has(id) || isTerminal(o.status)) continue
      if ((o.localAt ?? 0) < started) this.orders.delete(id)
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
   * (an ambiguous position being resynced), or undefined (H12).
   */
  get unavailable(): string | undefined {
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

  private mergeOrder(o: Order, source: OrderSource): boolean {
    if (o.accountNumber && o.accountNumber !== this.accountNumber) return false
    if (!o.id || o.id === 'undefined') return false
    const prev = this.orders.get(o.id)
    const verdict = compareOrder(prev, o)
    if (verdict === 'conflict') this.onConflict?.(o.id)
    if (verdict !== 'take') return false
    o.localAt = Date.now()
    this.orders.set(o.id, o)
    this.onOrder?.(o, source)
    return true
  }

  /** An order returned by an HTTP call (submit/replace/cancel ack). Never overrides newer stream state. */
  upsertOrder(raw: any): Order | undefined {
    if (!raw || typeof raw !== 'object') return undefined
    const o = mapOrder(raw)
    if (this.mergeOrder(o, 'ack')) this.emit()
    return this.orders.get(o.id)
  }

  /** An order fetched on purpose (reconciliation): same merge rules. */
  observeOrder(o: Order) {
    if (this.mergeOrder(o, 'rest')) this.emit()
  }

  private prune(now = Date.now()) {
    let terminal: Order[] = []
    for (const o of this.orders.values()) if (isTerminal(o.status)) terminal.push(o)
    for (const o of terminal) if ((o.updatedAt ?? o.localAt ?? now) < now - KEEP_TERMINAL_MS) this.orders.delete(o.id)
    terminal = terminal.filter((o) => this.orders.has(o.id))
    if (terminal.length > MAX_TERMINAL) {
      terminal.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
      for (const o of terminal.slice(MAX_TERMINAL)) this.orders.delete(o.id)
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
      orders: orders.map(({ localAt: _l, ...o }) => o),
      epoch: this.epoch || undefined,
      seq: this.seq,
      generation: this.generation,
      loaded: this.loaded
    }
  }

  order(id: string): Order | undefined {
    return this.orders.get(id)
  }

  workingOrders(): Order[] {
    return [...this.orders.values()].filter((o) => !isTerminal(o.status))
  }

  findOrderByExternalId(ext: string): Order[] {
    const out: Order[] = []
    for (const o of this.orders.values()) if (o.externalIdentifier === ext) out.push(o)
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
