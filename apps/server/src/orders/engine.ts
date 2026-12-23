import { ApiError, asSent, bracketAsSent, closingAction, compareVersions, describeOpenOrder, easternDate, exactPrice, executedLeg, executedOf, isBuy, isDone, isEntry, isTerminal, orderStatus, orderStatusText, orderTerms, QTY_EPS, toApiBracket, toApiOrder, validateBracket, validateOrder, withFills } from '@tasty-desk/core'
import { commonMultiplier, premiumDollars, signedNet, spreadUnits } from '@tasty-desk/core/pricing'
import type { ExecutableQuote, ScanResult, TransmitOp, TransmitResult } from '@tasty-desk/core'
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
import { bracketRole, bracketsOver, closingLegs, effectOf, effectWords, groupIdOf, isOpeningEffect, isPlain, opensInstead, otherCloses, reservedBy, taken, type OtherClose } from './effects'
import { IntentStore, isWorking, outcomeOf, toView, type IntentApproval, type IntentContext, type IntentRow } from './intents'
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
  account(acct: string): Account | undefined
  resolve(input: string): Promise<Instrument>
  store(acct: string): {
    positionList(): Position[]
    workingOrders(): Order[]
    quantityOf(symbol: string): number
    observeOrder(o: Order, asOf?: number): void
    /** taken before a request and passed to observeOrder with its answer: which conflicts, removals and resyncs the answer is newer than */
    readonly readMark?: number
    /** bumps every time a REST snapshot of the account is installed */
    readonly generation?: number
    findOrderByExternalId(ext: string): Order[]
    order(id: string): Order | undefined
    /** every order listed, also those that are done */
    snapshot(): { orders: Order[] }
    /** the record of what an order executed (knownFills) grew: show it again */
    fillsGrew(orderId: string): void
  }
  dryRun(acct: string, kind: 'place' | 'bracket' | 'replace', body: Record<string, unknown>, orderId?: string, legs?: OrderRequest['legs']): Promise<DryRunResult>
  /** make sure the next mutation can go out at once (fresh OAuth token); runs BEFORE the claim */
  prepareMutation?(): Promise<void>
  /** why this account's state is not synchronized with tastytrade (failed load, stream down), if it is not */
  accountUnavailable?(acct: string): string | undefined
  transmit(op: TransmitOp): Promise<TransmitResult>
  getOrder(acct: string, id: string): Promise<Order>
  /** GET positions: read now, not the store's */
  positions(acct: string): Promise<Position[]>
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

/** The orders of brackets as tastytrade just answered, by complex order id; one that could not be read is not there. */
type Brackets = Map<string, Group>

/** The orders of a group. `gone`: the replaced entries tastytrade says it no longer has; of those `orders` has what the server had stored, if that was their end. */
interface Group {
  orders: Order[]
  gone: string[]
}

interface Facts {
  /** replace, cancel of a group, another cancel: the targets exactly as tastytrade just answered, before any merge */
  answered?: Order[]
  /** cancel of one exit of a bracket: its whole group as tastytrade just answered, for the entry in it */
  group?: Order[]
  /** cancel of a group or of an exit: `Group.gone` */
  gone?: string[]
  /** a bracket's entry, a plain futures order, and one that takes from a position: every position tastytrade just answered */
  held?: Position[]
  /** an order that takes from a position: the futures brackets over it (`readBrackets`) */
  brackets?: Brackets
  /** the account's REST snapshot when they were asked for: a later one makes them outdated */
  generation?: number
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

/** The newer of an answer and the account store's version of the order. */
function newest(port: BrokerPort, o: Order): Order {
  const cached = port.store(o.accountNumber).order(o.id)
  return cached && compareVersions(o, cached) === 'take' ? cached : o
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
  const status = (REPLACEABLE.has(now) || now === 'Filled' ? 'Live' : now) as Order['status']
  const whole = { ...o, status, legs: o.legs.map((l) => ({ ...l, fills: [], filled: undefined, remainingQuantity: undefined })) }
  return { line: describeOpenOrder(whole), types: legTypes([o]), ...materialOf(o) }
}

/**
 * What a cancel's review says of these orders: a line for each open one, and
 * one for each filled entry whose exits are among them, as the position it
 * made is then without them (whether they work yet is in their own lines).
 * An exit cancelled alone comes with its group's `entry`. `listed` is the same
 * for a send to compare. Of a replaced entry that tastytrade no longer has
 * (`gone`) a line says that its fills are from our record, or not known.
 */
function cancelReview(orders: Order[], entry?: Order[], gone: string[] = []): { open: Order[]; lines: string[]; listed: NonNullable<IntentContext['listed']> } {
  const open = orders.filter((o) => !isDone(o))
  const exits = !open.every(isEntry)
  const known = entry ?? orders.filter(isEntry)
  const without = `after this cancel that position is without ${entry ? 'this exit' : 'these exits'}`
  const entries = known.map((o) => {
    const { filledQuantity = 0, quantity } = brokerOrder(o, 'target')
    const stored = gone.includes(o.id)
    const line = `The entry #${o.id} filled ${filledQuantity} of ${quantity}${stored ? " by this server's stored record (tastytrade no longer has that order)" : ''}${filledQuantity ? `: ${without}` : ''}`
    return { id: o.id, line: exits && (stored || executedOf(o) > QTY_EPS) ? line : undefined }
  })
  for (const id of gone)
    if (!known.some((o) => o.id === id)) entries.push({ id, line: exits ? `What the entry #${id} filled before the price change couldn't be read (tastytrade no longer has that order). If it filled, ${without}` : undefined })
  return {
    open,
    lines: [...open.map(describeOpenOrder), ...entries.flatMap((x) => x.line ?? [])],
    listed: { orders: open.map((o) => ({ id: o.id, meaning: meaningOf(o), filled: o.legs.map((l) => executedLeg(o.status, l)) })), entries }
  }
}

/** The open orders of these are exactly the ones a cancel's review listed. */
function sameOpen(components: string[] | undefined, orders: Order[]): boolean {
  const open = orders.filter((o) => !isDone(o))
  return open.length === components?.length && open.every((o) => components.includes(o.id))
}

/** The signed position in a symbol, 0 when none is listed. */
const heldIn = (positions: Position[], symbol: string): number => positions.find((x) => x.symbol === symbol)?.quantity ?? 0

/** Every leg's instrument type; 'unknown' for a leg without one and for an order without legs. */
function legTypes(orders: Order[]): string[] {
  return orders.flatMap((o) => (o.legs.length ? o.legs.map((l) => l.instrumentType || 'unknown') : ['unknown']))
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
    const stranded = this.intents.dispatchingToUnknown(this.opts.env)
    for (const id of stranded)
      this.opts.alarm({ level: 'warning', intentId: id, message: `Intent ${id} was being sent when the server stopped. Its outcome is unknown; checking with tastytrade (it will not be resent).` })
    for (const row of this.intents.open(this.opts.env)) this.reconciler.track(row)
    this.reconciler.start()
  }

  stop() {
    this.reconciler.stop()
    for (const t of this.persistRetries.values()) clearTimeout(t)
    this.persistRetries.clear()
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
      this.opts.audit(row)
    } catch (e) {
      this.opts.alarm({ level: 'warning', message: `Could not write the audit log: ${(e as Error).message}` })
    }
  }

  private auditActor(p: IntentPrincipal): Pick<AuditRow, 'actor' | 'deviceId'> {
    return p.kind === 'device' ? { actor: 'device', deviceId: p.id } : { actor: 'agent' }
  }

  /** An order as it is known now: the newer of this answer and what the account stream said, with the most ever seen filled. */
  private effective(port: BrokerPort, o: Order): Order {
    const { legs } = this.reconciler.legFills(o.accountNumber, o.id)
    return withFills(newest(port, o), [...legs].map(([leg, filled]) => ({ leg, filled })))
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
      payload: operation === 'place' ? (params.closes ? { order: params.order, closes: true } : params.order) : operation === 'bracket' ? params.bracket : params.changes
    })
    if (params.clientRequestId) {
      const existing = this.existingRequest(p, params.clientRequestId, fingerprint)
      if (existing) return this.toView(existing)
    }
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
    if (operation === 'place') {
      if (!params.order) throw new OrderError('bad_request', 'order is required')
      const errs = validateOrder(params.order)
      if (errs.length) throw new OrderError('bad_request', errs.join('; '))
      const f = await this.freezeOrder(port, params.order)
      request = toApiOrder(f.order, ext)
      const { effects, lines } = await this.reviewEffects(port, acct.accountNumber, f.legs, { closes: params.closes, others: true }, warnings)
      summary = [...describeOrder(f.order), ...lines]
      context = { legs: f.legs, orderType: f.order.orderType, effects }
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
      let original: Order
      const { readMark } = port.store(acct.accountNumber)
      try {
        original = await port.getOrder(acct.accountNumber, targetOrderId)
      } catch (e) {
        throw new OrderError('bad_request', `Could not load order ${targetOrderId}: ${(e as Error).message}`)
      }
      port.store(acct.accountNumber).observeOrder(original, readMark)
      original = this.effective(port, original)
      if (isTerminal(original.status) || !original.editable || original.status === 'Cancel Requested' || original.status === 'Replace Requested')
        throw new OrderError('bad_request', `Order ${original.id} is ${original.status} and cannot be changed`)
      const filled = original.legs.map((l) => executedLeg(original.status, l))
      if (filled.some((x) => x > 0) || original.legs.some((l) => l.remainingQuantity !== undefined && l.remainingQuantity !== l.quantity))
        throw new OrderError('bad_request', `Order ${original.id} is partially filled; cancel it and enter a new order instead of changing it`)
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
      const refused = entry && effects && this.notAnEntry(port, acct.accountNumber, effects, original)
      if (refused) throw new OrderError('bad_request', `${refused}. Order #${original.id} is the entry of a bracket; it can be cancelled instead.`)
      summary = [`Change order #${original.id} (${original.status}, ${orderTerms(original)}) to:`, ...describeOrder(f.order), ...lines]
      context = {
        effects,
        entry: entry || undefined,
        legs: f.legs,
        orderType: f.order.orderType,
        original: {
          status: original.status,
          updatedAt: original.updatedAt,
          filled,
          remaining: original.legs.map((l) => l.remainingQuantity),
          legs: original.legs.map((l) => ({ symbol: l.symbol, quantity: l.quantity, action: l.action })),
          material: materialOf(original)
        }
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
      dryRun = { ok: false, errors: [{ code: (e as { code?: string }).code ?? 'dry_run_failed', message: (e as Error).message }], warnings: [] }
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
    try {
      this.intents.insert(row)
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
    const id = crypto.randomUUID()
    const now = Date.now()
    let summary: string[]
    let review: ReturnType<typeof cancelReview>
    let done: string[] = []
    let cancelGroup = target.targetComplexId
    let targetTypes: string[]
    let broker: IntentBroker
    let read: Order[]
    const { readMark } = port.store(acct.accountNumber)
    if (params.orderId) {
      let o: Order | undefined
      let group: Group = { orders: [], gone: [] }
      try {
        o = await port.getOrder(acct.accountNumber, String(params.orderId))
        read = [o]
        // What tastytrade then does to the rest of its group is not known: an agent must be allowed every type in it.
        if (p.ref.kind === 'agent' || !isEntry(o)) group = await this.groupOf(port, acct.accountNumber, o.complexOrderId, readMark)
        port.store(acct.accountNumber).observeOrder(o, readMark)
        o = this.effective(port, o) // the stream may be ahead of the answer
      } catch (e) {
        throw new OrderError('bad_request', `Could not load order ${params.orderId}: ${(e as Error).message}`)
      }
      cancelGroup = o.complexOrderId
      if (isDone(o)) throw new OrderError('bad_request', `Order ${o.id} is already ${orderStatus(o)}`)
      review = cancelReview([o], this.entriesOf(port, group.orders), group.gone)
      targetTypes = legTypes([o, ...group.orders.filter((x) => !isDone(x))])
      summary = [`Cancel order #${o.id}`, ...review.lines]
      broker = { orderId: o.id, status: o.status, orders: [brokerOrder(o, 'target')] }
    } else {
      let gone: string[]
      try {
        ;({ orders: read, gone } = await this.groupOf(port, acct.accountNumber, String(params.complexOrderId), readMark))
      } catch (e) {
        throw new OrderError('bad_request', `Could not load complex order ${params.complexOrderId}: ${(e as Error).message}`)
      }
      const orders = read.map((o) => this.effective(port, o))
      review = cancelReview(orders, undefined, gone)
      const { open } = review
      if (!open.length) throw new OrderError('bad_request', `Every order in complex order ${params.complexOrderId} is already done`)
      done = orders.flatMap((o) => (isDone(o) ? [o.id] : [])).concat(gone)
      targetTypes = legTypes(open)
      summary = [`Cancel complex order ${params.complexOrderId}: ${open.length} open order${open.length > 1 ? 's' : ''}`, ...review.lines]
      broker = { complexOrderId: String(params.complexOrderId), orders: open.map((o) => brokerOrder(o, 'target')) }
    }
    const components = review.open.map((o) => o.id)
    summary.push(`Account ${acct.accountNumber}`)
    if (first) {
      // As it is by now: the read above may have shown something newer.
      const refused = this.notOffered(port, first.id, target.targetOrderId, components, read)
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
      context: { components, listed: shown ? review.listed : undefined, targetTypes, done, group: cancelGroup, resendOf: first?.id },
      broker,
      brokerageGen: gen,
      review: 'reviewed',
      createdAt: now,
      expiresAt: now + this.ttl,
      updatedAt: now,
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
    return toView(r, this.intents.cancelsAgain(r, Date.now() - this.ttl))
  }

  /**
   * Why another cancel of exactly these open orders may not follow `firstId`
   * now, or nothing if it may: it must be one of the choices
   * (`cancelsAgain`), and the broker's answer just fetched for it (`read`) must
   * show each of these orders working, by itself and with all that is known.
   * What is stored may lack that answer: a save can fail, a merge can keep another version.
   */
  private notOffered(port: BrokerPort, firstId: string, orderId: string | undefined, orders: string[], read: Order[]): string | undefined {
    const first = this.intents.get(firstId)
    if (!first) return `The earlier cancel (intent ${firstId}) is gone. Nothing was sent.`
    const choices = this.intents.cancelsAgain(first, Date.now() - this.ttl)
    // The one order an earlier cancel was for is its whole target.
    const named = orderId === first.targetOrderId ? undefined : orderId
    if (choices.some((c) => c.orderId === named && c.orders.length === orders.length && c.orders.every((id) => orders.includes(id)))) {
      const stopped = orders.flatMap((id) => {
        const o = read.find((x) => x.id === id)
        if (!o) return [`#${id} is missing`]
        const bad = [o, port.store(first.account).order(id) ?? o].map((v) => this.reconciler.known(first.account, brokerOrder(v, 'target'))).find((v) => !isWorking(v))
        return bad ? [`#${id} is ${orderStatus(bad)}${bad.cancellable === false ? ' and cannot be cancelled' : ''}`] : []
      })
      return stopped.length ? `Another cancel can be sent only for orders tastytrade shows working right now: ${stopped.join(', ')}. Nothing was sent. Recheck the earlier cancel (intent ${first.id}).` : undefined
    }
    const what = (id?: string) => (id ?? first.targetOrderId ? `order #${id ?? first.targetOrderId}` : `complex order ${first.targetComplexId}`)
    const now = first.broker?.orders.map((o) => `#${o.id} ${o.status}`).join(', ')
    return `Another cancel of ${what(named)} can be sent only while the outcome of the earlier one is unknown and the last complete recheck shows every open order of it working, with nothing newer that says otherwise (intent ${first.id}; now ${now}). Nothing was sent. ${choices.length ? `What can be cancelled again: ${choices.map((c) => what(c.orderId)).join(' or ')}.` : 'Recheck it.'}`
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
          return this.intents.setReview(row.id, ['reviewed'], 'approved', { approval }) || this.intents.get(row.id)?.review === 'approved'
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
    let passed: string[] = []
    try {
      claimed = this.intents.claim(fresh.id, () => {
        // Getting the write lock can take seconds: whatever changed meanwhile counts.
        try {
          const go = this.decide(p, row.id, facts, hooks)
          if (!go) return false
          ;({ row: fresh, port } = go)
        } catch (e) {
          refusal = e as Error
          return false
        }
        if (fresh.operation !== 'cancel') return true
        // One DELETE per target (M1): whoever claims first sends it.
        const ids = fresh.context.components ?? []
        const sent = this.intents.sentCancels(fresh, Date.now() - this.ttl)
        held = fresh.context.resendOf ? this.notOffered(port, fresh.context.resendOf, fresh.targetOrderId, ids, facts.answered ?? []) : sent[0] && alreadyCancelling(sent[0])
        if (held) return false
        // What the recheck showed of these orders is used up, for every cancel about them: yet another needs its own.
        passed = this.reconciler.cancelling(fresh.account, ids)
        return true
      })
    } catch (e) {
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
    for (const id of passed) this.publishSafely(id)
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
    const { generation, readMark } = store
    const held = isEntryIntent(r) || r.context.effects?.some((e) => isPlain(e) || !isOpeningEffect(e.effect)) ? await this.readPositions(port, r.account) : undefined
    const brackets = await this.readBrackets(port, r.account, r.context.effects?.filter((e) => !isOpeningEffect(e.effect)) ?? [])
    if (r.operation === 'replace' && r.context.original) {
      const o = await port.getOrder(r.account, r.targetOrderId!)
      store.observeOrder(o, readMark)
      return { answered: [o], held, brackets, generation }
    }
    if (r.context.resendOf || r.targetComplexId || r.context.listed) {
      let targets: Order[]
      let group: Group | undefined
      try {
        if (r.targetComplexId) group = await this.groupOf(port, r.account, r.targetComplexId, readMark)
        targets = group?.orders ?? [await port.getOrder(r.account, r.targetOrderId!)]
        if (r.context.listed && !r.targetComplexId && !isEntry(targets[0])) group = await this.groupOf(port, r.account, targets[0].complexOrderId, readMark)
      } catch (e) {
        throw new Error(`Could not check ${r.targetComplexId ? `complex order ${r.targetComplexId}` : `order ${r.targetOrderId}`} right before cancelling it: ${(e as Error).message}. Nothing was sent; review it again.`)
      }
      if (!r.targetComplexId) store.observeOrder(targets[0], readMark)
      return { answered: targets, group: group?.orders, gone: group?.gone, generation }
    }
    if (r.operation === 'bracket') return { held }
    return held ? { held, brackets, generation } : {}
  }

  private async readPositions(port: BrokerPort, account: string): Promise<Position[]> {
    try {
      return await port.positions(account)
    } catch (e) {
      throw new Error(`Could not read the positions of account ${account}: ${(e as Error).message}. Nothing was sent; review it again.`)
    }
  }

  /**
   * The futures brackets over the positions these legs take from, asked for
   * after those positions: a position can show a fill of the entry before the
   * order does here, but not before tastytrade's own answer about it.
   */
  private async readBrackets(port: BrokerPort, account: string, legs: Pick<LegEffect, 'symbol' | 'action' | 'quantity'>[]): Promise<Brackets> {
    const store = port.store(account)
    const { readMark } = store
    const read: Brackets = new Map()
    for (const id of new Set(legs.flatMap((l) => bracketsOver(l, store)))) {
      try {
        read.set(id, await this.groupOf(port, account, id, readMark))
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
      const held = await this.readPositions(port, account)
      const brackets = await this.readBrackets(port, account, entry ? [] : legs.filter((l) => !isOpeningEffect(effectOf(l, heldIn(held, l.symbol)))))
      const effects = legs.map((l, i) => {
        const position = heldIn(held, l.symbol)
        const here = store.quantityOf(l.symbol)
        const effect = effectOf(l, position)
        if (entry || closing.includes(l) || !isOpeningEffect(effect) || !isOpeningEffect(effectOf(l, here))) {
          sync()
          if (this.executedSince(account, l.symbol, before[i])) throw new Error(`An order in ${l.symbol} filled while its position was being read. Review it again.`)
          if (here !== position) throw new Error(`The ${l.symbol} position here (${here}) is still catching up with tastytrade's (${position}). Review it again in a moment.`)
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
    if (role) return { entry: role === 'entry', closes: role === 'exit' ? o.legs.filter(isPlain).map((l) => l.symbol) : [] }
    // changed somewhere else: still what the order before it was for
    // (once the account forgot that one, the intents still know it by its id)
    if (!own && o.replacesOrderId) return this.purposeOf(port, port.store(o.accountNumber).order(o.replacesOrderId) ?? { ...o, id: o.replacesOrderId, replacesOrderId: undefined })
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
      changed && [changed.id, ...this.intents.touching(this.opts.env, account, [changed]).flatMap((r) => (r.operation === 'cancel' ? [] : (r.broker?.orders ?? []).map((o) => o.id))), ...store.workingOrders().flatMap((o) => (changed.complexOrderId && o.complexOrderId === changed.complexOrderId ? [o.id] : []))]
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
    const sends = [...this.intents.inFlight(this.opts.env, account).filter((r) => r.dispatch !== 'unknown' || !r.ackAt), ...this.intents.accepted(this.opts.env, account)]
    const target = changed ? store.order(changed) : undefined
    const own = target && groupIdOf(target, store)
    const reserved = (id: string) => {
      if (id === own) return 0
      const read = brackets.get(id)
      if (!read) return undefined
      // the stream may have told of a new order since the read
      const joined = store.workingOrders().filter((o) => groupIdOf(o, store) === id && !read.gone.includes(o.id) && !read.orders.some((x) => x.id === o.id))
      return reservedBy(leg, [...read.orders, ...joined].map((o) => this.effective(port, o)))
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
  private sameEffects(r: IntentRow, port: BrokerPort, { held = [], brackets = new Map() }: Facts) {
    if (!r.context.effects) throw new Error(`What this does to the position was not known when it was reviewed. Nothing was sent; review it again.`)
    for (const e of r.context.effects) {
      const opening = isOpeningEffect(e.effect)
      const positions = [port.store(r.account).quantityOf(e.symbol), heldIn(held, e.symbol)]
      if (opening && !isEntryIntent(r)) {
        if (!isPlain(e)) continue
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
    const listed = store.workingOrders().filter((o) => o.legs.some((l) => l.symbol === symbol))
    const own = this.intents
      .accepted(this.opts.env, account)
      .filter((x) => x.context.legs?.some((l) => l.symbol === symbol))
      .flatMap((x) => x.broker?.orders ?? [])
      .filter((o) => !isTerminal(o.status) && !isTerminal(store.order(o.id)?.status ?? ''))
    return [...new Set([...listed, ...own].map((o) => o.id))]
  }

  /** Facts about the order itself that must still hold, checked synchronously at the boundary (H7). */
  private finalChecks(r: IntentRow, port: BrokerPort, facts: Facts) {
    // updated-at decides which version is shown, never what is safe to send:
    // tastytrade's last answer and the version we know must each allow it.
    const answered = facts.answered ?? []
    const known = (id: string) => port.store(r.account).order(id)
    if (r.operation === 'replace' && r.context.original) {
      const listed = known(r.targetOrderId!)
      if (!listed) throw new Error(`Order ${r.targetOrderId} is not among tastytrade's current orders; nothing was sent`)
      const o = this.effective(port, listed)
      const before = r.context.original
      const fixed = [...answered, o].find((x) => isTerminal(x.status) || !x.editable || !REPLACEABLE.has(x.status))
      if (fixed) throw new Error(`Order ${o.id} is now ${fixed.status}${isTerminal(fixed.status) || fixed.editable ? '' : ' and cannot be changed'}; the change was not sent. Review it again.`)
      const filled = o.legs.map((l) => executedLeg(o.status, l))
      const remaining = o.legs.map((l) => l.remainingQuantity)
      if (canonical(filled) !== canonical(before.filled) || canonical(remaining) !== canonical(before.remaining))
        throw new Error(`Order ${o.id} filled (partly) since the change was reviewed; nothing was sent. Review it again.`)
      if (before.material && canonical(materialOf(o)) !== canonical(before.material))
        throw new Error(`Order ${o.id} changed since the change was reviewed (price, type, time in force or legs); nothing was sent. Review it again.`)
    }
    if (r.operation !== 'cancel') this.sameEffects(r, port, facts)
    if (r.operation === 'cancel') {
      const targets = (r.context.components ?? []).map(known)
      // Only a finished order holds back a first cancel: tastytrade decides about any other.
      if (targets.length && targets.every((o) => o && isDone(o)))
        throw new Error(`${targets.map((o) => `Order ${o!.id} is now ${orderStatusText(o!)}`).join(', ')} and cannot be cancelled; nothing was sent.`)
    }
    if (r.operation === 'cancel' && facts.answered) {
      const orders = facts.answered.map((o) => this.effective(port, o))
      if (r.context.listed) this.stillAsReviewed(r, r.context.listed, orders, facts.answered, facts, port)
      else if (!sameOpen(r.context.components, orders))
        throw new Error(`${r.targetComplexId ? `The orders of complex order ${r.targetComplexId}` : `Order ${r.targetOrderId}`} changed since the review (${orders.map((o) => `#${o.id} ${orderStatus(o)}`).join(', ')}). Nothing was sent; review it again.`)
    }
    if (isEntryIntent(r) && r.context.legs?.[0]) {
      const leg = r.context.legs[0]
      const refused = this.notAnEntry(port, r.account, r.context.effects!, r.operation === 'replace' ? known(r.targetOrderId!) : undefined)
      if (refused) throw new Error(`${refused}. Nothing was sent.`)
      const pending = this.intents.inFlight(r.env, r.account).filter((x) => x.id !== r.id && (x.context.legs ?? []).some((l) => l.symbol === leg.symbol))
      if (pending.length) throw new Error(`An order in ${leg.symbol} is still being sent or its outcome is pending (intent ${pending[0].id}); the bracket was not sent.`)
    }
  }

  /**
   * All orders of a group, asked for now: the stream may be behind, and an
   * entry that filled long ago is not in the account's list. tastytrade leaves
   * out an entry that a price change replaced, and with it what had filled by
   * then, so those are asked for too. One it says it does not have (404; any
   * other failure throws) is `gone`. What we stored of that one counts only if
   * it had ended there: it may have filled more after an older version.
   */
  private async groupOf(port: BrokerPort, account: string, complexOrderId: string | undefined, readMark: number | undefined): Promise<Group> {
    if (!complexOrderId) return { orders: [], gone: [] }
    const store = port.store(account)
    const gone: string[] = []
    const orders = [...(await port.getComplexOrder(account, complexOrderId)).orders]
    // also walks what is added on the way: a change of a change
    for (const x of orders) {
      const before = isEntry(x) ? x.replacesOrderId : undefined
      if (!before || orders.some((y) => y.id === before)) continue
      try {
        orders.push(await port.getOrder(account, before))
      } catch (e) {
        if (!(e instanceof ApiError && e.status === 404)) throw e
        gone.push(before)
        const stored = store.order(before)
        if (stored && isDone(this.effective(port, stored))) orders.push(stored)
      }
    }
    for (const x of orders) if (!gone.includes(x.id)) store.observeOrder(x, readMark)
    return { orders, gone }
  }

  /** The entry among a group's orders, done or not, as it is known now: for an exit that is cancelled alone. */
  private entriesOf(port: BrokerPort, group: Order[] = []): Order[] {
    return group.filter(isEntry).map((o) => this.effective(port, o))
  }

  /**
   * A reviewed cancel goes out only if its review, made again from what is
   * known now, says the same, or that a listed order has less left to fill
   * (none, once it filled completely). Any other line that is new or gone
   * refuses: an order that ended some other way may live on as one the review
   * did not list, and an entry's first fill makes a position the review did not
   * speak of, which would then be without its exits.
   */
  private stillAsReviewed(r: IntentRow, was: NonNullable<IntentContext['listed']>, orders: Order[], answered: Order[], { group, gone = [] }: Facts, port: BrokerPort) {
    const store = port.store(r.account)
    // `orders` are the group as it was just read; the stream may have told of one more since.
    const joined = r.targetComplexId ? store.workingOrders().filter((o) => o.complexOrderId === r.targetComplexId && !gone.includes(o.id) && !orders.some((x) => x.id === o.id)) : []
    const known = [...orders, ...joined.map((o) => this.effective(port, o))]
    const now = cancelReview(known, r.targetComplexId ? undefined : this.entriesOf(port, group), gone)
    const listed = (id: string) => was.orders.find((x) => x.id === id)
    const sameOrLess = (o: Order) => {
      const before = listed(o.id)
      // The review says the status as it is known here: an answer that is as old as that, but says another one, would refuse every time.
      const same = [o, ...answered.filter((x) => x.id === o.id)].every((x) => canonical(meaningOf({ ...x, status: o.status })) === canonical(before?.meaning))
      return same && o.legs.every((l, i) => executedLeg(o.status, l) >= before!.filled[i] - QTY_EPS)
    }
    const sameEntry = (x: { id: string; line?: string }) => x.line === was.entries.find((y) => y.id === x.id)?.line || (!!listed(x.id) && was.entries.some((y) => y.id === x.id && y.line))
    const moved = known.filter((o) => (listed(o.id) || !isDone(o)) && !sameOrLess(o))
    const changed = [
      ...now.listed.entries.filter((x) => !sameEntry(x)).map((x) => x.line ?? `The entry #${x.id} is not filled`),
      ...moved.map((o) => (isDone(o) ? `#${o.id} is ${orderStatusText(o)}` : describeOpenOrder(o))),
      ...was.orders.filter((x) => !orders.some((o) => o.id === x.id)).map((x) => `#${x.id} not found at tastytrade`),
      ...was.entries.filter((x) => x.line && !now.listed.entries.some((y) => y.id === x.id)).map((x) => `The entry #${x.id} not found`)
    ]
    if (!changed.length && !now.open.length) changed.push(...known.map((o) => `#${o.id} is ${orderStatusText(o)}`))
    // Nothing but a cancel of ours that is still at work on them: say that.
    const [sent] = changed.length && changed.length === moved.length && moved.every((o) => orderStatus(o) === 'Cancel Requested') && !r.context.resendOf ? this.intents.sentCancels(r, Date.now() - this.ttl) : []
    if (sent) throw new Error(alreadyCancelling(sent))
    if (changed.length) throw new Error(`Changed since the review: ${changed.join('; ')}. Nothing was sent; review it again.`)
  }

  private refuseRow(row: IntentRow, p: EnginePrincipal, message: string): OrderIntent {
    this.intents.refuse(row.id, message)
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
  private resolve(cur: IntentRow, res: TransmitResult): { dispatch: IntentDispatch; broker?: IntentBroker; error?: string; alarm?: string } {
    let dispatch: IntentDispatch
    let broker: IntentBroker | undefined = cur.broker
    let error: string | undefined
    switch (res.kind) {
      case 'acknowledged':
        dispatch = 'acknowledged'
        broker = this.brokerFor(cur, res)
        // what is already known of these orders may be newer than the answer
        for (const o of cur.broker?.orders ?? []) putOrder(broker.orders, o)
        break
      case 'rejected':
        dispatch = 'rejected'
        error = res.message
        if (broker) broker = { ...broker, inferred: undefined }
        break
      case 'unknown':
        if (cur.dispatch === 'acknowledged' || cur.dispatch === 'rejected') {
          // evidence settled it meanwhile
          dispatch = cur.dispatch
          error = cur.error
        } else {
          dispatch = 'unknown'
          error = `Outcome unknown (${res.reason}). Checking with tastytrade; it will NOT be resent.`
        }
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
      if (dispatch === 'rejected' && !seen.length) return { dispatch, broker, error }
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
    const view: OrderIntent = { ...toView({ ...r, dispatch, broker, error }), dispatchedAt: Date.now(), alarm: duplicate ?? alarm ?? r.alarm, updatedAt: Date.now() }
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
          if (attempt < 30) this.retryPersist(id, res, alarm, attempt + 1)
          else this.opts.alarm({ level: 'critical', intentId: id, message: `Still cannot save the result of intent ${id}: ${(e as Error).message}` })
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

  /** `seen`: the `broker.updatedAt` the device was shown (0 without one); undefined from a client that does not say. */
  acknowledge(id: string, by: string, seen?: number, outcome?: IntentOutcome): OrderIntent {
    const r = this.intents.get(id)
    if (!r || r.env !== this.opts.env) throw new OrderError('not_found', 'No such order intent')
    this.intents.acknowledge(id, by, seen, outcome)
    return this.publishById(id)!
  }

  // ------------------------------------------------------------ valuation (agent guard)

  /**
   * Net premium of an intent in dollars: |net price per unit| × units ×
   * multiplier. Market orders need a fresh executable side (ask to buy, bid
   * to sell); otherwise this refuses. This is a premium cap, not a risk
   * bound: it does not bound short-option or stop/market execution risk.
   * `exits` is the same value for each exit order of a bracket.
   */
  premium(intentId: string): { premium: number; price: number; units: number; multiplier: number; exits?: number[] } | { error: string } {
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
    let price: number | undefined
    if (type === 'Limit') price = Number(body?.price)
    else if (type === 'Stop Limit') price = Math.max(Number(body?.price), Number(body?.['stop-trigger']))
    else if (type === 'Stop') price = Number(body?.['stop-trigger'])
    else if (type === 'Market') {
      if (legs.length !== 1) return { error: 'Market orders must be single-leg' }
      const action = legs[0].action as OrderRequest['legs'][number]['action']
      const buy = isBuy(action)
      const q = this.opts.quotes.executable(legs[0].streamerSymbol, buy ? 'ask' : 'bid', this.quoteMaxAge)
      if (q.price === undefined) return { error: `No fresh ${buy ? 'ask' : 'bid'} for ${legs[0].symbol} (${q.reason}${q.ageMs !== undefined ? `, ${Math.round(q.ageMs / 1000)} s old` : ''}); a market order cannot be valued` }
      price = signedNet([{ action, quantity: legs[0].quantity }], [q.price])?.magnitude
    }
    if (price === undefined || !Number.isFinite(price)) return { error: 'Cannot determine a price for this order, so its value cannot be checked' }
    const value = { premium: premiumDollars(price, u.units, m.multiplier), price, units: u.units, multiplier: m.multiplier }
    if (r.operation !== 'bracket') return value
    // Exits close the entry's symbol, so its multiplier holds for them too.
    const exits = ((r.request?.orders ?? []) as Record<string, unknown>[]).map((x) => {
      const units = spreadUnits(((x.legs ?? []) as { quantity: unknown }[]).map((l) => ({ quantity: Number(l.quantity) })))
      const at = x['order-type'] === 'Limit' ? Number(x.price) : x['order-type'] === 'Stop' ? Number(x['stop-trigger']) : NaN
      return 'error' in units ? NaN : premiumDollars(at, units.units, m.multiplier)
    })
    if (!exits.length || !exits.every(Number.isFinite)) return { error: 'Cannot determine a price for every exit of this bracket, so its value cannot be checked' }
    return { ...value, exits }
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

  /** Every order in anything the broker sent, before any check. `current`: to the session in use now. */
  onOrders(acct: string, orders: Order[], current = true) {
    this.reconciler.onOrders(acct, orders, current)
  }

  /** What each leg of an order was ever seen to fill: account stores read every order with it. */
  knownFills(acct: string, orderId: string): { leg: string; filled: number }[] {
    try {
      return [...this.reconciler.legFills(acct, orderId).legs].map(([leg, filled]) => ({ leg, filled }))
    } catch (e) {
      this.opts.log?.(`could not read the fills of order ${orderId}: ${(e as Error).message}`)
      return []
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
