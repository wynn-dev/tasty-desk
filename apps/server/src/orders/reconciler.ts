import { easternDate, isTerminal } from '@tasty-desk/core'
import type { Env, IntentBroker, IntentBrokerOrder, Order, ServerAlarm } from '@tasty-desk/core/types'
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

  /** Watch an intent until it no longer needs it. */
  track(r: IntentRow) {
    if (!needsWatching(r)) {
      this.tracked.delete(r.id)
      return
    }
    if (this.tracked.has(r.id)) return
    if (this.tracked.size >= MAX_TRACKED) {
      this.d.alarm({ level: 'warning', message: `More than ${MAX_TRACKED} order intents need watching; the oldest acknowledged ones are only checked on resync.` })
      return
    }
    const unknown = r.dispatch === 'unknown' || r.dispatch === 'dispatching'
    this.tracked.set(r.id, { id: r.id, account: r.account, since: r.dispatchedAt ?? r.createdAt, nextAt: Date.now() + (unknown ? Math.min(this.fastMs, 2000) : this.slowMs) })
  }

  private tick() {
    const now = Date.now()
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
    const startDate = easternDate(since, -1)
    const { live, history } = await port.scanOrders(acct, startDate)
    const byId = new Map<string, Order>()
    // Each list on its own: a failed list contributes nothing, the other still counts.
    for (const o of [...history.orders, ...live.orders]) {
      const prev = byId.get(o.id)
      if (!prev || (o.updatedAt ?? 0) >= (prev.updatedAt ?? 0)) byId.set(o.id, o)
    }
    const all = [...byId.values()]
    for (const o of all) port.store(acct).observeOrder(o)
    const complete = live.complete && history.complete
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
        this.d.intents.markChecked(r.id, complete)
        this.d.publish(r.id)
      }
      if (after && needsWatching(after)) this.schedule(t, after.dispatch === 'unknown' || after.dispatch === 'dispatching')
      else this.tracked.delete(t.id)
      if (unknownBefore && after?.dispatch !== 'unknown') this.d.log?.(`reconciled intent ${r.id}: ${after?.dispatch}`)
    }
  }

  /**
   * Fold order versions into an intent. For an unknown outcome, an order
   * carrying our external identifier is positive evidence: Rejected →
   * rejected, anything else → acknowledged. Several distinct orders with our
   * identifier raise an alarm.
   */
  private async apply(id: string, orders: Order[], fromScan: boolean) {
    const r = this.d.intents.get(id)
    if (!r) return
    const port = this.d.broker()
    const unknown = r.dispatch === 'unknown' || r.dispatch === 'dispatching'
    const broker: IntentBroker = r.broker ? { ...r.broker, orders: [...r.broker.orders] } : { orders: [] }
    const put = (o: Order, role: IntentBrokerOrder['role']) => {
      const i = broker.orders.findIndex((x) => x.id === o.id)
      const prev = i >= 0 ? broker.orders[i] : undefined
      if (prev && (prev.updatedAt ?? 0) > (o.updatedAt ?? 0)) return
      if (prev && isTerminal(prev.status) && !isTerminal(o.status)) return
      let filled = 0
      let qty = 0
      for (const l of o.legs) {
        qty += l.quantity
        for (const f of l.fills ?? []) filled += f.quantity
      }
      const next: IntentBrokerOrder = { id: o.id, status: o.status, role: prev?.role ?? role, filledQuantity: filled || undefined, quantity: qty || undefined, rejectReason: o.rejectReason, updatedAt: o.updatedAt }
      if (i >= 0) broker.orders[i] = next
      else broker.orders.push(next)
    }
    let dispatch = r.dispatch
    const mine = r.externalId ? orders.filter((o) => o.externalIdentifier === r.externalId) : []
    if (r.operation === 'cancel') {
      for (const o of orders) if (o.id === r.targetOrderId || r.context.components?.includes(o.id) || (r.targetComplexId && o.complexOrderId === r.targetComplexId)) put(o, 'target')
      if (unknown) {
        // Evidence for a cancel: a target that is cancelling or done.
        const targets = broker.orders.filter((x) => x.role === 'target')
        if (targets.some((x) => x.status === 'Cancel Requested' || isTerminal(x.status))) dispatch = 'acknowledged'
      }
    } else {
      const distinct = new Set(mine.filter((o) => !(r.operation === 'bracket' && o.complexOrderTag && !/trigger/i.test(o.complexOrderTag))).map((o) => o.id))
      if (distinct.size > 1) {
        const msg = `${distinct.size} orders carry the external identifier of intent ${r.id} (${[...distinct].join(', ')}). Check the account.`
        this.d.intents.setAlarm(r.id, msg)
        this.d.alarm({ level: 'critical', intentId: r.id, accountNumber: r.account, message: msg })
      }
      for (const o of mine) {
        const role: IntentBrokerOrder['role'] = r.operation === 'bracket' ? 'trigger' : r.operation === 'replace' ? 'replacement' : 'order'
        put(o, role)
        if (!broker.orderId) broker.orderId = o.id
        if (o.complexOrderId && r.operation === 'bracket') broker.complexOrderId = o.complexOrderId
      }
      for (const o of orders) {
        if (mine.includes(o)) continue
        if (r.operation === 'replace' && o.id === r.targetOrderId) put(o, 'original')
        else if (r.operation === 'bracket' && broker.complexOrderId && o.complexOrderId === broker.complexOrderId) put(o, 'exit')
        else if (broker.orders.some((x) => x.id === o.id)) put(o, undefined)
      }
      if (r.operation === 'replace') broker.originalOrderId = r.targetOrderId
      if (unknown && mine.length) {
        const primary = broker.orders.find((x) => x.id === broker.orderId)
        dispatch = primary?.status === 'Rejected' ? 'rejected' : 'acknowledged'
      }
      // A bracket found by its trigger: fetch the whole group once.
      if (r.operation === 'bracket' && broker.complexOrderId && port && !broker.orders.some((x) => x.role === 'exit') && fromScan) {
        try {
          const g = await port.getComplexOrder(r.account, broker.complexOrderId)
          for (const o of g.orders) put(o, o.id === broker.orderId ? 'trigger' : 'exit')
        } catch {
          /* next scan */
        }
      }
    }
    const primary = broker.orders.find((x) => x.id === broker.orderId) ?? broker.orders[0]
    broker.status = primary?.status ?? broker.status
    broker.rejectReason = primary?.rejectReason ?? broker.rejectReason
    broker.updatedAt = Date.now()
    if (JSON.stringify(broker) === JSON.stringify(r.broker) && dispatch === r.dispatch) return
    try {
      this.d.intents.updateBroker(r.id, broker, dispatch !== r.dispatch ? dispatch : undefined)
    } catch (e) {
      this.d.alarm({ level: 'critical', intentId: r.id, message: `Could not save the broker state of intent ${r.id}: ${(e as Error).message}` })
      return
    }
    this.d.publish(r.id)
    const after = this.d.intents.get(r.id)
    if (after && !needsWatching(after)) this.tracked.delete(r.id)
  }
}
