import { compareVersions, easternDate, executedLeg, isTerminal } from '@tasty-desk/core'
import type { CancelResult, Env, IntentBroker, IntentBrokerOrder, IntentDispatch, Order, ServerAlarm } from '@tasty-desk/core/types'
import type { BrokerPort } from './engine'
import { isOther, isUnresolved, isWorking, needsWatching, outcomeOf, type IntentRow, type IntentStore, type LegFill } from './intents'

// Settles what the engine could not know at once:
// - `unknown` (and crash-stranded `dispatching`) intents: look for positive
//   evidence (an order carrying our external identifier, or for cancels the
//   target's state). Never resend. Absence in a complete scan is recorded
//   but is not proof: the intent stays unknown until the user acknowledges.
// - acknowledged intents: follow the broker lifecycle (fills, late rejects,
//   replacement aborted by a fill of the original, cancel races) from the
//   account stream, and from scans after resyncs.
//
// Bounded and restart-safe: state is in SQLite, scans are coalesced per
// account, each REST list is used on its own, everything dedupes by order id.

export interface ReconcilerDeps {
  intents: IntentStore
  env: Env
  broker(): BrokerPort | null
  publish(id: string): void
  alarm(a: Omit<ServerAlarm, 'time'>): void
  /** another cancel that reaches this order was sent after this one and still counts */
  laterCancel(r: IntentRow, orderId: string): boolean
  /** poll interval while the outcome is fresh (default 5 s) */
  fastMs?: number
  /** then (default 60 s) */
  slowMs?: number
  /** how long to poll fast (default 10 min) */
  fastForMs?: number
  log?(line: string): void
}

interface Tracked {
  id: string
  account: string
  since: number
  nextAt: number
  /** outcome unknown or still being sent: always admitted, never evicted */
  unknown: boolean
}

const MAX_TRACKED = 1000

export class Reconciler {
  private tracked = new Map<string, Tracked>()
  private scans = new Map<string, Promise<void>>()
  private rescan = new Set<string>()
  /** per account being scanned: the cancels that were unknown, and with nothing newly being cancelled, ever since the scan began */
  private unknownSince = new Map<string, Set<string>>()
  private timer: ReturnType<typeof setInterval> | null = null
  private fastMs: number
  private slowMs: number
  private fastForMs: number

  constructor(private d: ReconcilerDeps) {
    this.fastMs = d.fastMs ?? 5000
    this.slowMs = d.slowMs ?? 60_000
    this.fastForMs = d.fastForMs ?? 10 * 60_000
  }

  start() {
    // What an earlier run could not record: used from here on, and recorded by the first write that succeeds.
    this.run = this.d.intents.run(this.d.env)
    for (const f of this.d.intents.unsavedFills(this.d.env)) this.keep(f)
    if (!this.timer) this.timer = setInterval(() => this.tick(), Math.max(50, Math.min(1000, this.fastMs)))
  }

  stop() {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  get size() {
    return this.tracked.size
  }

  isTracked(id: string) {
    return this.tracked.has(id)
  }

  /**
   * Watch an intent until it no longer needs it. The in-memory set is a
   * bounded window onto the persistent queue (SQLite): unknown outcomes are
   * always admitted (evicting an acknowledged one if full); acknowledged ones
   * that do not fit are picked up again by refill() when there is room.
   */
  track(r: IntentRow) {
    if (!this.watch(r)) {
      this.tracked.delete(r.id)
      return
    }
    const unknown = isUnresolved(r)
    const cur = this.tracked.get(r.id)
    if (cur) {
      cur.unknown = unknown
      return
    }
    if (this.tracked.size >= MAX_TRACKED) {
      const victim = unknown ? [...this.tracked.values()].filter((t) => !t.unknown).sort((a, b) => a.since - b.since)[0] : undefined
      if (victim) this.tracked.delete(victim.id)
      if (!this.overflowWarned) {
        this.overflowWarned = true
        this.d.alarm({ level: 'warning', message: `More than ${MAX_TRACKED} order intents need watching; unknown outcomes come first, the oldest acknowledged ones are checked as room frees up.` })
      }
      if (!unknown) return
    }
    this.tracked.set(r.id, { id: r.id, account: r.account, since: r.dispatchedAt ?? r.createdAt, nextAt: Date.now() + (unknown ? Math.min(this.fastMs, 2000) : this.slowMs), unknown })
  }

  /** Also while a fill of one of its orders is not saved yet. */
  private watch(r: IntentRow) {
    if (!this.d.intents.current(r)) return false
    return needsWatching(r) || [...this.unsaved.values()].some((f) => f.account === r.account && r.broker?.orders.some((o) => o.id === f.orderId))
  }

  /** The simulator run this watches (0: a real broker). */
  private run = 0

  /** A new simulator run numbers its orders from the start again: nothing kept from the earlier one is about them. */
  private sameRun() {
    const run = this.d.intents.run(this.d.env)
    if (run === this.run) return
    this.run = run
    this.unsaved.clear()
    this.tracked.clear()
  }

  private overflowWarned = false
  private lastRefill = Date.now()

  /** Top the window up from the persistent queue (unknowns first). */
  private refill() {
    this.lastRefill = Date.now()
    if (this.tracked.size >= MAX_TRACKED) return
    try {
      for (const r of this.d.intents.open(this.d.env, { limit: MAX_TRACKED * 2 })) {
        if (this.tracked.size >= MAX_TRACKED && !isUnresolved(r)) continue
        this.track(r)
      }
      if (this.tracked.size < MAX_TRACKED) this.overflowWarned = false
    } catch (e) {
      this.d.log?.(`reconcile refill: ${(e as Error).message}`)
    }
  }

  private tick() {
    this.sameRun()
    this.saveFills()
    const now = Date.now()
    if (now - this.lastRefill > this.slowMs) this.refill()
    const due = new Set<string>()
    for (const t of this.tracked.values()) if (t.nextAt <= now) due.add(t.account)
    for (const acct of due) void this.scan(acct)
  }

  private schedule(t: Tracked, unknown: boolean) {
    const age = Date.now() - t.since
    t.nextAt = Date.now() + (unknown && age < this.fastForMs ? this.fastMs : this.slowMs)
  }

  /** Recheck one intent now (user asked). */
  async checkNow(r: IntentRow) {
    this.track(r)
    if (this.tracked.has(r.id)) await this.scan(r.account, true)
  }

  onResynced(acct: string) {
    const port = this.d.broker()
    if (!port) return
    // The store was just rebuilt from REST: cheap local evidence first.
    for (const t of this.tracked.values()) {
      if (t.account !== acct) continue
      const r = this.d.intents.get(t.id)
      if (!r) continue
      const store = port.store(acct)
      if (r.externalId) for (const o of store.findOrderByExternalId(r.externalId)) this.apply(r.id, [o], false)
      for (const b of r.broker?.orders ?? []) {
        const o = store.order(b.id)
        if (o) this.apply(r.id, [o], false)
      }
    }
    if ([...this.tracked.values()].some((t) => t.account === acct)) void this.scan(acct)
  }

  /** Fills seen and not saved yet (normally none: only while the database refuses writes). */
  private unsaved = new Map<string, LegFill>()
  private unsavedWarned = false

  private keep(f: LegFill) {
    const key = JSON.stringify([f.account, f.orderId, f.leg])
    if (f.filled > (this.unsaved.get(key)?.filled ?? 0)) this.unsaved.set(key, f)
  }

  /**
   * Every order in anything the broker sent, before any version comparison.
   * The one way in: records what executed, and brings every sent intent the
   * orders say something about up to date, finished ones too. Orders of one
   * answer are taken together.
   */
  onOrders(acct: string, orders: Order[]) {
    try {
      this.sameRun()
    } catch (e) {
      this.d.log?.(`simulator run: ${(e as Error).message}`)
    }
    for (const o of orders) {
      const legs = new Map<string, number>()
      for (const l of o.legs) legs.set(`${l.action} ${l.symbol}`, (legs.get(`${l.action} ${l.symbol}`) ?? 0) + executedLeg(o.status, l))
      for (const [leg, filled] of legs) this.keep({ env: this.d.env, account: acct, orderId: o.id, leg, filled })
    }
    this.saveFills()
    try {
      const shown = orders.filter((o) => o.status)
      for (const r of this.d.intents.touching(this.d.env, acct, shown)) this.apply(r.id, related(r, shown), false).catch((e) => this.d.log?.(`could not update ${r.id}: ${(e as Error).message}`))
    } catch (e) {
      this.d.log?.(`could not take in orders of account ${acct}: ${(e as Error).message}`)
    }
  }

  private saveFills() {
    if (!this.unsaved.size) return
    const update = (fills: LegFill[]) => {
      const changed = new Set<string>()
      for (const f of new Map(fills.map((f) => [`${f.account} ${f.orderId}`, f])).values())
        for (const r of this.d.intents.about(f.env, f.account, f.orderId)) {
          const out = this.fold(r, [])
          if (JSON.stringify(out.broker) !== JSON.stringify(r.broker) && this.d.intents.updateBroker(r, out.broker, undefined, out.error ?? null)) changed.add(r.id)
        }
      return changed
    }
    const seen = [...this.unsaved.values()]
    let changed = new Set<string>()
    try {
      changed = this.d.intents.atomically(() => update(seen.filter((f) => this.d.intents.raiseFill(f))))
      this.unsaved.clear()
      this.unsavedWarned = false
    } catch (e) {
      this.d.log?.(`could not save fills, trying again: ${(e as Error).message}`)
      if (!this.unsavedWarned) {
        this.unsavedWarned = true
        const orders = [...new Set(seen.map((f) => `${f.orderId} (account ${f.account})`))].join(', ')
        this.d.alarm({ level: 'critical', message: `Could not save what filled of order ${orders}: ${(e as Error).message}. Trying again. If the server restarts before that works, a fill may be missing until tastytrade shows it again: check the orders there.` })
      }
      // The intents carry them meanwhile, also over a restart.
      try {
        changed = this.d.intents.atomically(() => update(seen))
      } catch (e) {
        this.d.log?.(`could not save fills on their intents either: ${(e as Error).message}`)
      }
    }
    for (const id of changed)
      try {
        this.d.publish(id)
      } catch (e) {
        this.d.log?.(`publish ${id}: ${(e as Error).message}`)
      }
  }

  /** The most each leg of an order was ever seen to have executed, recorded or not saved yet. */
  legFills(account: string, orderId: string): { legs: Map<string, number>; unsaved: LegFill[] } {
    const legs = new Map(this.d.intents.fills(this.d.env, account, orderId).map((f) => [f.leg, f.filled]))
    const unsaved = [...this.unsaved.values()].filter((f) => f.account === account && f.orderId === orderId && f.filled > (legs.get(f.leg) ?? 0))
    for (const f of unsaved) legs.set(f.leg, f.filled)
    return { legs, unsaved }
  }

  /** An order with everything ever seen to have executed of it. */
  known(account: string, o: IntentBrokerOrder): IntentBrokerOrder {
    const { legs, unsaved } = this.legFills(account, o.id)
    const filled = Math.max(o.filledQuantity ?? 0, [...legs.values()].reduce((a, n) => a + n, 0))
    return { ...o, filledQuantity: filled || undefined, unsavedFills: unsaved.length ? unsaved.map(({ leg, filled }) => ({ leg, filled })) : undefined }
  }

  /** `fold` with everything ever seen filled. */
  fold(r: IntentRow, orders: Order[]): Folded {
    return fold(r, orders, (o) => this.known(r.account, o))
  }

  /** Read a rejected cancel's targets once: it often means they just finished, and the stream may not have said so yet. */
  async readTargets(r: IntentRow) {
    const port = this.d.broker()
    if (!port) return
    const store = port.store(r.account)
    let orders: Order[] = []
    try {
      orders = r.targetComplexId ? (await port.getComplexOrder(r.account, r.targetComplexId)).orders : [await port.getOrder(r.account, r.targetOrderId!)]
      for (const o of orders) store.observeOrder(o)
    } catch (e) {
      this.d.log?.(`could not read the targets of ${r.id}: ${(e as Error).message}`)
    }
    // The stream may have been ahead of the answer.
    const known = (r.broker?.orders ?? []).flatMap((b) => store.order(b.id) ?? [])
    await this.apply(r.id, [...orders, ...known], false)
  }

  /** Coalesced per account: one scan at a time, a request during it runs once more after. */
  scan(acct: string, force = false): Promise<void> {
    const running = this.scans.get(acct)
    if (running) {
      if (force) this.rescan.add(acct)
      return running
    }
    const p = this.doScan(acct)
      .catch((e) => this.d.log?.(`reconcile ${acct}: ${(e as Error).message}`))
      .finally(() => {
        this.scans.delete(acct)
        if (this.rescan.delete(acct)) void this.scan(acct)
      })
    this.scans.set(acct, p)
    return p
  }

  private async doScan(acct: string) {
    const port = this.d.broker()
    const mine = [...this.tracked.values()].filter((t) => t.account === acct)
    if (!port || !port.isReady || !mine.length) {
      for (const t of mine) this.schedule(t, true)
      return
    }
    // History from the earliest submission (US/Eastern), one day of overlap.
    const since = Math.min(...mine.map((t) => t.since))
    // Only a check that begins after a cancel became unknown says anything about it.
    const startedAt = Date.now()
    const unknownAtStart = new Set(mine.filter((t) => { const r = this.d.intents.get(t.id); return r && outcomeOf(r) === 'unknown' }).map((t) => t.id))
    const startDate = easternDate(since, -1)
    this.unknownSince.set(acct, unknownAtStart)
    const { live, history } = await port.scanOrders(acct, startDate)
    const byId = new Map<string, Order>()
    let conflicted = false
    // Each list on its own: a failed list contributes nothing, the other still
    // counts. Versions merge by the shared monotonic policy (H9): a terminal
    // history entry beats a live entry with the same timestamp.
    for (const o of [...history.orders, ...live.orders]) {
      const v = compareVersions(byId.get(o.id), o)
      if (v === 'take') byId.set(o.id, o)
      else if (v === 'conflict') conflicted = true
    }
    const all = [...byId.values()]
    for (const o of all) port.store(acct).observeOrder(o)
    const complete = live.complete && history.complete && !conflicted
    for (const t of mine) {
      const r = this.d.intents.get(t.id)
      if (!r) {
        this.tracked.delete(t.id)
        continue
      }
      const hits = related(r, all)
      const unknownBefore = isUnresolved(r)
      if (hits.length) await this.apply(r.id, hits, true)
      const after = this.d.intents.get(r.id)
      if (after && isUnresolved(after)) {
        const open = after.operation === 'cancel' && unknownAtStart.has(r.id) && this.offerAnother(after, hits)
        this.d.intents.markChecked(r.id, complete, complete ? (open ? startedAt : null) : undefined)
        this.d.publish(r.id)
      }
      if (after) t.unknown = isUnresolved(after)
      if (after && this.watch(after)) this.schedule(t, t.unknown)
      else this.tracked.delete(t.id)
      if (unknownBefore && !(after && isUnresolved(after))) this.d.log?.(`reconciled intent ${r.id}: ${after?.dispatch}`)
    }
  }

  /** A scan shows an order this cancel should have reached working, no later cancel is about it, and nothing heard since says the scan is out of date. */
  private offerAnother(r: IntentRow, scanned: Order[]): boolean {
    const known = new Map((r.broker?.orders ?? []).filter((o) => o.role !== 'replacement').map((o) => [o.id, o]))
    const working = scanned.filter((o) => known.has(o.id) && isWorking(o))
    return working.every((o) => isWorking(known.get(o.id)!)) && working.some((o) => !this.d.laterCancel(r, o.id))
  }

  /** Fold order versions into an intent, persist and publish what changed. */
  private async apply(id: string, orders: Order[], fromScan: boolean) {
    const r = this.d.intents.get(id)
    if (!r || !this.d.intents.current(r)) return
    const out = this.fold(r, orders)
    this.raise(r, out.alarm)
    this.save(r, out)
    // A bracket is followed until its whole group is known: fetch it.
    const port = this.d.broker()
    if (r.operation === 'bracket' && out.broker.complexOrderId && port && fromScan && !groupKnown(r, out.broker)) {
      let group: Order[]
      try {
        group = (await port.getComplexOrder(r.account, out.broker.complexOrderId)).orders
      } catch {
        return // next scan
      }
      // From the row as it is now: the stream may have moved it on meanwhile.
      await this.apply(id, group, false)
    }
  }

  /** Store and send an alarm about an intent, once. */
  raise(r: IntentRow, alarm: string | undefined) {
    if (!alarm || alarm === r.alarm) return
    try {
      this.d.intents.setAlarm(r.id, alarm)
    } catch (e) {
      this.d.log?.(`could not save the alarm of ${r.id}: ${(e as Error).message}`)
    }
    this.d.alarm({ level: 'critical', intentId: r.id, accountNumber: r.account, message: alarm })
  }

  private save(r: IntentRow, out: Folded) {
    if (JSON.stringify(out.broker) === JSON.stringify(r.broker) && out.dispatch === r.dispatch && out.error === r.error) return
    try {
      if (!this.d.intents.updateBroker(r, out.broker, out.dispatch !== r.dispatch ? out.dispatch : undefined, out.error !== r.error ? (out.error ?? null) : undefined)) {
        this.d.log?.(`intent ${r.id} changed while it was being updated; the next check settles it`)
        return
      }
    } catch (e) {
      this.d.alarm({ level: 'critical', intentId: r.id, message: `Could not save the broker state of intent ${r.id}: ${(e as Error).message}` })
      return
    }
    this.d.publish(r.id)
    const after = this.d.intents.get(r.id)
    const before = new Map(r.broker?.orders.map((o) => [o.id, o.status]))
    if (after && (outcomeOf(after) !== 'unknown' || after.broker?.orders.some((o) => o.status === 'Cancel Requested' && before.get(o.id) !== o.status))) this.unknownSince.get(r.account)?.delete(r.id)
    if (after) this.track(after)
  }
}

export interface Folded {
  broker: IntentBroker
  dispatch: IntentDispatch | undefined
  error: string | undefined
  alarm?: string
}

/** Every exit of a bracket's group is known (the request says how many). */
export function groupKnown(r: Pick<IntentRow, 'operation' | 'request'>, b: IntentBroker): boolean {
  if (r.operation !== 'bracket') return true
  const expected = Array.isArray(r.request?.orders) ? (r.request!.orders as unknown[]).length : 0
  return !!b.complexOrderId && b.orders.filter((o) => o.role === 'exit').length >= expected
}

const CANCEL_EVIDENCE = new Set(['Cancel Requested', 'Cancelled'])

const filled = (t: IntentBrokerOrder) => t.status === 'Filled' || (t.filledQuantity ?? 0) > 0
const whole = (t: IntentBrokerOrder) => t.status === 'Filled' || (!!t.quantity && (t.filledQuantity ?? 0) >= t.quantity)

/**
 * What a cancel achieved, from its targets. Undefined while any of them still
 * works and is not cancelling, or while any other order (`others`: in the
 * group, or in the place of one of them) is not done; one of those that
 * filled is never a plain success.
 */
export function cancelResultOf(targets: IntentBrokerOrder[], others: IntentBrokerOrder[] = []): CancelResult | undefined {
  if (!targets.length || others.some((o) => !isTerminal(o.status))) return undefined
  if (others.some(filled)) return !targets.every((t) => isTerminal(t.status)) ? undefined : [...targets, ...others].every(whole) ? 'filled' : 'mixed'
  if (targets.every((t) => isTerminal(t.status))) {
    if (targets.every((t) => t.status === 'Cancelled' && !filled(t))) return 'cancelled'
    if (targets.every(whole)) return 'filled'
    if (targets.length === 1) return filled(targets[0]) ? 'partial' : 'other'
    return targets.some(filled) ? 'mixed' : targets.some((t) => t.status === 'Cancelled') ? 'mixed' : 'other'
  }
  return targets.every((t) => isTerminal(t.status) || t.status === 'Cancel Requested') ? 'requested' : undefined
}

/** The orders an intent is about, the ones that took the place of those included. */
export function related(r: IntentRow, orders: Order[]): Order[] {
  const ids = new Set([...(r.broker?.orders.map((b) => b.id) ?? []), ...(r.context.components ?? []), ...(r.targetOrderId ? [r.targetOrderId] : [])])
  const group = r.targetComplexId ?? r.broker?.complexOrderId
  const is = (o: Order) => o.accountNumber === r.account && (ids.has(o.id) || (!!r.externalId && o.externalIdentifier === r.externalId) || (!!group && o.complexOrderId === group) || (r.operation === 'cancel' && !!o.replacesOrderId && ids.has(o.replacesOrderId)))
  for (let size = -1; size !== ids.size; ) {
    size = ids.size
    for (const o of orders) if (is(o)) ids.add(o.id)
  }
  return orders.filter(is)
}

const SETTLED_TEXT: Record<CancelResult, string> = {
  requested: '',
  cancelled: '',
  filled: 'The order filled before the cancel took effect. Whether tastytrade acted on the cancel request is unknown; it no longer matters.',
  partial: 'The order partly filled; the rest is done. Whether tastytrade acted on the cancel request is unknown.',
  mixed: '', // says what each order did: see endedDifferently
  other: 'The order ended (expired, rejected or removed) without our cancel being confirmed.'
}

const UNSEEN_CANCEL = 'tastytrade answered the cancel, but the order does not show as being cancelled. Checking; it will NOT be resent.'

/** What each order did, when they did not all end the same way. */
export function endedDifferently(orders: IntentBrokerOrder[]): string {
  const each = orders.map((o) => {
    const fill = !filled(o) ? '' : `filled ${o.filledQuantity ?? o.quantity ?? ''}${o.quantity ? ` of ${o.quantity}` : ''}`
    return `#${o.id} ${whole(o) ? fill : [o.status, fill].filter(Boolean).join(', ')}`
  })
  return `The orders ended differently: ${each.join('; ')}.${orders.some(filled) ? ' Check the positions.' : ''}`
}

/** Why a cancel is not done: an order its review did not list still works. */
function stillOpen(o: IntentBrokerOrder): string {
  return o.role === 'replacement'
    ? `Order #${o.id} took the place of an order of this cancel and is still working (${o.status}). This cancel does not reach it: cancel order #${o.id} by itself.`
    : `Order #${o.id} is in this group and still working (${o.status}); it was not there when the cancel was reviewed. Checking; the cancel will NOT be resent.`
}

export function brokerOrder(o: Order, role: IntentBrokerOrder['role']): IntentBrokerOrder {
  const quantity = o.legs.reduce((a, l) => a + l.quantity, 0)
  const filled = o.legs.reduce((a, l) => a + executedLeg(o.status, l), 0)
  return { id: o.id, status: o.status, role, filledQuantity: filled || undefined, quantity: quantity || undefined, rejectReason: o.rejectReason, updatedAt: o.updatedAt }
}

/** Merge one order version into a list by the shared policy (compareVersions). */
export function putOrder(orders: IntentBrokerOrder[], next: IntentBrokerOrder) {
  const i = orders.findIndex((x) => x.id === next.id)
  if (i < 0) {
    orders.push(next)
    return
  }
  const prev = orders[i]
  if (compareVersions(prev, next) === 'take') orders[i] = { ...next, role: prev.role ?? next.role, filledQuantity: next.filledQuantity ?? prev.filledQuantity, quantity: next.quantity ?? prev.quantity }
}

/**
 * Pure: fold order versions into an intent's broker state.
 * - Every version merges by the shared monotonic policy (compareVersions).
 * - Quantities are the most ever seen executed (`known`), whichever version won.
 * - Placement/replace/bracket with an unknown outcome: an order carrying our
 *   external identifier is positive evidence (Rejected → rejected, anything
 *   else → acknowledged). Several distinct ones, seen together or one by one,
 *   raise an alarm; the exits of our own bracket are not counted.
 * - Cancel: the cancel attempt is kept apart from the resulting exposure.
 *   An unknown cancel becomes acknowledged only on affirmative evidence:
 *   Cancel Requested / Cancelled of the target (for a group: of EVERY
 *   component). A target that filled (or a group that ended mixed) settles
 *   the exposure but not the attempt: dispatch stays unknown, outcome
 *   `settled`, with `cancelResult` saying what happened. An acknowledged
 *   cancel without a `cancelResult` has no evidence yet: outcome `unknown`.
 *   Targets are exactly the orders its review listed (those open then), and
 *   nothing read later adds one: they decide what the cancel did. But it is
 *   settled only when the group is: any other order that came to the group,
 *   or took the place of one of them, keeps it `unknown` while open, and it
 *   is never a plain success once such an order filled. Members already done
 *   at review do not count.
 * - When an unknown outcome is resolved or settled, the stale "checking"
 *   message is replaced.
 */
export function fold(r: IntentRow, orders: Order[], known: (o: IntentBrokerOrder) => IntentBrokerOrder): Folded {
  const broker: IntentBroker = r.broker ? { ...r.broker, orders: r.broker.orders.map(known) } : { orders: [] }
  let error = r.error
  let alarm: string | undefined
  const put = (o: Order, role: IntentBrokerOrder['role']) => putOrder(broker.orders, known(brokerOrder(o, role)))
  const unknown = r.dispatch === 'unknown' || r.dispatch === 'dispatching'
  let dispatch = r.dispatch
  if (r.operation === 'cancel') {
    const listed = (o: { id: string }) => !!r.context.components?.includes(o.id)
    const lists = (id: string | undefined) => broker.orders.some((x) => x.id === id)
    broker.orders = broker.orders.filter((o) => listed(o) || isOther(o))
    for (const o of orders) if (listed(o)) put(o, 'target')
    // The rest of the group, and whatever took the place of one of its orders (any order may be named first).
    for (let size = -1; size !== broker.orders.length; ) {
      size = broker.orders.length
      for (const o of orders) {
        if (listed(o) || lists(o.id) || r.context.done?.includes(o.id)) continue
        if (r.targetComplexId && o.complexOrderId === r.targetComplexId) {
          // reviewed before `done` was kept: one that is done may have been so at review
          if (r.context.done || !isTerminal(o.status)) put(o, 'member')
        } else if (lists(o.replacesOrderId)) put(o, 'replacement')
      }
    }
    for (const o of orders) if (!listed(o) && lists(o.id)) put(o, undefined)
    const targets = broker.orders.filter(listed)
    const others = broker.orders.filter((o) => !listed(o))
    const open = others.find((o) => !isTerminal(o.status))
    broker.cancelResult = cancelResultOf(targets, others)
    if (unknown && targets.length) {
      const affirmative = r.targetComplexId ? targets.every((t) => CANCEL_EVIDENCE.has(t.status)) : targets.some((t) => t.id === r.targetOrderId && CANCEL_EVIDENCE.has(t.status))
      if (affirmative && !open && !others.some(filled)) {
        dispatch = 'acknowledged'
        error = undefined
      } else if (broker.cancelResult === 'mixed') error = `${endedDifferently(broker.orders)} Whether tastytrade acted on the cancel request is unknown.`
      else if (broker.cancelResult && broker.cancelResult !== 'requested') error = SETTLED_TEXT[broker.cancelResult]
      else if (open) error = stillOpen(open)
      else if (r.broker?.orders.some((o) => isOther(o) && !isTerminal(o.status))) error = 'Outcome unknown. Checking with tastytrade; it will NOT be resent.'
    }
    if (dispatch === 'acknowledged') error = open ? stillOpen(open) : !broker.cancelResult ? UNSEEN_CANCEL : others.some(filled) ? endedDifferently(broker.orders) : undefined
  } else {
    const mine = r.externalId ? orders.filter((o) => o.externalIdentifier === r.externalId) : []
    for (const o of mine) {
      const group = broker.complexOrderId
      const sameGroup = !!group && o.complexOrderId === group
      const tagged = !!o.complexOrderTag && !/trigger/i.test(o.complexOrderTag)
      const exit = r.operation === 'bracket' && (tagged ? sameGroup || !group : sameGroup && !!broker.orderId && o.id !== broker.orderId)
      put(o, exit ? 'exit' : r.operation === 'bracket' ? 'trigger' : r.operation === 'replace' ? 'replacement' : 'order')
      if (!broker.orderId && !exit) broker.orderId = o.id
      if (o.complexOrderId && r.operation === 'bracket') broker.complexOrderId ??= o.complexOrderId
    }
    const same = broker.orders.filter((x) => x.role === 'order' || x.role === 'trigger' || x.role === 'replacement')
    if (same.length > 1) alarm = `${same.length} orders carry the external identifier of intent ${r.id} (${same.map((x) => x.id).join(', ')}). Check the account.`
    for (const o of orders) {
      if (mine.includes(o)) continue
      if (r.operation === 'replace' && o.id === r.targetOrderId) put(o, 'original')
      else if (r.operation === 'bracket' && broker.complexOrderId && o.complexOrderId === broker.complexOrderId) put(o, o.id === broker.orderId ? 'trigger' : 'exit')
      else if (broker.orders.some((x) => x.id === o.id)) put(o, undefined)
    }
    if (r.operation === 'replace') broker.originalOrderId = r.targetOrderId
    if (unknown && mine.length) {
      const primary = broker.orders.find((x) => x.id === broker.orderId)
      dispatch = primary?.status === 'Rejected' ? 'rejected' : 'acknowledged'
      error = primary?.status === 'Rejected' ? (primary.rejectReason ?? 'Rejected by tastytrade') : undefined
    }
  }
  const primary = broker.orders.find((x) => x.id === broker.orderId) ?? broker.orders[0]
  broker.status = primary?.status ?? broker.status
  broker.rejectReason = primary?.rejectReason ?? broker.rejectReason
  const strip = (b: IntentBroker | undefined) => JSON.stringify(b ? { ...b, updatedAt: undefined } : null)
  // Every change gets a version of its own: a device acknowledges the one it was shown.
  if (strip(broker) !== strip(r.broker)) broker.updatedAt = Math.max(Date.now(), (r.broker?.updatedAt ?? 0) + 1)
  return { broker, dispatch, error, alarm }
}
