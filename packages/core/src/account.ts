import type { Account, AccountSnapshot, Balances, ClosedGain, LegKnown, Order, OrderLeg, OrderStatus, Position } from './types'
import { mapBalances, mapOrder, mapPosition, type TastyApi } from './api/tasty'
import { executedLeg, executedOf, filledOf, fillsCover, isDone, isTerminal, orderStatus, QTY_EPS, sameAction, sameLeg, workingRank, type OrderVersion } from './orderStatus'
import type { AccountMessage } from './stream/accountStreamer'
import type { SymbolResolver } from './symbolResolver'
import { newYorkDate, realizedToday } from './pnl'
import { PROGRESS, UNREAD, unreadOf } from './unread'

/** Keep terminal orders this long, and at most this many. */
const KEEP_TERMINAL_MS = 24 * 3600_000
const MAX_TERMINAL = 500
/** A deleted position stays deleted against older updates for this long. */
const TOMBSTONE_MS = 15 * 60_000
/** Stream messages held while a REST resync is in flight; overflow forces another resync. */
const MAX_BUFFER = 5000
/** How long a position report may take to follow the fill it is about, before the positions are read; fills in that time share one read. */
const POSITION_WAIT_MS = 1000
/** The wait after a read that settled nothing doubles from the first to the second. */
const REREAD_MS = [2000, 60_000]
/** A read that dates a position before its fill, or contradicts its last report, is not believed until this long after the fill, or after the first that did. */
const POSITION_LAG_MS = 60_000

const rank = (s?: string) => (isTerminal(s) ? 10 : workingRank(s))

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

export const legName = (l: Pick<OrderLeg, 'action' | 'symbol'>) => `${l.action} ${l.symbol}`

/** What a report says an order's legs are for, if that can be read. Legs of the same name count together. */
export function legsOf(o: Order): LegKnown[] {
  const legs = new Map<string, LegKnown>()
  if (unreadOf(o, ['legs']).length) return []
  for (const { action, symbol, instrumentType, quantity } of o.legs) {
    if (!action || !symbol) return []
    const same = legs.get(legName({ action, symbol }))
    legs.set(legName({ action, symbol }), { action, symbol, instrumentType, quantity: quantity + (same?.quantity ?? 0) })
  }
  return [...legs.values()]
}

/**
 * A report with every leg it leaves without an action, symbol or instrument type
 * under its full name: an order's legs never change, so it is the one known leg that the report
 * doesn't name and that fits what it does say. If several fit, or none is known,
 * one without its action or symbol stays unnamed, and nothing it says executed counts (`executedLeg`). The
 * order stays in doubt either way: what could not be read is still marked.
 */
function identified(o: Order, known: readonly LegKnown[]): Order {
  // `Sell` and `Sell to Close` are one leg: the longer name is the full one.
  const named = known.filter((k) => k.symbol).sort((a, b) => b.action.length - a.action.length).filter((k, i, all) => !all.slice(0, i).some((x) => sameLeg(x, k)))
  let legs = o.legs
  for (;;) {
    const left = named.filter((k) => !legs.some((l) => sameLeg(l, k)))
    const fits = legs.map((l) =>
      l.action && l.symbol ? [] : left.filter((k) => (!l.symbol || l.symbol === k.symbol) && (!l.action || sameAction(l.action, k.action)) && (!l.instrumentType || !k.instrumentType || l.instrumentType === k.instrumentType))
    )
    const at = fits.findIndex((f, i) => f.length === 1 && !fits.some((x, n) => n !== i && x.length === 1 && x[0] === f[0]))
    if (at < 0) break
    const [{ action, symbol }] = fits[at]
    legs = legs.map((l, i) => (i === at ? { ...l, action, symbol } : l))
  }
  legs = legs.map((l) => {
    const type = l.instrumentType ? undefined : known.find((k) => k.instrumentType && sameLeg(l, k))?.instrumentType
    return type ? { ...l, instrumentType: type } : l
  })
  if (legs.every((l, i) => l === o.legs[i])) return o
  // Which symbol it is in was not said: it holds back sends in every one, as before (`uncertainIn`).
  return { ...o, legs, [UNREAD]: [...unreadOf(o), ...(o.legs.some((l, i) => !l.symbol && legs[i].symbol) ? ['symbol'] : [])] }
}

/** The legs that a known one is about. One without a symbol says what all of them together are for. */
const about = (k: LegKnown, legs: readonly LegKnown[]) => legs.filter((l) => !k.symbol || sameLeg(l, k))
const inAll = (legs: readonly LegKnown[]) => legs.reduce((a, l) => a + l.quantity, 0)

/** How a report falls short of the legs an order is known to have, if it does: those never change. */
function lacks(o: Order, known: readonly LegKnown[]): string | undefined {
  const cannot = unreadOf(o, ['legs', 'quantity', 'instrument-type'])
  if (known.length && cannot.length) return `one can't be read (${cannot.join(', ')})`
  const legs = legsOf(o)
  for (const k of known) {
    const as = about(k, legs)
    const quantity = inAll(as)
    const name = k.symbol ? legName(k) : 'all of it'
    if (!as.length) return `one leaves out ${name}`
    const other = as.find((l) => k.instrumentType && l.instrumentType && l.instrumentType !== k.instrumentType)
    if (other) return `${name} is ${other.instrumentType} in one and ${k.instrumentType} in another`
    if (quantity < k.quantity - QTY_EPS) return `${name} is for ${quantity} in one and ${k.quantity} in another`
  }
  return undefined
}

/** A report that is the account's record of an order, marked with what the reports disagree in and the known legs it leaves out, or has as another type. */
function inDoubt(o: Order, uncertain: string, known: readonly LegKnown[]): Order {
  const same = (k: LegKnown) => (l: LegKnown) => sameLeg(l, k) && (l.instrumentType || k.instrumentType) === (k.instrumentType || l.instrumentType)
  const legs = legsOf(o)
  const missing = known.filter((k, i) => k.symbol && !legs.some(same(k)) && !known.slice(0, i).some(same(k))).map(({ placed: _p, ...l }) => l)
  for (const k of known) {
    const as = about(k, [...legs, ...missing])
    if (!k.symbol && (!as.length || inAll(as) < k.quantity - QTY_EPS)) missing.push(k)
  }
  return { ...o, uncertain, missingLegs: missing.length ? missing : undefined }
}

/** What two reports of the same moment must agree on. One that leaves a term out does not disagree. */
const TERMS = { orderType: 'the order type', timeInForce: 'the time in force', price: 'the price', priceEffect: 'debit or credit', stopTrigger: 'the stop price', gtcDate: 'the date', complexOrderId: 'the group', cancellable: 'whether it can be cancelled', editable: 'whether it can be changed' } as const

function differ(a: Order, b: Order): string | undefined {
  const term = (Object.keys(TERMS) as (keyof typeof TERMS)[]).find((f) => (a[f] ?? b[f]) !== (b[f] ?? a[f]))
  return term && `they differ in ${TERMS[term]}`
}

/** How an older report of a working order says something else than the record, when the order can't have got from there to here by working on. */
function unlike(now: Order, before: Order): string | undefined {
  const cannot = unreadOf(before)
  if (cannot.length) return `the last answer can't be read (${cannot.join(', ')})`
  if (rank(before.status) < rank(now.status)) return undefined
  return before.status === now.status ? differ(now, before) : `the last answer, dated before another report, says it is now ${before.status}`
}

/** All that a decision to send reads in a report, to tell whether two say the same. */
const sayings = (o: Order) => JSON.stringify([o.status, ...Object.keys(TERMS).map((f) => o[f as keyof typeof TERMS]), unreadOf(o), o.legs.map((l) => [legName(l), l.quantity, l.remainingQuantity, l.action && l.symbol ? executedLeg(o.status, l) : filledOf(l)].join(' ')).sort()])

/** What an order version shows as executed, per leg it names. */
export function executedLegs(o: Order): LegFilled[] {
  const legs = new Map<string, number>()
  for (const l of o.legs) if (l.action && l.symbol) legs.set(legName(l), (legs.get(legName(l)) ?? 0) + executedLeg(o.status, l))
  return [...legs].map(([leg, filled]) => ({ leg, filled }))
}

/** An order version with the executions on record, where the version itself shows less: also those of a leg it leaves out. */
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
  const left = o.missingLegs?.map((l) => {
    // On record under each action it was reported with, which can say more than the one that was sent. All are the same fills: they count once.
    const names = [...missing.keys()].filter((n) => n.endsWith(` ${l.symbol}`) && sameAction(n.slice(0, -l.symbol.length - 1), l.action))
    const filled = Math.max(0, ...names.map((n) => missing.get(n)!))
    if (filled <= QTY_EPS) return l
    changed = true
    for (const n of names) missing.delete(n)
    return { ...l, filled }
  })
  return changed ? { ...o, legs, ...(left && { missingLegs: left }) } : o
}

/** Does a version show at least the executions of the other? */
const showsAll = (a: Order, b: Order) => {
  const shows = executedLegs(a)
  return executedLegs(b).every((x) => x.filled <= (shows.find((y) => y.leg === x.leg)?.filled ?? 0) + QTY_EPS)
}

/** What an order is, and a report may leave out. That means not said, never gone. */
const FACTS = ['complexOrderId', 'complexOrderTag', 'replacesOrderId', 'externalIdentifier', 'gtcDate', 'beforeUpgrade'] as const

/** A report of an order with the `FACTS` that are known otherwise and it leaves out. */
function withFacts(o: Order, by: Order | undefined): Order {
  const facts = by ? FACTS.filter((f) => (o[f] ?? undefined) === undefined && (by[f] ?? undefined) !== undefined) : []
  return facts.length ? { ...o, ...Object.fromEntries(facts.map((f) => [f, by![f]])) } : o
}

/** For a store without a server: its orders end with it. */
class OrderMemory implements OrderBook {
  private orders = new Map<string, Map<string, number>>()
  private sizes = new Map<string, Map<string, LegKnown>>()
  of(orderId: string): LegFilled[] {
    return [...(this.orders.get(orderId) ?? [])].map(([leg, filled]) => ({ leg, filled }))
  }
  legs(o: Order): LegKnown[] {
    return [...(this.sizes.get(o.id)?.values() ?? [])]
  }
  raise(o: Order): boolean {
    const sizes = this.sizes.get(o.id) ?? new Map<string, LegKnown>()
    for (const l of legsOf(o)) if (l.quantity >= (sizes.get(legName(l))?.quantity ?? 0)) sizes.set(legName(l), l)
    this.sizes.set(o.id, sizes)
    const known = this.orders.get(o.id) ?? new Map<string, number>()
    const more = executedLegs(o).filter((l) => l.filled > (known.get(l.leg) ?? 0))
    for (const { leg, filled } of more) known.set(leg, filled)
    this.orders.set(o.id, known)
    return more.length > 0
  }
}

/** What there is to doubt about an order. A first report may be unreadable even before there is an earlier one to disagree with. */
export const doubtOf = (o: Order): string | undefined => o.uncertain || (!o.legs.length ? 'legs unknown' : o.legs.some((l) => !l.action || !l.symbol) ? "a leg's action or symbol is not known" : undefined)

/** An order as everyone sees it (`orderStatus`), without what only this store needs. One that filled was not rejected. */
function shown({ localAt: _l, settled: _s, beforeUpgrade: _b, cancelSaid: _c, ...o }: Order): Order {
  const uncertain = doubtOf(o)
  if (uncertain) o.uncertain = uncertain
  const status = orderStatus(o) as Order['status']
  return { ...o, status, rejectReason: status === 'Filled' ? undefined : o.rejectReason }
}

/**
 * An order in the list that the apps and the agents get. One that has ended can
 * never be cancelled, whatever the report says. One that has not
 * keeps its Cancel unless tastytrade said that it can't be cancelled: leaving
 * that out is no such report, and a no to one status (`Cancel Requested`) is none
 * to the next. What is decided before a send goes by the report itself.
 */
function inList(o: Order): Order {
  const s = shown(o)
  const no = o.cancelSaid?.can === false && o.cancelSaid.status === o.status
  return { ...s, cancellable: !isDone(s) && !no }
}

/** Do two versions of an order show the same status and the same fills? */
const sameState = (a: Order, b: Order) => a.status === b.status && showsAll(a, b) && showsAll(b, a)

/**
 * THE order-version merge policy, shared by the account store and intent
 * reconciliation (finding H9). Monotonic:
 * 1. terminal (Filled, Cancelled, Expired, Rejected, Removed, Partially
 *    Removed) beats working, whatever the timestamps say and whichever came
 *    first: an order that ended never works again;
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
  if (isTerminal(prev.status) !== isTerminal(next.status)) return isTerminal(next.status) ? 'take' : 'keep'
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

/** A store's record of an order, with all it takes to judge the next report by it. */
export interface SavedOrder {
  order: Order
  /** the newest updated-at in any version of it, taken or not */
  newest?: number
  /** tastytrade confirmed its size */
  sized?: boolean
  /** of one that tastytrade says it does not have: since when */
  goneAt?: number
}

/** What is known of an account's orders for good. A store reads and writes it; on the server it outlives every store. */
export interface OrderBook {
  /** what each leg of an order executed: it only goes up */
  of(orderId: string): LegFilled[]
  /** the legs an order has, each for the most it was ever reported for; 0 for one only known from our own request */
  legs(o: Order): LegKnown[]
  /** Take in what a report says for good, whichever version of the order it is: its legs and what they executed. True when that grew. */
  raise(o: Order): boolean
  /** the copy of the store's record */
  save?(o: SavedOrder): void
  load?(orderId: string): SavedOrder | undefined
  /** the orders that other sends may depend on, reported again or not: every one that is `uncertain` or had not ended */
  open?(): string[]
}

/** A position whose latest version can't be read: shown as it last was, and marked. */
const cannotRead = (p: Position, prev: Position | undefined): Position => ({ ...(prev ?? p), updatedAt: p.updatedAt ?? prev?.updatedAt, [UNREAD]: p[UNREAD] })

/** The position in a symbol among an account's: 0 when there is none, undefined when what is there can't be read. */
export function positionIn(positions: Position[], symbol: string): number | undefined {
  if (positions.some((p) => p[UNREAD] && (p.symbol === symbol || p[UNREAD].includes('symbol')))) return undefined
  return positions.find((p) => p.symbol === symbol)?.quantity ?? 0
}

/** Why a position may not be what it is shown as: more executed in it, or its last report can't be read. */
interface Doubt {
  /** a report of the position dated then or later has it right; undefined: only a read settles it */
  by?: number
  /** when the last fill was */
  filledAt?: number
  /** markSeq and the time it was heard: a read asked for before settles nothing */
  mark: number
  heard: number
}

/** The last report of a position that counted. */
interface PositionReport {
  /** markSeq when it came */
  heard: number
  version?: number
  /** 0: closed; undefined: it did not say */
  quantity?: number
  /** when the reads that contradict it began to */
  against?: number
}

/** In doubt (`uncertain`) because of a list, and no report of it. */
export const LEFT_OUT = 'the last list of live orders leaves it out'

interface Tomb {
  at: number
  /** updated-at of the deleting message */
  version?: number
}

const isFutures = (p: Position) => p.instrumentType === 'Future' || p.instrumentType === 'Future Option'
/** Its prices can be asked for, and a point of a future or its option is known in dollars. */
const isLookedUp = (p: Position) => !!p.streamerSymbol && (p.multiplier !== undefined || !isFutures(p))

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
  /** counts requests for the positions */
  private positionsAsked = 0
  /** the answer to the latest of them that was answered */
  private lastRead: { asked: number; positions: Position[] } | undefined
  /** the readMark of the read that the positions are from */
  private positionsAt = 0
  /** what the stream last said of each position, by symbol, until a read that has it otherwise is believed */
  private reports = new Map<string, PositionReport>()
  /** positions, by symbol, that are not current until a newer report or a read says what they are */
  private doubts = new Map<string, Doubt>()
  /** the latest fill heard of in each symbol, and the order it was of */
  private lastFills = new Map<string, { order: string; at: number }>()
  /**
   * What closed positions realized, by symbol, for the day's P/L only: nothing
   * that decides on a send reads it, and it changes nothing of `positions`.
   * `heard`: markSeq when the stream said it; undefined: it is from a read.
   */
  private closed = new Map<string, ClosedGain & { updatedAt?: number; heard?: number }>()
  /** markSeq when the last good read of them was asked for, and when one may last have been missed */
  private closedRead = 0
  private closedMissed = 0
  private closedDue = false
  private closedReading = false
  private closedFails = 0
  private closedRetry: ReturnType<typeof setTimeout> | undefined
  /** positions, by key, whose contract could not be looked up yet (see lookAgain) */
  private lookupsFailed = new Set<string>()
  private lookupTries = 0
  private lookupRetry: ReturnType<typeof setTimeout> | undefined
  private nextReread: { at: number; timer: ReturnType<typeof setTimeout> } | undefined
  private rereading = false
  /** reads since the last doubt that did not settle everything */
  private rereads = 0
  /** positions whose stream history is ambiguous (closed, then reopened without timestamps): key -> when */
  private conflicts = new Map<string, number>()
  /** Tastytrade's own last report of each order. What executed is `fills`: read an order with `known`. */
  private orders = new Map<string, Order>()
  /**
   * Orders not listed: id -> the last version, so a late or stale answer cannot
   * undo what it showed. `left`: when it left the list (markSeq); undefined for
   * one that never was on it, which only a late read has shown so far. One that
   * isn't in memory comes back here as it was saved (`mine`).
   */
  private dropped = new Map<string, { order: Order; at: number; left?: number }>()
  /** the newest updated-at in any version of an order, taken or not: id -> it */
  private newest = new Map<string, number>()
  /**
   * Orders reported in two states with nothing to order them: id -> the two,
   * and the last read that counts towards settling it. Only mergeOrder settles
   * one: it outlives the order's removal from the list.
   */
  private orderConflicts = new Map<string, { kept?: string; other?: string; read?: Order }>()
  /** counts reads, reports, removals and complete resyncs (see readMark) */
  private markSeq = 0
  /** markSeq of the latest complete resync: a read asked for before it cannot list an order it left out */
  private listedSeq = 0
  /** the readMark when that resync was asked for: a read asked for since is no older than its list (see openOrders) */
  private listAsked = 0
  /** the readMark of the latest read of an order that nothing newer contradicts: id -> it */
  private readAt = new Map<string, number>()
  /** when (markSeq) the stream or an acknowledgement last changed an order: id -> it */
  private heard = new Map<string, number>()
  /**
   * What was last heard of an order in any report that is not an older one,
   * and when (markSeq): that, anything else before it, and the first report of
   * it. A read settles something only if nothing else was heard since it was
   * asked for. id -> it
   */
  private lastWord = new Map<string, { says: string; at: number; other: number; first: number }>()
  /** when (markSeq) the reports of an order last began to conflict or to disagree: a read asked for before settles nothing. id -> it */
  private unclearAt = new Map<string, number>()
  /** those a list left out, until `answers` in mergeOrder */
  private leftOut = new Set<string>()
  /** Orders tastytrade confirmed the size of: it said Filled, or a read asked for after everything else heard of it said for how much it is. */
  private sized = new Set<string>()
  private emitTimer: ReturnType<typeof setTimeout> | null = null
  private resyncing: Promise<void> | null = null
  private resyncAgain = false
  private buffer: AccountMessage[] | null = null
  private disposed = false
  /** called once when an order's reports start to conflict (equal timestamps, different status) or to disagree (`uncertain`) */
  onUnclear?: (orderId: string) => void
  /** a list, not a report of it, changed what is known of an order, or that was settled */
  onList?: (o: Order) => void
  fills: OrderBook = new OrderMemory()
  /** every accepted order change (used by the reconciler) */
  onOrder?: (o: Order, source: OrderSource) => void

  constructor(
    readonly accountNumber: string,
    private api: TastyApi,
    private resolver: SymbolResolver,
    private accountsList: () => Account[],
    private onChange: (s: AccountSnapshot) => void
  ) {}

  /** A new full refresh can take the place of a pending retry after a stream drop. */
  onResync?: (run: Promise<void>) => void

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
    this.onResync?.(this.resyncing)
    return this.resyncing
  }

  get resyncInFlight() {
    return this.resyncing !== null
  }

  private async doResync() {
    const acct = this.accountNumber
    const started = Date.now()
    // Its own mark tells the reads asked for since from those before.
    const asOf = ++this.markSeq
    this.buffer = []
    try {
      const [balances, positions, orders] = await Promise.all([this.api.balances(acct), this.api.positions(acct), this.api.liveOrders(acct)])
      if (this.disposed) return
      const buffered = this.buffer
      this.buffer = null
      this.install(balances, positions, orders.orders, asOf)
      void this.readClosed()
      // Conflicts seen before this snapshot was requested are settled by it.
      for (const [k, at] of this.conflicts) if (at <= started) this.conflicts.delete(k)
      // Stream messages that arrived while REST was in flight were applied
      // already; replay them over the fresh snapshot so none is lost. Not the
      // orders: the snapshot was merged into those, and a version heard twice
      // would count as new evidence in a conflict. Nor the positions: those reported since stayed.
      for (const m of buffered) if (m.type !== 'Order' && m.type !== 'CurrentPosition') this.applyNow(m)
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

  private install(balances: Balances, positions: Position[], orders: Order[], asOf: number) {
    if (!this.balances || (ts(balances.updatedAt) ?? Infinity) >= (ts(this.balances.updatedAt) ?? 0)) this.balances = balances
    this.installPositions(positions, asOf)
    this.installOrders(orders, asOf, true)
  }

  /** A complete live list. Only a full account resync invalidates outstanding reads. */
  installOrders(orders: Order[], asOf: number, resync = false) {
    if (this.disposed) return
    for (const o of orders) {
      if (this.mergeOrder(o, 'rest', asOf) && !resync) this.emit()
    }
    if (resync) {
      // The first list of a session is asked about all that was working in the one before, too.
      if (!this.listedSeq) for (const id of this.fills.open?.() ?? []) this.relist(id)
      this.listedSeq = ++this.markSeq
      this.listAsked = asOf
    }
    this.checkList(orders, asOf)
  }

  /**
   * Put back an order as it was saved, its doubt included, unless that says it
   * ended, that tastytrade does not have it, or only what an older server kept
   * (`fillRecords`) and no report since.
   */
  private relist(id: string) {
    const o = this.mine(id)
    if (!o || this.orders.has(id) || isTerminal(o.status) || o.notFound) return
    if (o.beforeUpgrade && !o.legs.length && !unreadOf(o, ['legs']).length) return
    this.dropped.delete(id)
    this.orders.set(id, o)
  }

  /**
   * A complete list of the live orders ends none that it leaves out: whether
   * one ended, or the list is wrong, only tastytrade's answer about that order
   * says. It is in doubt until then. One heard of since the list was asked for
   * (`asOf`) is newer than it. Terminal ones age out in prune().
   */
  checkList(live: Order[], asOf: number) {
    if (this.disposed) return
    const listed = new Set(live.map((o) => o.id))
    for (const [id, o] of this.orders) {
      if (listed.has(id) || isTerminal(o.status) || (this.heard.get(id) ?? 0) >= asOf) continue
      this.unclearAt.set(id, ++this.markSeq)
      this.leftOut.add(id)
      if (o.uncertain) continue
      this.mark(id, { ...o, uncertain: LEFT_OUT })
      this.onUnclear?.(id)
    }
  }

  /** Tastytrade has no such order, asked for at `asOf`: one that a list left out is gone. */
  notFound(id: string, asOf: number) {
    const o = this.disposed ? undefined : this.mine(id)
    if (o?.uncertain !== LEFT_OUT || asOf < Math.max(this.unclearAt.get(id) ?? 0, this.heard.get(id) ?? 0)) return
    this.leftOut.delete(id)
    this.dropOrder(id)
    const gone = this.dropped.get(id)
    if (gone) gone.at = Date.now()
    this.mark(id, { ...o, uncertain: undefined, notFound: true })
  }

  private save(order: Order) {
    const { id } = order
    this.fills.save?.({ order, newest: this.newest.get(id) || undefined, sized: this.sized.has(id) || undefined, goneAt: order.notFound ? this.dropped.get(id)?.at : undefined })
  }

  private mark(id: string, order: Order) {
    const gone = this.dropped.get(id)
    if (gone) gone.order = order
    else this.orders.set(id, order)
    this.save(order)
    this.onList?.(this.known(order))
    this.emit()
  }

  /** Take in a read of the positions, unless they are from one asked for later. */
  private installPositions(positions: Position[], asOf: number) {
    if (asOf < this.positionsAt) return
    this.positionsAt = asOf
    this.unconfirmed()
    const stays = new Set([...this.reports.keys()].filter((symbol) => this.reportStays(symbol, positions, asOf)))
    const next = new Map([...this.positions].filter(([, p]) => stays.has(p.symbol)))
    for (const p of positions) {
      const prev = this.positions.get(p.key)
      if (stays.has(p.symbol)) {
        // Still where a size its report left out comes from.
        if (prev && prev.instrumentType === p.instrumentType) prev.multiplier ??= p.multiplier
        continue
      }
      // Only a read with a date can be earlier.
      if (prev?.updatedAt !== undefined && p.updatedAt !== undefined && prev.updatedAt > p.updatedAt) {
        next.set(p.key, prev)
        continue
      }
      // A deletion heard before it was asked for is in it (REST is authoritative).
      this.tombstones.delete(p.key)
      this.keepContract(p, prev)
      next.set(p.key, p[UNREAD] ? cannotRead(p, prev) : { ...p, updatedAt: p.updatedAt ?? prev?.updatedAt })
      if (p[UNREAD] && !this.doubts.has(p.symbol)) this.doubtPosition(p.symbol, { by: p.updatedAt })
    }
    let gone = [...this.positions].some(([key, p]) => p.quantity !== 0 && !next.has(key))
    this.positions = next
    for (const [symbol, d] of this.doubts) {
      if (d.mark > asOf || stays.has(symbol) || next.get(`${this.accountNumber}|${symbol}`)?.[UNREAD] || positionIn(positions, symbol) === undefined) continue
      const at = positions.find((p) => p.symbol === symbol)?.updatedAt
      if (at === undefined || at >= (d.filledAt ?? 0) || Date.now() - d.heard > POSITION_LAG_MS) {
        this.doubts.delete(symbol)
        // Opened and closed again between two reads, it was never here to be gone.
        gone ||= !this.quantityOf(symbol)
      }
    }
    if (gone) {
      this.closedMissed = ++this.markSeq
      void this.readClosed()
    }
  }

  /** Read what the closed positions realized, again until it works. Nothing waits for it. */
  private async readClosed(): Promise<void> {
    this.closedDue = true
    if (this.closedReading || this.disposed) return
    clearTimeout(this.closedRetry)
    this.closedReading = true
    let read = true
    while (read && this.closedDue && !this.disposed) {
      this.closedDue = false
      const asOf = ++this.markSeq
      try {
        // Asking before tastytrade's Retry-After is over would only make the account's own reads wait longer.
        if (Date.now() < (this.api.t.retryAt ?? 0)) throw new Error('Too many requests')
        const closed = await this.api.closedPositions(this.accountNumber)
        if (!this.disposed) this.installClosed(closed, asOf)
      } catch {
        read = false
      }
    }
    this.closedReading = false
    if (this.disposed) return
    if (read) this.closedFails = 0
    else {
      if (this.closedRead > this.closedMissed) {
        this.closedMissed = ++this.markSeq
        this.emit()
      }
      const wait = Math.min(REREAD_MS[0] * 2 ** this.closedFails++, REREAD_MS[1])
      this.closedRetry = setTimeout(() => void this.readClosed(), Math.max(wait, (this.api.t.retryAt ?? 0) - Date.now()))
    }
  }

  private installClosed(positions: Position[], asOf: number) {
    const before = JSON.stringify(this.closedToday())
    // The stream may be ahead of the read: what it said stays unless the read is as new.
    const next = new Map([...this.closed].filter(([, c]) => c.heard && realizedToday(c) !== 0))
    for (const p of positions) {
      const said = next.get(p.symbol)
      if (!said || (said.heard! < asOf && !((p.updatedAt ?? Infinity) < (said.updatedAt ?? 0)))) next.set(p.symbol, this.closedGain(p))
    }
    this.closed = next
    this.closedRead = asOf
    if (JSON.stringify(this.closedToday()) !== before) this.emit()
  }

  private closedGain(p: Position, heard?: number) {
    const realizedDayGainDate = p.realizedDayGainDate ?? newYorkDate(p.updatedAt ?? Date.now())
    return { symbol: p.symbol, realizedDayGain: p[UNREAD] ? undefined : p.realizedDayGain, realizedDayGainDate, updatedAt: p.updatedAt, heard }
  }

  /** One that is held again counts in its position. */
  private closedToday(): AccountSnapshot['closedToday'] {
    const gains = [...this.closed.values()].filter((c) => realizedToday(c) !== 0 && !this.quantityOf(c.symbol))
    return {
      gains: gains.map(({ symbol, realizedDayGain, realizedDayGainDate }) => ({ symbol, realizedDayGain, realizedDayGainDate })),
      complete: this.closedRead > this.closedMissed
    }
  }

  /**
   * Does a position stay as last reported, whatever this read says? Yes if the
   * read was asked for before. Yes, in doubt, if it contradicts the report and
   * isn't later (without the position: no later fill is known), until the
   * reads have done so for POSITION_LAG_MS: what they still say then is so.
   */
  private reportStays(symbol: string, positions: Position[], asOf: number): boolean {
    const report = this.reports.get(symbol)!
    const says = positionIn(positions, symbol)
    if (says === report.quantity) report.against = undefined
    if (says === report.quantity || says === undefined || report.quantity === undefined) return report.heard > asOf
    if (report.heard <= asOf) {
      const read = positions.find((p) => p.symbol === symbol)
      const at = read ? read.updatedAt : this.lastFills.get(symbol)?.at
      const later = at !== undefined && report.version !== undefined && at > report.version
      if (later || Date.now() - (report.against ??= Date.now()) > POSITION_LAG_MS) return !this.reports.delete(symbol)
    }
    if (!this.doubts.has(symbol)) this.doubtPosition(symbol, {})
    return true
  }

  /** An order executed more than was known: each position it is in is in doubt until a report newer than the fill, or a read asked for since, has it. */
  private executedMore(o: Order, legs: readonly LegKnown[]) {
    const filled = this.fills.of(o.id)
    for (const symbol of new Set(legs.filter((k) => k.symbol && filled.some((f) => f.leg === legName(k) && f.filled > QTY_EPS)).map((k) => k.symbol))) {
      const said = o.legs.filter((l) => l.symbol === symbol)
      const times = said.flatMap((l) => (l.fills ?? []).map((f) => ts(f.time) ?? NaN))
      // NaN when a fill has no time. One the report does not list may be later than the others.
      const last = said.every((l) => fillsCover(o.status, l)) ? Math.max(...times) : NaN
      const filledAt = Number.isFinite(last) ? last : undefined
      // A report is dated when tastytrade made it, somewhat after its fill: with another fill close by, of this
      // order or of another one, it may have only the first of them. Then only a read settles it.
      const near = (t: number) => Math.abs(last - t) < POSITION_WAIT_MS
      const before = this.lastFills.get(symbol)
      const alone = times.filter(near).length === 1 && !(before && before.order !== o.id && near(before.at))
      if (filledAt !== undefined && !(before && before.at > filledAt)) this.lastFills.set(symbol, { order: o.id, at: filledAt })
      this.doubtPosition(symbol, { filledAt, by: alone ? filledAt : undefined })
    }
  }

  private doubtPosition(symbol: string, d: Pick<Doubt, 'by' | 'filledAt'>) {
    const was = this.doubts.get(symbol)
    this.doubts.set(symbol, {
      by: d.by === undefined || (was && was.by === undefined) ? undefined : Math.max(d.by, was?.by ?? 0),
      filledAt: Math.max(d.filledAt ?? 0, was?.filledAt ?? 0) || undefined,
      mark: ++this.markSeq,
      heard: Date.now()
    })
    this.rereads = 0
    this.rereadIn(POSITION_WAIT_MS)
    if (this.positions.has(`${this.accountNumber}|${symbol}`)) this.emit()
  }

  /** The positions still in doubt, once the reports that came in are counted. */
  private unconfirmed(): Map<string, Doubt> {
    for (const [symbol, { by }] of this.doubts) {
      const key = `${this.accountNumber}|${symbol}`
      const p = this.positions.get(key)
      const at = p ? p.updatedAt : this.tombstones.get(key)?.version
      if (!p?.[UNREAD] && by !== undefined && at !== undefined && at >= by) this.doubts.delete(symbol)
    }
    return this.doubts
  }

  private rereadIn(wait: number) {
    const at = Date.now() + wait
    if (this.disposed || this.rereading || (this.nextReread && this.nextReread.at <= at)) return
    clearTimeout(this.nextReread?.timer)
    this.nextReread = { at, timer: setTimeout(() => void this.reread(), wait) }
  }

  /** Read the positions again while any is in doubt. A read that fails changes nothing. */
  private async reread() {
    this.nextReread = undefined
    if (!this.unconfirmed().size) return
    this.rereading = true
    this.rereads++
    const asOf = ++this.markSeq
    try {
      const positions = await this.api.positions(this.accountNumber)
      if (this.disposed) return
      if (positions.some((p) => p.accountNumber !== this.accountNumber)) throw new Error('positions of another account')
      this.installPositions(positions, asOf)
      await this.annotate([...this.positions.values()])
      this.emit()
    } catch {
      /* read again */
    } finally {
      this.rereading = false
    }
    if (this.unconfirmed().size) this.rereadIn(this.rereads ? Math.min(REREAD_MS[0] * 2 ** (this.rereads - 1), REREAD_MS[1]) : POSITION_WAIT_MS)
  }

  /**
   * Is this position version older than a deletion we saw?
   * Callers handle the ambiguous case (no versions to compare) themselves.
   */
  private deadByTombstone(p: Position): boolean {
    const t = this.tombstones.get(p.key)
    if (!t) return false
    if (Date.now() - t.at > TOMBSTONE_MS) {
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
    for (const [id, c] of this.orderConflicts) return `Order ${id} was reported as both ${c.kept ?? 'unknown'} and ${c.other ?? 'unknown'}, and tastytrade has not settled which is right`
    if (!this.conflicts.size) return undefined
    const keys = [...this.conflicts.keys()].map((k) => k.split('|')[1]).join(', ')
    return `Position ${keys} is ambiguous (closed and reopened without timestamps); resyncing it from tastytrade`
  }

  /** A reported size belongs to this exact contract, never to its underlying or another strike. */
  private keepContract(p: Position, prev: Position | undefined) {
    if (prev && prev.instrumentType === p.instrumentType) {
      p.streamerSymbol = prev.streamerSymbol
      p.multiplier ??= prev.multiplier
    }
    p.multiplier ??= this.lastRead?.positions.find((r) => r.key === p.key && r.instrumentType === p.instrumentType)?.multiplier
  }

  /**
   * Attach streamer symbols so clients can subscribe marks. A contract whose
   * lookup failed stays without one, and so without a price: `lookAgain` asks
   * for it, and nothing else waits for that.
   */
  private async annotate(ps: Position[], again = false) {
    await Promise.all(
      ps.map(async (p) => {
        if (isLookedUp(p) || (!again && this.lookupsFailed.has(p.key))) return
        try {
          const inst = await this.resolver.resolveTyped(p.symbol, p.instrumentType)
          p.streamerSymbol = inst.streamerSymbol
          // The equity option resolver assumes 100. Only futures look up actual contract terms.
          const size = inst.multiplier
          if (isFutures(p) && inst.symbol === p.symbol && inst.instrumentType === p.instrumentType && size !== undefined && Number.isFinite(size) && size > 0) p.multiplier ??= size
        } catch {
          // A stock is quoted under its own symbol; no other contract is.
          if (p.instrumentType === 'Equity') p.streamerSymbol = p.symbol
        }
        if (isLookedUp(p)) this.lookupsFailed.delete(p.key)
        else this.lookupsFailed.add(p.key)
      })
    )
    this.lookLater()
  }

  private lookLater() {
    if (this.disposed || this.lookupRetry || !this.lookupsFailed.size) return
    const wait = Math.min(REREAD_MS[0] * 2 ** this.lookupTries++, REREAD_MS[1])
    this.lookupRetry = setTimeout(() => void this.lookAgain(), Math.max(wait, (this.api.t.retryAt ?? 0) - Date.now()))
  }

  /** Look up the contracts that are still not known, again until they are. */
  private async lookAgain() {
    const missing = () => [...this.positions.values()].filter((p) => !isLookedUp(p))
    const before = missing()
    await this.annotate(before, true)
    this.lookupRetry = undefined
    if (this.disposed) return
    // One may have been closed, or reported again, meanwhile.
    this.lookupsFailed = new Set(missing().map((p) => p.key))
    if (!this.lookupsFailed.size) this.lookupTries = 0
    this.lookLater()
    if (before.some(isLookedUp)) this.emit()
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
        const says = (quantity?: number) => this.reports.set(p.symbol, { heard: ++this.markSeq, version: p.updatedAt, quantity })
        if (p[UNREAD]) {
          // Neither closed nor what it was. Ask tastytrade (REST) which.
          says()
          this.positions.set(p.key, cannotRead(p, prev))
          this.doubtPosition(p.symbol, { by: p.updatedAt })
          void this.resync().catch(() => {})
          return true
        }
        if (p.quantity === 0) {
          this.tombstones.set(p.key, { at: Date.now(), version: p.updatedAt })
          says(0)
          const known = this.closed.get(p.symbol)
          const newer = !((p.updatedAt ?? Infinity) < (known?.updatedAt ?? 0))
          if (newer) this.closed.set(p.symbol, this.closedGain(p, ++this.markSeq))
          void this.readClosed()
          return this.positions.delete(p.key) || newer
        }
        const t = this.tombstones.get(p.key)
        if (t && Date.now() - t.at <= TOMBSTONE_MS && (p.updatedAt === undefined || t.version === undefined)) {
          // Closed, then reopened, with nothing to order the two: neither
          // version can be trusted. Ask tastytrade (REST) at once; until it
          // answers, the account is unavailable for trading (H12).
          this.conflicts.set(p.key, Date.now())
          says()
          this.tombstones.delete(p.key)
          void this.resync().catch(() => {})
          return true
        }
        if (this.deadByTombstone(p)) return false
        this.tombstones.delete(p.key)
        says(p.quantity)
        this.keepContract(p, prev)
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

  /** Does tastytrade still have to say what this order is: is it reported in two states at once, or `uncertain`? */
  unclear(id: string): boolean {
    return this.orderConflicts.has(id) || !!this.mine(id)?.uncertain
  }

  /**
   * Take it before asking for an order and pass it to observeOrder. Every one
   * is higher than the last: the answer counts as newer than every report,
   * removal and resync so far, and than the answer to any request before it.
   */
  get readMark(): number {
    return ++this.markSeq
  }

  /**
   * Merge one report of an order into the one record of it that everyone reads.
   * The record is always one of tastytrade's own reports: the latest, and
   * between two with the same status the one that names every leg the order is
   * known to have. Nothing is filled in but `FACTS`. Where the reports disagree
   * the record is marked `uncertain`. Returns whether anyone is shown a change.
   * What a read proves: one asked for after the last thing heard of the order
   * settles what is open about it. One that has the status go back needs a
   * second that agrees, and none makes an order that ended work again. One
   * asked for earlier settles nothing: it is news only if it says something
   * later or further along. One dated before what we have replaces nothing; the
   * record is in doubt then, unless the order may just have moved on since (`unlike`).
   * What never changes with time (each leg, its side, size and type) counts from
   * a report of any date: one that has it differently always puts it in doubt.
   * `asOf`: the readMark when it was asked for (none: it settles nothing).
   * `whole`: false for an order whose read is merged again once complete: it is
   * news like any other, but only the complete read settles a conflict.
   * `row`: from a list that can't answer for an order that the live list left out (`LEFT_OUT`).
   */
  private mergeOrder(report: Order, source: OrderSource, asOf = 0, whole = true, row = false): boolean {
    if (report.accountNumber && report.accountNumber !== this.accountNumber) return false
    if (!report.id || report.id === 'undefined') return false
    const listed = this.orders.get(report.id)
    const had = this.mine(report.id)
    // Made from what an older server kept, which wasn't its legs (`fillRecords`): no report left those out.
    const prev = had && !had.legs.length && !unreadOf(had, ['legs']).length ? { ...had, legs: legsOf(report).map((l) => ({ ...l, fills: [] })) } : had
    const gone = listed ? undefined : this.dropped.get(report.id)
    const known = [...this.fills.legs(report), ...(prev ? legsOf(prev) : [])]
    const o = identified(withFacts(report, prev), known)
    const legs = [...known, ...legsOf(o)]
    const grew = this.fills.raise(o)
    if (grew) this.executedMore(o, legs)
    // One of the two says that the order ended: that is so, whichever is older or lists more.
    const final = !!prev && isTerminal(prev.status) !== isTerminal(o.status)
    const late = final && isTerminal(prev.status)
    // An end is news whatever came before it.
    const before = final && !late ? 0 : (this.newest.get(o.id) ?? prev?.updatedAt ?? 0)
    const newest = late ? before : Math.max(before, o.updatedAt ?? 0)
    this.newest.set(o.id, newest)
    // Known to be older than something tastytrade already said about this order,
    // also when the version we hold has no timestamp: only its fills count.
    const older = (v: Order) => v.updatedAt !== undefined && v.updatedAt < newest
    const past = late || older(o)
    if (source === 'rest' && !past) this.readAt.set(o.id, Math.max(this.readAt.get(o.id) ?? 0, asOf))
    const word = this.lastWord.get(o.id)
    const says = sayings(o)
    // When anything else than this was last heard.
    const other = (word?.says === says ? word.other : word?.at) ?? 0
    const fresh = !past && asOf > 0 && asOf >= Math.max(other, this.unclearAt.get(o.id) ?? 0)
    const conflict = this.orderConflicts.get(o.id)
    // `agreed`: the read before it said the same.
    const read = whole && fresh && !!conflict
    const agreed = read && !!conflict.read && !older(conflict.read) && sameState(conflict.read, o)
    // What we kept may be dated before the last report that had its status.
    const compared = prev && past ? 'keep' : compareVersions(prev?.updatedAt && prev.status !== o.status && before ? { ...prev, updatedAt: before } : prev, o)
    const back = fresh && compared === 'keep' && o.status !== prev?.status
    // Two reads that agree are tastytrade's answer, also for the version we did not keep.
    const verdict = back || compared === 'conflict' ? (agreed ? 'take' : 'conflict') : compared
    const doubt = prev?.uncertain
    const short = lacks(o, legs)
    const wasShort = prev && lacks(prev, legs)
    const full = !short && rank(o.status) > 0 && !unreadOf(o).length
    if (!short && !unreadOf(o, ['legs', 'quantity']).length && (fresh || o.status === 'Filled')) this.sized.add(o.id)
    // Says whether an order that a list left out works: its own read, a list that has it, the stream, our own request, or its end from anywhere.
    const answers = !past && rank(o.status) > 0 && (verdict === 'take' || (verdict === 'keep' && o.status === prev?.status)) && (source !== 'rest' || isTerminal(o.status) || (fresh && whole && !row))
    const omitted = doubt === LEFT_OUT || this.leftOut.has(o.id)
    if (answers) this.leftOut.delete(o.id)
    // The answer that ends a doubt.
    const clears = !!doubt && full && verdict !== 'conflict' && (doubt === LEFT_OUT || fresh) && (omitted ? answers : fresh)
    const tied = !!prev && (o.updatedAt ?? prev.updatedAt) === (prev.updatedAt ?? o.updatedAt) && sameState(o, prev)
    // The same version as in a read asked for since: that one stays.
    const early = tied && source === 'rest' && asOf < (this.readAt.get(o.id) ?? 0)
    const take = !prev || clears || (o.status !== prev.status || !short === !wasShort ? verdict === 'take' && !early : !short)
    let merged = take ? o : withFacts(prev, o)
    // Goes by its own date: a late report can be the last that has it, and one that isn't taken the newest.
    const was = prev?.cancelSaid
    const now = o.cancelSaid
    const newer = !was || (was.at !== undefined && now?.at !== undefined && was.at !== now.at ? now.at > was.at : verdict === 'take' && !early)
    const cancelSaid = now && !late && newer ? now : was
    if (merged.cancelSaid !== cancelSaid) merged = { ...merged, cancelSaid }
    const behind = past && source === 'rest' && prev && !isTerminal(prev.status) ? unlike(prev, o) : undefined
    // The report that has the legs stays the record. What a later one says otherwise is named: a cancel's review compares this text.
    const later = prev && !past && !take ? (Object.keys(TERMS) as (keyof typeof TERMS)[]).filter((f) => (o[f] ?? prev[f]) !== prev[f]).map((f) => `, and ${TERMS[f]} is ${o[f]} in the last one`) : []
    const lacking = wasShort ?? short
    // The last report may lack a status even when the cached one wins a timestamp tie.
    const unreadStatus = !past && !rank(o.status) ? "the status can't be read" : undefined
    const why = clears && fresh ? undefined : lacking ? lacking + later.join('') : ((past ? behind : tied ? differ(prev, o) : undefined) ?? unreadStatus ?? this.unsized(merged, legs))
    if (why) merged = inDoubt(merged, why, legs)
    else if (doubt && !clears && take) merged = { ...merged, uncertain: doubt, missingLegs: prev.missingLegs }
    let settled = false
    let raised = !!merged.uncertain && !prev?.uncertain
    let opened = raised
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
      else if (!past && !(conflict.read && sameState(conflict.read, o)) && (source !== 'rest' || newest > before || (o.status !== conflict.kept && o.status !== conflict.other))) {
        this.orderConflicts.set(o.id, { kept: prev.status, other: o.status === prev.status ? conflict.other : o.status })
        raised = true
      }
    } else if (prev && verdict === 'conflict') {
      this.orderConflicts.set(o.id, { kept: prev.status, other: o.status })
      raised = true
      opened = true
    }
    if (raised) this.unclearAt.set(o.id, ++this.markSeq)
    // An answer was heard when it arrived, not again now that the read is complete.
    const again = whole && source === 'rest' && word?.says === says
    if (!past && !again) this.lastWord.set(o.id, { says, other, at: ++this.markSeq, first: word?.first ?? this.markSeq })
    // Everyone who follows the order hears how a conflict ended, also when the kept version was right.
    if (settled) merged = { ...merged, settled: true }
    else if (merged.settled && this.orderConflicts.has(o.id)) merged = { ...merged, settled: undefined }
    // The apps get only how an order is now: that a change's new order was taken on, and so ended the old one, stays on it.
    if (merged.replacesOrderId && !merged.takenOn && isDone(merged) && (prev?.takenOn || [prev, o].some((v) => v && workingRank(v.status) && !isDone(v)))) merged = { ...merged, takenOn: true }
    // An order that is not listed gets there only by news: the stream, or a read
    // asked for since it left and since the last resync, and once it left only by
    // a version that is not older. Tastytrade's answer to our own request always
    // lists it, unless it is known to be finished.
    const news = source === 'stream' || asOf >= Math.max(this.listedSeq, gone?.left ?? 0)
    const list = !!listed || (source === 'ack' ? !(gone?.left && isTerminal(merged.status)) : news && !(gone?.left && past))
    // That tastytrade has no such order stands until it ended or is news.
    const notFound = (!list && !isTerminal(merged.status) && prev?.notFound) || undefined
    if (merged.notFound !== notFound) merged = { ...merged, notFound }
    if (!this.disposed) this.save(merged)
    if (merged === had && (listed || !list)) {
      if (opened) this.onUnclear?.(o.id)
      return grew && !!listed
    }
    merged.localAt = Date.now()
    if (source !== 'rest') this.heard.set(o.id, this.markSeq)
    if (list) {
      this.dropped.delete(o.id)
      this.orders.set(o.id, merged)
    } else if (gone) gone.order = merged
    else this.dropped.set(o.id, { order: merged, at: merged.localAt })
    if (opened) this.onUnclear?.(o.id)
    this.onOrder?.(merged, source)
    if (omitted && clears) this.onList?.(this.known(merged))
    // Heard again and the same: nobody is sent that a second time.
    return list && (grew || !listed || JSON.stringify(inList(merged)) !== JSON.stringify(inList(listed)))
  }

  /** An order returned by an HTTP call (submit/replace/cancel ack). Never overrides newer stream state. */
  upsertOrder(o: Order): Order | undefined {
    if (this.mergeOrder(o, 'ack')) this.emit()
    return this.order(o.id)
  }

  /** An order fetched on purpose (reconciliation): same merge rules. `asOf`: readMark when it was requested. `row`: it is from the order history, or from an incomplete list. */
  observeOrder(o: Order, asOf?: number, row?: boolean) {
    if (this.mergeOrder(o, 'rest', asOf, true, row)) this.emit()
  }

  /** An order in an answer that just arrived, before whoever asked for it has checked the whole read and merges that (observeOrder). */
  hearOrder(o: Order, asOf?: number) {
    if (this.mergeOrder(o, 'rest', asOf, false)) this.emit()
  }

  /** The positions are being asked for; what it returns gets the answer. The one asked for last counts, whatever arrives last. */
  askPositions(): (positions: Position[]) => void {
    const asked = ++this.positionsAsked
    return (positions) => {
      if (asked <= (this.lastRead?.asked ?? 0)) return
      this.lastRead = { asked, positions }
      for (const r of positions) {
        const p = this.positions.get(r.key)
        if (p && p.instrumentType === r.instrumentType && p.multiplier === undefined && r.multiplier !== undefined) {
          p.multiplier = r.multiplier
          this.emit()
        }
      }
    }
  }

  /**
   * What the position in a symbol may be, for a decision to send: as this
   * account has it, and in tastytrade's latest answer, whoever asked for it.
   * undefined: it can't be read.
   */
  positionClaims(symbol: string): (number | undefined)[] {
    return [[...this.positions.values()], ...(this.lastRead ? [this.lastRead.positions] : [])].map((ps) => positionIn(ps, symbol))
  }

  /** Orders, listed or not, that are or may be in a symbol, and whose latest version can't be read where it says whether they work or how much filled. */
  unreadIn(symbol: string): Order[] {
    return this.records().filter((o) => unreadOf(o, PROGRESS).length && (unreadOf(o, ['legs']).length || o.legs.some((l) => l.symbol === symbol)))
  }

  /** Orders, listed or not, that are `uncertain` and that have or should have a leg in a symbol, as one nobody can name may be. */
  uncertainIn(symbol: string): Order[] {
    return this.records().filter((o) => o.uncertain && (unreadOf(o, ['symbol']).length || [...(o.missingLegs ?? []), ...o.legs].some((l) => !l.symbol || l.symbol === symbol)))
  }

  /**
   * Why an order that shows nothing left to fill can't be taken for Filled yet:
   * tastytrade does not say so, and nothing confirms that this is all of it (a
   * report may list just what filled). What we placed it for does, and `sized`.
   */
  private unsized(o: Order, known: readonly LegKnown[]): string | undefined {
    if (o.status === 'Filled' || this.sized.has(o.id) || known.some((l) => l.placed)) return undefined
    return orderStatus({ ...this.known(o), uncertain: undefined }) === 'Filled' ? `one says ${o.status ?? 'status unknown'} with nothing left to fill` : undefined
  }

  /** An order with everything on record as executed. */
  private known(o: Order): Order {
    return withFills(o, this.fills.of(o.id))
  }

  private prune(now = Date.now()) {
    let terminal: Order[] = []
    // An order that is not clear stays until it is: it holds sends.
    for (const o of this.orders.values()) if (isTerminal(o.status) && !this.unclear(o.id)) terminal.push(o)
    for (const o of terminal) if ((o.updatedAt ?? o.localAt ?? now) < now - KEEP_TERMINAL_MS) this.dropOrder(o.id)
    terminal = terminal.filter((o) => this.orders.has(o.id))
    if (terminal.length > MAX_TERMINAL) {
      terminal.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
      for (const o of terminal.slice(MAX_TERMINAL)) this.dropOrder(o.id)
    }
    for (const [id, x] of this.dropped) if (now - x.at > KEEP_TERMINAL_MS && !this.unclear(id)) {
      this.dropped.delete(id)
      this.newest.delete(id)
      this.heard.delete(id)
      this.readAt.delete(id)
      this.lastWord.delete(id)
      this.unclearAt.delete(id)
      this.sized.delete(id)
    }
    for (const [k, t] of this.tombstones) if (now - t.at > TOMBSTONE_MS) this.tombstones.delete(k)
  }

  snapshot(): AccountSnapshot {
    this.prune()
    const doubts = this.unconfirmed()
    const orders = [...this.orders.values()].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0) || Number(b.id) - Number(a.id))
    return {
      accountNumber: this.accountNumber,
      selected: this.accountNumber,
      accounts: this.accountsList(),
      balances: this.balances,
      // One never read yet has nothing to show.
      positions: [...this.positions.values()].filter((p) => p.quantity !== 0).map((p) => (doubts.has(p.symbol) ? { ...p, stale: true } : p)),
      closedToday: this.closedToday(),
      orders: orders.map((o) => inList(this.known(o))),
      epoch: this.epoch || undefined,
      seq: this.seq,
      generation: this.generation,
      loaded: this.loaded
    }
  }

  /** The record of an order just reported, listed or not, with everything on record as executed. Its status is the reported one. */
  record(o: Order): Order {
    return this.recordOf(o.id) ?? this.known(o)
  }

  /**
   * The one place an order is looked up. One that isn't in memory (after a
   * restart or another login, or a day later) comes back as it was saved: all of
   * that is from before anything this store heard. A list this store has lacked
   * it, which means something only for one that had not ended.
   */
  private mine(id: string): Order | undefined {
    const here = this.orders.get(id) ?? this.dropped.get(id)?.order
    const saved = here ? undefined : this.fills.load?.(id)
    if (!saved) return here
    this.dropped.set(id, { order: saved.order, at: saved.goneAt ?? Date.now(), left: isTerminal(saved.order.status) ? undefined : this.listedSeq || undefined })
    this.lastWord.set(id, { says: '', at: 0, other: 0, first: 0 })
    if (saved.newest) this.newest.set(id, saved.newest)
    if (saved.sized) this.sized.add(id)
    return saved.order
  }

  /** The orders not listed, those saved ones included that a send may depend on. One that tastytrade says it does not have ages out, also when it is loaded again. */
  private unlisted(): Order[] {
    for (const id of this.fills.open?.() ?? []) this.mine(id)
    return [...this.dropped].filter(([id, x]) => !x.order.notFound || Date.now() - x.at <= KEEP_TERMINAL_MS || this.unclear(id)).map(([, x]) => x.order)
  }

  /** Every order there is a record of, listed or not and whatever became of it. */
  records(): Order[] {
    return [...this.orders.values(), ...this.unlisted()].map((o) => this.known(o))
  }

  recordOf(id: string): Order | undefined {
    const o = this.mine(id)
    return o && this.known(o)
  }

  /** An order and those it took the place of, one after the other, with what is known of the group of each: also of one no longer reported. */
  lineage(id: string): Map<string, Order | undefined> {
    const all = new Map<string, Order | undefined>()
    for (let at: string | null | undefined = id; at && !all.has(at); at = all.get(at)?.replacesOrderId) all.set(at, this.recordOf(at))
    return all
  }

  /** The group an order is in; of one that lost it when it was changed, the group of the orders before it. */
  groupIdOf(id: string): string | undefined {
    return [...this.lineage(id).values()].find((o) => o?.complexOrderId)?.complexOrderId ?? undefined
  }

  /** The record of an order just reported, as everyone sees it. */
  shown(o: Order): Order {
    return shown(this.record(o))
  }

  /** The same, as the list has it. */
  inList(o: Order): Order {
    return inList(this.record(o))
  }

  order(id: string): Order | undefined {
    const o = this.orders.get(id)
    return o && this.known(o)
  }

  workingOrders(): Order[] {
    return this.stillOpen([...this.orders.values()])
  }

  /**
   * Every order that may be working, for a decision to send: the listed ones,
   * and those a read showed working that was asked for since the last resync
   * was, or that first told us of them since. That resync's list lacked them,
   * but which of the two is newer is not known.
   * One that is `uncertain` counts wherever it is, unless it ended. So does one
   * that tastytrade says it does not have: its reads can lag behind.
   */
  openOrders(): Order[] {
    const heardSince = (id: string) => Math.max(this.readAt.get(id) ?? 0, this.lastWord.get(id)?.first ?? 0) >= this.listAsked
    return [...this.workingOrders(), ...this.stillOpen(this.unlisted().filter((o) => o.uncertain || o.notFound || heardSince(o.id)))]
  }

  private stillOpen(orders: Order[]): Order[] {
    return orders.filter((o) => !isTerminal(o.status)).map((o) => this.known(o)).filter((o) => !isDone(o))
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
    clearTimeout(this.nextReread?.timer)
    clearTimeout(this.closedRetry)
    clearTimeout(this.lookupRetry)
  }
}

export const ORDER_STATUS_RANK = (s?: OrderStatus | string) => rank(s)
