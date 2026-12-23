import type { Database } from 'bun:sqlite'
import { closingAction, compareVersions, isDone, isTerminal, legsOf, ORDER_STATUS_RANK, orderStatus, orderStatusText, PROGRESS, QTY_EPS, sameLeg, spell, UNREAD, unreadOf, type LegKnown, type OrderVersion, type SavedOrder } from '@tasty-desk/core'
import type {
  CancelChoice,
  DryRunResult,
  Env,
  CancelResult,
  IntentBroker,
  IntentBrokerOrder,
  IntentDispatch,
  IntentOperation,
  IntentOutcome,
  IntentPrincipal,
  IntentReview,
  InstrumentType,
  LegAction,
  LegEffect,
  Order,
  OrderIntent,
  PriceEffect
} from '@tasty-desk/core/types'

// Persistence for reviewed order intents. Rows are written before anything
// is sent; the dispatch claim is a conditional UPDATE so exactly one caller
// can ever transmit an intent. No transaction is held across network calls.

/**
 * What a cancel or a change acts on and may reach, by the account's record.
 * Its review saves it; the send works it out again and compares.
 */
export interface Reviewed {
  /** the complex order that the target is, or belongs to */
  group?: string
  /** that, or of an order that lost it when it was changed, the one it was in before: where the rest is from */
  around?: string
  /** every order tastytrade answered with */
  read: string[]
  /** the orders it acts on: all that the line of each means, and what of its legs had filled */
  orders: { id: string; meaning: unknown; filled: number[] }[]
  /** the other open orders around them: what tastytrade does to those is not known */
  members: string[]
  /** the instrument type of every leg of all of these ('unknown' when the broker did not say) */
  targetTypes: string[]
  /** cancel of exits: the entries whose position is then without them, what each filled (undefined: not known), and the `line` that says so once it did */
  entries: { id: string; filled?: number; line?: string }[]
}

/** Server-only facts captured at review time and re-checked before sending. */
export interface IntentContext extends Partial<Reviewed> {
  legs?: { symbol: string; instrumentType: InstrumentType; streamerSymbol: string; multiplier?: number; action: LegAction; quantity: number }[]
  orderType?: string
  /** place, bracket, replace: what each leg does to its position, all that was known to have executed in its symbol when that position was asked for, and how much of the position other orders were already closing */
  effects?: (LegEffect & { executed: number; taken: number })[]
  /** replace: the order is the entry of a bracket, and so is the one that takes its place */
  entry?: boolean
  /** cancel: the components being cancelled */
  components?: string[]
  /** cancel: whoever sends it has seen the review, and one with less left to fill is still what they saw */
  listed?: boolean
  /** cancel of a group: its orders that were already done at review */
  done?: string[]
  /** cancel: the unknown cancel this one is sent after, on the owner's explicit request */
  resendOf?: string
  /** agent: token generation the intent was made under */
  agentGen?: string
}

type LegThen = { action: string; symbol: string; quantity?: number; instrumentType?: string }
/** What a server from before the records of orders kept of what a request was reviewed on (`listed` first had `material` without types): see `fillRecords`. */
interface ContextThen extends Omit<IntentContext, 'listed'> {
  original?: { status: string; updatedAt?: number; legs: (LegThen & { quantity: number })[] }
  listed?: { orders: { id: string; meaning?: { legs: LegThen[]; types: string[] }; material?: { legs: LegThen[] } }[]; entries: { id: string }[] }
}

export interface IntentApproval {
  approvalId: string
  deviceId: string
  /** the trade key that signed it, if the device has one */
  tradeKey?: string
  at: number
}

export interface IntentRow {
  id: string
  env: Env
  account: string
  operation: IntentOperation
  principal: IntentPrincipal
  clientRequestId?: string
  /** canonical fingerprint of what the client asked for; an idempotency key is bound to it */
  fingerprint?: string
  targetOrderId?: string
  targetComplexId?: string
  externalId?: string
  request?: Record<string, unknown>
  view: {
    summary: string[]
    warnings: { code: string; message: string }[]
    dryRun?: DryRunResult
    effectivePrice?: { price: number; effect: PriceEffect; basis: 'limit' | 'stop' | 'market-ask' | 'market-bid' }
  }
  context: IntentContext
  brokerageGen: number
  review: IntentReview
  dispatch?: IntentDispatch
  broker?: IntentBroker
  error?: string
  approval?: IntentApproval
  createdAt: number
  expiresAt: number
  dispatchedAt?: number
  updatedAt: number
  lastCheckAt?: number
  lastCheckComplete?: boolean
  checks: number
  ackBy?: string
  ackAt?: number
  /** per-device acknowledgements, each of the version (`broker.updatedAt`) and the outcome that device was shown */
  acks?: NonNullable<OrderIntent['acknowledgements']>
  alarm?: string
}

/** How much of one leg of a broker order was seen executed. */
export interface LegFill {
  env: Env
  account: string
  orderId: string
  leg: string
  filled: number
}

/** A leg a broker order was seen with. */
export interface OrderLegKnown {
  env: Env
  account: string
  orderId: string
  leg: LegKnown
}

interface Raw {
  id: string
  env: string
  account: string
  operation: string
  principal_kind: string
  principal_id: string
  principal_name: string | null
  client_request_id: string | null
  target_order_id: string | null
  target_complex_id: string | null
  external_id: string | null
  request: string | null
  view: string
  context: string | null
  brokerage_gen: number
  review: string
  dispatch: string | null
  broker: string | null
  error: string | null
  approval: string | null
  created_at: number
  expires_at: number
  dispatched_at: number | null
  updated_at: number
  last_check_at: number | null
  last_check_complete: number | null
  checks: number
  ack_by: string | null
  ack_at: number | null
  alarm: string | null
  request_fingerprint: string | null
  acks: string | null
}

const j = <T>(s: string | null): T | undefined => (s ? (JSON.parse(s) as T) : undefined)
const u = <T>(v: T | null): T | undefined => (v === null ? undefined : v)

function fromRaw(r: Raw): IntentRow {
  return {
    id: r.id,
    env: r.env as Env,
    account: r.account,
    operation: r.operation as IntentOperation,
    principal: { kind: r.principal_kind as 'device' | 'agent', id: r.principal_id, name: u(r.principal_name) },
    clientRequestId: u(r.client_request_id),
    fingerprint: u(r.request_fingerprint),
    targetOrderId: u(r.target_order_id),
    targetComplexId: u(r.target_complex_id),
    externalId: u(r.external_id),
    request: j(r.request),
    view: JSON.parse(r.view),
    context: j(r.context) ?? {},
    brokerageGen: r.brokerage_gen,
    review: r.review as IntentReview,
    dispatch: u(r.dispatch) as IntentDispatch | undefined,
    broker: j(r.broker),
    error: u(r.error),
    approval: j(r.approval),
    createdAt: r.created_at,
    expiresAt: r.expires_at,
    dispatchedAt: u(r.dispatched_at),
    updatedAt: r.updated_at,
    lastCheckAt: u(r.last_check_at),
    lastCheckComplete: r.last_check_complete === null ? undefined : r.last_check_complete === 1,
    checks: r.checks,
    ackBy: u(r.ack_by),
    ackAt: u(r.ack_at),
    acks: j(r.acks),
    alarm: u(r.alarm)
  }
}

/**
 * A cancel one device sent that was rejected, or whose orders filled, partly
 * filled or ended some other way, unless that device acknowledged the version
 * that says so, and saw an outcome that did (one of those never becomes another
 * without a new version).
 */
const UNSEEN_RESULT = `(operation = 'cancel' AND principal_kind = 'device' AND principal_id = ?
  AND COALESCE(json_extract(broker, '$.cancelResult'), dispatch) IN ('rejected', 'filled', 'partial', 'mixed', 'other')
  AND NOT EXISTS (SELECT 1 FROM json_each(acks) a WHERE json_extract(a.value, '$.by') = ?
    AND COALESCE(json_extract(a.value, '$.outcome'), 'settled') IN ('accepted', 'rejected', 'settled')
    AND COALESCE(json_extract(a.value, '$.seen'), json_extract(a.value, '$.at')) >= COALESCE(json_extract(broker, '$.updatedAt'), 0)))`

/** Is any of this order known to have filled? That beats a rejection. */
export const hasFill = (o: IntentBrokerOrder) => orderStatus(o) === 'Filled' || !!o.filledQuantity

/** Of a cancel: an order its review did not list, but which is in the group or took the place of one of its orders since. */
export const isOther = (o: IntentBrokerOrder): boolean => o.role === 'member' || o.role === 'replacement'

/**
 * What a cancel achieved, from its targets. Undefined while any of them still
 * works and is not cancelling, or while any other order (`others`: in the
 * group, or in the place of one of them) is not done; one of those that
 * filled is never a plain success. An order that ended while its reports
 * disagree is not done: what it did is not known yet.
 */
export function cancelResultOf(targets: IntentBrokerOrder[], others: IntentBrokerOrder[] = []): CancelResult | undefined {
  const done = (o: IntentBrokerOrder) => isDone(o) && !o.uncertain
  const whole = (o: IntentBrokerOrder) => orderStatus(o) === 'Filled'
  if (!targets.length || !others.every(done)) return undefined
  if (others.some(hasFill)) return !targets.every(done) ? undefined : [...targets, ...others].every(whole) ? 'filled' : 'mixed'
  if (targets.every(done)) {
    if (targets.every((t) => t.status === 'Cancelled' && !hasFill(t))) return 'cancelled'
    if (targets.every(whole)) return 'filled'
    if (targets.length === 1) return hasFill(targets[0]) ? 'partial' : 'other'
    return targets.some((t) => hasFill(t) || t.status === 'Cancelled') ? 'mixed' : 'other'
  }
  return targets.every((t) => done(t) || t.status === 'Cancel Requested') ? 'requested' : undefined
}

/** The order an intent is about: the one it placed, its replacement, its bracket's trigger or its cancel's target. */
export const primaryOrder = (b: IntentBroker): IntentBrokerOrder | undefined => b.orders.find((o) => o.id === b.orderId) ?? b.orders[0]

/**
 * The broker's side as everyone sees it. A row holds only what tastytrade
 * reported and the most that was seen filled; the statuses, the reject reason
 * and the cancel's result are worked out from those on every read.
 */
function brokerView(b: IntentBroker): IntentBroker {
  const primary = primaryOrder(b)
  return {
    ...b,
    status: primary ? orderStatusText(primary) : b.status,
    rejectReason: primary && hasFill(primary) ? undefined : b.rejectReason,
    // never less than the row says, so this and UNRESOLVED (in SQL) agree
    cancelResult: b.cancelResult && (cancelResultOf(b.orders.filter((o) => !isOther(o)), b.orders.filter(isOther)) ?? b.cancelResult),
    orders: b.orders.map((o) => ({ ...o, status: orderStatus(o), rejectReason: hasFill(o) ? undefined : o.rejectReason }))
  }
}

/** Public outcome from the three state dimensions. */
export function outcomeOf(r: Pick<IntentRow, 'operation' | 'review' | 'dispatch' | 'broker'>): IntentOutcome {
  const primary = r.broker && primaryOrder(r.broker)
  const result = r.broker && brokerView(r.broker).cancelResult
  if (r.review === 'expired') return 'expired'
  if (r.review === 'denied') return 'denied'
  switch (r.dispatch) {
    case undefined:
      return 'reviewed'
    case 'dispatching':
      return 'pending'
    case 'refused':
      return 'refused'
    case 'rejected':
      // of our own order, a fill says more than any rejection
      return r.operation !== 'cancel' && primary && primary.id === r.broker?.orderId && hasFill(primary) ? 'accepted' : 'rejected'
    case 'unknown':
      // a cancel whose targets are all done: the exposure is known, the attempt is not
      return result && result !== 'requested' ? 'settled' : 'unknown'
    case 'acknowledged':
      // a cancel is only accepted once its targets show it
      if (r.operation === 'cancel' && !result) return 'unknown'
      // something its review did not list filled meanwhile: not a plain success
      if (r.operation === 'cancel' && r.broker!.orders.some((o) => isOther(o) && hasFill(o))) return 'settled'
      return r.broker?.status === 'Rejected' && !(primary && hasFill(primary)) ? 'rejected' : 'accepted'
  }
}

/** Being sent, or nobody knows (yet) what came of it. UNRESOLVED is the same in SQL. */
export const isUnresolved = (r: Pick<IntentRow, 'operation' | 'review' | 'dispatch' | 'broker'>): boolean => ['pending', 'unknown'].includes(outcomeOf(r))
const UNRESOLVED = `(dispatch = 'dispatching'
  OR (dispatch = 'unknown' AND (operation != 'cancel' OR COALESCE(json_extract(broker, '$.cancelResult'), 'requested') = 'requested'))
  OR (dispatch = 'acknowledged' AND operation = 'cancel' AND json_extract(broker, '$.cancelResult') IS NULL))`

/** What another cancel of an order needs to be able to read of it. */
export const CANCEL_AGAIN = [...PROGRESS, 'cancellable'] as const

/** Known to be open, not being cancelled, and tastytrade would take a cancel of it. */
export const isWorking = (o: OrderVersion & { cancellable?: boolean; [UNREAD]?: readonly string[] }): boolean =>
  !isDone(o) && !o.uncertain && ORDER_STATUS_RANK(o.status) > 0 && o.status !== 'Cancel Requested' && o.cancellable !== false && !unreadOf(o, CANCEL_AGAIN).length

/** Can this cancel reach the order? A group's reaches whatever is in the group (`group`: the one the order is in). */
export const reaches = (c: IntentRow, orderId: string, group: string | undefined): boolean =>
  c.targetOrderId === orderId || !!c.context.components?.includes(orderId) || (!!group && c.targetComplexId === group)

export function toView(r: IntentRow, cancelAgain: CancelChoice[] = []): OrderIntent {
  const outcome = outcomeOf(r)
  return {
    id: r.id,
    accountNumber: r.account,
    env: r.env,
    operation: r.operation,
    principal: r.principal,
    clientRequestId: r.clientRequestId,
    createdAt: r.createdAt,
    expiresAt: r.expiresAt,
    targetOrderId: r.targetOrderId,
    targetComplexOrderId: r.targetComplexId,
    externalIdentifier: r.externalId,
    request: r.request,
    effects: r.context.effects?.map(({ executed: _, taken: __, ...e }) => e),
    summary: r.view.summary,
    effectivePrice: r.view.effectivePrice,
    dryRun: r.view.dryRun,
    warnings: r.view.warnings,
    review: r.review,
    dispatch: r.dispatch,
    outcome,
    broker: r.broker && brokerView(r.broker),
    error: r.dispatch === 'rejected' && outcome === 'accepted' ? undefined : r.error,
    dispatchedAt: r.dispatchedAt,
    lastCheckAt: r.lastCheckAt,
    lastCheckComplete: r.lastCheckComplete,
    checks: r.checks,
    acknowledgements: r.acks,
    alarm: r.alarm,
    resendOf: r.context.resendOf,
    cancelAgain: cancelAgain.length ? cancelAgain : undefined,
    updatedAt: r.updatedAt
  }
}

/** Is there more broker lifecycle to watch for this intent? */
export function needsWatching(r: IntentRow): boolean {
  if (isUnresolved(r)) return true
  const b = r.broker
  // A rejected cancel is followed like an accepted one: its order may have just filled, or be ending some other way.
  if (r.dispatch !== 'acknowledged' && !(r.operation === 'cancel' && r.dispatch === 'rejected')) return false
  if (!b) return true
  const open = (o: IntentBrokerOrder) => !isTerminal(o.status) || !!o.uncertain
  if (r.operation === 'cancel') return b.orders.some(open)
  // A bracket is open until its whole group is known (H9), then until every component is done.
  if (r.operation === 'bracket') {
    const expected = Array.isArray(r.request?.orders) ? (r.request!.orders as unknown[]).length : 0
    if (!b.complexOrderId || b.orders.filter((o) => o.role === 'exit').length < expected) return true
  }
  if (!b.orders.length) return !isTerminal(b.status ?? '')
  return b.orders.some(open)
}

export class IntentStore {
  /**
   * The permission to cancel again, the only one: per unknown cancel, the
   * orders the last complete recheck showed working, less those that ended or
   * were being cancelled at any time since. In memory only: taking it away
   * never waits for a write, and after a restart it takes a new recheck.
   */
  private working = new Map<string, { account: string; ids: string[] }>()

  constructor(private db: Database) {}

  insert(r: IntentRow) {
    this.db
      .query(
        `INSERT INTO intents (id, env, account, operation, principal_kind, principal_id, principal_name, client_request_id,
          target_order_id, target_complex_id, external_id, request, view, context, brokerage_gen, review, dispatch, broker,
          error, approval, created_at, expires_at, updated_at, checks, request_fingerprint)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`
      )
      .run(
        r.id,
        r.env,
        r.account,
        r.operation,
        r.principal.kind,
        r.principal.id,
        r.principal.name ?? null,
        r.clientRequestId ?? null,
        r.targetOrderId ?? null,
        r.targetComplexId ?? null,
        r.externalId ?? null,
        r.request ? JSON.stringify(r.request) : null,
        JSON.stringify(r.view),
        JSON.stringify(r.context),
        r.brokerageGen,
        r.review,
        r.dispatch ?? null,
        r.broker ? JSON.stringify(r.broker) : null,
        r.error ?? null,
        r.approval ? JSON.stringify(r.approval) : null,
        r.createdAt,
        r.expiresAt,
        r.updatedAt,
        r.fingerprint ?? null
      )
  }

  /**
   * The cancels already sent for any of this one's orders, newest first (M1:
   * one DELETE per target). Same order, same group, a group and one of its
   * orders: whichever was asked for first. Unsent ones never count. An
   * unresolved one (in flight, no answer, or an answer that showed no
   * evidence) counts until that is resolved, however old; one the broker
   * accepted counts if it was sent since `acceptedSince`, and for as long as
   * its target is reported Cancel Requested.
   */
  sentCancels(r: IntentRow, acceptedSince: number): IntentRow[] {
    const rows = this.db
      .query(
        `SELECT * FROM intents WHERE env = ? AND account = ? AND operation = 'cancel' AND id != ?
           AND (target_order_id = ? OR target_complex_id = ?
             OR EXISTS (SELECT 1 FROM json_each(context, '$.components') a JOIN json_each(?) b ON a.value = b.value))
           AND (${UNRESOLVED} OR (dispatch = 'acknowledged' AND (dispatched_at >= ? OR json_extract(broker, '$.cancelResult') = 'requested')))
         ORDER BY dispatched_at DESC, rowid DESC`
      )
      .all(r.env, r.account, r.id, r.targetOrderId ?? null, r.targetComplexId ?? r.context.group ?? null, JSON.stringify(r.context.components ?? []), acceptedSince) as Raw[]
    return rows.map(fromRaw)
  }

  /**
   * The other cancels the owner may send after this one: the one rule for
   * what is offered, reviewed and claimed. An order qualifies while the
   * outcome of this cancel, and of the newest one that reaches the order, is
   * unknown, and the last complete recheck of each showed it working with
   * nothing heard since that says otherwise (`working`). If every open
   * order qualifies it is the whole target again, else each that does by
   * itself. An order with a later cancel is offered there, not here.
   */
  cancelsAgain(r: IntentRow, acceptedSince: number): CancelChoice[] {
    const counts = (c: IntentRow | undefined, id: string) => !!c && outcomeOf(c) === 'unknown' && !!this.working.get(c.id)?.ids.includes(id)
    if (r.operation !== 'cancel' || outcomeOf(r) !== 'unknown' || !this.working.has(r.id)) return []
    // A replacement outside the group is out of this cancel's reach.
    const open = (r.broker?.orders ?? []).filter((o) => o.role !== 'replacement' && !isTerminal(orderStatus(o))).map((o) => o.id)
    const sent = this.sentCancels({ ...r, id: '', context: { ...r.context, components: open } }, acceptedSince)
    const newest = (id: string) => sent.find((c) => reaches(c, id, r.targetComplexId ?? r.context.group))
    const ok = open.filter((id) => counts(r, id) && counts(newest(id), id))
    const here = ok.filter((id) => newest(id)!.id === r.id)
    if (!here.length) return []
    return ok.length === open.length ? [{ orders: open }] : here.map((id) => ({ orderId: id, orders: [id] }))
  }

  /** The simulator starts with an empty book: nothing stored of an earlier run is about its orders. */
  forgetSimulator() {
    this.atomically(() => {
      this.db.query("DELETE FROM intents WHERE env = 'mock'").run()
      this.db.query("DELETE FROM order_fills WHERE env = 'mock'").run()
      this.db.query("DELETE FROM order_legs WHERE env = 'mock'").run()
      this.db.query("DELETE FROM order_records WHERE env = 'mock'").run()
    })
  }

  /** Record how much of an order leg executed. It only ever goes up; true when it did. */
  raiseFill(f: LegFill): boolean {
    return (
      this.db
        .query(
          `INSERT INTO order_fills (env, account, order_id, leg, filled) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT DO UPDATE SET filled = excluded.filled WHERE excluded.filled > filled`
        )
        .run(f.env, f.account, f.orderId, f.leg, f.filled).changes === 1
    )
  }

  /** Record a leg an order was seen with. What it is for only ever goes up. */
  raiseLeg({ env, account, orderId, leg }: OrderLegKnown) {
    this.db
      .query(
        `INSERT INTO order_legs (env, account, order_id, action, symbol, instrument_type, quantity) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT DO UPDATE SET quantity = excluded.quantity WHERE excluded.quantity > quantity`
      )
      .run(env, account, orderId, leg.action, leg.symbol, leg.instrumentType, leg.quantity)
  }

  /** Every leg an order was ever seen with. */
  legs(env: Env, account: string, orderId: string): LegKnown[] {
    return this.db.query('SELECT action, symbol, instrument_type AS instrumentType, quantity FROM order_legs WHERE env = ? AND account = ? AND order_id = ?').all(env, account, orderId) as LegKnown[]
  }

  /** Keep a copy of the account's record of an order. */
  saveOrder(env: Env, account: string, { order: { localAt: _l, settled: _s, ...o }, ...marks }: SavedOrder) {
    this.db
      .query(
        `INSERT INTO order_records (env, account, order_id, complex_order_id, replaces_order_id, open, record) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT DO UPDATE SET complex_order_id = excluded.complex_order_id, replaces_order_id = excluded.replaces_order_id, open = excluded.open, record = excluded.record
           WHERE record != excluded.record`
      )
      .run(env, account, o.id, o.complexOrderId ?? null, o.replacesOrderId ?? null, !!o.uncertain || (!isDone(o) && !!(o.complexOrderId || o.replacesOrderId)), JSON.stringify({ ...marks, order: { ...o, unread: o[UNREAD] } }))
  }

  /**
   * For a database from before these records and legs, once: everything in it
   * about an order, whichever request holds it and whether that was sent. All of
   * it was reported and counts as if it were reported now: legs and quantities
   * only add up, an order that ended stays so, and what is not in it reads as
   * unknown until tastytrade says it.
   *
   * | place | proves | carried as |
   * |---|---|---|
   * | `broker.orders`, any role | status and its date, not cancellable | the version that wins, dated or not |
   * | its `quantity` | what all its legs are for | `order_legs`: all of it, one without a symbol |
   * | role `original`, Replace Requested without date and quantity | nothing: what we expected | left out |
   * | role `trigger`, `context.entry` | the entry of a bracket | its tag |
   * | role `exit` | in the group, but a changed entry has it too | group; as an exit only while Contingent, which no entry is |
   * | role `target`, `member` | in the group of the cancel, if any | group |
   * | role `replacement` | took the place of the target, or of one of the orders of the cancel | that order; in doubt while it works if it may be another |
   * | `context.legs`, `external_id` | what we sent | identifier, legs; how much of each unknown for an order of another size |
   * | `context.original` | a report of the order to change | a version, legs |
   * | `context.listed.orders` | the legs of an open order | legs |
   * | `context.listed.entries` | an entry in the group | group; its status is unknown, so it is asked for |
   * | `context.done` | in the group, ended | group; Cancelled without a date: the next report says how |
   * | `context.targetTypes` | the types of the legs of the target and then of what is around it | `order_legs`: all of a type, one without a symbol, where it is clear whose |
   * | `order_fills`, `unsavedFills` (`filledQuantity` is their sum) | a leg, and the least it is for | legs; as fills they stay where they are |
   * | `working_ids` | worked at the last check | stays, for `cancelsAgain` |
   * | `broker.status`, `originalOrderId`, `components` | nothing that its orders don't | not read |
   * | terms in `original` and `listed`; `view`, `error` | the terms and words of then | unknown: the terms are read again before anything goes out on them |
   */
  fillRecords() {
    type Report = OrderVersion & Pick<IntentBrokerOrder, 'rejectReason' | 'cancellable'>
    const all = new Map<string, { env: Env; account: string; id: string; facts: Partial<Order>; legs: LegKnown[]; reports: Report[] }>()
    const learn = ({ env, account }: { env: Env; account: string }, id: string, facts: Partial<Order>, legs: LegThen[] = [], report?: Report) => {
      const key = JSON.stringify([env, account, id])
      const known = all.get(key) ?? { env, account, id, facts: {}, legs: [], reports: [] }
      all.set(key, known)
      Object.assign(known.facts, Object.fromEntries(Object.entries(facts).filter(([, x]) => x !== undefined)))
      if (report) known.reports.push(report)
      for (const leg of legsOf({ legs: legs.map((l) => ({ ...l, symbol: spell(l.symbol), quantity: l.quantity ?? 0, instrumentType: l.instrumentType === 'unknown' ? '' : (l.instrumentType ?? '') })) } as Order)) {
        const same = known.legs.find((l) => sameLeg(l, leg))
        if (same) Object.assign(same, { quantity: Math.max(same.quantity, leg.quantity), instrumentType: same.instrumentType || leg.instrumentType })
        else known.legs.push(leg)
      }
    }
    const filled = (f: { leg: string; filled: number }): LegThen[] => {
      const [, action, symbol] = /^(\w+(?: to \w+)?) (.+)$/.exec(f.leg) ?? []
      return symbol ? [{ action, symbol, quantity: f.filled }] : []
    }
    const inAll = (legs: { quantity: number }[]) => legs.reduce((a, l) => a + l.quantity, 0)

    for (const r of (this.db.query('SELECT * FROM intents ORDER BY updated_at').all() as Raw[]).map(fromRaw)) {
      const { original, listed, legs: sent = [], entry, done = [], group, components = [], targetTypes = [] } = r.context as ContextThen
      const orders = r.broker?.orders ?? []
      const complexOrderId = r.targetComplexId ?? group ?? r.broker?.complexOrderId
      const part = (name: string) => `${r.request?.type ?? 'OTO'}::${name}`
      for (const o of orders) {
        const { id, role } = o
        if (role === 'original' && o.status === 'Replace Requested' && !o.updatedAt && !o.quantity) continue
        const exit = role === 'exit' && o.status === 'Contingent'
        const ours = role === 'order' || role === 'trigger' || (role === 'replacement' && r.operation === 'replace')
        // One that takes the place of another is for what was left of that.
        const asSent = (id === r.broker!.orderId && role !== 'replacement') || Math.abs(inAll(sent) - (o.quantity ?? 0)) < QTY_EPS
        const legs = !ours && !exit ? [] : sent.map((l) => ({ ...l, action: exit ? closingAction(l.action) : l.action, quantity: asSent ? l.quantity : 0 }))
        const before = role !== 'replacement' ? [] : ours ? [r.targetOrderId!] : orders.flatMap((x) => (x === o ? [] : [x.id]))
        const facts = {
          externalIdentifier: ours ? r.externalId : undefined,
          complexOrderId: role === 'target' || role === 'member' || r.operation === 'bracket' ? complexOrderId : undefined,
          complexOrderTag: role === 'trigger' || entry ? part('trigger-order') : exit ? part('order') : undefined,
          replacesOrderId: before.length === 1 ? before[0] : undefined,
          uncertain: before.length > 1 ? `nothing says which of ${before.join(', ')} it took the place of` : undefined
        }
        learn(r, id, facts, [...legs, ...(o.unsavedFills ?? []).flatMap(filled)], o)
      }
      if (original) {
        const legs = original.legs.map((l) => ({ ...l, instrumentType: sent.find((x) => x.symbol === l.symbol)?.instrumentType }))
        learn(r, r.targetOrderId!, { complexOrderTag: entry ? part('trigger-order') : undefined }, legs, { status: original.status, updatedAt: original.updatedAt, quantity: inAll(legs) })
      }
      // One for each leg, of these orders in turn and then of what is around them.
      if (components.length === 1 || components.length === targetTypes.length)
        components.forEach((id, i) => {
          const types = components.length === 1 && !group ? targetTypes : targetTypes.slice(i, i + 1)
          learn(r, id, {}, types.filter((t) => t !== 'unknown').map((t) => ({ action: t, symbol: '', instrumentType: t })))
        })
      for (const { id, meaning, material } of listed?.orders ?? []) learn(r, id, {}, (meaning ?? material)?.legs.map((l, i) => ({ ...l, instrumentType: meaning?.types[i] })))
      for (const { id } of listed?.entries ?? []) learn(r, id, { complexOrderId })
      for (const id of done) learn(r, id, { complexOrderId, status: 'Cancelled' })
    }
    for (const { env, account, id, ...f } of this.db.query('SELECT env, account, order_id AS id, leg, filled FROM order_fills').all() as (LegFill & { id: string })[]) learn({ env, account }, id, {}, filled(f))

    for (const { env, account, id, facts, legs: known, reports } of all.values()) {
      const legs = known.filter((l) => l.symbol || !known.some((k) => k.symbol && k.instrumentType === l.instrumentType))
      const quantity = Math.max(0, ...reports.map((o) => o.quantity ?? 0))
      const whole = !!quantity && legs.every((l) => l.quantity) && inAll(legs) > quantity - QTY_EPS
      for (const leg of [...legs, ...(whole || !quantity ? [] : [{ action: '', symbol: '', instrumentType: '', quantity } as unknown as LegKnown])]) this.raiseLeg({ env, account, orderId: id, leg })
      if (!reports.length && !facts.complexOrderId) continue
      const { status, updatedAt, rejectReason, cancellable } = reports.reduce((a, b) => (compareVersions(a, b) === 'keep' ? a : b), { status: facts.status ?? '', updatedAt: 0 })
      const order = {
        ...facts,
        id,
        accountNumber: account,
        status,
        updatedAt,
        rejectReason,
        cancellable,
        orderType: '',
        timeInForce: '',
        underlying: '',
        // One without any may be anything (`recordsOf` in the engine).
        legs: !whole ? [] : legs.map((l) => ({ ...l, fills: [] })),
        uncertain: isTerminal(status) || facts.replacesOrderId ? undefined : facts.uncertain,
        [UNREAD]: isTerminal(status) ? undefined : ['order-type', 'time-in-force', 'price']
      } as unknown as Order
      this.saveOrder(env, account, { order, newest: Math.max(...reports.map((o) => o.updatedAt ?? 0)) || undefined })
    }
  }

  /** That copy. */
  savedOrder(env: Env, account: string, orderId: string): SavedOrder | undefined {
    const row = this.db.query('SELECT record FROM order_records WHERE env = ? AND account = ? AND order_id = ?').get(env, account, orderId) as { record: string } | null
    if (!row) return undefined
    const { order: { unread, ...o }, ...marks } = JSON.parse(row.record)
    return { ...marks, order: { ...o, [UNREAD]: unread } }
  }

  /** The orders whose record is uncertain, or had not ended and is or was in a group (any that took the place of another may have been). */
  openOrders(env: Env, account: string): string[] {
    return (this.db.query('SELECT order_id AS id FROM order_records WHERE env = ? AND account = ? AND open').all(env, account) as { id: string }[]).map((r) => r.id)
  }

  /** The account's orders that were ever reported in this group, and every one that took the place of another. */
  ties(env: Env, account: string, group?: string): { id: string; complexOrderId?: string | null; replacesOrderId?: string | null }[] {
    return this.db
      .query('SELECT order_id AS id, complex_order_id AS complexOrderId, replaces_order_id AS replacesOrderId FROM order_records WHERE env = ? AND account = ? AND (complex_order_id = ? OR replaces_order_id IS NOT NULL)')
      .all(env, account, group ?? null) as ReturnType<IntentStore['ties']>
  }

  /** The most of each leg of an order ever recorded as executed. */
  fills(env: Env, account: string, orderId: string): { leg: string; filled: number }[] {
    return this.db.query('SELECT leg, filled FROM order_fills WHERE env = ? AND account = ? AND order_id = ?').all(env, account, orderId) as { leg: string; filled: number }[]
  }

  /** The most ever recorded as executed on any order of the account, for these legs. */
  fillsOf(env: Env, account: string, legs: string[]): LegFill[] {
    return this.db
      .query('SELECT env, account, order_id AS orderId, leg, filled FROM order_fills WHERE env = ? AND account = ? AND leg IN (SELECT value FROM json_each(?))')
      .all(env, account, JSON.stringify(legs)) as LegFill[]
  }

  /** Fills that intents hold because they could not be recorded (yet). */
  unsavedFills(env: Env): LegFill[] {
    return this.db
      .query(
        `SELECT i.env, i.account, json_extract(o.value, '$.id') AS orderId, json_extract(f.value, '$.leg') AS leg, json_extract(f.value, '$.filled') AS filled
         FROM intents i, json_each(i.broker, '$.orders') o, json_each(o.value, '$.unsavedFills') f WHERE i.env = ?`
      )
      .all(env) as LegFill[]
  }

  /** Every intent that lists an order, finished ones too. */
  about(env: Env, account: string, orderId: string): IntentRow[] {
    const rows = this.db
      .query(`SELECT * FROM intents WHERE env = ? AND account = ? AND EXISTS (SELECT 1 FROM json_each(broker, '$.orders') WHERE json_extract(value, '$.id') = ?)`)
      .all(env, account, orderId) as Raw[]
    return rows.map(fromRaw)
  }

  /** Every sent intent these orders may say something about: it lists or targets one, its group, the order one replaced, or one carries its identifier. */
  touching(env: Env, account: string, orders: Order[]): IntentRow[] {
    const ids = JSON.stringify([...new Set(orders.flatMap((o) => [o.id, o.replacesOrderId ?? o.id]))])
    const groups = JSON.stringify([...new Set(orders.flatMap((o) => o.complexOrderId ?? []))])
    const ours = JSON.stringify([...new Set(orders.flatMap((o) => (o.externalIdentifier?.startsWith('td-') ? o.externalIdentifier.slice(3) : [])))])
    const rows = this.db
      .query(
        `SELECT * FROM intents WHERE env = ?4 AND account = ?5 AND dispatch IS NOT NULL AND dispatch != 'refused'
           AND (id IN (SELECT value FROM json_each(?1)) OR target_order_id IN (SELECT value FROM json_each(?2)) OR target_complex_id IN (SELECT value FROM json_each(?3))
             OR json_extract(broker, '$.complexOrderId') IN (SELECT value FROM json_each(?3))
             OR EXISTS (SELECT 1 FROM json_each(broker, '$.orders') WHERE json_extract(value, '$.id') IN (SELECT value FROM json_each(?2))))`
      )
      .all(ours, ids, groups, env, account) as Raw[]
    return rows.map(fromRaw)
  }

  /** All of it is saved, or none. */
  atomically<T>(fn: () => T): T {
    return this.db.transaction(fn).immediate()
  }

  /** Agent actions sent in this environment since `time`, under any token. */
  agentSends(env: Env, time: number): number {
    return (this.db.query("SELECT COUNT(*) AS n FROM intents WHERE env = ? AND principal_kind = 'agent' AND dispatched_at > ?").get(env, time) as { n: number }).n
  }

  get(id: string): IntentRow | undefined {
    const r = this.db.query('SELECT * FROM intents WHERE id = ?').get(id) as Raw | null
    return r ? fromRaw(r) : undefined
  }

  byClientRequest(p: IntentPrincipal, clientRequestId: string): IntentRow | undefined {
    const r = this.db
      .query('SELECT * FROM intents WHERE principal_kind = ? AND principal_id = ? AND client_request_id = ?')
      .get(p.kind, p.id, clientRequestId) as Raw | null
    return r ? fromRaw(r) : undefined
  }

  /**
   * The dispatch claim: reviewed/approved → dispatching, in one transaction,
   * only if nobody claimed it and it has not expired. Returns true for the
   * one caller allowed to transmit.
   */
  claim(id: string, authorize?: () => boolean): boolean {
    return this.db.transaction(() => {
      // Under the write lock: no other process can change a permission between
      // this check and the claim, or claim a cancel of the same order.
      // Throwing or answering false refuses, and nothing is claimed.
      if (authorize && !authorize()) return false
      // Read here: waiting for the lock must not make the send look older than it is.
      const now = Date.now()
      const res = this.db
        .query(
          "UPDATE intents SET dispatch = 'dispatching', dispatched_at = ?, updated_at = ? WHERE id = ? AND dispatch IS NULL AND review IN ('reviewed', 'approved') AND expires_at > ?"
        )
        .run(now, now, id, now)
      return res.changes === 1
    }).immediate()
  }

  /** Conditional review transition (e.g. reviewed → approved, reviewed → expired). */
  setReview(id: string, from: IntentReview[], to: IntentReview, extra: { approval?: IntentApproval; error?: string } = {}): boolean {
    const now = Date.now()
    const res = this.db
      .query(
        `UPDATE intents SET review = ?, approval = COALESCE(?, approval), error = COALESCE(?, error), updated_at = ?
         WHERE id = ? AND dispatch IS NULL AND review IN (${from.map(() => '?').join(',')})`
      )
      .run(to, extra.approval ? JSON.stringify(extra.approval) : null, extra.error ?? null, now, id, ...from)
    return res.changes === 1
  }

  /** Refuse before sending: only while nothing was claimed. */
  refuse(id: string, error: string): boolean {
    const now = Date.now()
    return this.db.query("UPDATE intents SET dispatch = 'refused', error = ?, updated_at = ? WHERE id = ? AND dispatch IS NULL").run(error, now, id).changes === 1
  }

  /** Record what happened to a claimed intent, if it still is as `from` was read. */
  finish(from: IntentRow, dispatch: IntentDispatch, broker: IntentBroker | undefined, error: string | undefined): boolean {
    this.stillWorking(from, { dispatch, broker })
    return (
      this.db
        .query('UPDATE intents SET dispatch = ?, broker = ?, error = ?, updated_at = ? WHERE id = ? AND dispatch IS ? AND broker IS ?')
        .run(dispatch, broker ? JSON.stringify(broker) : null, error ?? null, Date.now(), from.id, from.dispatch ?? null, from.broker ? JSON.stringify(from.broker) : null).changes === 1
    )
  }

  /**
   * Broker lifecycle update (and, for an unknown, the evidence that resolved
   * it), if the intent still is as `from` was read.
   * `error`: undefined keeps it, null clears it (a resolved unknown drops its "checking" message).
   * Sending another cancel needs a new recheck for an order this one no longer counts for (`stillWorking`).
   */
  updateBroker(from: IntentRow, broker: IntentBroker, dispatch?: IntentDispatch, error?: string | null): boolean {
    this.stillWorking(from, { broker, dispatch: dispatch ?? from.dispatch })
    const sets = ['broker = ?', 'updated_at = ?']
    const args: (string | number | null)[] = [JSON.stringify(broker), Date.now()]
    if (dispatch) sets.push('dispatch = ?'), args.push(dispatch)
    if (error !== undefined) sets.push('error = ?'), args.push(error)
    args.push(from.id, from.dispatch ?? null, from.broker ? JSON.stringify(from.broker) : null)
    return this.db.query(`UPDATE intents SET ${sets.join(', ')} WHERE id = ? AND dispatch IS ? AND broker IS ?`).run(...args).changes === 1
  }

  markChecked(id: string, complete: boolean) {
    const now = Date.now()
    this.db.query('UPDATE intents SET last_check_at = ?, last_check_complete = ?, checks = checks + 1, updated_at = ? WHERE id = ?').run(now, complete ? 1 : 0, now, id)
  }

  /** A complete recheck of this cancel showed exactly these orders working. */
  setWorking(r: Pick<IntentRow, 'id' | 'account'>, ids: string[]) {
    if (ids.length) this.working.set(r.id, { account: r.account, ids })
    else this.working.delete(r.id)
  }

  /** These orders ended or are being cancelled: no recheck so far counts for them any more. The intents that changed. */
  notWorking(account: string, orderIds: string[]): string[] {
    const changed = [...this.working].filter(([, w]) => w.account === account && w.ids.some((id) => orderIds.includes(id)))
    for (const [id, w] of changed) this.setWorking({ id, account }, w.ids.filter((x) => !orderIds.includes(x)))
    return changed.map(([id]) => id)
  }

  /** What the last recheck still counts for: nothing once the outcome is known, and no order that ended or is being cancelled since. */
  private stillWorking(from: IntentRow, to: Pick<IntentRow, 'dispatch' | 'broker'>) {
    const unknown = outcomeOf({ ...from, ...to }) === 'unknown'
    const ids = this.working.get(from.id)?.ids.filter((id) => unknown && to.broker?.orders.some((o) => o.id === id && isWorking(o)))
    if (ids) this.setWorking(from, ids)
  }

  /**
   * Record that a device saw the unknown-outcome warning, or the result of its
   * cancel: the version (`seen`) and the outcome it was shown, so anything
   * newer, and any other outcome, is unseen again. A client that does not say
   * saw no result. Per device: nobody else's view changes, nothing is erased.
   */
  acknowledge(id: string, by: string, seen?: number, outcome?: IntentOutcome) {
    const now = Date.now()
    this.db.transaction(() => {
      const cur = this.get(id)
      if (!cur) return
      const version = cur.broker?.updatedAt ?? 0
      const result = cur.broker?.cancelResult
      const shown = seen ?? (result && result !== 'requested' && result !== 'cancelled' ? 0 : version)
      const before = cur.acks?.find((a) => a.by === by)
      const acks = (cur.acks ?? []).filter((a) => a.by !== by)
      const covered = Math.min(shown, version)
      const newest = before?.seen ?? before?.at ?? 0
      // one that comes late, for an older version, changes nothing
      acks.push(covered < newest ? { ...before!, at: now, seen: newest } : { by, at: now, seen: covered, outcome })
      this.db.query('UPDATE intents SET ack_by = ?, ack_at = ?, acks = ?, updated_at = ? WHERE id = ?').run(by, now, JSON.stringify(acks), now, id)
    }).immediate()
  }

  setAlarm(id: string, alarm: string) {
    this.db.query('UPDATE intents SET alarm = ?, updated_at = ? WHERE id = ?').run(alarm, Date.now(), id)
  }

  /** Crash recovery: anything still `dispatching` at boot may or may not have gone out. */
  dispatchingToUnknown(env: Env): string[] {
    const rows = this.db.query("SELECT id FROM intents WHERE env = ? AND dispatch = 'dispatching'").all(env) as { id: string }[]
    const now = Date.now()
    for (const r of rows)
      this.db
        .query("UPDATE intents SET dispatch = 'unknown', error = COALESCE(error, 'The server stopped while this was being sent; checking with tastytrade.'), updated_at = ? WHERE id = ? AND dispatch = 'dispatching'")
        .run(now, r.id)
    return rows.map((r) => r.id)
  }

  /**
   * Intents whose broker lifecycle (or unknown outcome) still needs watching,
   * unresolved first. Those have NO age cutoff (H10) and no limit;
   * acknowledged ones and rejected cancels are followed while their orders can
   * still be working (they are pruned after 90 days anyway).
   */
  open(env: Env, opts: { limit?: number } = {}): IntentRow[] {
    const unresolved = this.db.query(`SELECT * FROM intents WHERE env = ? AND ${UNRESOLVED} ORDER BY created_at`).all(env) as Raw[]
    const acked = this.db
      .query(`SELECT * FROM intents WHERE env = ? AND (dispatch = 'acknowledged' OR (operation = 'cancel' AND dispatch = 'rejected')) AND NOT ${UNRESOLVED} AND created_at > ? ORDER BY created_at DESC LIMIT ?`)
      .all(env, Date.now() - 90 * 86400_000, Math.max(0, (opts.limit ?? 100_000) - unresolved.length)) as Raw[]
    return [...unresolved, ...acked].map(fromRaw).filter(needsWatching)
  }

  list(env: Env, opts: { account?: string; limit?: number; principal?: IntentPrincipal; since?: number; unresolved?: boolean; device?: string } = {}): IntentRow[] {
    const where = ['env = ?']
    const args: (string | number)[] = [env]
    if (opts.account) where.push('account = ?'), args.push(opts.account)
    if (opts.principal) where.push('principal_kind = ? AND principal_id = ?'), args.push(opts.principal.kind, opts.principal.id)
    if (opts.since) where.push('updated_at >= ?'), args.push(opts.since)
    // Unresolved: every one, however old or buried under newer ones.
    if (opts.unresolved) where.push(`(${UNRESOLVED} OR ${UNSEEN_RESULT})`), args.push(opts.device ?? '', opts.device ?? '')
    args.push(opts.unresolved ? -1 : Math.min(500, opts.limit ?? 100))
    const rows = this.db.query(`SELECT * FROM intents WHERE ${where.join(' AND ')} ORDER BY created_at DESC LIMIT ?`).all(...args) as Raw[]
    return rows.map(fromRaw)
  }

  /** Placements/brackets/replaces on an account that are being sent or whose outcome is pending. */
  inFlight(env: Env, account: string): IntentRow[] {
    const rows = this.db
      .query(`SELECT * FROM intents WHERE env = ? AND account = ? AND operation != 'cancel' AND ${UNRESOLVED}`)
      .all(env, account) as Raw[]
    return rows.map(fromRaw)
  }

  /** Accepted placements/brackets/replaces with an order not reported finished, or whose reports disagree. */
  accepted(env: Env, account: string): IntentRow[] {
    const rows = this.db
      .query(`SELECT * FROM intents WHERE env = ? AND account = ? AND operation != 'cancel' AND dispatch = 'acknowledged'`)
      .all(env, account) as Raw[]
    return rows.map(fromRaw).filter((r) => r.broker?.orders.some((o) => !isTerminal(o.status) || o.uncertain))
  }

  /** Retention: drop finished intents older than `days` (unknown and unresolved ones are kept). */
  prune(days = 90) {
    this.db.query(`DELETE FROM intents WHERE created_at < ? AND (dispatch IS NULL OR dispatch IN ('acknowledged', 'rejected', 'refused')) AND NOT COALESCE(${UNRESOLVED}, 0)`).run(Date.now() - days * 86400_000)
  }
}
