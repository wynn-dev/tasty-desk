import { namedLeg } from '@tasty-desk/core/orderStatus'
import { ApiError, asSent, bracketAsSent, closesStrictly, closingAction, describeOpenOrder, easternDate, exactPrice, executedLeg, filledOf, isBuy, isDone, isEntry, isTerminal, LEFT_OUT, orderStatus, orderStatusText, orderTerms, positionIn, PROGRESS, QTY_EPS, toApiBracket, toApiOrder, toApiSingle, unreadOf, validateBracket, validateOrder, withFills } from '@tasty-desk/core'
import { commonMultiplier, premiumDollars, signedNet, spreadUnits } from '@tasty-desk/core/pricing'
import type { ExecutableQuote, OrderBook, ScanResult, TransmitOp, TransmitResult } from '@tasty-desk/core'
import type {
  Account,
  BracketRequest,
  DryRunResult,
  Env,
  Instrument,
  IntentBroker,
  IntentDispatch,
  IntentOperation,
  IntentOutcome,
  IntentPrincipal,
  LegEffect,
  Order,
  OrderIntent,
  OrderRequest,
  OrderType,
  Position,
  PriceEffect,
  ServerAlarm,
  TimeInForce
} from '@tasty-desk/core/types'
import type { AuditRow } from '../db'
import { isDiskFull } from '../reserve'
import { when } from '../update/hours'
import { bracketRole, bracketsOver, closingLegs, effectOf, effectWords, isOpeningEffect, isPlain, mayHaveFilled, mayOpen, mayWork, opensInstead, otherCloses, reservedBy, taken, type OtherClose } from './effects'
import { CANCEL_AGAIN, IntentStore, isUnresolved, isWorking, outcomeOf, stillCounts, toView, type IntentApproval, type IntentContext, type IntentRow, type Reviewed } from './intents'
import { Reconciler, brokerOrder, putOrder, related } from './reconciler'

// The order engine. Every state-changing order action goes through here, for
// devices and agents alike:
//
//   preview  → validate, resolve aliases, normalize, freeze the exact broker
//              request (external id td-<intentId>), dry-run it, store the
//              intent (account, env, principal, operation, expiry)
//   submit   → stored outcome if already decided; rate limit; expiry; async
//              pre-checks; synchronous reauthorization; durable claim
//              (reviewed → dispatching); transmit exactly the stored request
//              once; record the result (persist before publishing)
//   unknown  → the reconciler looks for positive evidence; never resent
//
// See apps/server/PROTOCOL.md ("Order intents").

/** What the engine needs from a brokerage (core `Brokerage` satisfies it). */
export interface BrokerPort {
  readonly env: Env
  readonly isReady: boolean
  pollLiveOrders?(now: number): void
  account(acct: string): Account | undefined
  resolve(input: string): Promise<Instrument>
  store(acct: string): {
    workingOrders(): Order[]
    /** those, and any other a read says may be working: what a decision to send counts */
    openOrders(): Order[]
    /** what the position in a symbol may be: the account's own, and tastytrade's latest answer; undefined for one that can't be read */
    positionClaims(symbol: string): (number | undefined)[]
    /** orders that are or may be in a symbol, whose latest version can't be read where it matters */
    unreadIn(symbol: string): Order[]
    observeOrder(o: Order, asOf?: number, row?: boolean): void
    /** taken before a request and passed to observeOrder with its answer: which conflicts, removals, resyncs and other answers it is newer than */
    readonly readMark?: number
    /** bumps every time a REST snapshot of the account is installed */
    readonly generation?: number
    findOrderByExternalId(ext: string): Order[]
    order(id: string): Order | undefined
    /** the one record of a reported order, listed or not, with everything on record as executed; its status as tastytrade reported it */
    record(o: Order): Order
    recordOf(id: string): Order | undefined
    /** every order there is a record of, listed or not and whatever became of it */
    records(): Order[]
    /** an order and those it took the place of, one after the other */
    lineage(id: string): Map<string, Order | undefined>
    /** the group an order is in, or was in before it was changed */
    groupIdOf(id: string): string | undefined
    /** the same as everyone sees it: Filled once all of it is on record as executed */
    shown(o: Order): Order
    /** orders with a leg in a symbol, reported or sent, that tastytrade's reports disagree about */
    uncertainIn(symbol: string): Order[]
  }
  dryRun(acct: string, kind: 'place' | 'bracket' | 'replace', body: Record<string, unknown>, orderId?: string, legs?: OrderRequest['legs']): Promise<DryRunResult>
  /** make sure the next mutation can go out at once (fresh OAuth token); runs BEFORE the claim */
  prepareMutation?(): Promise<void>
  /** why this account's state is not synchronized with tastytrade (failed load, stream down), if it is not */
  accountUnavailable?(acct: string): string | undefined
  /** a cancel is wanted: if the account's last load failed, start another now (not too often) */
  loadForCancel?(acct: string): void
  transmit(op: TransmitOp): Promise<TransmitResult>
  /** asked for now; it gives the account's record of the order with the answer in it, never the bare answer */
  getOrder(acct: string, id: string): Promise<Order>
  /** GET positions: read now, not the store's */
  positions(acct: string): Promise<Position[]>
  /** GET the complete list of live orders, into the account's record; one in `symbols` that is not clear then is asked for by itself. Throws unless all of it was read */
  readLiveOrders(acct: string, symbols: string[]): Promise<unknown>
  /** the same for every order of a group */
  getComplexOrder(acct: string, id: string): Promise<{ id: string; type?: string; orders: Order[] }>
  scanOrders(acct: string, startDate: string): Promise<{ live: ScanResult; history: ScanResult }>
}

export interface QuotePort {
  executable(sym: string, side: 'bid' | 'ask', maxAgeMs?: number): ExecutableQuote
  snapshotQuotes(symbols: string[], timeoutMs: number): Promise<unknown>
}

/** Who is acting. Created per call by the server (devices) or the MCP layer (agents). */
export interface EnginePrincipal {
  ref: IntentPrincipal
  /** rate limit; cancels draw from their own bucket */
  take(kind: 'place' | 'cancel'): boolean
  /** throw to refuse dispatching this intent right now (fresh permissions, settings, approval, action rate); see `decide` */
  authorize(row: IntentRow): void
  /** may this principal see and submit this intent */
  owns(row: IntentRow): boolean
}

export type OrderErrorCode = 'bad_request' | 'forbidden' | 'rate_limited' | 'not_connected' | 'not_found' | 'read_only' | 'internal'

export class OrderError extends Error {
  constructor(
    readonly code: OrderErrorCode,
    message: string
  ) {
    super(message)
  }
}

export interface ReplaceChanges {
  orderType: OrderType
  timeInForce: TimeInForce
  price?: number
  priceEffect?: PriceEffect
  stopTrigger?: number
  gtcDate?: string
}

export interface PreviewParams {
  accountNumber: string
  operation?: 'place' | 'bracket' | 'replace'
  order?: OrderRequest
  /** place: the order must only close positions, also with plain futures Buy/Sell legs */
  closes?: boolean
  /** place, with `closes`: only while no other order in its symbol works, is on its way or has an unknown outcome */
  alone?: boolean
  bracket?: BracketRequest
  /** replace: the working order to change */
  orderId?: string
  changes?: ReplaceChanges
  /** idempotency key chosen by the client: the same key returns the same intent */
  clientRequestId?: string
}

export interface CancelParams {
  accountNumber: string
  orderId?: string
  complexOrderId?: string
  clientRequestId?: string
}

/** Another cancel after one whose outcome is unknown: which one, and on which account. */
export interface CancelAgainParams {
  accountNumber: string
  intentId: string
  /** only this order of the group the first cancel was for (default: everything of it still open) */
  orderId?: string
  clientRequestId: string
}

/** Hooks for one submit. */
export interface SubmitHooks {
  /** async, before anything else (may hit the network) */
  beforeDispatch?(row: IntentRow): Promise<void>
  /** synchronous, part of `decide` (premium, quote freshness): throw to refuse */
  finalCheck?(row: IntentRow): void
}

export interface SubmitParams {
  intentId: string
  accountNumber: string
  /** if given, must equal the reviewed request exactly */
  request?: unknown
  /** if given, the intent must be exactly this operation (and target) or nothing is sent */
  expect?: { operation: IntentOperation; targetOrderId?: string; targetComplexId?: string }
}

export interface EngineOptions {
  intents: IntentStore
  env: Env
  /** the current brokerage and its generation (bumps when the session is rebuilt) */
  broker(): { port: BrokerPort; gen: number } | null
  quotes: QuotePort
  /** throws when trading is blocked (read-only, locked or not) */
  guardTrading(): void
  publish(v: OrderIntent): void
  /** could this device send an order itself right now? */
  mayTrade(deviceId: string): boolean
  alarm(a: Omit<ServerAlarm, 'time'>): void
  audit(row: AuditRow): void
  /** reviewed intents expire after this (default 120 s) */
  intentTtlMs?: number
  /** max age of an executable quote used to value a market order (default 5 s) */
  quoteMaxAgeMs?: number
  /** reconciler timing (tests shorten it) */
  reconcile?: { fastMs?: number; slowMs?: number; fastForMs?: number }
  log?(line: string): void
}

export function describeOrder(o: OrderRequest): string[] {
  const lines = o.legs.map((l) => `${l.action} ${l.quantity} ${l.symbol} (${l.instrumentType})`)
  lines.push(orderTerms(o))
  return lines
}

/** An order id as the broker writes it: 01000 names order 1000. Applied where a request comes in. */
export const plainId = (id: string) => id.replace(/^0+(?=\d+$)/, '')

/** JSON with sorted keys, for comparing a client-supplied payload with the frozen one. */
export function canonical(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v ?? null)
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`
  const o = v as Record<string, unknown>
  return `{${Object.keys(o)
    .filter((k) => o[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`)
    .join(',')}}`
}

/**
 * What an idempotency key is bound to: environment, account, operation,
 * target and the client's payload, canonicalized. Reusing a key for anything
 * else is a conflict, never a lookup (finding C1).
 */
export function requestFingerprint(env: Env, f: { account: string; operation: IntentOperation; targetOrderId?: string; targetComplexId?: string; payload?: unknown }): string {
  const text = canonical({ env, account: f.account, operation: f.operation, target: { order: f.targetOrderId ?? null, complex: f.targetComplexId ?? null }, payload: f.payload ?? null })
  return new Bun.CryptoHasher('sha256').update(text).digest('hex')
}

const stripRaw = (d: DryRunResult): DryRunResult => {
  const { raw: _raw, ...rest } = d
  return rest
}

/** The body tastytrade's replace (PUT) takes: no legs. */
export function replaceBody(o: OrderRequest, externalIdentifier: string): Record<string, unknown> {
  const body = toApiOrder(o, externalIdentifier)
  delete body.legs
  return body
}

/** The orders that tastytrade just answered with, and those it says it does not have (`gone`). What they are, and what of them filled, is in the account's record, also for those. */
interface Answer {
  read: string[]
  gone: string[]
}

/** What tastytrade just answered about brackets, by complex order id; one that could not be read is not there. */
type Brackets = Map<string, Answer>

/** What a cancel or a change is for. */
type Target = Pick<IntentRow, 'account' | 'operation' | 'principal' | 'targetOrderId' | 'targetComplexId' | 'context'>

interface Facts {
  /** cancel, replace: what tastytrade just answered (`ask`) */
  answer?: Answer
  /** a bracket's entry, a plain futures order, and one that takes from a position: every position tastytrade just answered */
  held?: Position[]
  /** an order that takes from a position: the brackets over it (`readBrackets`) */
  brackets?: Brackets
  /** the account's REST snapshot when they were asked for: a later one makes them outdated */
  generation?: number
}

/** What is wrong with a market that is no price to close at (`notLive`). */
const NOT_LIVE: Record<NonNullable<ExecutableQuote['reason']>, string> = {
  disconnected: 'are not coming in',
  missing: 'are not known',
  stale: 'have not moved for a while',
  delayed: 'are delayed',
  no_timestamp: 'do not say when they are from',
  crossed: 'cross each other'
}

/** Statuses an original may be in when its change is sent (it may have progressed, never toward cancel/replace). */
const REPLACEABLE = new Set(['Received', 'Routed', 'In Flight', 'Live'])

/** What a replacement must not have changed under it. */
function materialOf(o: Order) {
  return {
    orderType: o.orderType,
    timeInForce: o.timeInForce,
    price: o.price ?? null,
    priceEffect: o.priceEffect ?? null,
    stopTrigger: o.stopTrigger ?? null,
    gtcDate: o.gtcDate ?? null,
    legs: o.legs.map((l) => ({ symbol: l.symbol, quantity: l.quantity, action: l.action }))
  }
}

/** Why nothing can be decided on these orders: which values of theirs (`fields`, or any) can't be read. */
function unreadable(orders: Order[], fields?: readonly string[]): string | undefined {
  const bad = [...new Set(orders.flatMap((o) => unreadOf(o, fields).map((f) => `${f} of #${o.id}`)))]
  return bad.length ? `Tastytrade sent something that can't be read (${bad.join(', ')})` : undefined
}

/**
 * All that an open order's line in a cancel's review means, for a send to
 * compare: the line itself and its exact terms. Only what moves by itself is
 * taken out: how much of it filled, and how far a working order got
 * (Received, Routed, Live). One that waits for another order (Contingent), or
 * is being cancelled or replaced, is not that same working order.
 */
function meaningOf(o: Order) {
  const now = orderStatus(o)
  const status = (REPLACEABLE.has(now ?? '') || now === 'Filled' ? 'Live' : now) as Order['status']
  const whole = { ...o, status, legs: o.legs.map((l) => ({ ...l, fills: [], filled: undefined, remainingQuantity: undefined })) }
  return { line: describeOpenOrder(whole), uncertain: o.uncertain, types: legTypes([o]), ...materialOf(o) }
}

/** Why nothing can be sent that depends on these orders: tastytrade's reports of one disagree. A read that settles it is under way. */
function uncertain(orders: Pick<Order, 'id' | 'uncertain'>[]): string | undefined {
  const o = orders.find((x) => x.uncertain)
  return o && `Tastytrade's reports of order #${o.id} disagree: ${o.uncertain}`
}

/** What a cancel reads of an order: whether it is done, and for another one everything that shows it still works. */
const cancelReads = (again: unknown) => (again ? CANCEL_AGAIN : ['status'])

/** Why an order can't be changed: also when what is left of it is not known. */
function unchangeable(orders: Order[]): string | undefined {
  const partly = orders.find((o) => !isTerminal(o.status) && o.legs.some((l) => l.remainingQuantity === undefined))
  return unreadable(orders) ?? (partly && `Tastytrade did not say how much of order ${partly.id} remains`)
}

/**
 * The instrument type of every leg the orders are known to have; 'unknown' for
 * one without a type, for an order whose last report has none for a leg (its
 * doubt says so), and for one that may have legs nobody named: it lists none, or
 * one without its name that filled, or those listed filled and still nobody says that the order did.
 */
function legTypes(orders: Order[]): string[] {
  return orders.flatMap((o) => {
    const more = !o.legs.length || !!o.uncertain?.includes('instrument-type') || o.legs.some((l) => (!l.action || !l.symbol) && (filledOf(l) > 0 || (l.remainingQuantity ?? l.quantity) < l.quantity)) || (!isDone(o) && isDone({ ...o, uncertain: undefined }))
    return [...(more ? ['unknown'] : []), ...[...o.legs, ...(o.missingLegs ?? [])].map((l) => l.instrumentType || 'unknown')]
  })
}

/** Does it send the entry of a bracket, new or changed? */
const isEntryIntent = (r: IntentRow): boolean => r.operation === 'bracket' || !!r.context.entry

/** Why a cancel is not sent: another one of the same order already was. */
function alreadyCancelling(sent: IntentRow): string {
  const state =
    sent.dispatch === 'dispatching'
      ? 'an earlier cancel is being sent'
      : outcomeOf(sent) === 'unknown'
        ? "an earlier cancel's outcome is unknown and is still being checked"
        : 'an earlier cancel was accepted by tastytrade'
  const way =
    outcomeOf(sent) === 'unknown' ? ' Recheck it: if the order is still working, another cancel can be reviewed where the app offers it. You can always cancel the order at tastytrade.' : ''
  return `${sent.targetComplexId ? 'Complex order' : 'Order'} ${sent.targetOrderId ?? sent.targetComplexId} is already being cancelled: ${state} (intent ${sent.id}). This request was not sent.${way}`
}

/** Why a change is not sent: an earlier change or cancel of the same order is not settled. */
function alreadyActedOn(sent: IntentRow): string {
  const state = sent.dispatch === 'dispatching' ? 'that is still being sent' : 'whose outcome is unknown and is still being checked'
  return `${sent.targetComplexId ? 'Complex order' : 'Order'} ${sent.targetOrderId ?? sent.targetComplexId} has an earlier ${sent.operation === 'cancel' ? 'cancel' : 'change'} ${state} (intent ${sent.id}). This change was not sent. Review it again once that is settled. If it stays that way, cancel the order instead, here or at tastytrade.`
}

/** The intent is exactly the operation, account and target the caller asked for, or nothing is sent. */
function checkExpected(i: OrderIntent, account: string, e: NonNullable<SubmitParams['expect']>) {
  const bad =
    i.operation !== e.operation ||
    i.accountNumber !== account ||
    (e.operation === 'cancel' && ((i.targetOrderId ?? undefined) !== e.targetOrderId || (i.targetComplexOrderId ?? undefined) !== e.targetComplexId))
  if (bad)
    throw new OrderError(
      'bad_request',
      `Intent ${i.id} is not a ${e.operation} of ${e.targetOrderId ? `order ${e.targetOrderId}` : e.targetComplexId ? `complex order ${e.targetComplexId}` : 'that order'} on account ${account} (it is a ${i.operation} on ${i.accountNumber}). Nothing was sent.`
    )
}

/** An order action for the user: which one, and when it went out. */
function named(r: IntentRow): string {
  const what =
    r.operation === 'cancel'
      ? `the cancel of ${r.targetOrderId ? `order ${r.targetOrderId}` : `complex order ${r.targetComplexId}`}`
      : r.operation === 'replace'
        ? `the change of order ${r.targetOrderId}`
        : `the order "${r.view.summary[0]}"`
  return `${what}${r.dispatchedAt ? ` from ${when(r.dispatchedAt)}` : ''}`
}

export class OrderEngine {
  readonly intents: IntentStore
  readonly reconciler: Reconciler
  private ttl: number
  private quoteMaxAge: number
  private persistRetries = new Map<string, ReturnType<typeof setTimeout>>()
  /** approvals in flight per intent, so a retried call joins instead of asking twice */
  private approving = new Map<string, Promise<boolean>>()
  /** intents whose submit took a rate limit slot, then was held back by a reconnect: the repeat is free */
  private paid = new Set<string>()
  /** why nothing is sent or reviewed any more (`close`) */
  private closed: string | undefined

  constructor(private opts: EngineOptions) {
    this.intents = opts.intents
    this.ttl = opts.intentTtlMs ?? 120_000
    this.quoteMaxAge = opts.quoteMaxAgeMs ?? 5000
    this.reconciler = new Reconciler({
      intents: opts.intents,
      env: opts.env,
      broker: () => opts.broker()?.port ?? null,
      publish: (id) => this.publishById(id),
      alarm: (a) => opts.alarm(a),
      fastMs: opts.reconcile?.fastMs,
      slowMs: opts.reconcile?.slowMs,
      fastForMs: opts.reconcile?.fastForMs,
      log: opts.log
    })
  }

  get env() {
    return this.opts.env
  }

  /** Boot: anything left `dispatching` by a crash is unknown; resume watching what is open. */
  start() {
    for (const id of this.intents.dispatchingToUnknown(this.opts.env)) {
      this.opts.alarm({ level: 'warning', intentId: id, message: `Intent ${id} was being sent when the server stopped. Its outcome is unknown; checking with tastytrade (it will not be resent).` })
      // Orders recorded while it was being sent count from here on.
      this.reconciler.apply(id, [], false).catch((e) => this.opts.log?.(`could not update ${id}: ${(e as Error).message}`))
    }
    for (const row of this.intents.open(this.opts.env)) this.reconciler.track(row)
    this.reconciler.start()
  }

  stop() {
    this.reconciler.stop()
    for (const t of this.persistRetries.values()) clearTimeout(t)
    this.persistRetries.clear()
  }

  /**
   * Before the server is replaced: from here on nothing goes out, and no review
   * that has not gone out ever will, not even after the restart. Synchronous,
   * so it holds for every submit that is still being checked. Answers why not,
   * and has then changed nothing, when something is on its way.
   */
  close(why: string): string | null {
    const busy = this.sending()
    if (busy) return busy
    const ids = this.intents.unsent(this.env)
    this.intents.atomically(() => {
      for (const id of ids) this.intents.setReview(id, ['reviewed', 'approved'], 'expired', { error: 'The server was updated before this was sent. Nothing was sent; review it again.' })
    })
    this.closed = why
    for (const id of ids) this.publishSafely(id)
    return null
  }

  private whileOpen() {
    if (this.closed) throw new OrderError('not_connected', this.closed)
  }

  /** What is on its way to tastytrade right now, in words, or null. */
  sending(): string | null {
    const { sending } = this.intents.unsettled(this.env)
    return sending.length ? `${named(sending[0])[0].toUpperCase()}${named(sending[0]).slice(1)} is being sent.` : null
  }

  /** What went out and nobody knows yet what came of it. */
  lost(): { id: string; name: string }[] {
    return this.intents.unsettled(this.env).lost.map((r) => ({ id: r.id, name: named(r) }))
  }

  // ------------------------------------------------------------ helpers

  private port(): { port: BrokerPort; gen: number } {
    const b = this.opts.broker()
    if (!b || !b.port.isReady) throw new OrderError('not_connected', 'The server is not connected to tastytrade yet')
    return b
  }

  private account(port: BrokerPort, acct: string): Account {
    if (typeof acct !== 'string' || !acct) throw new OrderError('bad_request', 'accountNumber is required')
    const a = port.account(acct)
    if (!a) throw new OrderError('forbidden', `Account ${acct} is not on this tastytrade login`)
    return a
  }

  view(id: string): OrderIntent | undefined {
    const r = this.intents.get(id)
    return r ? this.toView(r) : undefined
  }

  private publishById(id: string) {
    const v = this.view(id)
    if (v) this.opts.publish(v)
    return v
  }

  private safeAudit(row: AuditRow) {
    try {
      this.intents.saving(row.action === 'orders.cancel' ? 'cancel' : 'place', () => this.opts.audit(row))
    } catch (e) {
      this.opts.alarm({ level: 'warning', message: `Could not write the audit log: ${(e as Error).message}` })
    }
  }

  /** Save what must be on disk before anything goes out. On a full disk that works for cancels only; anything else is refused in words. */
  private saving<T>(op: IntentOperation, fn: () => T): T {
    try {
      return this.intents.saving(op, fn)
    } catch (e) {
      throw isDiskFull(e) ? this.diskFull(op) : e
    }
  }

  private diskFull(op: IntentOperation) {
    const why = "The server's disk is full"
    return new OrderError(
      'internal',
      op === 'cancel'
        ? `${why}, and so is the space it keeps for cancels: nothing was sent. Cancel at tastytrade, or free some space on the server and try again.`
        : `${why}: nothing was sent, since every order is saved there first. Free some space on the server and try again.${this.intents.reserve?.held ? ' Cancels still work.' : ''}`
    )
  }

  /** Nothing but a cancel may use the space kept for cancels: refused until all of it is kept again. */
  private needDisk(op: IntentOperation) {
    if (op !== 'cancel' && this.intents.reserve?.fill() === false) throw this.diskFull(op)
  }

  private auditActor(p: IntentPrincipal): Pick<AuditRow, 'actor' | 'deviceId'> {
    return p.kind === 'device' ? { actor: 'device', deviceId: p.id } : { actor: 'agent' }
  }

  /** An order as the account's record has it now, with the most ever seen filled. Every answer is merged into that the moment it arrives. */
  private effective(port: BrokerPort, o: Order): Order {
    const { legs } = this.reconciler.legFills(o.accountNumber, o.id)
    return withFills(port.store(o.accountNumber).shown(o), [...legs].map(([leg, filled]) => ({ leg, filled })))
  }

  /** Resolve aliases (e.g. /ES → front month), check types, normalize decimals. */
  private async freezeOrder(port: BrokerPort, o: OrderRequest): Promise<{ order: OrderRequest; legs: NonNullable<IntentContext['legs']> }> {
    const legs: NonNullable<IntentContext['legs']> = []
    const out: OrderRequest['legs'] = []
    for (const l of o.legs) {
      let inst: Instrument
      try {
        inst = await port.resolve(l.symbol)
      } catch (e) {
        throw new OrderError('bad_request', `Unknown symbol ${l.symbol}: ${(e as Error).message}`)
      }
      if (inst.instrumentType !== l.instrumentType) throw new OrderError('bad_request', `${l.symbol} is a ${inst.instrumentType}, not a ${l.instrumentType}`)
      out.push({ instrumentType: inst.instrumentType, symbol: inst.symbol, quantity: l.quantity, action: l.action })
      legs.push({ symbol: inst.symbol, instrumentType: inst.instrumentType, streamerSymbol: inst.streamerSymbol, multiplier: inst.multiplier, action: l.action, quantity: l.quantity })
    }
    // Two spellings of one symbol are the same leg twice.
    const twice = out.find((l, i) => out.findIndex((x) => x.symbol === l.symbol) !== i)
    if (twice) throw new OrderError('bad_request', `Duplicate leg ${twice.symbol}`)
    const order = asSent({ ...o, legs: out })
    order.legs.forEach((l, i) => (legs[i].quantity = l.quantity))
    return { order, legs }
  }

  private effectivePrice(o: OrderRequest, legs: NonNullable<IntentContext['legs']>): IntentRow['view']['effectivePrice'] {
    if ((o.orderType === 'Limit' || o.orderType === 'Stop Limit') && o.price !== undefined) return { price: o.price, effect: o.priceEffect ?? 'Debit', basis: 'limit' }
    if (o.orderType === 'Stop' && o.stopTrigger !== undefined) return { price: o.stopTrigger, effect: isBuy(o.legs[0].action) ? 'Debit' : 'Credit', basis: 'stop' }
    if (o.orderType === 'Market' && legs.length === 1) {
      const buy = isBuy(legs[0].action)
      const q = this.opts.quotes.executable(legs[0].streamerSymbol, buy ? 'ask' : 'bid', this.quoteMaxAge)
      if (q.price !== undefined) return { price: q.price, effect: buy ? 'Debit' : 'Credit', basis: buy ? 'market-ask' : 'market-bid' }
    }
    return undefined
  }

  // ------------------------------------------------------------ preview

  async preview(p: EnginePrincipal, params: PreviewParams): Promise<OrderIntent> {
    const operation: 'place' | 'bracket' | 'replace' = params.operation ?? (params.bracket ? 'bracket' : params.orderId ? 'replace' : 'place')
    const fingerprint = requestFingerprint(this.opts.env, {
      account: String(params.accountNumber),
      operation,
      targetOrderId: operation === 'replace' && params.orderId !== undefined ? String(params.orderId) : undefined,
      payload: operation === 'place' ? (params.closes ? { order: params.order, closes: true, ...(params.alone && { alone: true }) } : params.order) : operation === 'bracket' ? params.bracket : params.changes
    })
    if (params.clientRequestId) {
      const existing = this.existingRequest(p, params.clientRequestId, fingerprint)
      if (existing) return this.toView(existing)
    }
    this.needDisk(operation)
    const { port, gen } = this.port()
    const acct = this.account(port, params.accountNumber)
    const id = crypto.randomUUID()
    const ext = `td-${id}`
    const now = Date.now()
    const warnings: { code: string; message: string }[] = []
    if (!acct.canTrade)
      warnings.push({ code: 'authority', message: `This tastytrade login cannot trade account ${acct.accountNumber} (authority: ${acct.authorityLevel ?? 'unknown'}). It can be reviewed, not sent.` })
    const notSynced = port.accountUnavailable?.(acct.accountNumber)
    if (notSynced) warnings.push({ code: 'not_synchronized', message: `${notSynced}. It cannot be sent until it is.` })
    let request: Record<string, unknown>
    let summary: string[]
    let context: IntentContext = {}
    let effectivePrice: IntentRow['view']['effectivePrice']
    let targetOrderId: string | undefined
    let originalLegs: OrderRequest['legs'] | undefined
    if (params.closes && operation !== 'place') throw new OrderError('bad_request', 'closes is for a plain order')
    if (params.alone && (!params.closes || params.order?.legs.length !== 1)) throw new OrderError('bad_request', 'alone is for a close with one leg')
    if (operation === 'place') {
      if (!params.order) throw new OrderError('bad_request', 'order is required')
      const errs = validateOrder(params.order)
      if (errs.length) throw new OrderError('bad_request', errs.join('; '))
      const f = await this.freezeOrder(port, params.order)
      request = toApiSingle(f.order, ext)
      const { effects, lines } = await this.reviewEffects(port, acct.accountNumber, f.legs, { closes: params.closes, others: true }, warnings)
      if (params.alone) {
        const refused = this.notAlone(port, acct.accountNumber, f.legs[0].symbol) ?? this.notLive(f.legs[0])
        if (refused) throw new OrderError('bad_request', refused)
      }
      summary = [...describeOrder(f.order), ...lines]
      context = { legs: f.legs, orderType: f.order.orderType, effects, ...(params.alone && { alone: true as const }) }
      effectivePrice = this.effectivePrice(f.order, f.legs)
      if (f.order.orderType === 'Market' && !effectivePrice)
        warnings.push({ code: 'no_fresh_quote', message: 'No fresh executable quote: the market order value is not known.' })
    } else if (operation === 'bracket') {
      if (!params.bracket) throw new OrderError('bad_request', 'bracket is required')
      const errs = validateBracket(params.bracket)
      if (errs.length) throw new OrderError('bad_request', errs.join('; '))
      const f = await this.freezeOrder(port, params.bracket.entry)
      const b = bracketAsSent({ ...params.bracket, entry: f.order })
      const leg = f.order.legs[0]
      const unsynced = port.accountUnavailable?.(acct.accountNumber)
      if (unsynced) throw new OrderError('not_connected', `${unsynced}; a bracket needs the account's positions and orders. Try again shortly.`)
      const { effects, lines } = await this.reviewEffects(port, acct.accountNumber, f.legs, { entry: true })
      const refused = this.notAnEntry(port, acct.accountNumber, effects)
      if (refused) throw new OrderError('bad_request', refused)
      request = toApiBracket(b, ext)
      summary = [
        ...describeOrder(f.order),
        ...lines,
        `Exits (${b.exitTif}): ${[b.takeProfit !== undefined ? `take profit ${exactPrice(b.takeProfit)}` : '', b.stopLoss !== undefined ? `stop loss ${exactPrice(b.stopLoss)}` : ''].filter(Boolean).join(', ')} → ${closingAction(leg.action)} ${leg.quantity}`
      ]
      context = { legs: f.legs, orderType: f.order.orderType, effects }
      effectivePrice = this.effectivePrice(f.order, f.legs)
    } else {
      const orderId = params.orderId
      if (!orderId || !params.changes) throw new OrderError('bad_request', 'orderId and changes are required')
      targetOrderId = String(orderId)
      const target: Target = { account: acct.accountNumber, operation, principal: p.ref, targetOrderId, context }
      const answer = await this.ask(port, target).catch((e) => {
        throw new OrderError('bad_request', `Could not load order ${targetOrderId}: ${(e as Error).message}`)
      })
      const changeable = (listed?: boolean) => {
        const { orders, reviewed } = this.look(port, target, answer)
        const [original] = orders
        // A doubt that the list raises is a warning of the review.
        const cannot = unchangeable([original]) ?? (listed ? undefined : uncertain([original]))
        if (cannot) throw new OrderError('bad_request', `${cannot}; it cannot be changed now`)
        if (isTerminal(original.status) || !original.editable || original.status === 'Cancel Requested' || original.status === 'Replace Requested')
          throw new OrderError('bad_request', `Order ${original.id} is ${original.status} and cannot be changed`)
        if (reviewed.orders[0].filled.some((x) => x > 0) || original.legs.some((l) => l.remainingQuantity !== undefined && l.remainingQuantity !== l.quantity))
          throw new OrderError('bad_request', `Order ${original.id} is partially filled; cancel it and enter a new order instead of changing it`)
        return { original, reviewed }
      }
      const { original, reviewed } = changeable()
      if (!original.legs.every(namedLeg)) throw new OrderError('bad_request', 'Cannot change an order with an unknown leg')
      const c = params.changes
      const req: OrderRequest = {
        orderType: c.orderType,
        timeInForce: c.timeInForce,
        gtcDate: c.gtcDate,
        price: c.price,
        priceEffect: c.priceEffect ?? original.priceEffect,
        stopTrigger: c.stopTrigger,
        // Legs only for validation and valuation; the PUT body carries none.
        legs: original.legs.map((l) => ({ instrumentType: l.instrumentType, symbol: l.symbol, quantity: l.quantity, action: l.action }))
      }
      originalLegs = req.legs
      const errs = validateOrder(req)
      if (errs.length) throw new OrderError('bad_request', errs.join('; '))
      const f = await this.freezeOrder(port, req)
      request = replaceBody(f.order, ext)
      const { entry, closes } = this.purposeOf(port, original)
      // An exit waiting for its entry has no position to act on yet; the change is not sent while it waits, nor after without a new review.
      const { effects, lines } =
        original.status === 'Contingent'
          ? { effects: undefined, lines: [] }
          : await this.reviewEffects(port, acct.accountNumber, f.legs, { entry, keeps: closes, changed: original.id }, warnings)
      // The list just read may tell of a fill or an end of it.
      changeable(true)
      const refused = entry && effects && this.notAnEntry(port, acct.accountNumber, effects, original)
      if (refused) throw new OrderError('bad_request', `${refused}. Order #${original.id} is the entry of a bracket; it can be cancelled instead.`)
      summary = [`Change order #${original.id} (${original.status}, ${orderTerms(original)}) to:`, ...describeOrder(f.order), ...lines]
      context = {
        ...reviewed,
        effects,
        entry: entry || undefined,
        legs: f.legs,
        orderType: f.order.orderType
      }
      effectivePrice = this.effectivePrice(f.order, f.legs)
    }
    summary.push(`Account ${acct.accountNumber}${acct.nickname ? ` (${acct.nickname})` : ''} · ${port.env === 'production' ? 'LIVE' : port.env === 'sandbox' ? 'SANDBOX' : 'SIMULATOR'}`)

    let dryRun: DryRunResult
    let review: IntentRow['review'] = 'reviewed'
    let error: string | undefined
    try {
      dryRun = stripRaw(await port.dryRun(acct.accountNumber, operation, request, targetOrderId, originalLegs))
    } catch (e) {
      // tastytrade's own message says only that checks failed; the reasons are in its list.
      const reasons = e instanceof ApiError ? e.errors.filter((x) => x.message) : []
      dryRun = { ok: false, errors: reasons.length ? reasons : [{ code: (e as { code?: string }).code ?? 'dry_run_failed', message: (e as Error).message }], warnings: [] }
    }
    if (!dryRun.ok) {
      review = 'denied'
      error = `Dry-run failed: ${dryRun.errors.map((e) => e.message).join('; ')}`
    }
    const row: IntentRow = {
      id,
      env: port.env,
      account: acct.accountNumber,
      operation,
      principal: p.ref,
      clientRequestId: params.clientRequestId,
      fingerprint,
      targetOrderId,
      externalId: ext,
      request,
      view: { summary, warnings: [...warnings, ...dryRun.warnings], dryRun, effectivePrice },
      context,
      brokerageGen: gen,
      review,
      error,
      createdAt: now,
      expiresAt: now + this.ttl,
      updatedAt: now,
      checks: 0
    }
    const stored = this.insertOrJoin(p, row)
    const v = this.toView(stored)
    if (stored === row) this.opts.publish(v)
    return v
  }

  /**
   * The intent an idempotency key already names, if any. The key is bound to
   * the fingerprint it was first used with: the same request returns the
   * same intent; anything else (another operation, account, target or
   * payload) is refused and nothing is sent.
   */
  private existingRequest(p: EnginePrincipal, clientRequestId: string, fingerprint: string): IntentRow | undefined {
    const existing = this.intents.byClientRequest(p.ref, clientRequestId)
    if (!existing) return undefined
    if (existing.env !== this.opts.env || existing.fingerprint !== fingerprint)
      throw new OrderError(
        'bad_request',
        `Request id ${clientRequestId} was already used for a different request (${existing.operation} on account ${existing.account}${existing.targetOrderId ? `, order ${existing.targetOrderId}` : existing.targetComplexId ? `, complex order ${existing.targetComplexId}` : ''}). Nothing was sent; use a new request id.`
      )
    return existing
  }

  /** Insert a new intent; if a concurrent call stored the same key first, validate and return that one. */
  private insertOrJoin(p: EnginePrincipal, row: IntentRow): IntentRow {
    this.whileOpen()
    try {
      this.saving(row.operation, () => this.intents.insert(row))
      return row
    } catch (e) {
      if (row.clientRequestId && /UNIQUE/i.test((e as Error).message)) {
        const existing = this.existingRequest(p, row.clientRequestId, row.fingerprint ?? '')
        if (existing) return existing
      }
      throw e
    }
  }

  // ------------------------------------------------------------ cancel intents (no dry-run)

  /**
   * Review another cancel of an order whose earlier cancel has an unknown
   * outcome. Never automatic and never an agent's: a device asks for it by
   * naming that cancel, and it must be one of those `cancelsAgain` lists for
   * it: the whole group, or one named order of it. `submit` sends it.
   */
  async prepareCancelAgain(p: EnginePrincipal, params: CancelAgainParams): Promise<OrderIntent> {
    if (p.ref.kind !== 'device') throw new OrderError('forbidden', 'Only a paired device can send another cancel after an unknown one')
    const first = this.intents.get(params.intentId)
    if (!first || first.env !== this.opts.env || first.operation !== 'cancel') throw new OrderError('not_found', 'No such cancel')
    if (first.account !== params.accountNumber) throw new OrderError('bad_request', `This cancel is for account ${first.account}, not ${params.accountNumber}. Nothing was sent.`)
    const orderId = params.orderId ?? first.targetOrderId
    return this.reviewCancel(p, { accountNumber: first.account, orderId, complexOrderId: orderId ? undefined : first.targetComplexId, clientRequestId: params.clientRequestId }, { first, shown: true })
  }

  /**
   * Review a cancel for someone who decides on what its summary lists: every
   * open order with its legs, what is left, its terms. `submit` sends it only
   * while all of that still holds.
   */
  async prepareCancel(p: EnginePrincipal, params: CancelParams): Promise<OrderIntent> {
    return this.reviewCancel(p, params, { shown: true })
  }

  private async reviewCancel(p: EnginePrincipal, params: CancelParams, { first, shown }: { first?: IntentRow; shown: boolean }): Promise<OrderIntent> {
    if (!params.orderId === !params.complexOrderId) throw new OrderError('bad_request', 'Pass exactly one of orderId or complexOrderId')
    const target = { targetOrderId: params.orderId ? String(params.orderId) : undefined, targetComplexId: params.complexOrderId ? String(params.complexOrderId) : undefined }
    const fingerprint = requestFingerprint(this.opts.env, { account: String(params.accountNumber), operation: 'cancel', ...target, payload: first && { resendOf: first.id } })
    if (params.clientRequestId) {
      const existing = this.existingRequest(p, params.clientRequestId, fingerprint)
      if (existing) return this.toView(existing)
    }
    // Read-only applies to cancels too, and is answered before anything else.
    const blocked = this.tradingBlocked()
    if (blocked) throw new OrderError('read_only', blocked)
    const { port, gen } = this.port()
    const acct = this.account(port, params.accountNumber)
    port.loadForCancel?.(acct.accountNumber)
    const id = crypto.randomUUID()
    const createdAt = Date.now()
    const what = target.targetOrderId ? `order ${target.targetOrderId}` : `complex order ${target.targetComplexId}`
    const forWhat: Target = { account: acct.accountNumber, operation: 'cancel', principal: p.ref, ...target, context: {} }
    const answer = await this.ask(port, forWhat).catch((e) => {
      throw new OrderError('bad_request', `Could not load ${what}: ${(e as Error).message}`)
    })
    const { orders, lines, reviewed } = this.look(port, forWhat, answer)
    const open = orders.filter((o) => !isDone(o))
    if (!open.length) throw new OrderError('bad_request', target.targetOrderId ? `Order ${target.targetOrderId} is already ${orderStatus(orders[0])}` : `Every order in ${what} is already done`)
    const cannot = unreadable(orders, cancelReads(first)) ?? (first && uncertain(orders))
    if (cannot) throw new OrderError('bad_request', `${cannot}. Nothing was sent; try again, or cancel at tastytrade.`)
    const components = open.map((o) => o.id)
    const done = [...orders.filter(isDone).map((o) => o.id), ...answer.gone.filter((x) => !components.includes(x) && !reviewed.members.includes(x))]
    const summary = [target.targetOrderId ? `Cancel order #${target.targetOrderId}` : `Cancel ${what}: ${open.length} open order${open.length > 1 ? 's' : ''}`, ...lines, `Account ${acct.accountNumber}`]
    const broker: IntentBroker = { ...(target.targetOrderId ? { orderId: target.targetOrderId, status: open[0].status } : { complexOrderId: target.targetComplexId }), orders: open.map((o) => brokerOrder(o, 'target')) }
    if (first) {
      // As it is by now: the read above may have shown something newer.
      const refused = this.notOffered(port, first.id, target.targetOrderId, components, answer.read)
      if (refused) throw new OrderError('bad_request', refused)
      summary.unshift(`An earlier cancel (intent ${first.id}) has an unknown outcome. This sends another one.`)
    }
    if (params.clientRequestId) {
      const raced = this.existingRequest(p, params.clientRequestId, fingerprint)
      if (raced) return this.toView(raced)
    }
    const row: IntentRow = {
      id,
      env: port.env,
      account: acct.accountNumber,
      operation: 'cancel',
      principal: p.ref,
      clientRequestId: params.clientRequestId,
      fingerprint,
      ...target,
      view: { summary, warnings: [] },
      context: { ...reviewed, components, listed: shown || undefined, done, resendOf: first?.id },
      broker,
      brokerageGen: gen,
      review: 'reviewed',
      createdAt,
      expiresAt: createdAt + this.ttl,
      updatedAt: createdAt,
      checks: 0
    }
    // Every request gets an intent of its own, so its request id is bound to
    // this target. An unsent cancel, whoever prepared it, holds back nobody;
    // the claim lets one through. One already sent is reported right away.
    broker.orders = broker.orders.map((o) => this.reconciler.known(row.account, o))
    const stored = this.insertOrJoin(p, row)
    const sent = stored === row && !first ? this.intents.sentCancels(row, Date.now() - this.ttl)[0] : undefined
    return sent ? this.refuseRow(row, p, alreadyCancelling(sent)) : this.toView(stored)
  }

  private toView(r: IntentRow): OrderIntent {
    return this.counted(r, toView(r, this.intents.cancelsAgain(r, Date.now() - this.ttl)))
  }

  /** The view of an intent, saying whether it still counts as a close. Never throws: the broker's answer is shown with it. */
  private counted(r: IntentRow, v: OrderIntent): OrderIntent {
    if (!stillCounts(r)) return v
    // Whoever may trade now is still to acknowledge it: what they hid before they could lifts nothing.
    const mayTrade = (by: string) => {
      try {
        return this.opts.mayTrade(by)
      } catch {
        return true // shown once too often rather than hidden
      }
    }
    return { ...v, stillCounts: true, acknowledgements: v.acknowledgements?.filter((a) => !mayTrade(a.by)) }
  }

  /**
   * Why another cancel of exactly these open orders may not follow `firstId`
   * now, or nothing if it may: it must be one of the choices
   * (`cancelsAgain`), and each of these orders must be in the broker's answer
   * just fetched for it (`read`) and work by the account's record, which has
   * that answer in it. The intent may lack it: a save can fail.
   */
  private notOffered(port: BrokerPort, firstId: string, orderId: string | undefined, orders: string[], read: string[]): string | undefined {
    const first = this.intents.get(firstId)
    if (!first) return `The earlier cancel (intent ${firstId}) is gone. Nothing was sent.`
    const choices = this.intents.cancelsAgain(first, Date.now() - this.ttl)
    // The one order an earlier cancel was for is its whole target.
    const named = orderId === first.targetOrderId ? undefined : orderId
    if (choices.some((c) => c.orderId === named && c.orders.length === orders.length && c.orders.every((id) => orders.includes(id)))) {
      const stopped = orders.flatMap((id) => {
        const o = read.includes(id) ? port.store(first.account).recordOf(id) : undefined
        if (!o) return [`#${id} is missing`]
        const now = this.reconciler.known(first.account, brokerOrder(o, 'target'))
        return isWorking(now) ? [] : [`#${id} is ${orderStatus(now)}${now.cancellable === false ? ' and cannot be cancelled' : ''}`]
      })
      return stopped.length ? `Another cancel can be sent only for orders tastytrade shows working right now: ${stopped.join(', ')}. Nothing was sent. Recheck the earlier cancel (intent ${first.id}).` : undefined
    }
    const what = (id?: string) => (id ?? first.targetOrderId ? `order #${id ?? first.targetOrderId}` : `complex order ${first.targetComplexId}`)
    const now = first.broker?.orders.map((o) => `#${o.id} is ${o.status ?? 'of unknown status'}`).join(', ')
    return `Another cancel of ${what(named)} can be sent only while the outcome of the earlier one is unknown and the last complete recheck shows every open order of it working, with nothing newer that says otherwise (intent ${first.id}). Now ${now}. Nothing was sent. ${choices.length ? `What can be cancelled again: ${choices.map((c) => what(c.orderId)).join(' or ')}.` : 'Recheck it.'}`
  }

  /**
   * Prepare and send a cancel. The intent that comes back from the
   * idempotency lookup must be a cancel of exactly the caller's account and
   * target, or nothing is sent (finding C1).
   */
  async cancel(p: EnginePrincipal, params: CancelParams, hooks: SubmitHooks = {}): Promise<OrderIntent> {
    const intent = await this.reviewCancel(p, params, { shown: false })
    const expect = { operation: 'cancel' as const, targetOrderId: params.orderId ? String(params.orderId) : undefined, targetComplexId: params.complexOrderId ? String(params.complexOrderId) : undefined }
    checkExpected(intent, params.accountNumber, expect)
    return this.submit(p, { intentId: intent.id, accountNumber: params.accountNumber, expect }, hooks)
  }

  // ------------------------------------------------------------ approval (agents)

  /** Run one approval per intent; a retried call joins the pending one. */
  async approveOnce(row: IntentRow, ask: () => Promise<{ approved: boolean; approvalId?: string; deviceId?: string; tradeKey?: string }>): Promise<boolean> {
    const cur = this.intents.get(row.id)
    if (cur?.review === 'approved') return true
    let p = this.approving.get(row.id)
    if (!p) {
      p = ask()
        .then((r) => {
          if (!r.approved || !r.deviceId) {
            this.intents.setReview(row.id, ['reviewed'], 'denied', { error: 'The owner rejected this (or nobody answered in time).' })
            return false
          }
          const approval: IntentApproval = { approvalId: r.approvalId ?? '', deviceId: r.deviceId, tradeKey: r.tradeKey, at: Date.now() }
          return this.saving(row.operation, () => this.intents.setReview(row.id, ['reviewed'], 'approved', { approval })) || this.intents.get(row.id)?.review === 'approved'
        })
        .finally(() => this.approving.delete(row.id))
      this.approving.set(row.id, p)
    }
    const ok = await p
    this.publishById(row.id)
    return ok
  }

  // ------------------------------------------------------------ submit

  async submit(p: EnginePrincipal, params: SubmitParams, hooks: SubmitHooks = {}): Promise<OrderIntent> {
    const row = typeof params.intentId === 'string' ? this.intents.get(params.intentId) : undefined
    if (!row || row.env !== this.opts.env || !p.owns(row)) throw new OrderError('not_found', 'No such order intent (or it belongs to someone else)')
    if (params.accountNumber !== row.account)
      throw new OrderError('bad_request', `This intent is for account ${row.account}, not ${params.accountNumber}. Nothing was sent.`)
    if (params.request !== undefined && canonical(params.request) !== canonical(row.request ?? null))
      throw new OrderError('bad_request', 'The order differs from the reviewed one. Nothing was sent; review it again.')
    if (params.expect) checkExpected(this.toView(row), params.accountNumber, params.expect)
    // Already decided (sent, refused, expired, denied): the stored state, before
    // any rate limit or expiry check, so retries are free and never resend.
    if (row.dispatch !== undefined || row.review === 'expired' || row.review === 'denied') return this.toView(row)
    // The account's orders and positions are not loaded (e.g. after a reconnect).
    // Clients repeat this answer by themselves, so it costs no rate limit; any
    // other reason to refuse takes the normal path below.
    if (this.opts.broker()?.port.accountUnavailable?.(row.account)) {
      if (row.operation === 'cancel') this.opts.broker()?.port.loadForCancel?.(row.account)
      try {
        this.reauthorize(p, row)
      } catch (e) {
        if (e instanceof OrderError && e.code === 'not_connected') throw e
      }
    }
    const kind = row.operation === 'cancel' ? 'cancel' : 'place'
    if (!this.paid.delete(row.id) && !p.take(kind)) throw new OrderError('rate_limited', kind === 'cancel' ? 'Rate limit for cancels reached. Try again in a minute.' : 'Rate limit for order actions reached. Try again in a minute.')
    if (Date.now() >= row.expiresAt) return this.get(null, row.id)

    // 1. Everything that awaits, first: hooks, the OAuth token for the
    //    mutation, broker lookups (H5).
    let facts: Facts
    try {
      await hooks.beforeDispatch?.(row)
      const b = this.opts.broker()
      if (!b || !b.port.isReady) throw new OrderError('not_connected', 'The server is not connected to tastytrade; nothing was sent')
      try {
        await b.port.prepareMutation?.()
      } catch (e) {
        throw new OrderError('not_connected', `Could not get a fresh tastytrade session token, so nothing was sent: ${(e as Error).message}`)
      }
      facts = await this.fetchFacts(row)
    } catch (e) {
      if (e instanceof OrderError && (e.code === 'not_connected' || e.code === 'read_only' || e.code === 'forbidden')) throw e
      return this.refuseRow(row, p, (e as Error).message)
    }

    // 2. The final dispatch boundary, synchronous from here to the send. This
    //    first decision is only an early refusal: the one in the claim counts.
    let fresh: IntentRow
    let port: BrokerPort
    try {
      const go = this.decide(p, row.id, facts, hooks)
      if (!go) return this.get(null, row.id)
      ;({ row: fresh, port } = go)
    } catch (e) {
      return this.refuseSend(row, p, e as Error)
    }
    let claimed: boolean
    let held = undefined as string | undefined
    let refusal: Error | undefined
    let passed: string[] | undefined
    this.needDisk(fresh.operation)
    try {
      const authorize = () => {
        // Getting the write lock can take seconds: whatever changed meanwhile counts.
        try {
          const go = this.decide(p, row.id, facts, hooks)
          if (!go) return false
          ;({ row: fresh, port } = go)
        } catch (e) {
          refusal = e as Error
          return false
        }
        if (fresh.operation === 'replace') {
          const before = this.unsettledBefore(port, fresh)
          held = before && alreadyActedOn(before)
          return !held
        }
        if (fresh.operation !== 'cancel') return true
        // Saving it failed on a full disk and is tried again (`saving`), still in the same turn: these were settled.
        if (passed) return true
        // One DELETE per target (M1): whoever claims first sends it.
        const ids = fresh.context.components ?? []
        const sent = this.intents.sentCancels(fresh, Date.now() - this.ttl)
        held = fresh.context.resendOf ? this.notOffered(port, fresh.context.resendOf, fresh.targetOrderId, ids, facts.answer?.read ?? []) : sent[0] && alreadyCancelling(sent[0])
        if (held) return false
        // What the recheck showed of these orders is used up, for every cancel about them: yet another needs its own.
        passed = this.reconciler.cancelling(fresh.account, ids)
        return true
      }
      claimed = this.saving(fresh.operation, () => this.intents.claim(fresh.id, authorize))
    } catch (e) {
      if (e instanceof OrderError) throw e
      this.opts.alarm({ level: 'critical', intentId: fresh.id, accountNumber: fresh.account, message: `Could not record intent ${fresh.id} before sending it: ${(e as Error).message}. Nothing was sent.` })
      throw new OrderError('internal', `Could not record the order before sending it, so nothing was sent: ${(e as Error).message}`)
    }
    if (refusal) return this.refuseSend(fresh, p, refusal)
    if (held) return this.refuseRow(fresh, p, held)
    // Expired, or decided by another call: what is stored now says which.
    if (!claimed) return this.get(null, fresh.id)

    // 3. Exactly the stored request, exactly once, started in this same turn.
    let sending: Promise<TransmitResult>
    try {
      sending = port.transmit(this.opFor(fresh))
    } catch (e) {
      sending = Promise.resolve({ kind: 'unknown', reason: (e as Error).message })
    }
    this.publishSafely(fresh.id)
    for (const id of passed ?? []) this.publishSafely(id)
    let res: TransmitResult
    try {
      res = await sending
    } catch (e) {
      res = { kind: 'unknown', reason: (e as Error).message }
    }
    return this.record(fresh, p.ref, res)
  }

  /**
   * The one decision whether an intent may be sent right now, from fresh reads:
   * everything that time, settings, quotes or another process can change.
   * Synchronous and without network. Throws to refuse. Undefined when there is
   * nothing left to decide (sent, refused, denied, expired): `get` says which.
   */
  private decide(p: EnginePrincipal, id: string, facts: Facts, hooks: SubmitHooks): { row: IntentRow; port: BrokerPort } | undefined {
    this.whileOpen()
    const row = this.intents.get(id)
    if (!row || row.dispatch !== undefined || row.review === 'expired' || row.review === 'denied' || Date.now() >= row.expiresAt) return undefined
    const port = this.reauthorize(p, row)
    if (facts.generation !== undefined && facts.generation !== port.store(row.account).generation)
      throw new OrderError('not_connected', `Account ${row.account} loaded its latest state again while this was being checked; nothing was sent. Try again.`)
    this.finalChecks(row, port, facts)
    hooks.finalCheck?.(row)
    return { row, port }
  }

  /**
   * `decide` refused. Who may send, and how often (permissions, read-only,
   * connection, account authority, an unsynchronized account, the action
   * limit): refuse this call but keep the review, so it can be sent once that
   * is fixed (until it expires). Facts about the order itself refuse it for good.
   */
  private refuseSend(row: IntentRow, p: EnginePrincipal, e: Error): OrderIntent {
    if (!(e instanceof OrderError) || !['read_only', 'forbidden', 'not_connected', 'rate_limited'].includes(e.code)) return this.refuseRow(row, p, e.message)
    if (e.code === 'not_connected') this.paid.add(row.id)
    this.safeAudit({ ...this.auditActor(p.ref), action: `orders.${row.operation === 'cancel' ? 'cancel' : 'submit'}`, args: row.id, outcome: 'denied', detail: e.message })
    throw e
  }

  private publishSafely(id: string) {
    try {
      this.publishById(id)
    } catch (e) {
      this.opts.log?.(`publish ${id}: ${(e as Error).message}`)
    }
  }

  /** Broker facts that need the network, fetched before the final boundary. */
  private async fetchFacts(r: IntentRow): Promise<Facts> {
    const { port } = this.port()
    const store = port.store(r.account)
    const { generation } = store
    const { effects = [], legs = [] } = r.context
    const takes = effects.filter((e) => !isOpeningEffect(e.effect))
    // What the other orders do matters to every order but one that only opens.
    const depends = isEntryIntent(r) || r.operation === 'replace' || takes.length > 0
    // A cancel never waits for the list.
    if (depends && r.operation !== 'cancel') await this.readOrders(port, r.account, legs)
    const held = isEntryIntent(r) || takes.length || effects.some(isPlain) ? await this.readPositions(port, r.account) : undefined
    const brackets = await this.readBrackets(port, r.account, takes)
    // Last, so that nothing heard while the others were out stands in for this answer.
    if (r.operation === 'cancel' || r.operation === 'replace') {
      const answer = await this.ask(port, r).catch((e) => {
        throw new Error(`Could not check ${r.targetOrderId ? `order ${r.targetOrderId}` : `complex order ${r.targetComplexId}`} right before ${r.operation === 'cancel' ? 'cancelling' : 'changing'} it: ${(e as Error).message}. Nothing was sent; review it again.`)
      })
      return { answer, held, brackets, generation }
    }
    if (r.operation === 'bracket') return { held }
    return held ? { held, brackets, generation } : {}
  }

  /** What the position in a symbol may be: in tastytrade's `answer`, as the account has it, and in the latest answer to anybody. Each counts, and one that can't be read is not flat. */
  private positionsIn(port: BrokerPort, account: string, symbol: string, answer: Position[] | undefined): [number, ...number[]] {
    const claims = [answer && positionIn(answer, symbol), ...port.store(account).positionClaims(symbol)]
    if (claims.includes(undefined)) throw new Error(`The ${symbol} position tastytrade sent can't be read. Nothing was sent; review it again in a moment`)
    return claims as [number, ...number[]]
  }

  private async readPositions(port: BrokerPort, account: string): Promise<Position[]> {
    try {
      return await port.positions(account)
    } catch (e) {
      throw new Error(`Could not read the positions of account ${account}: ${(e as Error).message}. Nothing was sent; review it again.`)
    }
  }

  /**
   * Take in every live order tastytrade has now: also those that no report
   * told of. The positions are asked for only after it: an order that fills in
   * between is then in both, and one that this list no longer has is in them.
   * The other way round it could be in neither.
   */
  private async readOrders(port: BrokerPort, account: string, legs: { symbol: string }[]): Promise<void> {
    try {
      await port.readLiveOrders(account, [...new Set(legs.map((l) => l.symbol))])
    } catch (e) {
      throw new Error(`Could not read the live orders of account ${account}: ${(e as Error).message}. Nothing was sent; review it again.`)
    }
  }

  /** Why an order with these legs can't go out now: an order that is or may be in one of their symbols is not clear. */
  private uncertainFor(port: BrokerPort, account: string, legs: { symbol: string }[]): string | undefined {
    return uncertain(legs.flatMap((l) => port.store(account).uncertainIn(l.symbol)))
  }

  /**
   * The brackets over the positions these legs take from, asked for
   * after those positions: a position can show a fill of the entry before the
   * order does here, but not before tastytrade's own answer about it. An exit
   * that fills in between is filled in that answer, and a fill heard of since
   * the positions were asked for refuses the order.
   */
  private async readBrackets(port: BrokerPort, account: string, legs: Pick<LegEffect, 'symbol' | 'action' | 'quantity'>[]): Promise<Brackets> {
    const store = port.store(account)
    const read: Brackets = new Map()
    for (const id of new Set(legs.flatMap((l) => bracketsOver(l, store)))) {
      try {
        read.set(id, await this.groupOf(port, account, id))
      } catch (e) {
        this.opts.log?.(`could not read bracket ${id}: ${(e as Error).message}`)
      }
    }
    return read
  }

  /**
   * What each leg does to its position, and the lines that say so. It throws
   * unless that is certain: the position must be read after the last fill known
   * of, and agree with the one we follow. Only a leg that takes nothing from
   * either one, outside a bracket's entry, may go ahead without. The review is
   * refused when a "to Close" leg, with `closes` any leg, and one in a symbol
   * of `keeps` (what the changed order closes) would do more than close.
   * `others`: count what else closes the position; for a change, which takes
   * the place of its order, only what the brackets over it hold.
   */
  private async reviewEffects(
    port: BrokerPort,
    account: string,
    legs: NonNullable<IntentContext['legs']>,
    { entry, closes, keeps = [], others: counted, changed }: { entry?: boolean; closes?: boolean; keeps?: string[]; others?: boolean; changed?: string },
    warnings: { code: string; message: string }[] = []
  ): Promise<{ effects: NonNullable<IntentContext['effects']>; lines: string[] }> {
    try {
      const must = closingLegs(legs, closes)
      const closing = legs.filter((l) => must.includes(l) || keeps.includes(l.symbol))
      const unsynced = port.accountUnavailable?.(account)
      const sync = () => {
        if (unsynced) throw new OrderError('not_connected', `${unsynced}; this order needs the account's positions and orders. Try again shortly.`)
      }
      if (closing.length) sync()
      const store = port.store(account)
      const before = legs.map((l) => this.reconciler.executed(account, l.symbol))
      const takes = (l: (typeof legs)[number], q: number | undefined) => q === undefined || !isOpeningEffect(effectOf(l, q))
      // Of an order that only opens, the others don't matter.
      const depends = entry || !!changed || closing.length > 0 || legs.some((l) => store.positionClaims(l.symbol).some((q) => takes(l, q)))
      if (depends) await this.readOrders(port, account, legs)
      let held = await this.readPositions(port, account)
      const taking = () => legs.filter((l) => this.positionsIn(port, account, l.symbol, held).some((q) => takes(l, q)))
      if (!depends && taking().length) {
        await this.readOrders(port, account, legs)
        held = await this.readPositions(port, account)
      }
      const reducing = taking()
      const brackets = await this.readBrackets(port, account, entry ? [] : reducing)
      const unclear = this.uncertainFor(port, account, legs)
      if (unclear && entry) throw new Error(`${unclear}. Review it again in a moment.`)
      if (unclear) warnings.push({ code: 'uncertain_order', message: `${unclear}. This order cannot be sent until that is settled.` })
      const effects = legs.map((l, i) => {
        const [position, ...here] = this.positionsIn(port, account, l.symbol, held)
        const effect = effectOf(l, position)
        if (entry || closing.includes(l) || [position, ...here].some((q) => !isOpeningEffect(effectOf(l, q)))) {
          sync()
          if (this.executedSince(account, l.symbol, before[i])) throw new Error(`An order in ${l.symbol} filled while its position was being read. Review it again.`)
          const unread = unreadable(store.unreadIn(l.symbol), PROGRESS)
          if (unread) throw new Error(`${unread}. Review it again in a moment.`)
          const other = here.find((q) => q !== position)
          if (other !== undefined) throw new Error(`The ${l.symbol} position here (${other}) is still catching up with tastytrade's (${position}). Review it again in a moment.`)
        }
        const others = counted || (changed && !entry) ? this.otherCloses(port, account, l, brackets, changed) : []
        const more = opensInstead(l, position, others)
        if (more && closing.includes(l)) throw new Error(`${more}.${changed ? ` Order #${changed} was there to close that position; it can be cancelled instead.` : ''}`)
        if (more && !opensInstead(l, position)) warnings.push({ code: 'also_closing', message: `${more}.` })
        return { symbol: l.symbol, action: l.action, quantity: l.quantity, position, effect, executed: before[i], taken: taken(others) }
      })
      // "to Open" says it opens; everything else is worth a line.
      return { effects, lines: effects.filter((e) => e.effect !== 'opens' || !e.action.endsWith('to Open')).map(effectWords) }
    } catch (e) {
      throw e instanceof OrderError ? e : new OrderError('bad_request', (e as Error).message)
    }
  }

  /**
   * What a working order is for, which a change of it keeps: the entry of a
   * bracket, or closing a position (`closes`: with which of its symbols, for
   * plain futures; "to Close" says it itself). A bracket's exit closes, and so
   * does what the last review of the order said closes. From its bracket tag
   * and the stored intents, so also after a restart and for the change of a
   * change. An order we know neither of is for nothing in particular.
   */
  private purposeOf(port: BrokerPort, o: Order): { entry: boolean; closes: string[] } {
    const sent = this.intents.touching(this.opts.env, o.accountNumber, [o]).filter((r) => r.operation !== 'cancel')
    const [own] = sent.filter((r) => r.broker?.orderId === o.id || (r.operation !== 'bracket' && r.externalId === o.externalIdentifier)).sort((a, b) => b.createdAt - a.createdAt)
    const role = bracketRole(o) ?? (own ? (isEntryIntent(own) ? 'entry' : undefined) : sent.some((r) => r.operation === 'bracket' && r.broker?.orders.some((x) => x.id === o.id && x.role === 'exit')) ? 'exit' : undefined)
    if (role) return { entry: role === 'entry', closes: role === 'exit' ? o.legs.flatMap((l) => isPlain(l) && l.symbol ? [l.symbol] : []) : [] }
    // changed somewhere else: still what the order before it was for
    // (once the account forgot that one, the intents still know it by its id)
    if (!own && o.replacesOrderId) return this.purposeOf(port, port.store(o.accountNumber).recordOf(o.replacesOrderId) ?? { ...o, id: o.replacesOrderId, replacesOrderId: undefined })
    return { entry: false, closes: (own?.context.effects ?? []).filter((e) => isPlain(e) && (e.effect === 'reduces' || e.effect === 'closes')).map((e) => e.symbol) }
  }

  /**
   * Why a bracket's entry may not go out, placed or changed (`changed`: the
   * order it replaces): it would close (part of) a position, and its exits
   * would then open one; or another order works in the symbol.
   */
  private notAnEntry(port: BrokerPort, account: string, effects: NonNullable<IntentContext['effects']>, changed?: Order): string | undefined {
    const store = port.store(account)
    const group = new Set(
      changed && [changed.id, ...this.intents.touching(this.opts.env, account, [changed]).flatMap((r) => (r.operation === 'cancel' ? [] : (r.broker?.orders ?? []).map((o) => o.id))), ...store.openOrders().flatMap((o) => (changed.complexOrderId && o.complexOrderId === changed.complexOrderId ? [o.id] : []))]
    )
    for (const e of effects) {
      const held = e.position
      if (!isOpeningEffect(e.effect)) return `A bracket must not close a position: the account is ${held < 0 ? 'short' : 'long'} ${Math.abs(held)} ${e.symbol}, and ${e.action} would reduce it`
      if (isPlain(e) && held !== 0) return `A futures bracket must open from flat; the account holds ${held} ${e.symbol}`
      const working = this.workingIn(port, account, e.symbol).filter((id) => !group.has(id))
      if (working.length) return `There are working orders in ${e.symbol} (${working.map((id) => `#${id}`).join(', ')}); cancel them before bracketing`
    }
    return undefined
  }

  /** What else closes the position a leg closes. For the change of an order (`changed`) that is only what brackets hold, other than its own. */
  private otherCloses(port: BrokerPort, account: string, leg: Parameters<typeof otherCloses>[0], brackets: Brackets, changed?: string): OtherClose[] {
    const store = port.store(account)
    const sends = [...this.intents.inFlight(this.opts.env, account).filter((r) => r.dispatch !== 'unknown' || stillCounts(r)), ...this.intents.accepted(this.opts.env, account)]
    const own = changed && store.groupIdOf(changed)
    const reserved = (id: string) => {
      if (id === own) return 0
      const read = brackets.get(id)
      return read && reservedBy(leg, this.recordsOf(port, account, this.tiedTo(port, account, id)), read.gone)
    }
    return otherCloses(leg, store, sends, reserved).filter((o) => !changed || o.bracket !== undefined)
  }

  /**
   * Throws unless the order still does to each position what its review said.
   * A leg that takes from its position (and a bracket's entry) needs that
   * position and everything executed in its symbol to be exactly as reviewed.
   * A plain futures leg that takes nothing must still take nothing, from a
   * position that shows every fill known of since; a "to Open" one says so to
   * tastytrade itself.
   */
  private sameEffects(r: IntentRow, port: BrokerPort, { held, brackets = new Map() }: Facts) {
    if (!r.context.effects) throw new Error(`What this does to the position was not known when it was reviewed. Nothing was sent; review it again.`)
    for (const e of r.context.effects) {
      const opening = isOpeningEffect(e.effect)
      if (opening && !isEntryIntent(r) && !isPlain(e)) continue
      const unread = unreadable(port.store(r.account).unreadIn(e.symbol), PROGRESS)
      if (unread) throw new Error(`${unread}. Nothing was sent; review it again.`)
      const positions = this.positionsIn(port, r.account, e.symbol, held)
      if (opening && !isEntryIntent(r)) {
        const against = positions.find((q) => !isOpeningEffect(effectOf(e, q)))
        if (against !== undefined) throw new Error(`You now hold ${against} ${e.symbol}, so this would close from that position instead of opening one. Nothing was sent; review it again.`)
        const filled = this.reconciler.executed(r.account, e.symbol) - e.executed
        if (positions.some((q) => Math.abs(q - e.position) < filled - QTY_EPS)) throw new Error(`An order in ${e.symbol} filled since the review, and the position does not show it. Nothing was sent; review it again.`)
        continue
      }
      const now = positions.find((q) => q !== e.position)
      // The position may not show a fill yet, neither here nor in tastytrade's answer.
      if ((opening || now === undefined) && this.executedSince(r.account, e.symbol, e.executed)) throw new Error(`An order in ${e.symbol} filled since the review. Nothing was sent; review it again.`)
      const gone = now !== undefined && !opening && e.effect !== 'reverses' && opensInstead(e, now, [], 'now ')
      if (gone) throw new Error(`${gone}. Nothing was sent; ${r.operation === 'replace' ? `order #${r.targetOrderId} still works and can be cancelled instead` : 'review it again'}.`)
      if (now !== undefined) throw new Error(`The ${e.symbol} position changed since review (${e.position} → ${now}). Nothing was sent; review it again.`)
      if (isEntryIntent(r)) continue
      const others = this.otherCloses(port, r.account, e, brackets, r.operation === 'replace' ? r.targetOrderId : undefined)
      const more = taken(others) > e.taken + QTY_EPS && opensInstead(e, e.position, others, 'now ')
      if (more) throw new Error(`${more}. Nothing was sent; review it again.`)
    }
  }

  /** Is more known to have executed in the symbol than `before`? */
  private executedSince(account: string, symbol: string, before: number): boolean {
    return Math.abs(this.reconciler.executed(account, symbol) - before) > QTY_EPS
  }

  /** Ids of the working orders in a symbol: those listed, and those of our own accepted intents that are not known to be finished. */
  private workingIn(port: BrokerPort, account: string, symbol: string): string[] {
    const store = port.store(account)
    const listed = store.openOrders().filter((o) => o.legs.some((l) => l.symbol === symbol))
    const own = this.intents
      .accepted(this.opts.env, account)
      .filter((x) => x.context.legs?.some((l) => l.symbol === symbol))
      .flatMap((x) => x.broker?.orders ?? [])
      .filter((o) => {
        const now = store.recordOf(o.id)
        return !isTerminal(o.status) && !(now && isDone(now))
      })
    return [...new Set([...listed, ...own].map((o) => o.id))]
  }

  /**
   * Why a close that must be `alone` in its symbol may not be: any other order there, whatever it does, that works,
   * is on its way or has an unknown outcome. Dismissing that one lifts nothing here. `own`: the intent being sent.
   */
  private notAlone(port: BrokerPort, account: string, symbol: string, own?: string): string | undefined {
    const store = port.store(account)
    const needs = `Closing the position needs ${symbol} to have no other order`
    const [sent] = this.intents.inFlight(this.opts.env, account).filter((x) => x.id !== own && (!x.context.legs || x.context.legs.some((l) => l.symbol === symbol)))
    if (sent) return sent.dispatch === 'unknown' ? `The outcome of another order in ${symbol} is unknown. ${needs}: check it at tastytrade.` : `Another order in ${symbol} is being sent. ${needs}: try again once it has ended.`
    // One that nobody can name may be in this symbol.
    const here = store.openOrders().filter((o) => !o.legs.length || [...(o.missingLegs ?? []), ...o.legs].some((l) => !l.symbol || l.symbol === symbol))
    const [id] = [...[...here, ...store.uncertainIn(symbol)].map((o) => o.id), ...this.workingIn(port, account, symbol)]
    return id && `Order #${id} is working in ${symbol}. ${needs}: wait for it to end or cancel it first.`
  }

  /** Why the market of a leg is no price to close at now. Both sides count: one alone can be left over from before. */
  private notLive(leg: NonNullable<IntentContext['legs']>[number]): string | undefined {
    const [bad] = (['bid', 'ask'] as const).map((side) => this.opts.quotes.executable(leg.streamerSymbol, side, this.quoteMaxAge)).filter((q) => q.price === undefined)
    return bad && `The bid and ask of ${leg.symbol} ${NOT_LIVE[bad.reason ?? 'missing']}, so there is no price to close at. Try again in a moment.`
  }

  /**
   * Every order that any report, answer or saved record ever tied to a group, or
   * to an order: itself, or because one took the place of the other. The one
   * place that says who belongs to a review or a bracket. Nothing is left out:
   * not what a list or an answer lacks, nor what ended. What became of each says
   * its record.
   */
  private tiedTo(port: BrokerPort, account: string, group?: string, order?: string): string[] {
    const ids = new Set(order ? [order] : [])
    const ties = [...this.intents.ties(this.opts.env, account, group), ...port.store(account).records()]
    for (let size = -1; size !== ids.size; ) {
      size = ids.size
      for (const { id, complexOrderId, replacesOrderId: before } of ties)
        if ((group && complexOrderId === group) || ids.has(id) || (before && ids.has(before))) {
          ids.add(id)
          if (before) ids.add(before)
        }
    }
    return [...ids]
  }

  /** A change or cancel, sent and not settled, of the order this change is for, of one that took its place or whose place it took, or of the whole group of any of them. */
  private unsettledBefore(port: BrokerPort, r: IntentRow): IntentRow | undefined {
    const ids = this.tiedTo(port, r.account, undefined, r.targetOrderId)
    return this.intents
      .touching(r.env, r.account, this.recordsOf(port, r.account, ids))
      .find((x) => (x.operation === 'cancel' || x.operation === 'replace') && (x.targetComplexId || ids.includes(x.targetOrderId!)) && isUnresolved(x))
  }

  /**
   * What became of these orders: their records, also of those last heard of
   * before a restart. One that nobody ever described may be anything, and may
   * work: its record has only what the order that was to take its place says of
   * it, that it did (a rejected one did not) and its part in their group. And
   * one that took a place has the part that came with it, if no report says.
   */
  private recordsOf(port: BrokerPort, account: string, ids: string[]): Order[] {
    const store = port.store(account)
    const known = [...new Set(ids)].map((id) => ({ id, o: store.recordOf(id) }))
    return known.map(({ id, o }) => {
      const next = o ? undefined : known.find((x) => x.o?.replacesOrderId === id)?.o
      const record = this.effective(port, o ?? ({ id, accountNumber: account, complexOrderId: next?.complexOrderId, complexOrderTag: next?.complexOrderTag, status: next && next.status !== 'Rejected' ? 'Cancelled' : '', orderType: '', timeInForce: '', legs: [] } as unknown as Order))
      const part = [...store.lineage(id).values()].find((x) => x?.complexOrderTag)
      return part ? { ...record, complexOrderTag: part.complexOrderTag } : record
    })
  }

  /** Ask tastytrade for the orders that a cancel or a change is for, and for the group around them if it matters: right before its review, and right before its send. */
  private async ask(port: BrokerPort, r: Target): Promise<Answer> {
    if (r.targetComplexId) return this.groupOf(port, r.account, r.targetComplexId)
    const o = await port.getOrder(r.account, r.targetOrderId!)
    const id = port.store(r.account).groupIdOf(o.id) ?? r.context.around
    // What tastytrade then does to the rest of the group is not known, so an agent must be allowed every type in it. And a cancelled exit leaves what the entry filled without it.
    if (!id || (r.principal.kind !== 'agent' && (r.operation === 'replace' || isEntry(o)))) return { read: [o.id], gone: [] }
    try {
      return await this.groupOf(port, r.account, id, o.id)
    } catch (e) {
      throw new Error(`couldn't check bracket #${id} right now: ${(e as Error).message}`)
    }
  }

  /**
   * Everything that the review of a cancel or a change checks and shows, from
   * the account's record with the `answer` just read in it: the orders it acts
   * on, what else it may reach, and for a cancel (`lines`) a line for each open
   * order and one for each entry that filled while exits of it are cancelled,
   * as the position it made is then without them (whether they work yet is in
   * their own lines). Of an entry that tastytrade no longer has (`gone`) the
   * line says that its fills are from our record. They are the least it filled
   * unless it is known to have ended, and also where no report says them all.
   */
  private look(port: BrokerPort, r: Target, answer: Answer): { orders: Order[]; others: Order[]; lines: string[]; reviewed: Reviewed } {
    const { read, gone } = answer
    const store = port.store(r.account)
    const group = r.targetComplexId ?? store.recordOf(r.targetOrderId!)?.complexOrderId
    const around = r.targetComplexId ?? store.groupIdOf(r.targetOrderId!) ?? r.context.around
    const { orders: was = [], entries: had = [], members = [] } = r.context
    const all = this.recordsOf(port, r.account, [...read, ...[...was, ...had].map((x) => x.id), ...members, ...this.tiedTo(port, r.account, around, r.targetOrderId)]).map((o) =>
      // A cancel has just asked for these: a list that another send read meanwhile, and that leaves one out, does not hold it back.
      r.operation === 'cancel' && o.uncertain === LEFT_OUT && read.includes(o.id) ? { ...o, uncertain: undefined } : o
    )
    const old = r.principal.kind === 'agent' && all.find((o) => store.recordOf(o.id)?.beforeUpgrade)
    if (old) throw new OrderError('bad_request', `Order #${old.id} was placed or seen before this server was upgraded. An agent can't change or cancel it, or an order tied to it; use the app. Nothing was sent.`)
    const works = (o: Order) => mayWork(o, all, gone)
    const isTarget = (o: Order) => (r.targetOrderId ? o.id === r.targetOrderId : o.complexOrderId === group || was.some((x) => x.id === o.id))
    const orders = all.filter((o) => isTarget(o) && (isDone(o) || works(o)))
    const others = all.filter((o) => !isTarget(o) && works(o))
    const open = orders.filter(works)
    const entries: Reviewed['entries'] = []
    if (r.operation === 'cancel' && !open.every(isEntry)) {
      const without = `after this cancel that position is without ${r.targetOrderId ? 'this exit' : 'these exits'}`
      for (const o of all.filter((o) => isEntry(o) || (gone.includes(o.id) && mayOpen(o)))) {
        const { id } = o
        // Also what filled in a leg that the last report leaves out.
        const { filledQuantity = 0, quantity = 'an unknown quantity' } = this.reconciler.known(r.account, brokerOrder(o, 'target'))
        const some = filledQuantity > QTY_EPS
        const stored = gone.includes(id)
        const missing = stored ? ' (tastytrade no longer has that order)' : ''
        // None on a record in doubt is only the least it may be, as the report that left something out may be of a fill.
        if (!mayHaveFilled(o, gone) && (some || !o.uncertain || isDone(o))) {
          const line = `The entry #${id} filled ${filledQuantity} of ${quantity}${stored ? ` by this server's stored record${missing}` : ''}${some ? `: ${without}` : ''}`
          entries.push({ id, filled: filledQuantity, line: stored || some ? line : undefined })
        } else if (some) entries.push({ id, line: `The entry #${id} filled at least ${filledQuantity} of ${quantity}; the rest couldn't be read${missing}: ${without}` })
        else entries.push({ id, line: `What the entry #${id} filled${all.some((x) => x.replacesOrderId === id) ? ' before the price change' : ''} couldn't be read${missing}. If it filled, ${without}` })
      }
    }
    return {
      orders,
      others,
      lines: [
        ...open.map((o) => {
          if (!o.orderType && !o.legs.length) return `#${o.id}: what it is couldn't be read, and it may still work`
          return `${describeOpenOrder(o)}${gone.includes(o.id) ? ", as last seen; tastytrade doesn't show it now" : ''}`
        }),
        ...entries.flatMap((x) => x.line ?? [])
      ],
      reviewed: {
        group,
        around,
        read,
        orders: orders.filter((o) => r.targetOrderId || !isDone(o)).map((o) => ({ id: o.id, meaning: meaningOf(o), filled: o.legs.map((l) => executedLeg(o.status, l)) })),
        members: others.map((o) => o.id),
        targetTypes: legTypes(all.filter((o) => !isDone(o))),
        entries
      }
    }
  }

  /** Facts about the order itself that must still hold, checked synchronously at the boundary (H7). */
  private finalChecks(r: IntentRow, port: BrokerPort, facts: Facts) {
    const store = port.store(r.account)
    let same: undefined | (() => void)
    if (r.operation === 'cancel' || r.operation === 'replace') {
      const now = this.look(port, r, facts.answer!)
      const [o] = now.orders
      if (r.operation === 'replace') {
        if (!store.order(r.targetOrderId!)) throw new Error(`Order ${r.targetOrderId} is not among tastytrade's current orders; nothing was sent`)
        const cannot = unchangeable([o])
        if (cannot) throw new Error(`${cannot}; the change was not sent. Review it again.`)
        if (isDone(o) || !o.editable || !REPLACEABLE.has(o.status ?? '')) throw new Error(`Order ${o.id} is now ${orderStatus(o) ?? 'of unknown status'}${isDone(o) || o.editable ? '' : ' and cannot be changed'}; the change was not sent. Review it again.`)
        const filled = (x?: { filled: number[] }) => (x?.filled ?? []).reduce((a, n) => a + n, 0)
        if (Math.abs(filled(now.reviewed.orders[0]) - filled(r.context.orders?.[0])) > QTY_EPS) throw new Error(`Order ${o.id} filled (partly) since the change was reviewed; nothing was sent. Review it again.`)
        const unclear = uncertain([o])
        if (unclear) throw new Error(`${unclear}; the change was not sent. Review it again.`)
      } else {
        const cannot = unreadable(now.orders, cancelReads(r.context.resendOf)) ?? (r.context.resendOf && uncertain(now.orders))
        if (cannot) throw new Error(`${cannot}. Nothing was sent; review it again.`)
        // Only an order that ended holds back a first cancel: tastytrade decides about any other.
        const targets = now.orders.filter((x) => r.context.components?.includes(x.id))
        if (targets.length === r.context.components?.length && targets.every(isDone))
          throw new Error(`${targets.map((x) => `Order ${x.id} is now ${orderStatusText(x)}`).join(', ')} and cannot be cancelled; nothing was sent.`)
      }
      const type = r.principal.kind === 'agent' && now.reviewed.targetTypes.find((t) => !r.context.targetTypes?.includes(t))
      if (type) throw new Error(`The orders this ${r.operation === 'cancel' ? 'cancel' : 'change'} may reach now include one of type ${type}, which its review did not; nothing was sent. Review it again.`)
      same = () => this.sameReview(r, now, port)
    }
    if (r.operation !== 'cancel') {
      const held = this.uncertainFor(port, r.account, r.context.legs ?? [])
      if (held) throw new Error(`${held}; the ${r.operation === 'place' ? 'order' : r.operation === 'bracket' ? 'bracket' : 'change'} was not sent. Review it again in a moment.`)
      this.sameEffects(r, port, facts)
    }
    if (r.context.alone) {
      const refused = this.notAlone(port, r.account, r.context.legs![0].symbol, r.id)
      if (refused) throw new Error(`${refused} Nothing was sent.`)
    }
    same?.()
    if (isEntryIntent(r) && r.context.legs?.[0]) {
      const leg = r.context.legs[0]
      const refused = this.notAnEntry(port, r.account, r.context.effects!, r.operation === 'replace' ? store.recordOf(r.targetOrderId!) : undefined)
      if (refused) throw new Error(`${refused}. Nothing was sent.`)
      const pending = this.intents.inFlight(r.env, r.account).filter((x) => x.id !== r.id && (x.context.legs ?? []).some((l) => l.symbol === leg.symbol))
      if (pending.length) throw new Error(`An order in ${leg.symbol} is still being sent or its outcome is pending (intent ${pending[0].id}); the bracket was not sent.`)
    }
  }

  /**
   * Ask for all orders of a group now: the stream may be behind, and an entry
   * that filled long ago is not in the account's list. Of those that the answer
   * leaves out, each that may still work or is an entry is asked for by itself:
   * tastytrade leaves out an entry that a price change replaced, and with it
   * what had filled by then. One it says it does not have (404; any other
   * failure throws) is `gone`. `read`: one that was just read.
   */
  private async groupOf(port: BrokerPort, account: string, group: string, ...read: string[]): Promise<Answer> {
    read = [...new Set([...read, ...(await port.getComplexOrder(account, group)).orders.map((o) => o.id)])]
    const gone: string[] = []
    for (;;) {
      const id = this.tiedTo(port, account, group).find((x) => !read.includes(x) && !gone.includes(x) && this.recordsOf(port, account, [x]).some((o) => !isDone(o) || mayOpen(o)))
      if (!id) return { read, gone }
      try {
        await port.getOrder(account, id)
        read.push(id)
      } catch (e) {
        if (!(e instanceof ApiError && e.status === 404)) throw e
        gone.push(id)
      }
    }
  }

  /**
   * Throws unless the review of a cancel or a change, made again from what is
   * known now, says the same, or that an order whose cancel is `listed` has less
   * left to fill (none, once it filled completely). Whatever else is new or gone
   * refuses: an order that ended some other way may live on as one the review
   * did not list, and an entry's first fill makes a position the review did not
   * speak of, which would then be without its exits.
   */
  private sameReview(r: IntentRow, { orders, others, reviewed }: ReturnType<OrderEngine['look']>, port: BrokerPort) {
    const was = { read: [], orders: [], members: [], entries: [], ...r.context } satisfies Partial<Reviewed>
    const before = (id: string) => was.orders.find((x) => x.id === id)
    const isNew = (o: Order) => `#${o.id} ${o.status ?? 'status unknown'} ${o.replacesOrderId ? `took the place of #${o.replacesOrderId}` : 'was not there'}`
    const around = [
      ...(reviewed.group !== was.group || reviewed.around !== was.around ? [`#${r.targetOrderId} is part of complex order ${reviewed.around} now`] : []),
      ...others.filter((o) => !was.members.includes(o.id)).map(isNew)
    ]
    const ended = (id: string) => this.recordsOf(port, r.account, [id]).some(isDone)
    const added = orders.filter((o) => !before(o.id) && !isDone(o))
    const moved = orders.filter((o) => {
      const x = before(o.id)
      // A report that does not fit makes the order uncertain, and that is part of what its line means.
      return x && !(canonical(meaningOf(o)) === canonical(x.meaning) && o.legs.every((l, i) => executedLeg(o.status, l) >= x.filled[i] - QTY_EPS) && (was.listed || !isDone(o)))
    })
    /** How the line of an entry differs now, besides that more filled of a listed one that had filled before. Where the total is not known the line says so, and `filled` is not set. */
    const entry = (id: string) => {
      const [x, y] = [reviewed.entries, was.entries].map((all) => all.find((e) => e.id === id))
      return (x && y && ((x.filled === y.filled && x.line === y.line) || (before(id) && x.filled !== undefined && y.filled))) ? [] : [x?.line ?? `#${id} is not an entry that filled`]
    }
    const changed = [
      ...[...new Set([...reviewed.entries, ...was.entries].map((x) => x.id))].flatMap(entry),
      ...added.map(was.listed ? describeOpenOrder : isNew),
      ...moved.map((o) => (!was.listed ? `#${o.id} ${o.status ?? 'status unknown'}` : isDone(o) ? `#${o.id} is ${orderStatusText(o)}` : describeOpenOrder(o))),
      // One that ended is not asked for again.
      ...was.read.filter((id) => !reviewed.read.includes(id) && !ended(id)).map((id) => `#${id} not found at tastytrade`)
    ]
    if (!changed.length && !around.length) return
    // Nothing but a cancel of ours that is still at work on them: say that.
    const [sent] = changed.length + around.length === moved.length && moved.every((o) => orderStatus(o) === 'Cancel Requested') && !was.resendOf ? this.intents.sentCancels(r, Date.now() - this.ttl) : []
    if (sent) throw new Error(alreadyCancelling(sent))
    const what = r.targetComplexId ? `The orders of complex order ${r.targetComplexId}` : changed.length ? `Order ${r.targetOrderId}` : `The group of order ${r.targetOrderId}`
    throw new Error(`${was.listed && changed.length ? `Changed since the review: ${[...changed, ...around].join('; ')}` : `${what} changed since the review (${[...changed, ...around].join(', ')})`}. Nothing was sent; review it again.`)
  }

  private refuseRow(row: IntentRow, p: EnginePrincipal, message: string): OrderIntent {
    this.saving(row.operation, () => this.intents.refuse(row.id, message))
    this.safeAudit({ ...this.auditActor(p.ref), action: `orders.${row.operation === 'cancel' ? 'cancel' : 'submit'}`, args: row.id, outcome: 'denied', detail: message })
    return this.publishById(row.id) ?? this.toView(row)
  }

  private opFor(r: IntentRow): TransmitOp {
    switch (r.operation) {
      case 'place':
        return { kind: 'place', account: r.account, body: r.request! }
      case 'bracket':
        return { kind: 'bracket', account: r.account, body: r.request! }
      case 'replace':
        return { kind: 'replace', account: r.account, orderId: r.targetOrderId!, body: r.request! }
      case 'cancel':
        return r.targetComplexId ? { kind: 'cancelComplex', account: r.account, complexOrderId: r.targetComplexId } : { kind: 'cancel', account: r.account, orderId: r.targetOrderId! }
    }
  }

  /** Who may send, and on which connection and account (part of `decide`). */
  private reauthorize(p: EnginePrincipal, r: IntentRow): BrokerPort {
    try {
      p.authorize(r)
    } catch (e) {
      throw e instanceof OrderError ? e : new OrderError('forbidden', (e as Error).message)
    }
    try {
      this.opts.guardTrading()
    } catch (e) {
      throw new OrderError('read_only', (e as Error).message)
    }
    const b = this.opts.broker()
    if (!b || !b.port.isReady) throw new OrderError('not_connected', 'The server is not connected to tastytrade; nothing was sent')
    if (b.gen !== r.brokerageGen) throw new OrderError('bad_request', 'The tastytrade connection changed since review; nothing was sent. Review it again.')
    if (b.port.env !== r.env) throw new OrderError('bad_request', 'The environment changed since review; nothing was sent')
    // What was reviewed goes out as it is, and a server from before `toApiSingle` left this out.
    if (r.operation === 'place' && closesStrictly(r.context.legs ?? []) && !r.request?.['advanced-instructions'])
      throw new OrderError('bad_request', 'The server was updated since review; nothing was sent. Review it again.')
    const acct = b.port.account(r.account)
    if (!acct) throw new OrderError('forbidden', `Account ${r.account} is no longer on this login; nothing was sent`)
    if (!acct.canTrade) throw new OrderError('forbidden', `This login cannot trade account ${r.account} (authority: ${acct.authorityLevel ?? 'unknown'}); nothing was sent`)
    const unsynced = b.port.accountUnavailable?.(r.account)
    if (unsynced) throw new OrderError('not_connected', `${unsynced}; nothing was sent. Try again once it is.`)
    return b.port
  }

  private brokerFor(r: IntentRow, res: Extract<TransmitResult, { kind: 'acknowledged' }>): IntentBroker {
    const now = Date.now()
    switch (r.operation) {
      case 'place': {
        const o = res.orders[0]
        return { orderId: res.orderId, status: o?.status, rejectReason: o?.rejectReason, orders: o ? [brokerOrder(o, 'order')] : [{ id: res.orderId!, status: 'Received', role: 'order' }], updatedAt: now }
      }
      case 'bracket': {
        const trig = res.orders.find((o) => o.id === res.orderId)
        return {
          orderId: res.orderId,
          complexOrderId: res.complexOrderId,
          status: trig?.status,
          orders: res.orders.map((o) => brokerOrder(o, o.id === res.orderId ? 'trigger' : 'exit')),
          updatedAt: now
        }
      }
      case 'replace': {
        const o = res.orders[0]
        return {
          orderId: res.orderId,
          originalOrderId: r.targetOrderId,
          status: o?.status,
          orders: [o ? brokerOrder(o, 'replacement') : { id: res.orderId!, status: 'Received', role: 'replacement' }, { id: r.targetOrderId!, status: 'Replace Requested', role: 'original' }],
          updatedAt: now
        }
      }
      case 'cancel': {
        const orders = [...(r.broker?.orders ?? [])]
        for (const o of res.orders) if (orders.some((x) => x.id === o.id)) putOrder(orders, brokerOrder(o, 'target'))
        const primary = r.targetOrderId ? orders.find((x) => x.id === r.targetOrderId) : undefined
        return { orderId: r.targetOrderId, complexOrderId: r.targetComplexId, status: primary?.status, orders, updatedAt: now }
      }
    }
  }

  /** The broker's answer merged into the intent as it is stored now (`cur`), with what the account store already saw. */
  private resolve(cur: IntentRow, answer: TransmitResult): { dispatch: IntentDispatch; broker?: IntentBroker; error?: string; alarm?: string } {
    const res = answer.kind === 'acknowledged' ? { ...answer, orders: answer.orders.map((o) => this.reconciler.record(cur.account, o)) } : answer
    let dispatch: IntentDispatch
    let broker: IntentBroker | undefined = cur.broker
    let error: string | undefined
    switch (res.kind) {
      case 'acknowledged':
        dispatch = 'acknowledged'
        broker = this.brokerFor(cur, res)
        // What is known of the orders that are not in the answer.
        for (const o of cur.broker?.orders ?? []) if (!res.orders.some((x) => x.id === o.id)) putOrder(broker.orders, o)
        break
      case 'rejected':
        dispatch = 'rejected'
        error = res.message
        if (broker) broker = { ...broker, inferred: undefined }
        break
      case 'unknown':
        dispatch = 'unknown'
        error = `Outcome unknown (${res.reason}). Checking with tastytrade; it will NOT be resent.`
        break
      case 'not_sent':
        // Definitely never left the server (e.g. no fresh token at send time).
        return { dispatch: 'refused', broker, error: res.reason }
    }
    // Consume broker evidence already observed (the account stream can beat
    // the HTTP answer, e.g. a Rejected before an older ack, or a fill before a
    // rejected cancel) before anything is persisted or published (H9).
    try {
      const seen = [...this.observed(cur, broker), ...(res.kind === 'acknowledged' && cur.operation === 'cancel' ? res.orders : [])]
      if (dispatch === 'rejected' && !seen.length && !broker?.orders.length) return { dispatch, broker, error }
      const folded = this.reconciler.fold({ ...cur, dispatch, broker, error }, seen)
      return { dispatch: folded.dispatch ?? dispatch, broker: folded.broker, error: folded.error, alarm: folded.alarm }
    } catch (e) {
      this.opts.log?.(`could not fold observed evidence into ${cur.id}: ${(e as Error).message}`)
      return { dispatch, broker, error }
    }
  }

  /** Persist the dispatch result, then publish. If persisting fails, the caller still gets the broker's answer. */
  private record(claimed: IntentRow, who: IntentPrincipal, res: TransmitResult): OrderIntent {
    let r = claimed
    try {
      r = this.intents.get(claimed.id) ?? claimed
    } catch {
      /* saving fails too, and is retried */
    }
    const { dispatch, broker, error, alarm: duplicate } = this.resolve(r, res)
    let alarm: string | undefined
    try {
      if (!this.intents.finish(r, dispatch, broker, error)) throw new Error('it changed meanwhile')
    } catch (e) {
      alarm = `tastytrade answered ${dispatch} for intent ${r.id} (account ${r.account}${broker?.orderId ? `, order ${broker.orderId}` : ''}) but the server could not save it: ${(e as Error).message}. Retrying; reconciliation will settle it.`
      try {
        this.opts.alarm({ level: 'critical', intentId: r.id, accountNumber: r.account, message: alarm })
      } catch {
        /* the answer still goes back to the caller */
      }
      this.retryPersist(r.id, res, alarm)
    }
    try {
      this.reconciler.raise(r, duplicate)
    } catch (e) {
      this.opts.log?.(`could not raise the alarm of ${r.id}: ${(e as Error).message}`)
    }
    const answered = { ...r, dispatch, broker, error }
    const view: OrderIntent = { ...this.counted(answered, toView(answered)), dispatchedAt: Date.now(), alarm: duplicate ?? alarm ?? r.alarm, updatedAt: Date.now() }
    const outcome = view.outcome
    // Everything below is bookkeeping after the broker answered: none of it
    // may turn the broker's answer into an error for the caller (M2).
    this.safeAudit({
      ...this.auditActor(who),
      action: `orders.${r.operation === 'cancel' ? 'cancel' : 'submit'}`,
      permission: r.operation === 'place' || r.operation === 'bracket' ? 'trade' : 'modify',
      args: `${r.operation} ${r.account} ${r.id}`,
      outcome: outcome === 'unknown' ? 'unknown' : dispatch === 'acknowledged' ? 'ok' : dispatch === 'rejected' ? 'rejected' : dispatch === 'refused' ? 'denied' : 'unknown',
      detail: [broker?.orderId && `order ${broker.orderId}`, broker?.complexOrderId && `complex ${broker.complexOrderId}`, r.externalId, error].filter(Boolean).join(' ')
    })
    try {
      const latest = alarm ? undefined : this.intents.get(r.id)
      this.reconciler.track(latest ?? { ...r, dispatch, broker, error })
    } catch (e) {
      this.opts.log?.(`could not schedule reconciliation of ${r.id}: ${(e as Error).message}`)
      try {
        this.reconciler.track({ ...r, dispatch, broker, error })
      } catch {
        /* the persist retry re-tracks it */
      }
    }
    try {
      this.opts.publish(view)
    } catch (e) {
      this.opts.log?.(`could not publish ${r.id}: ${(e as Error).message}`)
    }
    if (r.operation === 'cancel' && dispatch === 'rejected' && !broker?.cancelResult) this.reconciler.readTargets(r).catch((e) => this.opts.log?.(`could not update ${r.id}: ${(e as Error).message}`))
    return view
  }

  /** Order versions the account store already holds for this intent. */
  private observed(r: IntentRow, broker: IntentBroker | undefined): Order[] {
    const b = this.opts.broker()
    if (!b) return []
    const store = b.port.store(r.account)
    const out = new Map<string, Order>()
    if (r.externalId) for (const o of store.findOrderByExternalId(r.externalId)) out.set(o.id, o)
    for (const id of [r.targetOrderId, ...(r.context.components ?? []), ...(broker?.orders.map((o) => o.id) ?? [])]) {
      const o = id ? store.order(id) : undefined
      if (o) out.set(o.id, o)
    }
    // A cancel's group may have got another order, or one of its orders a replacement.
    if (r.operation === 'cancel') for (const o of related(r, store.workingOrders())) out.set(o.id, o)
    return [...out.values()]
  }

  /** Save the broker's answer later, merged into the intent as it is by then (never the values computed now). */
  private retryPersist(id: string, res: TransmitResult, alarm: string, attempt = 0) {
    const t = setTimeout(
      () => {
        this.persistRetries.delete(id)
        try {
          const cur = this.intents.get(id)
          if (!cur) return
          const { dispatch, broker, error, alarm: duplicate } = this.resolve(cur, res)
          if (!this.intents.finish(cur, dispatch, broker, error)) throw new Error('it changed meanwhile')
          if (duplicate) this.reconciler.raise(cur, duplicate)
          else this.intents.setAlarm(id, `${alarm} (saved on retry ${attempt + 1})`)
          const saved = this.intents.get(id)
          if (saved) this.reconciler.track(saved)
          this.publishById(id)
        } catch (e) {
          // Nothing else ends the claim while the server runs: never give up on it.
          this.retryPersist(id, res, alarm, attempt + 1)
          if (attempt === 30) this.opts.alarm({ level: 'critical', intentId: id, message: `Still cannot save the result of intent ${id}: ${(e as Error).message}` })
        }
      },
      Math.min(30_000, 500 * 2 ** Math.min(attempt, 6))
    )
    this.persistRetries.set(id, t)
  }

  // ------------------------------------------------------------ queries

  get(p: EnginePrincipal | null, id: string): OrderIntent {
    const r = this.intents.get(id)
    if (!r || r.env !== this.opts.env || (p && !p.owns(r))) throw new OrderError('not_found', 'No such order intent')
    return this.current(r)
  }

  /** An intent somebody looked up, as it is now. One of another environment has nothing to choose, and is no news here. */
  private current(r: IntentRow): OrderIntent {
    const here = r.env === this.opts.env
    // Past its expiry an unsent review can never go out (the claim refuses it).
    // Say so, so a client that lost the answer to a submit learns nothing was sent.
    if (r.dispatch === undefined && Date.now() >= r.expiresAt && this.intents.setReview(r.id, ['reviewed', 'approved'], 'expired') && here) return this.publishById(r.id)!
    // Read again: another process may have sent or expired it since.
    const now = this.intents.get(r.id) ?? r
    return here ? this.toView(now) : toView(now)
  }

  /** A principal's own intent on one account, by the request id it was sent with, in whichever environment. `not_found` = there is no such record. */
  byRequest(p: EnginePrincipal, account: string, clientRequestId: string): OrderIntent {
    const r = this.intents.byClientRequest(p.ref, clientRequestId)
    if (!r || r.account !== account) throw new OrderError('not_found', 'This device has no order intent with that request id on that account')
    return this.current(r)
  }

  list(opts: { account?: string; limit?: number; principal?: IntentPrincipal; since?: number; unresolved?: boolean; device?: string } = {}): OrderIntent[] {
    return this.intents.list(this.opts.env, opts).map((r) => this.toView(r))
  }

  async recheck(id: string): Promise<OrderIntent> {
    const r = this.intents.get(id)
    if (!r || r.env !== this.opts.env) throw new OrderError('not_found', 'No such order intent')
    await this.reconciler.checkNow(r)
    return this.view(id)!
  }

  /** `seen`: the `broker.updatedAt` the device was shown (0 without one); undefined from a client that does not say. `hideOnly`: it never lifts the block on another close, whatever the device may do. */
  acknowledge(id: string, by: string, seen?: number, outcome?: IntentOutcome, hideOnly = false): OrderIntent {
    const r = this.intents.get(id)
    if (!r || r.env !== this.opts.env) throw new OrderError('not_found', 'No such order intent')
    this.intents.acknowledge(id, by, seen, outcome, !hideOnly && this.opts.mayTrade(by))
    return this.publishById(id)!
  }

  // ------------------------------------------------------------ valuation (agent guard)

  /**
   * Net premium of an intent in dollars: |net price per unit| × units ×
   * multiplier, at the price the order can fill at. That is the price written
   * on it (its limit, a stop's trigger) or, when the market is already past
   * that price, the market's: each buy at a fresh ask, each sell at a fresh bid.
   * - A market order fills at the market.
   * - A sell limit below the bid brings the bid, and a buy stop whose trigger is
   *   below the ask costs the ask.
   * - A spread fills at the market when its limit is at or through it.
   * - A buy with a limit never costs more than that limit, and a sell stop only
   *   triggers once the market is at or below its trigger: neither needs a quote.
   * - A short bracket's stop-loss buys: it costs the ask when its trigger is
   *   below it, whatever the entry brought.
   * Without the fresh quote it needs this refuses, and names the symbols to
   * fetch (`quotes`). This is a premium cap, not a risk bound: it does not
   * bound short-option risk, or what a stop or market order fills at later.
   * `exits` is the same value for each exit order of a bracket.
   */
  premium(intentId: string): { premium: number; price: number; units: number; multiplier: number; exits?: number[] } | { error: string; quotes?: string[] } {
    const r = this.intents.get(intentId)
    if (!r) return { error: 'No such intent' }
    if (r.operation === 'cancel') return { premium: 0, price: 0, units: 0, multiplier: 0 }
    const legs = r.context.legs ?? []
    const u = spreadUnits(legs)
    if ('error' in u) return u
    const m = commonMultiplier(legs.map((l) => l.multiplier ?? (l.instrumentType === 'Equity' || l.instrumentType === 'Cryptocurrency' ? 1 : undefined)))
    if ('error' in m) return m
    const body = r.operation === 'bracket' ? (r.request?.['trigger-order'] as Record<string, unknown>) : r.request
    const type = String(body?.['order-type'] ?? r.context.orderType)
    if (type === 'Market' && legs.length !== 1) return { error: 'Market orders must be single-leg' }
    const [limit, trigger] = [Number(body?.price), Number(body?.['stop-trigger'])]
    let price = type === 'Limit' ? limit : type === 'Stop Limit' ? Math.max(limit, trigger) : type === 'Stop' ? trigger : type === 'Market' ? 0 : undefined
    const actions = legs.map((l) => ({ action: l.action as OrderRequest['legs'][number]['action'], quantity: l.quantity }))
    const buy = isBuy(actions[0].action)
    if (type === 'Market' || legs.length > 1 || (type === 'Limit' && !buy) || (type === 'Stop' && buy)) {
      const quoted: number[] = []
      for (const [i, leg] of legs.entries()) {
        const q = this.marketSide(leg, isBuy(actions[i].action) ? 'ask' : 'bid', type === 'Market' ? undefined : 'this order')
        if ('error' in q) return { ...q, quotes: legs.map((l) => l.streamerSymbol) }
        quoted.push(q.price)
      }
      const market = signedNet(actions, quoted)
      // A limit short of the market waits for it, and fills at the limit.
      const waits = type === 'Limit' && market !== undefined && market.net > (body?.['price-effect'] === 'Credit' ? -limit : limit) + 1e-9
      if (!waits) price = market && price !== undefined ? Math.max(price, market.magnitude) : undefined
    }
    if (price === undefined || !Number.isFinite(price)) return { error: 'Cannot determine a price for this order, so its value cannot be checked' }
    const value = { premium: premiumDollars(price, u.units, m.multiplier), price, units: u.units, multiplier: m.multiplier }
    if (r.operation !== 'bracket') return value
    // Exits close the entry's symbol, so its multiplier holds for them too.
    const exits: number[] = []
    for (const x of (r.request?.orders ?? []) as Record<string, unknown>[]) {
      const xl = (x.legs ?? []) as { quantity: unknown; action?: unknown }[]
      const units = spreadUnits(xl.map((l) => ({ quantity: Number(l.quantity) })))
      let at = x['order-type'] === 'Limit' ? Number(x.price) : x['order-type'] === 'Stop' ? Number(x['stop-trigger']) : NaN
      // A short entry's stop-loss buys: with its trigger below the ask it costs the ask as soon as the entry fills.
      if (x['order-type'] === 'Stop' && String(xl[0]?.action).startsWith('Buy')) {
        const q = this.marketSide(legs[0], 'ask', "this bracket's stop-loss")
        if ('error' in q) return { ...q, quotes: [legs[0].streamerSymbol] }
        at = Math.max(at, q.price)
      }
      exits.push('error' in units ? NaN : premiumDollars(at, units.units, m.multiplier))
    }
    if (!exits.length || !exits.every(Number.isFinite)) return { error: 'Cannot determine a price for every exit of this bracket, so its value cannot be checked' }
    return { ...value, exits }
  }

  /**
   * The side of the market an order would trade at, for `premium`. A market
   * order has no other price, so it takes the guarded quote only. Any other has
   * a price written on it and only needs to know whether the market is past it:
   * when the feed gives its quotes no exchange time, the side as it arrived on
   * this connection within the max age counts for those. `priced` names such
   * an order in the refusal; without it this is a market order.
   */
  private marketSide(leg: { symbol: string; streamerSymbol: string }, side: 'bid' | 'ask', priced?: string): { price: number } | { error: string } {
    const q = this.opts.quotes.executable(leg.streamerSymbol, side, this.quoteMaxAge)
    const price = q.price ?? (priced ? q.arrived?.price : undefined)
    if (price !== undefined) return { price }
    const why = `${q.reason}${q.ageMs !== undefined ? `, ${Math.round(q.ageMs / 1000)} s old` : ''}`
    return { error: `No fresh ${side} for ${leg.symbol} (${why}); ${priced ? `${priced} can fill at the market, so without that price it cannot be valued. Try again while the market quotes it` : 'a market order cannot be valued'}` }
  }

  /** Why trading is blocked right now (read-only), for an early answer; dispatch re-checks anyway. */
  tradingBlocked(): string | undefined {
    try {
      this.opts.guardTrading()
      return undefined
    } catch (e) {
      return (e as Error).message
    }
  }

  /** For tools: the server-side row (agents never see context). */
  row(id: string): IntentRow | undefined {
    return this.intents.get(id)
  }

  /** Every order in anything the broker sent, once the account's store has it. */
  onOrders(acct: string, orders: Order[]) {
    this.reconciler.onOrders(acct, orders)
  }

  /** What each leg of an order was ever seen to fill. */
  knownFills(acct: string, orderId: string): { leg: string; filled: number }[] {
    return this.orderBook(acct).of(orderId)
  }

  /** What is known of an account's orders for good: its store reads every order with it, and keeps a copy of its records there. */
  orderBook(acct: string): OrderBook {
    const tried = <T>(what: string, none: T, fn: () => T): T => {
      try {
        return fn()
      } catch (e) {
        this.opts.log?.(`could not ${what} of account ${acct}: ${(e as Error).message}`)
        return none
      }
    }
    return {
      of: (id) => tried(`read the fills of order ${id}`, [], () => [...this.reconciler.legFills(acct, id).legs].map(([leg, filled]) => ({ leg, filled }))),
      legs: (o) => tried(`read the legs of order ${o.id}`, [], () => this.reconciler.legs(acct, o)),
      raise: (o) => tried(`keep what filled of order ${o.id}`, false, () => this.reconciler.learn(acct, o)),
      save: (s) => tried(`save order ${s.order.id}`, undefined, () => this.intents.saveOrder(this.env, acct, s)),
      load: (id) => tried(`read what is saved of order ${id}`, undefined, () => this.intents.savedOrder(this.env, acct, id)),
      open: () => tried('read what is saved of the orders', [], () => this.intents.openOrders(this.env, acct))
    }
  }

  /** One order version, e.g. the one a conflict was settled as. */
  onOrder(acct: string, o: Order) {
    this.onOrders(acct, [o])
  }

  onResynced(acct: string) {
    this.reconciler.onResynced(acct)
  }

  static easternDate = easternDate
}

export type { IntentOperation }
