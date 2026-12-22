import { compareVersions, easternDate, isTerminal } from '@tasty-desk/core'
import type { CancelResult, Env, IntentBroker, IntentBrokerOrder, IntentDispatch, Order, ServerAlarm } from '@tasty-desk/core/types'
import type { BrokerPort } from './engine'
import { needsWatching, type IntentRow, type IntentStore } from './intents'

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
  /** another cancel of the same target was sent after this one and still counts */
  laterCancel(r: IntentRow): boolean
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
  /** unknown/dispatching: always admitted, never evicted */
  unknown: boolean
}

const MAX_TRACKED = 1000

export class Reconciler {
  private tracked = new Map<string, Tracked>()
  private scans = new Map<string, Promise<void>>()
  private rescan = new Set<string>()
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
    if (!needsWatching(r)) {
      this.tracked.delete(r.id)
      return
    }
    const unknown = r.dispatch === 'unknown' || r.dispatch === 'dispatching'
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

  private overflowWarned = false
  private lastRefill = Date.now()

  /** Top the window up from the persistent queue (unknowns first). */
  private refill() {
    this.lastRefill = Date.now()
    if (this.tracked.size >= MAX_TRACKED) return
    try {
      for (const r of this.d.intents.open(this.d.env, { limit: MAX_TRACKED * 2 })) {
        if (this.tracked.size >= MAX_TRACKED && r.dispatch === 'acknowledged') break
        this.track(r)
      }
      if (this.tracked.size < MAX_TRACKED) this.overflowWarned = false
    } catch (e) {
      this.d.log?.(`reconcile refill: ${(e as Error).message}`)
    }
  }

  private tick() {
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

  /** An order version from the account stream or a REST answer. */
  onOrder(acct: string, o: Order) {
    for (const t of this.tracked.values()) {
      if (t.account !== acct) continue
      const r = this.d.intents.get(t.id)
      if (r && this.relevant(r, o)) this.apply(r.id, [o], false)
    }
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

  private relevant(r: IntentRow, o: Order): boolean {
    if (r.externalId && o.externalIdentifier === r.externalId) return true
    if (r.broker?.complexOrderId && o.complexOrderId === r.broker.complexOrderId) return true
    if (r.targetOrderId && o.id === r.targetOrderId) return true
    return !!r.broker?.orders.some((b) => b.id === o.id) || !!r.context.components?.includes(o.id)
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
    const unknownAtStart = new Set(mine.filter((t) => this.d.intents.get(t.id)?.dispatch === 'unknown').map((t) => t.id))
    const startDate = easternDate(since, -1)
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
      const hits = all.filter((o) => this.relevant(r, o))
      const unknownBefore = r.dispatch === 'unknown' || r.dispatch === 'dispatching'
      if (hits.length) await this.apply(r.id, hits, true)
      const after = this.d.intents.get(r.id)
      if (after && (after.dispatch === 'unknown' || after.dispatch === 'dispatching')) {
        const open = after.operation === 'cancel' && unknownAtStart.has(r.id) && !this.d.laterCancel(after) && targetWorking(after, hits)
        this.d.intents.markChecked(r.id, complete, complete ? (open ? startedAt : null) : undefined)
        this.d.publish(r.id)
      }
      if (after) t.unknown = after.dispatch === 'unknown' || after.dispatch === 'dispatching'
      if (after && needsWatching(after)) this.schedule(t, t.unknown)
      else this.tracked.delete(t.id)
      if (unknownBefore && after?.dispatch !== 'unknown') this.d.log?.(`reconciled intent ${r.id}: ${after?.dispatch}`)
    }
  }

  /** Fold order versions into an intent, persist and publish what changed. */
  private async apply(id: string, orders: Order[], fromScan: boolean) {
    const r = this.d.intents.get(id)
    if (!r) return
    const port = this.d.broker()
    const out = fold(r, orders)
    if (out.alarm && out.alarm !== r.alarm) {
      this.d.intents.setAlarm(r.id, out.alarm)
      this.d.alarm({ level: 'critical', intentId: r.id, accountNumber: r.account, message: out.alarm })
    }
    // A bracket is followed until its whole group is known: fetch it.
    if (r.operation === 'bracket' && out.broker.complexOrderId && port && fromScan && !groupKnown(r, out.broker)) {
      try {
        const g = await port.getComplexOrder(r.account, out.broker.complexOrderId)
        const more = fold({ ...r, broker: out.broker, dispatch: out.dispatch }, g.orders)
        out.broker = more.broker
      } catch {
        /* next scan */
      }
    }
    this.save(r, out)
  }

  private save(r: IntentRow, out: Folded) {
    if (JSON.stringify(out.broker) === JSON.stringify(r.broker) && out.dispatch === r.dispatch && out.error === r.error) return
    try {
      this.d.intents.updateBroker(r.id, out.broker, out.dispatch !== r.dispatch ? out.dispatch : undefined, out.error !== r.error ? (out.error ?? null) : undefined)
    } catch (e) {
      this.d.alarm({ level: 'critical', intentId: r.id, message: `Could not save the broker state of intent ${r.id}: ${(e as Error).message}` })
      return
    }
    this.d.publish(r.id)
    const after = this.d.intents.get(r.id)
    if (after && !needsWatching(after)) this.tracked.delete(r.id)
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

/** What a cancel achieved, from its targets (undefined while they still work and none is cancelling). */
export function cancelResultOf(targets: IntentBrokerOrder[]): CancelResult | undefined {
  if (!targets.length) return undefined
  const filled = (t: IntentBrokerOrder) => t.status === 'Filled' || (t.filledQuantity ?? 0) > 0
  if (targets.every((t) => isTerminal(t.status))) {
    if (targets.every((t) => t.status === 'Cancelled' && !filled(t))) return 'cancelled'
    if (targets.every((t) => t.status === 'Filled')) return 'filled'
    if (targets.length === 1) return filled(targets[0]) ? 'partial' : 'other'
    return targets.some(filled) ? 'mixed' : targets.some((t) => t.status === 'Cancelled') ? 'mixed' : 'other'
  }
  return targets.some((t) => t.status === 'Cancel Requested') ? 'requested' : undefined
}

/** Exactly these orders are open, and none of them is being cancelled. */
export function allWorking(ids: string[] | undefined, orders: { id: string; status: string }[]): boolean {
  const open = orders.filter((o) => !isTerminal(o.status))
  return !!ids?.length && open.length === ids.length && ids.every((id) => open.some((o) => o.id === id && o.status !== 'Cancel Requested'))
}

/** A scan shows the exact target of a cancel (account, id, every group member) working, and nothing newer says otherwise. */
function targetWorking(r: IntentRow, scanned: Order[]): boolean {
  const target = scanned.filter((o) => o.accountNumber === r.account && (r.targetComplexId ? o.complexOrderId === r.targetComplexId : o.id === r.targetOrderId))
  const known = r.broker?.orders.filter((o) => o.role === 'target') ?? []
  return allWorking(r.context.components, target) && !known.some((o) => isTerminal(o.status) || o.status === 'Cancel Requested')
}

const SETTLED_TEXT: Record<CancelResult, string> = {
  requested: '',
  cancelled: '',
  filled: 'The order filled before the cancel took effect. Whether the cancel request reached tastytrade is unknown; it no longer matters.',
  partial: 'The order partly filled; the rest is done. Whether the cancel request reached tastytrade is unknown.',
  mixed: 'The orders in this group ended differently (some filled, some cancelled). Check the positions. Whether the cancel request reached tastytrade is unknown.',
  other: 'The order ended (expired, rejected or removed) without our cancel being confirmed.'
}

/**
 * Pure: fold order versions into an intent's broker state.
 * - Every version merges by the shared monotonic policy (compareVersions).
 * - Placement/replace/bracket with an unknown outcome: an order carrying our
 *   external identifier is positive evidence (Rejected → rejected, anything
 *   else → acknowledged). Several distinct ones raise an alarm.
 * - Cancel: the cancel attempt is kept apart from the resulting exposure.
 *   An unknown cancel becomes acknowledged only on affirmative evidence:
 *   Cancel Requested / Cancelled of the target (for a group: of EVERY
 *   component). A target that filled (or a group that ended mixed) settles
 *   the exposure but not the attempt: dispatch stays unknown, outcome
 *   `settled`, with `cancelResult` saying what happened.
 * - When an unknown outcome is resolved or settled, the stale "checking"
 *   message is replaced.
 */
export function fold(r: IntentRow, orders: Order[]): Folded {
  const broker: IntentBroker = r.broker ? { ...r.broker, orders: [...r.broker.orders] } : { orders: [] }
  let error = r.error
  let alarm: string | undefined
  const put = (o: Order, role: IntentBrokerOrder['role']) => {
    const i = broker.orders.findIndex((x) => x.id === o.id)
    const prev = i >= 0 ? broker.orders[i] : undefined
    if (compareVersions(prev, o) !== 'take') return
    let filled = 0
    let qty = 0
    for (const l of o.legs) {
      qty += l.quantity
      for (const f of l.fills ?? []) filled += f.quantity
    }
    const next: IntentBrokerOrder = { id: o.id, status: o.status, role: prev?.role ?? role, filledQuantity: filled || prev?.filledQuantity || undefined, quantity: qty || prev?.quantity || undefined, rejectReason: o.rejectReason, updatedAt: o.updatedAt }
    if (i >= 0) broker.orders[i] = next
    else broker.orders.push(next)
  }
  const unknown = r.dispatch === 'unknown' || r.dispatch === 'dispatching'
  let dispatch = r.dispatch
  if (r.operation === 'cancel') {
    for (const o of orders) if (o.id === r.targetOrderId || r.context.components?.includes(o.id) || (r.targetComplexId && o.complexOrderId === r.targetComplexId)) put(o, 'target')
    const targets = broker.orders.filter((x) => x.role === 'target')
    broker.cancelResult = cancelResultOf(targets)
    if (unknown && targets.length) {
      const affirmative = r.targetComplexId ? targets.every((t) => CANCEL_EVIDENCE.has(t.status)) : targets.some((t) => t.id === r.targetOrderId && CANCEL_EVIDENCE.has(t.status))
      if (affirmative) {
        dispatch = 'acknowledged'
        error = undefined
      } else if (broker.cancelResult && broker.cancelResult !== 'requested') error = SETTLED_TEXT[broker.cancelResult]
    }
  } else {
    const mine = r.externalId ? orders.filter((o) => o.externalIdentifier === r.externalId) : []
    const distinct = new Set(mine.filter((o) => !(r.operation === 'bracket' && o.complexOrderTag && !/trigger/i.test(o.complexOrderTag))).map((o) => o.id))
    if (distinct.size > 1) alarm = `${distinct.size} orders carry the external identifier of intent ${r.id} (${[...distinct].join(', ')}). Check the account.`
    for (const o of mine) {
      const role: IntentBrokerOrder['role'] = r.operation === 'bracket' ? 'trigger' : r.operation === 'replace' ? 'replacement' : 'order'
      put(o, role)
      if (!broker.orderId) broker.orderId = o.id
      if (o.complexOrderId && r.operation === 'bracket') broker.complexOrderId = o.complexOrderId
    }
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
