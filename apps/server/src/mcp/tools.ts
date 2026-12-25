import { z } from 'zod'
import { canChangeOrder, executedLeg, filledOf, fillsCover, orderStatusText, unconfirmedText, wholeOrder } from '@tasty-desk/core'
import { closedToday, realizedToday } from '@tasty-desk/core/pnl'
import { replacedText, replacements } from '@tasty-desk/core/replaced'
import type {
  Account,
  AccountSnapshot,
  AgentAuditEntry,
  AgentPermission,
  AgentSettings,
  BracketRequest,
  Instrument,
  OptionChain,
  Order,
  OrderIntent,
  OrderRequest,
  Quote
} from '@tasty-desk/core/types'
import { plainId, type CancelParams, type PreviewParams, type SubmitHooks, type SubmitParams } from '../orders/engine'
import type { IntentRow } from '../orders/intents'
import { endedDifferently } from '../orders/reconciler'
import { checkIntentInstruments, checkPremium } from './guards'

// MCP tool registry. No server imports: the context is injected, so the
// permission and guard logic can be unit tested with fakes.
//
// Order flow for agents (protocol v2, same engine as devices):
//   preview_order / preview_replace  → an intent: frozen request + dry-run
//   place_order / replace_order      → { intentId, accountNumber }: guards,
//                                      owner approval bound to that intent,
//                                      sent at most once
//   cancel_order                     → { accountNumber, orderId|complexOrderId,
//                                      requestId }: approval, sent at most once
//   get_intent / list_intents        → state, incl. unknown outcomes
// Repeating a call with the same intentId / requestId returns the stored
// outcome; nothing is ever sent twice.

/** Read access the tools use. Orders go through AgentEngine. */
export interface TradingSession {
  env: string
  search(q: string): Promise<{ symbol: string; description: string }[]>
  resolve(input: string): Promise<Instrument>
  chain(u: Instrument): Promise<OptionChain>
  /** every account on the login (the tools filter to agent-enabled ones) */
  accounts(): Account[]
  snapshot(accountNumber: string): AccountSnapshot
  todayOrders(accountNumber: string): Promise<Order[]>
}

/** The order engine as seen by the agent principal. */
export interface AgentEngine {
  preview(p: PreviewParams): Promise<OrderIntent>
  prepareCancel(p: CancelParams): Promise<OrderIntent>
  submit(p: SubmitParams, hooks?: SubmitHooks): Promise<OrderIntent>
  /** this agent's intent, or throws */
  get(intentId: string): OrderIntent
  list(accountNumber?: string): OrderIntent[]
  /** server-side row (instrument types, legs) of this agent's intent */
  row(intentId: string): IntentRow | undefined
  /** net premium in dollars, or why it cannot be valued (mixed units, or no fresh quote of `quotes`, by streamer symbol) */
  premium(intentId: string): { premium: number; exits?: number[] } | { error: string; quotes?: string[] }
  /** read-only (or similar) blocks trading right now */
  tradingBlocked(): string | undefined
  /** one owner approval per intent; a retry joins it */
  approveOnce(row: IntentRow, ask: () => Promise<{ approved: boolean; approvalId?: string; deviceId?: string; tradeKey?: string }>): Promise<boolean>
}

export interface ApprovalAsk {
  title: string
  lines: string[]
  /** device permission needed to approve: placing needs trade, changing or cancelling needs modify */
  permission: 'trade' | 'modify'
  /** the exact intent this approval is for */
  intentId: string
  accountNumber: string
  operation: string
  targetOrderId?: string
  targetComplexOrderId?: string
  request?: Record<string, unknown>
}

export interface ToolContext {
  session(): TradingSession
  engine(): AgentEngine
  settings(): AgentSettings
  /** throws once the agent this call was admitted as is gone (access off, new token) */
  stillAdmitted(): void
  /** Snapshot quotes for streamer symbols, waiting up to timeoutMs for first data. */
  quotes(streamerSymbols: string[], timeoutMs: number): Promise<Map<string, Quote>>
  /** Resolves when the owner answers on a connected device (approved only with a deviceId). */
  approve(ask: ApprovalAsk, signal?: AbortSignal): Promise<{ approved: boolean; approvalId?: string; deviceId?: string; tradeKey?: string }>
  audit(e: AgentAuditEntry): void
}

/** Error returned to the agent as an MCP tool error (isError). */
export class ToolError extends Error {
  constructor(
    message: string,
    readonly outcome: 'error' | 'denied' | 'rejected' = 'error'
  ) {
    super(message)
  }
}

interface ToolDef<S extends z.ZodType = z.ZodType> {
  name: string
  permission: AgentPermission
  title: string
  description: string
  input: S
  readOnly: boolean
  run(ctx: ToolContext, args: z.infer<S>, signal?: AbortSignal): Promise<unknown>
}

const tool = <S extends z.ZodType>(t: ToolDef<S>) => t as unknown as ToolDef

// ------------------------------------------------------------------ schemas

const instrumentType = z.enum(['Equity', 'Equity Option', 'Future', 'Future Option', 'Cryptocurrency'])
const legAction = z.enum(['Buy to Open', 'Buy to Close', 'Sell to Open', 'Sell to Close', 'Buy', 'Sell'])
const orderType = z.enum(['Limit', 'Market', 'Stop', 'Stop Limit'])
const tif = z.enum(['Day', 'GTC', 'GTD', 'Ext', 'GTC Ext', 'Ext Overnight', 'GTC Ext Overnight', 'IOC'])
const priceEffect = z.enum(['Debit', 'Credit'])
const accountNumber = z.string().min(1).max(32).describe('The account to act on (see get_accounts). Required: there is no default account.')

export const orderSchema = z
  .object({
    orderType,
    timeInForce: tif,
    gtcDate: z.string().optional().describe('YYYY-MM-DD, for GTD'),
    price: z.number().nonnegative().optional().describe('Limit price per unit (net price per spread unit for spreads)'),
    priceEffect: priceEffect.optional().describe('Debit to pay, Credit to receive. Required for limit orders'),
    stopTrigger: z.number().positive().optional(),
    legs: z
      .array(
        z.object({
          instrumentType,
          symbol: z.string().min(1).describe('tastytrade symbol, e.g. AAPL, an OCC option symbol, or /ESZ6'),
          quantity: z.number().positive(),
          action: legAction
        })
      )
      .min(1)
      .max(4)
  })
  .describe('Same shape as the Order Ticket uses')

export const bracketSchema = z.object({
  entry: orderSchema,
  takeProfit: z.number().positive().optional(),
  stopLoss: z.number().positive().optional(),
  exitTif: tif
})

export const replaceChangesSchema = z.object({
  orderType,
  timeInForce: tif,
  price: z.number().nonnegative().optional(),
  priceEffect: priceEffect.optional(),
  stopTrigger: z.number().positive().optional(),
  gtcDate: z.string().optional()
})

const previewInput = z
  .object({
    accountNumber,
    order: orderSchema.optional().describe('A single or multi-leg order'),
    closes: z
      .boolean()
      .optional()
      .describe('With order: it closes a position and must never open one. Always set it when closing a future with a plain Buy or Sell; "to Close" actions say it themselves. The preview is refused unless the position is there and large enough. Any order that takes from a position is sent only while that position is exactly as previewed.'),
    bracket: bracketSchema.optional().describe('A single-leg opening entry plus take-profit/stop-loss exits (OTOCO)')
  })
  .refine((v) => !!v.order !== !!v.bracket, { message: 'Pass exactly one of order or bracket' })

const submitInput = z.object({
  intentId: z.string().min(1).max(64).describe('From preview_order / preview_replace'),
  accountNumber
})

// ------------------------------------------------------------------ helpers

const OPTION_TYPES = new Set(['Equity Option', 'Future Option'])

const money = (x: number) => `${x < 0 ? '-' : ''}$${Math.abs(x).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`

function quoteView(q: Quote | undefined, option: boolean) {
  if (!q) return { available: false }
  const out: Record<string, number | boolean | string | undefined> = {
    bid: q.bid,
    ask: q.ask,
    last: q.last,
    change: q.change,
    volume: q.volume,
    bidSize: q.bidSize,
    askSize: q.askSize,
    open: q.open,
    high: q.high,
    low: q.low,
    prevClose: q.prevClose
  }
  if (option) Object.assign(out, { iv: q.iv, delta: q.delta, gamma: q.gamma, theta: q.theta, vega: q.vega, theo: q.theo, openInterest: q.openInterest })
  if (q.ts) out.updatedAt = new Date(q.ts).toISOString()
  return out
}

/** Display mark only (positions, chains); never used to value an order. */
function mark(q: Quote | undefined): number | undefined {
  if (!q) return undefined
  if (q.bid !== undefined && q.ask !== undefined && q.bid > 0 && q.ask > 0) return (q.bid + q.ask) / 2
  return q.last
}

/** The account must be on the login AND enabled for agents in Tasty Desk → Agents. */
function agentAccount(ctx: ToolContext, acct: string): Account {
  const a = ctx.session().accounts().find((x) => x.accountNumber === acct)
  if (!a || !ctx.settings().accounts.includes(acct))
    throw new ToolError(`Account ${acct} is not enabled for agents. The owner can enable it in Tasty Desk → Agents.`, 'denied')
  return a
}

function intentView(i: OrderIntent) {
  return {
    intentId: i.id,
    accountNumber: i.accountNumber,
    env: i.env,
    operation: i.operation,
    outcome: i.outcome,
    review: i.review,
    dispatch: i.dispatch,
    cancelResult: i.broker?.cancelResult,
    expiresAt: new Date(i.expiresAt).toISOString(),
    summary: i.summary,
    request: i.request,
    effectivePrice: i.effectivePrice,
    dryRun: i.dryRun,
    warnings: i.warnings,
    broker: i.broker,
    error: i.error,
    lastCheckAt: i.lastCheckAt ? new Date(i.lastCheckAt).toISOString() : undefined,
    alarm: i.alarm
  }
}

/**
 * Instrument-type and premium checks for an intent an agent wants to send.
 * The cap holds for each order that would be sent, a bracket's exits included.
 * A cancel has no premium.
 */
function checkLimits(ctx: ToolContext, intentId: string): number {
  const e = ctx.engine()
  const row = e.row(intentId)
  if (!row) throw new ToolError('No such intent')
  const settings = ctx.settings()
  const typeErr = checkIntentInstruments(row, settings.allowedInstrumentTypes)
  if (typeErr) throw new ToolError(typeErr, 'denied')
  if (row.operation === 'cancel') return 0
  const v = e.premium(intentId)
  if ('error' in v) throw new ToolError(v.error, 'denied')
  for (const premium of [v.premium, ...(v.exits ?? [])]) {
    const err = checkPremium(premium, settings.maxNotional)
    if (err) throw new ToolError(err, 'denied')
  }
  return v.premium
}

/**
 * The same, after fetching the quotes the value lacks: an order that can fill at
 * the market is valued there, and no app may be streaming its symbol.
 */
async function freshLimits(ctx: ToolContext, intentId: string): Promise<number> {
  const v = ctx.engine().premium(intentId)
  if ('error' in v && v.quotes) await ctx.quotes(v.quotes, 2000)
  return checkLimits(ctx, intentId)
}

const FAILED = new Set(['refused', 'rejected', 'expired', 'denied'])

/** A rejected cancel often means the order just finished: say what is known of it. */
function rejectedCancel(i: OrderIntent): string {
  if (i.operation !== 'cancel' || i.outcome !== 'rejected') return ''
  const result = i.broker?.cancelResult
  const fills = (i.broker?.orders ?? []).filter((o) => o.filledQuantity).map((o) => `Order ${o.id} is ${o.status ?? 'of unknown status'}${unconfirmedText(o)} with ${o.filledQuantity} of ${o.quantity ?? '?'} filled`)
  const known = [...(result ? [`The order's result is "${result}"`] : []), ...fills]
  return known.length ? `. ${known.join('. ')}. Check positions; get_intent shows the latest.` : '. The order may just have filled: call get_intent and check positions.'
}

function finish(i: OrderIntent) {
  if (FAILED.has(i.outcome)) throw new ToolError(`${i.outcome}: ${i.error ?? 'not sent'} (intent ${i.id})${rejectedCancel(i)}`, i.outcome === 'denied' ? 'rejected' : i.outcome === 'refused' ? 'denied' : 'error')
  return {
    ...intentView(i),
    note:
      i.outcome === 'unknown' && i.dispatch === 'acknowledged'
        ? `The outcome is UNKNOWN: ${i.error ?? 'tastytrade answered the cancel, but the order does not show as being cancelled.'} It may still be working or fill. Call get_intent to follow it.`
        : i.outcome === 'unknown'
          ? 'The outcome is UNKNOWN (the connection to tastytrade failed mid-request). It was NOT resent and will not be. Call get_intent to follow it; do not place it again.'
          : i.outcome === 'pending'
            ? 'Being sent. Call get_intent for the result. Calling again with the same intentId never sends twice.'
            : i.outcome === 'settled'
              ? i.broker?.cancelResult === 'mixed'
                ? `Every order is done, but not all as cancelled. ${endedDifferently(i.broker.orders)}`
                : `The cancel's outcome was unknown, but the order is done: ${i.broker?.cancelResult === 'filled' ? 'it FILLED before the cancel took effect' : `result "${i.broker?.cancelResult}"`}. Check positions.`
              : i.broker?.cancelResult === 'mixed'
                ? `The cancel was acknowledged. ${endedDifferently(i.broker.orders)}`
                : i.broker?.cancelResult === 'filled' || i.broker?.cancelResult === 'partial'
                  ? `The cancel was acknowledged, but the order ${i.broker.cancelResult === 'filled' ? 'filled before it took effect' : 'partly filled'}. Check positions.`
                  : undefined
  }
}

async function sendIntent(
  ctx: ToolContext,
  a: { intentId: string; accountNumber: string; expect?: SubmitParams['expect'] },
  permission: 'trade' | 'modify',
  title: string,
  signal?: AbortSignal
) {
  const e = ctx.engine()
  agentAccount(ctx, a.accountNumber)
  let intent: OrderIntent
  try {
    intent = e.get(a.intentId)
  } catch {
    throw new ToolError(`No intent ${a.intentId} from this agent`)
  }
  if (intent.accountNumber !== a.accountNumber) throw new ToolError(`Intent ${intent.id} is for account ${intent.accountNumber}, not ${a.accountNumber}. Nothing was sent.`, 'denied')
  const ex = a.expect
  if (ex && (intent.operation !== ex.operation || (ex.operation === 'cancel' && (intent.targetOrderId !== ex.targetOrderId || intent.targetComplexOrderId !== ex.targetComplexId))))
    throw new ToolError(`Intent ${intent.id} is a ${intent.operation}, not the requested ${ex.operation}. Nothing was sent.`, 'denied')
  // Already decided: the stored outcome, no approval, no rate limit, never resent.
  if (intent.dispatch !== undefined || intent.review === 'expired' || intent.review === 'denied') return finish(intent)
  const blocked = e.tradingBlocked()
  if (blocked) throw new ToolError(blocked, 'denied')
  const value = await freshLimits(ctx, intent.id)
  if (ctx.settings().requireApproval && intent.review !== 'approved') {
    const row = e.row(intent.id)!
    const lines = [...intent.summary]
    if (intent.operation !== 'cancel') lines.push(`Net premium about ${money(value)}`)
    if (intent.dryRun?.buyingPowerChange !== undefined) lines.push(`Buying power effect ${money(intent.dryRun.buyingPowerChange)}`)
    lines.push(...intent.warnings.map((w) => `Warning: ${w.message}`))
    const ok = await e.approveOnce(row, () =>
      ctx.approve(
        {
          title,
          lines,
          permission,
          intentId: intent.id,
          accountNumber: intent.accountNumber,
          operation: intent.operation,
          targetOrderId: intent.targetOrderId,
          targetComplexOrderId: intent.targetComplexOrderId,
          request: intent.request
        },
        signal
      )
    )
    if (!ok) throw new ToolError('The owner rejected this action in Tasty Desk (or nobody answered in time).', 'rejected')
    // The owner took their time: the send below decides on a quote that is fresh again.
    await freshLimits(ctx, intent.id)
  }
  const res = await e.submit(
    { intentId: intent.id, accountNumber: a.accountNumber, expect: a.expect },
    {
      // Part of the engine's final decision, made again under the claim's write
      // lock: instrument types, a fresh quote and the premium cap (H5).
      finalCheck: (row) => void checkLimits(ctx, row.id)
    }
  )
  return finish(res)
}

// ------------------------------------------------------------------ tools

export const TOOLS: ToolDef[] = [
  tool({
    name: 'search_symbols',
    permission: 'market:read',
    title: 'Search symbols',
    description: 'Find tradeable symbols by ticker or company name.',
    input: z.object({ query: z.string().min(1).max(64) }),
    readOnly: true,
    async run(ctx, a) {
      return (await ctx.session().search(a.query)).slice(0, 25)
    }
  }),
  tool({
    name: 'get_quotes',
    permission: 'market:read',
    title: 'Get quotes',
    description:
      'Current bid/ask/last/change/volume for up to 50 symbols (stocks, OCC option symbols, futures like /ESZ6). Options include greeks.',
    input: z.object({ symbols: z.array(z.string().min(1)).min(1).max(50) }),
    readOnly: true,
    async run(ctx, a) {
      const s = ctx.session()
      const resolved = await Promise.all(
        [...new Set(a.symbols.map((x) => x.trim()))].map((sym) =>
          s.resolve(sym).then(
            (inst) => ({ sym, inst }),
            (e: Error) => ({ sym, error: e.message })
          )
        )
      )
      const insts = resolved.flatMap((r) => ('inst' in r ? [r.inst] : []))
      const quotes = await ctx.quotes(insts.map((i) => i.streamerSymbol), 2000)
      return resolved.map((r) =>
        'inst' in r
          ? {
              symbol: r.inst.symbol,
              instrumentType: r.inst.instrumentType,
              description: r.inst.description,
              multiplier: r.inst.multiplier,
              ...quoteView(quotes.get(r.inst.streamerSymbol), OPTION_TYPES.has(r.inst.instrumentType))
            }
          : { symbol: r.sym, error: r.error }
      )
    }
  }),
  tool({
    name: 'get_option_chain',
    permission: 'market:read',
    title: 'Get option chain',
    description:
      'Without expiration: the list of expirations. With expiration (YYYY-MM-DD): strikes around the money with call/put quotes and greeks.',
    input: z.object({
      symbol: z.string().min(1).describe('Underlying, e.g. SPY or /ES'),
      expiration: z.string().optional().describe('YYYY-MM-DD'),
      strikes: z.number().int().min(1).max(15).optional().describe('Strikes on each side of the money (default 8)')
    }),
    readOnly: true,
    async run(ctx, a) {
      const s = ctx.session()
      const u = await s.resolve(a.symbol)
      const chain = await s.chain(u)
      if (!a.expiration)
        return {
          underlying: chain.underlying,
          instrumentType: chain.instrumentType,
          expirations: chain.expirations.map((e) => ({ date: e.date, dte: e.dte, type: e.type, strikes: e.strikes.length, underlying: e.underlying }))
        }
      const exp = chain.expirations.find((e) => e.date === a.expiration)
      if (!exp) throw new ToolError(`No ${a.expiration} expiration for ${a.symbol}`)
      const underStreamer = exp.underlyingStreamer ?? u.streamerSymbol
      const uq = (await ctx.quotes([underStreamer], 2000)).get(underStreamer)
      const spot = mark(uq)
      const strikes = [...exp.strikes].sort((x, y) => x.strike - y.strike)
      const n = a.strikes ?? 8
      let atm = Math.floor(strikes.length / 2)
      if (spot !== undefined) {
        let best = Infinity
        strikes.forEach((k, i) => {
          const d = Math.abs(k.strike - spot)
          if (d < best) [best, atm] = [d, i]
        })
      }
      const window = strikes.slice(Math.max(0, atm - n), atm + n + 1)
      const quotes = await ctx.quotes(window.flatMap((k) => [k.callStreamer, k.putStreamer]), 2000)
      return {
        underlying: chain.underlying,
        underlyingPrice: spot,
        expiration: exp.date,
        dte: exp.dte,
        multiplier: exp.multiplier ?? chain.sharesPerContract,
        strikes: window.map((k) => ({
          strike: k.strike,
          call: { symbol: k.call, ...quoteView(quotes.get(k.callStreamer), true) },
          put: { symbol: k.put, ...quoteView(quotes.get(k.putStreamer), true) }
        }))
      }
    }
  }),
  tool({
    name: 'get_accounts',
    permission: 'account:read',
    title: 'Get accounts',
    description: 'Accounts agents may use (enabled by the owner in Tasty Desk → Agents). Every account tool and order needs an accountNumber.',
    input: z.object({}),
    readOnly: true,
    async run(ctx) {
      const enabled = new Set(ctx.settings().accounts)
      return {
        env: ctx.session().env,
        accounts: ctx
          .session()
          .accounts()
          .filter((a) => enabled.has(a.accountNumber))
          .map((a) => ({ accountNumber: a.accountNumber, nickname: a.nickname, accountType: a.accountType, canTrade: a.canTrade }))
      }
    }
  }),
  tool({
    name: 'get_balances',
    permission: 'account:read',
    title: 'Get balances',
    description: 'Net liquidating value, cash and buying power for an account. "closedPositionsRealizedToday": what positions closed today realized, which get_positions does not list (null = not known).',
    input: z.object({ accountNumber }),
    readOnly: true,
    async run(ctx, a) {
      agentAccount(ctx, a.accountNumber)
      const snap = ctx.session().snapshot(a.accountNumber)
      const closed = closedToday(snap.closedToday)
      return { accountNumber: a.accountNumber, balances: snap.balances ?? null, closedPositionsRealizedToday: snap.closedToday && closed.known ? closed.gain : null }
    }
  }),
  tool({
    name: 'get_positions',
    permission: 'account:read',
    title: 'Get positions',
    description: 'Open positions in an account, with the current mark and unrealized P&L when a quote is available. "stale": true = it just changed and is being read again: what is shown may be wrong or already closed.',
    input: z.object({ accountNumber }),
    readOnly: true,
    async run(ctx, a) {
      agentAccount(ctx, a.accountNumber)
      const snap = ctx.session().snapshot(a.accountNumber)
      const syms = [...new Set(snap.positions.map((p) => p.streamerSymbol).filter((x): x is string => !!x))].slice(0, 100)
      const quotes = syms.length ? await ctx.quotes(syms, 1500) : new Map<string, Quote>()
      return snap.positions.map((p) => {
        const m = p.streamerSymbol ? mark(quotes.get(p.streamerSymbol)) : undefined
        return {
          symbol: p.symbol,
          instrumentType: p.instrumentType,
          underlying: p.underlying,
          quantity: p.quantity,
          averageOpenPrice: p.averageOpenPrice,
          multiplier: p.multiplier,
          mark: m,
          marketValue: m !== undefined && p.multiplier !== undefined ? m * p.quantity * p.multiplier : undefined,
          unrealizedPnl: m !== undefined && p.multiplier !== undefined && p.averageOpenPrice !== undefined ? (m - p.averageOpenPrice) * p.quantity * p.multiplier : undefined,
          realizedDayGain: realizedToday(p),
          stale: p.stale
        }
      })
    }
  }),
  tool({
    name: 'get_orders',
    permission: 'orders:read',
    title: 'Get orders',
    description: '"working": orders that can still fill. "today": every order from today, including filled and cancelled.',
    input: z.object({ accountNumber, status: z.enum(['working', 'today']).optional() }),
    readOnly: true,
    async run(ctx, a) {
      agentAccount(ctx, a.accountNumber)
      const s = ctx.session()
      const today = a.status === 'today' ? await s.todayOrders(a.accountNumber) : undefined
      const { orders } = s.snapshot(a.accountNumber)
      const { works, replacedBy, maybeReplacedText } = replacements({ orders: [...orders, ...(today ?? [])], intents: ctx.engine().list(a.accountNumber) })
      const statusOf = (o: Order) => {
        const by = replacedBy(o)
        return by ? replacedText(o, by) : (maybeReplacedText(o) ?? orderStatusText(o))
      }
      return (today ?? orders.filter(works)).map((o) => ({
        id: o.id,
        status: statusOf(o),
        // both absent unless tastytrade's reports of the order disagree
        uncertain: o.uncertain,
        missingLegs: o.missingLegs,
        orderType: o.orderType,
        timeInForce: o.timeInForce,
        price: o.price,
        priceEffect: o.priceEffect,
        stopTrigger: o.stopTrigger,
        underlying: o.underlying,
        // with the legs that its last report leaves out
        legs: wholeOrder(o).legs.map((l) => {
          const named = !!l.action && !!l.symbol
          return {
            symbol: l.symbol,
            instrumentType: l.instrumentType,
            action: l.action,
            quantity: l.quantity,
            remainingQuantity: named ? l.remainingQuantity : undefined,
            fills: named ? l.fills : undefined,
            filled: l.leftOut && (l.filled ?? 0),
            // absent when the list is whole
            fillsNote: l.leftOut
              ? "Tastytrade's last report of this order leaves this leg out: its fill prices are not known, nor whether more of it filled than `filled` says."
              : !named
                ? "Tastytrade's reports don't say which leg this is: its fills and what remains of it are not known."
                : fillsCover(o.status, l)
                  ? undefined
                  : `Partial fill prices: the fills listed cover ${filledOf(l)} of the ${executedLeg(o.status, l)} filled, so the average fill price is not known.`
          }
        }),
        cancellable: o.cancellable && !replacedBy(o),
        editable: canChangeOrder(o) && !replacedBy(o),
        complexOrderId: o.complexOrderId,
        receivedAt: o.receivedAt,
        rejectReason: o.rejectReason
      }))
    }
  }),
  tool({
    name: 'preview_order',
    permission: 'orders:preview',
    title: 'Preview order',
    description:
      'Dry-run an order or bracket in an account and store it as a reviewed intent: the exact request that would be sent, buying-power effect, fees, errors, warnings, and whether it passes the agent limits. Returns intentId (valid ~2 minutes); place_order sends exactly that. Nothing is sent here.',
    input: previewInput,
    readOnly: true,
    async run(ctx, a) {
      agentAccount(ctx, a.accountNumber)
      const e = ctx.engine()
      const intent = await e.preview(a.order ? { accountNumber: a.accountNumber, operation: 'place', order: a.order, closes: a.closes } : { accountNumber: a.accountNumber, operation: 'bracket', bracket: a.bracket as BracketRequest, closes: a.closes })
      let agentLimits: { ok: boolean; netPremium?: number; cap?: number; reason?: string }
      try {
        agentLimits = { ok: true, netPremium: await freshLimits(ctx, intent.id), cap: ctx.settings().maxNotional }
      } catch (err) {
        agentLimits = { ok: false, reason: (err as Error).message, cap: ctx.settings().maxNotional }
      }
      return { ...intentView(intent), agentLimits }
    }
  }),
  tool({
    name: 'place_order',
    permission: 'orders:place',
    title: 'Place order',
    description:
      'Send a previewed order or bracket: { intentId, accountNumber } from preview_order. Sends exactly the reviewed request, at most once. Checked against the agent limits; the owner may need to approve it in the app. Calling again with the same intentId returns its outcome and never sends twice. An "unknown" outcome is never resent: follow it with get_intent.',
    input: submitInput,
    readOnly: false,
    async run(ctx, a, signal) {
      const row = ctx.engine().row(a.intentId)
      if (row && row.operation !== 'place' && row.operation !== 'bracket') throw new ToolError(`Intent ${a.intentId} is a ${row.operation}; use ${row.operation === 'replace' ? 'replace_order' : 'cancel_order'}`)
      return sendIntent(ctx, a, 'trade', row?.operation === 'bracket' ? 'An agent wants to place a bracket order' : 'An agent wants to place an order', signal)
    }
  }),
  tool({
    name: 'preview_replace',
    permission: 'orders:modify',
    title: 'Preview order change',
    description:
      'Dry-run a change to the price, order type, time in force (and GTD date / stop trigger) of a working, unfilled order. Legs and quantities stay the same. Returns intentId for replace_order. Partially filled orders cannot be changed: cancel and re-enter.',
    input: z.object({
      accountNumber,
      orderId: z.string().min(1),
      orderType,
      timeInForce: tif,
      price: z.number().nonnegative().optional(),
      priceEffect: priceEffect.optional(),
      stopTrigger: z.number().positive().optional(),
      gtcDate: z.string().optional().describe('YYYY-MM-DD, required for GTD')
    }),
    readOnly: true,
    async run(ctx, a) {
      agentAccount(ctx, a.accountNumber)
      const { accountNumber: acct, orderId: id, ...changes } = a
      const orderId = plainId(id)
      const intent = await ctx.engine().preview({ accountNumber: acct, operation: 'replace', orderId, changes })
      let agentLimits: { ok: boolean; netPremium?: number; reason?: string }
      try {
        agentLimits = { ok: true, netPremium: await freshLimits(ctx, intent.id) }
      } catch (err) {
        agentLimits = { ok: false, reason: (err as Error).message }
      }
      return { ...intentView(intent), agentLimits }
    }
  }),
  tool({
    name: 'replace_order',
    permission: 'orders:modify',
    title: 'Change order',
    description: 'Send a previewed change: { intentId, accountNumber } from preview_replace. At most once; the owner may need to approve it.',
    input: submitInput,
    readOnly: false,
    async run(ctx, a, signal) {
      const row = ctx.engine().row(a.intentId)
      if (row && row.operation !== 'replace') throw new ToolError(`Intent ${a.intentId} is not a change; use place_order`)
      return sendIntent(ctx, { ...a, expect: { operation: 'replace' } }, 'modify', 'An agent wants to change an order', signal)
    }
  }),
  tool({
    name: 'cancel_order',
    permission: 'orders:modify',
    title: 'Cancel order',
    description:
      'Cancel a working order (orderId) or a whole bracket/complex order (complexOrderId) in an account. requestId is your idempotency key: repeating it never cancels twice. The owner may need to approve it. Cancels are asynchronous: the result is usually "Cancel Requested"; get_intent shows the final state.',
    input: z
      .object({
        accountNumber,
        orderId: z.string().min(1).optional(),
        complexOrderId: z.string().min(1).optional(),
        requestId: z.string().min(8).max(128).describe('A unique id you choose for this cancel (e.g. a UUID)')
      })
      .refine((v) => !!v.orderId !== !!v.complexOrderId, { message: 'Pass exactly one of orderId or complexOrderId' }),
    readOnly: false,
    async run(ctx, a, signal) {
      agentAccount(ctx, a.accountNumber)
      const orderId = a.orderId && plainId(a.orderId)
      const complexOrderId = a.complexOrderId && plainId(a.complexOrderId)
      const intent = await ctx.engine().prepareCancel({ accountNumber: a.accountNumber, orderId, complexOrderId, clientRequestId: a.requestId })
      return sendIntent(
        ctx,
        { intentId: intent.id, accountNumber: a.accountNumber, expect: { operation: 'cancel', targetOrderId: orderId, targetComplexId: complexOrderId } },
        'modify',
        'An agent wants to cancel an order',
        signal
      )
    }
  }),
  tool({
    name: 'get_intent',
    permission: 'orders:read',
    title: 'Get order intent',
    description: 'State of one of your order intents: reviewed, pending, accepted (with the order status and fills), rejected, refused, expired, or unknown (still being reconciled; never resent).',
    input: z.object({ intentId: z.string().min(1).max(64) }),
    readOnly: true,
    async run(ctx, a) {
      let intent: OrderIntent
      try {
        intent = ctx.engine().get(a.intentId)
      } catch {
        throw new ToolError(`No intent ${a.intentId} from this agent`)
      }
      // Settings only: an unknown outcome can be followed while the server reconnects.
      if (!ctx.settings().accounts.includes(intent.accountNumber))
        throw new ToolError(`Account ${intent.accountNumber} is not enabled for agents. The owner can enable it in Tasty Desk → Agents.`, 'denied')
      return intentView(intent)
    }
  }),
  tool({
    name: 'list_intents',
    permission: 'orders:read',
    title: 'List order intents',
    description: 'Your recent order intents, newest first, optionally for one account.',
    input: z.object({ accountNumber: accountNumber.optional() }),
    readOnly: true,
    async run(ctx, a) {
      if (a.accountNumber) agentAccount(ctx, a.accountNumber)
      const e = ctx.engine()
      // Per account, so intents of an account that is off now cannot crowd out the others.
      return (a.accountNumber ? [a.accountNumber] : ctx.settings().accounts)
        .flatMap((acct) => e.list(acct))
        .sort((x, y) => y.createdAt - x.createdAt)
        .slice(0, 50)
        .map((i) => ({ intentId: i.id, accountNumber: i.accountNumber, operation: i.operation, outcome: i.outcome, summary: i.summary, broker: i.broker, createdAt: new Date(i.createdAt).toISOString() }))
    }
  })
]

const BY_NAME = new Map(TOOLS.map((t) => [t.name, t]))

/** May an agent use this tool? The one rule for a call, and for whether a change of settings hands on more power. */
const usable = (s: AgentSettings, t: ToolDef) => s.permissions[t.permission] === true

/** Every way to an order action, by the tools it takes. An order reviewed a moment ago can still be placed, so placing alone is one. */
const ORDER_PATHS = [['place_order'], ['preview_order', 'place_order'], ['replace_order'], ['preview_replace', 'replace_order'], ['cancel_order']]

/** The ways to an order action these settings leave open to an agent. */
export const orderPowers = (s: AgentSettings) => ORDER_PATHS.filter((path) => path.every((name) => usable(s, BY_NAME.get(name)!)))

function jsonSchema(s: z.ZodType): Record<string, unknown> {
  const { $schema: _s, ...rest } = z.toJSONSchema(s, { io: 'input', unrepresentable: 'any' }) as Record<string, unknown>
  return { type: 'object', ...rest }
}

/** tools/list: only tools whose permission is on. */
export function listTools(perms: Record<AgentPermission, boolean>) {
  return TOOLS.filter((t) => perms[t.permission] === true).map((t) => ({
    name: t.name,
    title: t.title,
    description: t.description,
    inputSchema: jsonSchema(t.input),
    annotations: { readOnlyHint: t.readOnly, destructiveHint: !t.readOnly, idempotentHint: true, openWorldHint: !t.readOnly }
  }))
}

export interface ToolResult {
  [k: string]: unknown
  content: { type: 'text'; text: string }[]
  isError?: boolean
}

const errorResult = (text: string): ToolResult => ({ content: [{ type: 'text', text }], isError: true })

function summarize(args: unknown): string {
  let s: string
  try {
    s = JSON.stringify(args ?? {})
  } catch {
    s = '[unserializable]'
  }
  return s.length > 400 ? `${s.slice(0, 397)}...` : s
}

/** tools/call: re-checks the permission, validates input, runs and audits. */
export async function callTool(ctx: ToolContext, name: string, args: unknown, signal?: AbortSignal): Promise<ToolResult> {
  const t = BY_NAME.get(name)
  const entry: AgentAuditEntry = { time: new Date().toISOString(), tool: name, permission: t?.permission, args: summarize(args), outcome: 'ok' }
  const finish = (r: ToolResult, outcome: AgentAuditEntry['outcome'], detail?: string) => {
    try {
      ctx.audit({ ...entry, outcome, detail: detail?.slice(0, 300) })
    } catch {
      /* an audit failure never changes the answer (the intent row is the record) */
    }
    return r
  }
  if (!t) return finish(errorResult(`Unknown tool ${name}`), 'error', 'unknown tool')
  try {
    ctx.stillAdmitted()
  } catch (e) {
    const msg = (e as Error).message
    return finish(errorResult(msg), 'denied', msg)
  }
  if (!usable(ctx.settings(), t)) {
    const msg = `Permission denied: ${t.permission} is turned off in Tasty Desk → Agents.`
    return finish(errorResult(msg), 'denied', msg)
  }
  const parsed = t.input.safeParse(args ?? {})
  if (!parsed.success) {
    const msg = `Invalid arguments: ${parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ')}`
    return finish(errorResult(msg), 'error', msg)
  }
  try {
    const out = await t.run(ctx, parsed.data, signal)
    const o = out as { outcome?: string; intentId?: string } | undefined
    return finish({ content: [{ type: 'text', text: JSON.stringify(out, null, 2) }] }, o?.outcome === 'unknown' ? 'unknown' : 'ok', o?.intentId ? `intent ${o.intentId} ${o.outcome ?? ''}` : undefined)
  } catch (e) {
    const msg = (e as Error).message || String(e)
    return finish(errorResult(msg), e instanceof ToolError ? e.outcome : 'error', msg)
  }
}

export type { OrderRequest }
