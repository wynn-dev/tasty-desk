import { z } from 'zod'
import { validateBracket, validateOrder } from '@tasty-desk/core/orders'
import type {
  AccountSnapshot,
  AgentAuditEntry,
  AgentPermission,
  AgentSettings,
  BracketRequest,
  DryRunResult,
  Instrument,
  OptionChain,
  Order,
  OrderRequest,
  Quote,
  SubmitResult
} from '@tasty-desk/core/types'
import { checkInstrumentTypes, checkNotional, orderNotional, type LegPricing, type RateLimiter } from './guards'

// MCP tool registry. No server imports: the context is injected, so the
// permission and guard logic can be unit tested with fakes.

/** The slice of Session the tools use. Every order action goes through it. */
export interface TradingSession {
  env: string
  search(q: string): Promise<{ symbol: string; description: string }[]>
  resolve(input: string): Promise<Instrument>
  chain(u: Instrument): Promise<OptionChain>
  snapshot(): AccountSnapshot
  todayOrders(): Promise<Order[]>
  dryRun(o: OrderRequest): Promise<DryRunResult>
  dryRunBracket(b: BracketRequest): Promise<DryRunResult>
  submit(o: OrderRequest): Promise<SubmitResult>
  submitBracket(b: BracketRequest): Promise<SubmitResult>
  replace(orderId: string, o: OrderRequest): Promise<SubmitResult>
  cancel(orderId: string): Promise<{ ok: boolean; error?: string }>
  /** Throws when read-only mode (or TASTY_FORCE_READONLY) is on. */
  assertCanTrade(): void
}

export interface ApprovalAsk {
  title: string
  lines: string[]
  /** device permission needed to approve: placing needs trade, changing or cancelling needs modify */
  permission: 'trade' | 'modify'
}

export interface ToolContext {
  session(): TradingSession
  settings(): AgentSettings
  /** Snapshot quotes for streamer symbols, waiting up to timeoutMs for first data. */
  quotes(streamerSymbols: string[], timeoutMs: number): Promise<Map<string, Quote>>
  /** Resolves true only when the owner clicks Approve on a connected device. */
  approve(ask: ApprovalAsk, signal?: AbortSignal): Promise<boolean>
  limiter: RateLimiter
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

export const orderSchema = z
  .object({
    orderType,
    timeInForce: tif,
    gtcDate: z.string().optional().describe('YYYY-MM-DD, for GTD'),
    price: z.number().nonnegative().optional().describe('Limit price per unit (net price for spreads)'),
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

const orderInput = z
  .object({
    order: orderSchema.optional().describe('A single or multi-leg order'),
    bracket: bracketSchema.optional().describe('An entry plus take-profit/stop-loss exits (OTOCO)')
  })
  .refine((v) => !!v.order !== !!v.bracket, { message: 'Pass exactly one of order or bracket' })

// ------------------------------------------------------------------ helpers

const OPTION_TYPES = new Set(['Equity Option', 'Future Option'])
const TERMINAL = new Set(['Filled', 'Cancelled', 'Expired', 'Rejected', 'Removed', 'Partially Removed'])

const money = (x: number) =>
  `${x < 0 ? '-' : ''}$${Math.abs(x).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`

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

function mark(q: Quote | undefined): number | undefined {
  if (!q) return undefined
  if (q.bid !== undefined && q.ask !== undefined && q.bid > 0 && q.ask > 0) return (q.bid + q.ask) / 2
  return q.last
}

async function pricing(ctx: ToolContext, o: OrderRequest): Promise<LegPricing[]> {
  const s = ctx.session()
  const insts = await Promise.all(
    o.legs.map((l) =>
      s.resolve(l.symbol).catch(() => {
        throw new ToolError(`Unknown symbol ${l.symbol}`)
      })
    )
  )
  const needQuotes = o.orderType === 'Market'
  const quotes = needQuotes ? await ctx.quotes(insts.map((i) => i.streamerSymbol), 2000) : new Map<string, Quote>()
  return insts.map((i) => {
    const q = quotes.get(i.streamerSymbol)
    return { multiplier: i.multiplier ?? 1, bid: q?.bid, ask: q?.ask, last: q?.last }
  })
}

/** Instrument-type and notional checks for an order an agent wants to send. */
async function checkLimits(ctx: ToolContext, o: OrderRequest): Promise<number> {
  const settings = ctx.settings()
  const typeErr = checkInstrumentTypes(o, settings.allowedInstrumentTypes)
  if (typeErr) throw new ToolError(typeErr, 'denied')
  const n = orderNotional(o, await pricing(ctx, o))
  if ('error' in n) throw new ToolError(n.error, 'denied')
  const err = checkNotional(n.notional, settings.maxNotional)
  if (err) throw new ToolError(err, 'denied')
  return n.notional
}

function describeOrder(o: OrderRequest): string[] {
  const lines = o.legs.map((l) => `${l.action} ${l.quantity} ${l.symbol} (${l.instrumentType})`)
  let px = o.orderType
  if (o.orderType === 'Limit') px += ` ${money(o.price ?? 0)} ${(o.priceEffect ?? '').toLowerCase()}`
  if (o.orderType === 'Stop') px += `, trigger ${money(o.stopTrigger ?? 0)}`
  if (o.orderType === 'Stop Limit') px += ` ${money(o.price ?? 0)} ${(o.priceEffect ?? '').toLowerCase()}, trigger ${money(o.stopTrigger ?? 0)}`
  lines.push(`${px}, ${o.timeInForce}${o.gtcDate ? ` until ${o.gtcDate}` : ''}`)
  return lines
}

function rateLimit(ctx: ToolContext) {
  if (!ctx.limiter.take())
    throw new ToolError(`Rate limit: at most ${ctx.settings().maxActionsPerMinute} order actions per minute. Try again later.`, 'denied')
}

function canTrade(s: TradingSession) {
  try {
    s.assertCanTrade()
  } catch (e) {
    throw new ToolError((e as Error).message, 'denied')
  }
}

async function confirm(ctx: ToolContext, ask: ApprovalAsk, signal?: AbortSignal) {
  if (!ctx.settings().requireApproval) return
  const ok = await ctx.approve(ask, signal)
  if (!ok) throw new ToolError('The owner rejected this action in Tasty Desk (or nobody answered in time).', 'rejected')
}

function findOrder(s: TradingSession, id: string): Order {
  const o = s.snapshot().orders.find((x) => x.id === String(id))
  if (!o) throw new ToolError(`No order ${id} in the selected account`)
  return o
}

function orderView(o: Order) {
  return {
    id: o.id,
    status: o.status,
    orderType: o.orderType,
    timeInForce: o.timeInForce,
    price: o.price,
    priceEffect: o.priceEffect,
    stopTrigger: o.stopTrigger,
    underlying: o.underlying,
    legs: o.legs.map((l) => ({ symbol: l.symbol, instrumentType: l.instrumentType, action: l.action, quantity: l.quantity, remainingQuantity: l.remainingQuantity, fills: l.fills })),
    cancellable: o.cancellable,
    editable: o.editable,
    complexOrderId: o.complexOrderId,
    receivedAt: o.receivedAt,
    rejectReason: o.rejectReason
  }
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
    description: 'Accounts on this login and which one is selected in the app. Orders always use the selected account.',
    input: z.object({}),
    readOnly: true,
    async run(ctx) {
      const snap = ctx.session().snapshot()
      return { env: ctx.session().env, selected: snap.selected, accounts: snap.accounts }
    }
  }),
  tool({
    name: 'get_balances',
    permission: 'account:read',
    title: 'Get balances',
    description: 'Net liquidating value, cash and buying power for the selected account.',
    input: z.object({}),
    readOnly: true,
    async run(ctx) {
      const snap = ctx.session().snapshot()
      return { account: snap.selected, balances: snap.balances ?? null }
    }
  }),
  tool({
    name: 'get_positions',
    permission: 'account:read',
    title: 'Get positions',
    description: 'Open positions in the selected account, with the current mark and unrealized P&L when a quote is available.',
    input: z.object({}),
    readOnly: true,
    async run(ctx) {
      const snap = ctx.session().snapshot()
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
          marketValue: m !== undefined ? m * p.quantity * p.multiplier : undefined,
          unrealizedPnl: m !== undefined ? (m - p.averageOpenPrice) * p.quantity * p.multiplier : undefined,
          realizedDayGain: p.realizedDayGain
        }
      })
    }
  }),
  tool({
    name: 'get_orders',
    permission: 'orders:read',
    title: 'Get orders',
    description: '"working": orders that can still fill. "today": every order from today, including filled and cancelled.',
    input: z.object({ status: z.enum(['working', 'today']).optional() }),
    readOnly: true,
    async run(ctx, a) {
      const s = ctx.session()
      if (a.status === 'today') return (await s.todayOrders()).map(orderView)
      return s
        .snapshot()
        .orders.filter((o) => !TERMINAL.has(o.status))
        .map(orderView)
    }
  }),
  tool({
    name: 'preview_order',
    permission: 'orders:preview',
    title: 'Preview order',
    description:
      'Dry-run an order or bracket: buying-power effect, fees, errors and warnings, plus whether it passes the agent limits. Nothing is sent.',
    input: orderInput,
    readOnly: true,
    async run(ctx, a) {
      const s = ctx.session()
      const entry = a.order ?? a.bracket!.entry
      const res = a.order ? await s.dryRun(a.order) : await s.dryRunBracket(a.bracket as BracketRequest)
      let agentLimits: { ok: boolean; value?: number; reason?: string }
      try {
        agentLimits = { ok: true, value: await checkLimits(ctx, entry) }
      } catch (e) {
        agentLimits = { ok: false, reason: (e as Error).message }
      }
      const { raw: _raw, ...rest } = res
      return { ...rest, agentLimits }
    }
  }),
  tool({
    name: 'place_order',
    permission: 'orders:place',
    title: 'Place order',
    description:
      'Send an order or bracket to the selected account. Checked against the agent limits, and the user may need to approve it in the app. Never retried.',
    input: orderInput,
    readOnly: false,
    async run(ctx, a, signal) {
      rateLimit(ctx)
      const s = ctx.session()
      canTrade(s)
      const entry = a.order ?? a.bracket!.entry
      const errs = a.order ? validateOrder(a.order) : validateBracket(a.bracket as BracketRequest)
      if (errs.length) throw new ToolError(errs.join('; '))
      const value = await checkLimits(ctx, entry)
      const dry = a.order ? await s.dryRun(a.order) : await s.dryRunBracket(a.bracket as BracketRequest)
      if (!dry.ok) throw new ToolError(`Preview failed: ${dry.errors.map((e) => e.message).join('; ')}`)
      const lines = describeOrder(entry)
      if (a.bracket)
        lines.push(
          `Exits (${a.bracket.exitTif}): ${[
            a.bracket.takeProfit !== undefined ? `take profit ${money(a.bracket.takeProfit)}` : '',
            a.bracket.stopLoss !== undefined ? `stop loss ${money(a.bracket.stopLoss)}` : ''
          ]
            .filter(Boolean)
            .join(', ')}`
        )
      lines.push(`Order value about ${money(value)}`)
      if (dry.buyingPowerChange !== undefined) lines.push(`Buying power effect ${money(dry.buyingPowerChange)}`)
      lines.push(`Account ${s.snapshot().selected ?? '?'}`)
      await confirm(ctx, { title: a.bracket ? 'An agent wants to place a bracket order' : 'An agent wants to place an order', lines, permission: 'trade' }, signal)
      canTrade(s)
      const res = a.order ? await s.submit(a.order) : await s.submitBracket(a.bracket as BracketRequest)
      if (!res.ok) throw new ToolError(res.error ?? 'Order was not accepted')
      return res
    }
  }),
  tool({
    name: 'cancel_order',
    permission: 'orders:modify',
    title: 'Cancel order',
    description: 'Cancel a working order by id. The user may need to approve it in the app.',
    input: z.object({ orderId: z.string().min(1) }),
    readOnly: false,
    async run(ctx, a, signal) {
      rateLimit(ctx)
      const s = ctx.session()
      canTrade(s)
      const o = findOrder(s, a.orderId)
      if (!o.cancellable) throw new ToolError(`Order ${o.id} is ${o.status} and cannot be cancelled`)
      const req: OrderRequest = { orderType: o.orderType as OrderRequest['orderType'], timeInForce: o.timeInForce as OrderRequest['timeInForce'], price: o.price, priceEffect: o.priceEffect, stopTrigger: o.stopTrigger, legs: o.legs }
      await confirm(ctx, { title: 'An agent wants to cancel an order', lines: [`Order ${o.id} (${o.status})`, ...describeOrder(req)], permission: 'modify' }, signal)
      canTrade(s)
      const res = await s.cancel(o.id)
      if (!res.ok) throw new ToolError(res.error ?? 'Cancel failed')
      return { ok: true, orderId: o.id }
    }
  }),
  tool({
    name: 'replace_order',
    permission: 'orders:modify',
    title: 'Change order',
    description: 'Change the price, order type or time in force of a working order. Legs and quantities stay the same.',
    input: z.object({
      orderId: z.string().min(1),
      orderType,
      timeInForce: tif,
      price: z.number().nonnegative().optional(),
      priceEffect: priceEffect.optional(),
      stopTrigger: z.number().positive().optional(),
      gtcDate: z.string().optional()
    }),
    readOnly: false,
    async run(ctx, a, signal) {
      rateLimit(ctx)
      const s = ctx.session()
      canTrade(s)
      const o = findOrder(s, a.orderId)
      if (!o.editable) throw new ToolError(`Order ${o.id} is ${o.status} and cannot be changed`)
      const req: OrderRequest = {
        orderType: a.orderType,
        timeInForce: a.timeInForce,
        gtcDate: a.gtcDate,
        price: a.price,
        priceEffect: a.priceEffect ?? o.priceEffect,
        stopTrigger: a.stopTrigger,
        legs: o.legs.map((l) => ({ instrumentType: l.instrumentType, symbol: l.symbol, quantity: l.remainingQuantity || l.quantity, action: l.action }))
      }
      const errs = validateOrder(req)
      if (errs.length) throw new ToolError(errs.join('; '))
      const value = await checkLimits(ctx, req)
      await confirm(
        ctx,
        { title: 'An agent wants to change an order', lines: [`Order ${o.id} (${o.status}) becomes:`, ...describeOrder(req), `Order value about ${money(value)}`], permission: 'modify' },
        signal
      )
      canTrade(s)
      const res = await s.replace(o.id, req)
      if (!res.ok) throw new ToolError(res.error ?? 'Change was not accepted')
      return res
    }
  })
]

const BY_NAME = new Map(TOOLS.map((t) => [t.name, t]))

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
    annotations: { readOnlyHint: t.readOnly, destructiveHint: !t.readOnly, idempotentHint: t.readOnly, openWorldHint: !t.readOnly }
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
    ctx.audit({ ...entry, outcome, detail: detail?.slice(0, 300) })
    return r
  }
  if (!t) return finish(errorResult(`Unknown tool ${name}`), 'error', 'unknown tool')
  if (ctx.settings().permissions[t.permission] !== true) {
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
    return finish({ content: [{ type: 'text', text: JSON.stringify(out, null, 2) }] }, 'ok')
  } catch (e) {
    const msg = (e as Error).message || String(e)
    return finish(errorResult(msg), e instanceof ToolError ? e.outcome : 'error', msg)
  }
}

