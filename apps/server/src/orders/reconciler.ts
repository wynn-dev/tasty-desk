import { compareVersions, doubtOf, easternDate, executedLeg, executedLegs, isDone, isTerminal, legName, legsOf, orderStatus, QTY_EPS, sameAction, sameLeg, spell, type LegKnown } from '@tasty-desk/core'
import type { CancelResult, Env, IntentBroker, IntentBrokerOrder, IntentDispatch, LegAction, Order, ServerAlarm } from '@tasty-desk/core/types'
import type { BrokerPort } from './engine'
import { cancelResultOf, hasFill, isOther, isUnresolved, isWorking, needsWatching, outcomeOf, primaryOrder, type IntentRow, type IntentStore, type LegFill } from './intents'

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
  /** outcome unknown or still being sent: always admitted, never evicted */
  unknown: boolean
}

const MAX_TRACKED = 1000
const ACTIONS: LegAction[] = ['Buy to Open', 'Buy to Close', 'Sell to Open', 'Sell to Close', 'Buy', 'Sell']

/** Sum one order's maxima. A plain Buy or Sell can repeat a more specific report of the same leg. */
function totalFilled(legs: Map<string, number>): number {
  const named = []
  let total = 0
  for (const [name, filled] of legs) {
    // Match the longer actions first. The symbol itself may contain spaces.
    const action = ACTIONS.find((a) => name.startsWith(`${a} `))
    if (!action) total += filled
    else named.push({ action, symbol: name.slice(action.length + 1), filled })
  }
  for (const leg of named) {
    // Open and Close are distinct. Count only what the plain report adds to them.
    const covered = leg.action === 'Buy' || leg.action === 'Sell'
      ? named.reduce((n, other) => n + (other !== leg && sameLeg(leg, other) ? other.filled : 0), 0)
      : 0
    total += Math.max(0, leg.filled - covered)
  }
  return total
}

export class Reconciler {
  private tracked = new Map<string, Tracked>()
  private scans = new Map<string, Promise<void>>()
  private rescan = new Set<string>()
  /** per account being scanned: the cancels that were unknown ever since the scan began, and the orders newly being cancelled since */
  private scanning = new Map<string, { unknown: Set<string>; cancelling: Set<string> }>()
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
    return needsWatching(r) || [...this.unsaved.values()].some((f) => f.account === r.account && r.broker?.orders.some((o) => o.id === f.orderId))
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
    this.publish(this.saveFills())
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

  /** Take in what a leg executed; true when that is more than was known. */
  private keep(f: LegFill): boolean {
    const key = JSON.stringify([f.account, f.orderId, f.leg])
    let known = this.unsaved.get(key)?.filled ?? 0
    try {
      known = Math.max(known, this.d.intents.fills(f.env, f.account, f.orderId).find((x) => x.leg === f.leg)?.filled ?? 0)
    } catch {
      /* cannot tell: saving it compares again */
    }
    if (f.filled <= known) return false
    this.unsaved.set(key, f)
    return true
  }

  /**
   * The legs an order has: every one it was ever reported with, for the most it
   * was ever for, and every one we placed it with. A replacement takes over what
   * is left of another order, and a bracket's orders share one identifier:
   * neither is known from what we sent.
   */
  legs(account: string, o: Order): LegKnown[] {
    const r = o.externalIdentifier?.startsWith('td-') ? this.d.intents.get(o.externalIdentifier.slice(3)) : undefined
    const placed = r?.operation === 'place' && r.env === this.d.env && r.account === account && r.externalId === o.externalIdentifier ? (r.context.legs ?? []) : []
    return [...this.d.intents.legs(this.d.env, account, o.id), ...placed.map(({ action, symbol, instrumentType, quantity }) => ({ action, symbol: spell(symbol), instrumentType, quantity: quantity ?? 0, placed: !!quantity }))]
  }

  /**
   * The known legs that a report of a filled order leaves out: they filled too.
   * That is only implied, so it counts for good only from a report whose own
   * legs are all fully named and for all that is known of them. Any other is in
   * doubt until the full answer: of it only what it says itself is taken in.
   */
  private implied(account: string, o: Order): { leg: string; filled: number }[] {
    const known = this.legs(account, o).filter((k) => k.symbol)
    const legs = legsOf(o)
    const whole = legs.length > 0 && known.every((k) => {
      const same = legs.filter((l) => sameLeg(l, k))
      return !same.length || same.reduce((a, l) => a + l.quantity, 0) >= k.quantity - QTY_EPS
    })
    return whole ? known.filter((k, i) => ![...legs, ...known.slice(0, i)].some((l) => sameLeg(l, k))).map((k) => ({ leg: legName(k), filled: k.quantity })) : []
  }

  /**
   * Take in what a report says for good, before anything is decided on it: what
   * executed, also in a version that loses to a newer one or that an earlier
   * session asked for, and the legs, kept over a restart (one that can't be
   * saved now is when the order is next reported). True when more executed than was known.
   */
  learn(account: string, o: Order): boolean {
    const keep = (l: { leg: string; filled: number }) => this.keep({ env: this.d.env, account, orderId: o.id, ...l })
    const grew = executedLegs(o).filter(keep)
    try {
      const saved = this.d.intents.legs(this.d.env, account, o.id)
      for (const leg of [...legsOf(o), ...this.legs(account, o)])
        if (!saved.some((s) => s.action === leg.action && s.symbol === leg.symbol && s.quantity >= leg.quantity)) this.d.intents.raiseLeg({ env: this.d.env, account, orderId: o.id, leg })
    } catch (e) {
      this.d.log?.(`could not save the legs of orders of account ${account}: ${(e as Error).message}`)
    }
    if (o.status === 'Filled') grew.push(...this.implied(account, o).filter(keep))
    return grew.length > 0
  }

  /** The account's record of a reported order: what everything but the fills in the report itself is read from. Without a session that is what is saved. */
  record(account: string, o: Order): Order {
    const port = this.d.broker()
    return port?.account(account) ? port.store(account).record(o) : (this.d.intents.savedOrder(this.d.env, account, o.id)?.order ?? o)
  }

  /**
   * Every order in anything the broker sent, once it is in the account's record
   * of it: brings every sent intent the orders say something about up to date,
   * finished ones too. Orders of one answer are taken together.
   */
  onOrders(acct: string, reports: Order[]) {
    const orders = reports.map((o) => this.record(acct, o))
    // First, and in memory: nothing that fails below may leave another cancel allowed. Also from a version that loses
    // to a newer one, or from an earlier session: no recheck so far has seen what came after it.
    const withdrawn = this.cancelling(acct, [...reports, ...orders].filter((o) => !isWorking(o)).map((o) => o.id))
    // Published once all of the report is in: never what filled without the status and the doubt that came with it.
    const held = (this.held = new Set(withdrawn))
    try {
      for (const id of this.saveFills()) held.add(id)
      const shown = orders.filter((o) => o.status)
      for (const r of this.d.intents.touching(this.d.env, acct, shown)) this.apply(r.id, related(r, shown), false).catch((e) => this.d.log?.(`could not update ${r.id}: ${(e as Error).message}`))
    } catch (e) {
      this.d.log?.(`could not take in orders of account ${acct}: ${(e as Error).message}`)
    } finally {
      this.held = undefined
      this.publish(held)
    }
  }

  /** While reports are taken in: what to publish once they are. */
  private held: Set<string> | undefined

  private publish(ids: Iterable<string>) {
    for (const id of ids)
      try {
        this.d.publish(id)
      } catch (e) {
        this.d.log?.(`publish ${id}: ${(e as Error).message}`)
      }
  }

  /** The actions that changed with it, for the caller to publish. */
  private saveFills(): Set<string> {
    if (!this.unsaved.size) return new Set()
    const update = (fills: LegFill[]) => {
      const changed = new Set<string>()
      for (const f of new Map(fills.map((f) => [`${f.account} ${f.orderId}`, f])).values())
        for (const r of this.d.intents.about(f.env, f.account, f.orderId)) {
          const out = this.fold(r, [])
          if (JSON.stringify(out.broker) !== JSON.stringify(r.broker) && this.d.intents.updateBroker(r, out.broker, out.dispatch !== r.dispatch ? out.dispatch : undefined, out.error ?? null)) changed.add(r.id)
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
    return changed
  }

  /** The most each leg of an order was ever seen to have executed, recorded or not saved yet, each fill once (`foldUnnamed`). */
  legFills(account: string, orderId: string): { legs: Map<string, number>; unsaved: LegFill[] } {
    const legs = new Map(this.d.intents.fills(this.d.env, account, orderId).map((f) => [f.leg, f.filled]))
    const unsaved = [...this.unsaved.values()].filter((f) => f.account === account && f.orderId === orderId && f.filled > (legs.get(f.leg) ?? 0))
    for (const f of unsaved) legs.set(f.leg, f.filled)
    return { legs: foldUnnamed(legs), unsaved }
  }

  /** Everything ever seen to have executed in a symbol of an account, bought and sold, recorded or not saved yet. It only goes up. */
  executed(account: string, symbol: string): number {
    const legs = ACTIONS.map((a) => `${a} ${symbol}`)
    const most = new Map<string, Map<string, number>>()
    for (const f of [...this.d.intents.fillsOf(this.d.env, account, legs), ...[...this.unsaved.values()].filter((x) => x.account === account && legs.includes(x.leg))]) {
      const order = most.get(f.orderId) ?? new Map<string, number>()
      order.set(f.leg, Math.max(order.get(f.leg) ?? 0, f.filled))
      most.set(f.orderId, order)
    }
    return [...most.values()].reduce((a, order) => a + totalFilled(order), 0)
  }

  /** An order with everything ever seen to have executed of it. */
  known(account: string, o: IntentBrokerOrder): IntentBrokerOrder {
    const { legs, unsaved } = this.legFills(account, o.id)
    const filled = Math.max(o.filledQuantity ?? 0, totalFilled(legs))
    return { ...o, filledQuantity: filled || undefined, unsavedFills: unsaved.length ? unsaved.map(({ leg, filled }) => ({ leg, filled })) : undefined }
  }

  /** `fold` with the account's record of the orders, and everything ever seen filled: never without the doubt there is about it. */
  fold(r: IntentRow, orders: Order[]): Folded {
    const known = (o: IntentBrokerOrder) => ({ ...this.known(r.account, o), uncertain: o.uncertain ?? this.doubt(r.account, o.id) })
    return fold(r, orders.map((o) => this.record(r.account, o)), known)
  }

  /** What the account says is in doubt about an order. */
  private doubt(account: string, id: string): string | undefined {
    const port = this.d.broker()
    const o = port?.account(account) ? port.store(account).recordOf(id) : this.d.intents.savedOrder(this.d.env, account, id)?.order
    return o && doubtOf(o)
  }

  /** Read a rejected cancel's targets once: it often means they just finished, and the stream may not have said so yet. */
  async readTargets(r: IntentRow) {
    const port = this.d.broker()
    if (!port) return
    const store = port.store(r.account)
    let orders: Order[] = []
    try {
      orders = r.targetComplexId ? (await port.getComplexOrder(r.account, r.targetComplexId)).orders : [await port.getOrder(r.account, r.targetOrderId!)]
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
    const unknownAtStart = new Set(mine.filter((t) => { const r = this.d.intents.get(t.id); return r && outcomeOf(r) === 'unknown' }).map((t) => t.id))
    const startDate = easternDate(since, -1)
    this.scanning.set(acct, { unknown: unknownAtStart, cancelling: new Set() })
    const store = port.store(acct)
    const asOf = store.readMark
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
    // The store merges by the same policy, and keeps the fills of the losing versions too.
    for (const o of history.orders) store.observeOrder(o, asOf, true)
    for (const o of live.orders) store.observeOrder(o, asOf, !live.complete)
    const all = [...byId.values()].map((o) => this.record(acct, o))
    const complete = live.complete && history.complete && !conflicted
    const checked: string[] = []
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
        // A failed or partial check proves nothing: what an earlier one showed still counts.
        if (complete) this.d.intents.setWorking(r, after.operation === 'cancel' && unknownAtStart.has(r.id) ? this.shownWorking(after, hits.filter((o) => isWorking(byId.get(o.id)!))) : [])
        this.d.intents.markChecked(r.id, complete)
        checked.push(r.id)
      }
      if (after) t.unknown = isUnresolved(after)
      if (after && this.watch(after)) this.schedule(t, t.unknown)
      else this.tracked.delete(t.id)
      if (unknownBefore && !(after && isUnresolved(after))) this.d.log?.(`reconciled intent ${r.id}: ${after?.dispatch}`)
    }
    // Once all are: what one cancel offers also depends on the others.
    for (const id of checked) this.d.publish(id)
  }

  /** These orders ended, or a cancel of them is being sent or has started: no scan that began before says anything about them any more. The cancels that offered another one. */
  cancelling(acct: string, orderIds: string[]): string[] {
    for (const id of orderIds) this.scanning.get(acct)?.cancelling.add(id)
    return this.d.intents.notWorking(acct, orderIds)
  }

  /** The orders this cancel should have reached that a scan shows working, and nothing heard since it began says otherwise of. */
  private shownWorking(r: IntentRow, scanned: Order[]): string[] {
    const out = this.scanning.get(r.account)?.cancelling
    const known = new Map((r.broker?.orders ?? []).filter((o) => o.role !== 'replacement' && isWorking(o)).map((o) => [o.id, o]))
    return scanned.filter((o) => known.has(o.id) && isWorking(o) && !out?.has(o.id)).map((o) => o.id)
  }

  /** Fold order versions into an intent, persist and publish what changed. */
  async apply(id: string, orders: Order[], fromScan: boolean) {
    const r = this.d.intents.get(id)
    if (!r) return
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
    if (this.held) this.held.add(r.id)
    else this.d.publish(r.id)
    const after = this.d.intents.get(r.id)
    if (after && outcomeOf(after) !== 'unknown') this.scanning.get(r.account)?.unknown.delete(r.id)
    // One still being sent is watched from its answer on (engine): what was seen before it is no reason for a check then.
    if (after && after.dispatch !== 'dispatching') this.track(after)
  }
}

/**
 * What each leg executed, with every fill once. One reported without a readable
 * action or symbol is also on record under the leg's full name, from another
 * report: only what it has more than those it may be is news, and of that leg
 * when there is just one.
 */
function foldUnnamed(fills: Map<string, number>): Map<string, number> {
  const legs = [...fills].map(([name, filled]) => {
    // The longer actions come first. A symbol may contain spaces.
    const action = ACTIONS.find((a) => name.startsWith(`${a} `))
    const symbol = name.slice((action ?? 'undefined').length + 1)
    return { name, action, symbol: symbol === 'undefined' ? undefined : symbol, filled }
  })
  const named = legs.filter((l) => l.action && l.symbol)
  const rest = []
  for (const l of legs) {
    if (named.includes(l)) continue
    const may = named.filter((k) => (!l.symbol || l.symbol === k.symbol) && (!l.action || sameAction(l.action, k.action!))).sort((a, b) => b.filled - a.filled)
    // `Sell` and `Sell to Close` are one leg: the most of it counts.
    const more = l.filled - may.filter((k, i) => !may.slice(0, i).some((x) => sameLeg(x, k))).reduce((a, k) => a + k.filled, 0)
    if (more <= 0) continue
    if (may.length === 1) may[0].filled += more
    else rest.push({ ...l, filled: more })
  }
  return new Map([...named, ...rest].map((l) => [l.name, l.filled]))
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
    const status = orderStatus(o)
    const fill = !hasFill(o) ? '' : `filled ${o.filledQuantity ?? o.quantity ?? ''}${o.quantity ? ` of ${o.quantity}` : ''}`
    return `#${o.id} ${status === 'Filled' ? fill : [status, fill].filter(Boolean).join(', ')}`
  })
  return `The orders ended differently: ${each.join('; ')}.${orders.some(hasFill) ? ' Check the positions.' : ''}`
}

/** Why a cancel is not done: an order its review did not list still works. */
function stillOpen(o: IntentBrokerOrder): string {
  if (!o.status) return `The status of order #${o.id} is unknown. Checking; the cancel will NOT be resent.`
  return o.role === 'replacement'
    ? `Order #${o.id} took the place of an order of this cancel and is still working (${o.status}). This cancel does not reach it: cancel order #${o.id} by itself.`
    : `Order #${o.id} is in this group and still working (${o.status}); it was not there when the cancel was reviewed. Checking; the cancel will NOT be resent.`
}

/** An order as an intent keeps it. While its reports disagree nobody can say for how much it is in all. */
export function brokerOrder(o: Order, role: IntentBrokerOrder['role']): IntentBrokerOrder {
  const filledQuantity = o.legs.reduce((a, l) => a + executedLeg(o.status, l), 0) || undefined
  const quantity = o.uncertain ? undefined : o.legs.reduce((a, l) => a + l.quantity, 0) || undefined
  return { id: o.id, status: o.status, role, filledQuantity, quantity, rejectReason: o.rejectReason, updatedAt: o.updatedAt, cancellable: isTerminal(o.status) || o.cancellable ? undefined : false, uncertain: o.uncertain, notFound: o.notFound }
}

/**
 * Put the account's record of an order (`next`) into a list. It is the record
 * that counts, also where its status went back and after a restart: which
 * report is right is decided there, once. A status it can't read says nothing.
 */
export function putOrder(orders: IntentBrokerOrder[], next: IntentBrokerOrder) {
  const i = orders.findIndex((x) => x.id === next.id)
  if (i < 0) {
    orders.push(next)
    return
  }
  const prev = orders[i]
  // It is for no less than any report said, unless they disagree.
  const quantity = next.uncertain ? undefined : Math.max(prev.quantity ?? 0, next.quantity ?? 0) || undefined
  orders[i] = { ...(next.status ? next : prev), role: prev.role ?? next.role, filledQuantity: next.filledQuantity ?? prev.filledQuantity, quantity, uncertain: next.uncertain, notFound: next.notFound }
}

/**
 * Pure: fold the account's records of orders into an intent's broker state.
 * - Each takes the place of what the intent has of that order (putOrder).
 * - Quantities are the most ever seen executed (`known`), whichever version won.
 * - Statuses are kept as reported; what they mean together with the quantities
 *   (`orderStatus`) is worked out where they are read, here too, and never saved.
 * - While it is being sent (`dispatching`) orders and fills are only recorded:
 *   nothing but the answer to its own request (or a restart, which turns it
 *   into unknown) settles it. What was recorded counts from then on.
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
 * - An outcome worked out from orders (`broker.inferred`), not from
 *   tastytrade's answer to our request, is worked out again when they change:
 *   dispatch, error and reject reason together.
 * - A known fill beats a rejection, always, also one tastytrade answered itself.
 * - When an unknown outcome is resolved or settled, the stale "checking"
 *   message is replaced.
 */
export function fold(r: IntentRow, orders: Order[], known: (o: IntentBrokerOrder) => IntentBrokerOrder): Folded {
  const broker: IntentBroker = r.broker ? { ...r.broker, orders: r.broker.orders.map(known) } : { orders: [] }
  let error = r.error
  let alarm: string | undefined
  const put = (o: Order, role: IntentBrokerOrder['role']) => putOrder(broker.orders, known(brokerOrder(o, role)))
  let unknown = r.dispatch === 'unknown'
  let dispatch = r.dispatch
  /** the primary order's status as reported, and its reject reason only while it is rejected */
  const primaryState = () => {
    const primary = primaryOrder(broker)
    broker.status = primary?.status ?? broker.status
    broker.rejectReason = primary?.rejectReason ?? (broker.status === 'Rejected' ? broker.rejectReason : undefined)
    return primary
  }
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
          if (r.context.done || !isDone(o)) put(o, 'member')
        } else if (lists(o.replacesOrderId)) put(o, 'replacement')
      }
    }
    for (const o of orders) if (!listed(o) && lists(o.id)) put(o, undefined)
    const targets = broker.orders.filter(listed)
    const others = broker.orders.filter((o) => !listed(o))
    const open = others.find((o) => !isTerminal(orderStatus(o)))
    broker.cancelResult = cancelResultOf(targets, others)
    // The Cancelled this was worked out from turned out not to be how it ended.
    if (broker.inferred && r.broker?.orders.some((b) => listed(b) && b.status === 'Cancelled' && targets.some((t) => t.id === b.id && orderStatus(t) !== 'Cancelled'))) {
      unknown = true
      dispatch = 'unknown'
      broker.inferred = undefined
    }
    if (unknown && targets.length) {
      const affirmative = r.targetComplexId ? targets.every((t) => CANCEL_EVIDENCE.has(orderStatus(t) ?? '')) : targets.some((t) => t.id === r.targetOrderId && CANCEL_EVIDENCE.has(orderStatus(t) ?? ''))
      if (affirmative && !open && !others.some(hasFill)) {
        dispatch = 'acknowledged'
        broker.inferred = true
        error = undefined
      } else if (broker.cancelResult === 'mixed') error = `${endedDifferently(broker.orders)} Whether tastytrade acted on the cancel request is unknown.`
      else if (broker.cancelResult && broker.cancelResult !== 'requested') error = SETTLED_TEXT[broker.cancelResult]
      else if (open) error = stillOpen(open)
      else if (r.broker?.orders.some((o) => isOther(o) && !isTerminal(orderStatus(o)))) error = 'Outcome unknown. Checking with tastytrade; it will NOT be resent.'
    }
    if (dispatch === 'acknowledged') error = open ? stillOpen(open) : !broker.cancelResult ? UNSEEN_CANCEL : others.some(hasFill) ? endedDifferently(broker.orders) : undefined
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
    const primary = primaryState()
    const ours = primary && primary.id === broker.orderId ? primary : undefined
    const rejected = ours?.status === 'Rejected' && !hasFill(ours)
    const disproved = dispatch === 'rejected' && !!ours && hasFill(ours)
    // Every order here but the one a replace is for is ours: seen now, or recorded while this was being sent.
    if ((unknown && broker.orders.some((o) => o.role !== 'original')) || broker.inferred || disproved) {
      dispatch = rejected ? 'rejected' : 'acknowledged'
      error = rejected ? (broker.rejectReason ?? 'Rejected by tastytrade') : undefined
      broker.inferred = true
    }
  }
  primaryState()
  const strip = (b: IntentBroker | undefined) => JSON.stringify(b ? { ...b, updatedAt: undefined } : null)
  // Every change gets a version of its own: a device acknowledges the one it was shown.
  if (strip(broker) !== strip(r.broker)) broker.updatedAt = Math.max(Date.now(), (r.broker?.updatedAt ?? 0) + 1)
  return { broker, dispatch, error, alarm }
}
