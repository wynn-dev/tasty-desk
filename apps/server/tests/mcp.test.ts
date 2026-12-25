import { request } from 'node:http'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, mock } from 'bun:test'
import { noLegReports, legReports } from '../../../packages/core/tests/orderReports'
import { Brokerage, mapOrder, mapPosition } from '@tasty-desk/core'
import { newYorkDate } from '@tasty-desk/core/pnl'
import type { AgentAuditEntry, AgentSettings, Order, OrderIntent, OrderRequest, Quote } from '@tasty-desk/core/types'
import { checkBearer, checkHost, checkOrigin, gateRequest, generateToken, loopbackHosts, maskToken } from '../src/mcp/security'
import { RateLimiter, checkInstrumentTypes, checkPremium } from '../src/mcp/guards'
import { callTool, listTools, type AgentEngine, type ApprovalAsk, type ToolContext, type TradingSession } from '../src/mcp/tools'
import { McpHandler } from '../src/mcp/server'
import type { EnginePrincipal } from '../src/orders/engine'
import type { IntentRow } from '../src/orders/intents'
import { device, fixture, rawOrder, type Fixture } from './fakeBroker'

const vi = { fn: mock }

const DEFAULTS: AgentSettings = {
  enabled: true,
  port: 7457,
  permissions: {
    'market:read': true,
    'account:read': true,
    'orders:read': true,
    'orders:preview': true,
    'orders:place': false,
    'orders:modify': false
  },
  requireApproval: true,
  maxNotional: 1000,
  allowedInstrumentTypes: ['Equity'],
  maxActionsPerMinute: 10,
  accounts: []
}

const limit = (price: number, qty = 1, symbol = 'AAPL'): OrderRequest => ({
  orderType: 'Limit',
  timeInForce: 'Day',
  price,
  priceEffect: 'Debit',
  legs: [{ instrumentType: 'Equity', symbol, quantity: qty, action: 'Buy to Open' }]
})

// ------------------------------------------------------------------ security

describe('bearer token', () => {
  const token = generateToken()

  it('makes 32-byte base64url tokens', () => {
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(generateToken()).not.toBe(token)
    expect(maskToken(token)).toBe(token.slice(-4))
  })

  it('accepts only the exact token', () => {
    expect(checkBearer(`Bearer ${token}`, token)).toBe(true)
    expect(checkBearer(`bearer ${token}`, token)).toBe(true)
    expect(checkBearer(`Bearer ${token}x`, token)).toBe(false)
    expect(checkBearer(`Bearer ${token.slice(0, -1)}`, token)).toBe(false)
    expect(checkBearer(`Bearer ${generateToken()}`, token)).toBe(false)
  })

  it('rejects missing, malformed and empty values', () => {
    expect(checkBearer(undefined, token)).toBe(false)
    expect(checkBearer('', token)).toBe(false)
    expect(checkBearer(token, token)).toBe(false)
    expect(checkBearer(`Basic ${token}`, token)).toBe(false)
    expect(checkBearer('Bearer ', token)).toBe(false)
    expect(checkBearer(`Bearer ${token}`, null)).toBe(false)
    expect(checkBearer('Bearer ', '')).toBe(false)
  })
})

describe('host and origin checks', () => {
  it('allows only listed hosts, or any when the list is null', () => {
    const allowed = loopbackHosts(7457)
    expect(checkHost('127.0.0.1:7457', allowed)).toBe(true)
    expect(checkHost('localhost:7457', allowed)).toBe(true)
    expect(checkHost('LOCALHOST:7457', allowed)).toBe(true)
    expect(checkHost('[::1]:7457', allowed)).toBe(true)
    expect(checkHost('127.0.0.1:7458', allowed)).toBe(false)
    expect(checkHost('127.0.0.1', allowed)).toBe(false)
    expect(checkHost('evil.example:7457', allowed)).toBe(false)
    expect(checkHost(undefined, allowed)).toBe(false)
    expect(checkHost('anything', null)).toBe(true)
  })

  it('allows no Origin or an allowed one', () => {
    const o = ['http://127.0.0.1:7457', 'https://desk.example.com']
    expect(checkOrigin(undefined, o)).toBe(true)
    expect(checkOrigin(null, o)).toBe(true)
    expect(checkOrigin('http://127.0.0.1:7457', o)).toBe(true)
    expect(checkOrigin('https://desk.example.com', o)).toBe(true)
    expect(checkOrigin('http://evil.example', o)).toBe(false)
    expect(checkOrigin('null', o)).toBe(false)
    expect(checkOrigin('https://127.0.0.1:7457', o)).toBe(false)
  })

  it('gates in order: host, origin, path, token, method', () => {
    const opts = { token: 'tok', allowedHosts: loopbackHosts(7457), allowedOrigins: ['http://127.0.0.1:7457'] }
    const ok = { method: 'POST', path: '/mcp', host: '127.0.0.1:7457', authorization: 'Bearer tok' }
    expect(gateRequest(ok, opts)).toBeNull()
    expect(gateRequest({ ...ok, host: 'evil:7457' }, opts)?.status).toBe(403)
    expect(gateRequest({ ...ok, origin: 'http://evil' }, opts)?.status).toBe(403)
    expect(gateRequest({ ...ok, path: '/other' }, opts)?.status).toBe(404)
    expect(gateRequest({ ...ok, authorization: null }, opts)?.status).toBe(401)
    expect(gateRequest({ ...ok, method: 'GET' }, opts)?.status).toBe(405)
    expect(gateRequest(ok, { ...opts, token: null })?.status).toBe(401)
  })
})

// ------------------------------------------------------------------ guards

describe('premium cap (renamed from "order value")', () => {
  it('checks the cap and explains what it is', () => {
    expect(checkPremium(1000, 1000)).toBeNull()
    expect(checkPremium(1000.01, 1000)).toMatch(/Net premium .* above the \$1000\.00 cap/)
    expect(checkPremium(Number.NaN, 1000)).toMatch(/cannot be computed/)
  })
})

describe('instrument types', () => {
  it('allows only listed types', () => {
    expect(checkInstrumentTypes(['Equity'], ['Equity'])).toBeNull()
    expect(checkInstrumentTypes(['Equity Option'], ['Equity'])).toMatch(/Equity Option/)
    expect(checkInstrumentTypes(['Equity'], [])).toMatch(/none/)
  })
})

describe('rate limiter', () => {
  it('allows N per rolling minute', () => {
    const r = new RateLimiter(() => 3)
    expect([r.take(0), r.take(1), r.take(2), r.take(3)]).toEqual([true, true, true, false])
    expect(r.take(59_999)).toBe(false)
    expect(r.take(60_000)).toBe(true)
    expect(r.take(60_001)).toBe(true)
    expect(r.take(60_002)).toBe(true)
    expect(r.take(60_003)).toBe(false)
  })
})

// ------------------------------------------------------------------ tools (real engine, fake broker)

interface Ctx {
  ctx: ToolContext
  f: Fixture
  approve: ReturnType<typeof vi.fn>
  audit: AgentAuditEntry[]
  settings: AgentSettings
  devices: Map<string, string[]>
}

let fx: Fixture | null = null
afterEach(() => {
  fx?.close()
  fx = null
})

function toolContext(over: Partial<AgentSettings> = {}): Ctx {
  const f = (fx = fixture())
  const settings: AgentSettings = { ...DEFAULTS, accounts: ['A1'], ...over, permissions: { ...DEFAULTS.permissions, ...(over.permissions ?? {}) } }
  const audit: AgentAuditEntry[] = []
  const devices = new Map<string, string[]>([['dev_owner', ['read', 'trade', 'modify']]])
  const limiter = new RateLimiter(() => settings.maxActionsPerMinute)
  // mirrors AgentService.principal(): fresh settings, account scope, approval by a still-valid device
  const principal: EnginePrincipal = {
    ref: { kind: 'agent', id: 'agent:test' },
    take: () => limiter.take(),
    owns: (r: IntentRow) => r.principal.id === 'agent:test',
    authorize: (r: IntentRow) => {
      if (!settings.accounts.includes(r.account)) throw new Error('account not enabled')
      if (settings.requireApproval) {
        if (r.review !== 'approved' || !r.approval) throw new Error('not approved')
        if (!devices.get(r.approval.deviceId)?.includes('trade')) throw new Error('The device that approved this was revoked')
      }
    }
  }
  const e = f.engine
  const engine: AgentEngine = {
    preview: (p) => e.preview(principal, p),
    prepareCancel: (p) => e.prepareCancel(principal, p),
    submit: (p, h) => e.submit(principal, p, h),
    get: (id) => e.get(principal, id),
    list: (a) => e.list({ account: a, principal: principal.ref }),
    row: (id) => e.row(id),
    premium: (id) => e.premium(id),
    tradingBlocked: () => e.tradingBlocked(),
    approveOnce: (row, ask) => e.approveOnce(row, ask)
  }
  const approve = vi.fn(async (_ask?: unknown, _signal?: unknown) => ({ approved: true, approvalId: 'ap1', deviceId: 'dev_owner' }))
  const session: TradingSession = {
    env: 'mock',
    search: async () => [],
    resolve: (s) => f.broker.resolve(s),
    chain: async () => ({ underlying: 'X', instrumentType: 'Equity Option', sharesPerContract: 100, expirations: [] }),
    accounts: () => f.broker.accounts,
    snapshot: (a) => ({ accountNumber: a, accounts: f.broker.accounts, positions: [], orders: [] }),
    todayOrders: async () => []
  }
  const ctx: ToolContext = {
    session: () => session,
    engine: () => engine,
    settings: () => settings,
    stillAdmitted: () => {},
    quotes: async (syms) => new Map<string, Quote>(syms.map((s) => [s, { bid: 99, ask: 100, last: 99.5 }])),
    approve: approve as unknown as ToolContext['approve'],
    audit: (x) => audit.push(x)
  }
  return { ctx, f, approve, audit, settings, devices }
}

const text = (r: { content: { text: string }[] }) => r.content[0].text
const json = (r: { content: { text: string }[] }) => JSON.parse(text(r))
const placing = { permissions: { ...DEFAULTS.permissions, 'orders:place': true } }

async function previewId(c: Ctx, order: OrderRequest = limit(100), accountNumber = 'A1') {
  const r = await callTool(c.ctx, 'preview_order', { accountNumber, order })
  expect(r.isError).toBeFalsy()
  return json(r).intentId as string
}

const names = (perms: AgentSettings['permissions']) => listTools(perms).map((t) => t.name)

describe('tool permissions', () => {
  it('lists only enabled tools', () => {
    const def = names(DEFAULTS.permissions)
    expect(def).toEqual(expect.arrayContaining(['search_symbols', 'get_quotes', 'get_option_chain', 'get_accounts', 'get_balances', 'get_positions', 'get_orders', 'preview_order', 'get_intent', 'list_intents']))
    expect(def).not.toContain('place_order')
    expect(def).not.toContain('cancel_order')
    expect(def).not.toContain('replace_order')
    const none = Object.fromEntries(Object.keys(DEFAULTS.permissions).map((k) => [k, false])) as AgentSettings['permissions']
    expect(names(none)).toEqual([])
    expect(names({ ...none, 'orders:place': true })).toEqual(['place_order'])
    expect(names({ ...none, 'orders:modify': true }).sort()).toEqual(['cancel_order', 'preview_replace', 'replace_order'])
    for (const t of listTools(DEFAULTS.permissions)) expect(t.inputSchema.type).toBe('object')
  })

  it('get_positions keeps market value and omits only unknown cost and profit', async () => {
    const { ctx } = toolContext()
    const stock = { 'account-number': 'A1', symbol: 'AMD', 'instrument-type': 'Equity', quantity: '10', 'quantity-direction': 'Long' }
    const positions = [undefined, '0', '100'].map((price) => ({ ...mapPosition({ ...stock, 'average-open-price': price }), streamerSymbol: 'AMD' }))
    const snapshot = ctx.session().snapshot('A1')
    ctx.session().snapshot = () => ({ ...snapshot, positions })
    const [missing, zero, complete] = json(await callTool(ctx, 'get_positions', { accountNumber: 'A1' }))
    expect(missing).toMatchObject({ mark: 99.5, marketValue: 995, quantity: 10 })
    expect(missing).not.toHaveProperty('averageOpenPrice')
    expect(missing).not.toHaveProperty('unrealizedPnl')
    expect(zero).toMatchObject({ averageOpenPrice: 0, unrealizedPnl: 995 })
    expect(complete).toMatchObject({ averageOpenPrice: 100, unrealizedPnl: -5 })
  })

  it('counts only what was realized today, and gives that of closed positions with the balances', async () => {
    const { ctx } = toolContext()
    const stock = { 'account-number': 'A1', symbol: 'AMD', 'instrument-type': 'Equity', quantity: '10', 'quantity-direction': 'Long', 'realized-day-gain': '25', 'realized-day-gain-effect': 'Credit' }
    const today = newYorkDate(Date.now())
    const positions = ['2020-01-02', today].map((date) => mapPosition({ ...stock, 'realized-day-gain-date': date }))
    const snapshot = ctx.session().snapshot('A1')
    const gains = [{ symbol: 'MSFT', realizedDayGain: 40, realizedDayGainDate: today }]
    const tell = (complete: boolean) => (ctx.session().snapshot = () => ({ ...snapshot, positions, closedToday: { gains, complete } }))
    tell(true)
    expect(json(await callTool(ctx, 'get_positions', { accountNumber: 'A1' })).map((p: any) => [p.symbol, p.realizedDayGain])).toEqual([['AMD', 0], ['AMD', 25]])
    expect(json(await callTool(ctx, 'get_balances', { accountNumber: 'A1' })).closedPositionsRealizedToday).toBe(40)
    tell(false)
    expect(json(await callTool(ctx, 'get_balances', { accountNumber: 'A1' })).closedPositionsRealizedToday).toBeNull()
  })

  it('get_positions keeps the mark but omits value and P&L without a contract size', async () => {
    const { ctx } = toolContext()
    const call = { 'account-number': 'A1', symbol: 'SPY   270115C00670000', 'instrument-type': 'Equity Option', quantity: '2', 'quantity-direction': 'Long', 'average-open-price': '100' }
    const positions = [undefined, '100'].map((multiplier) => ({ ...mapPosition({ ...call, multiplier }), streamerSymbol: '.SPY270115C670' }))
    const snapshot = ctx.session().snapshot('A1')
    ctx.session().snapshot = () => ({ ...snapshot, positions })
    const [missing, complete] = json(await callTool(ctx, 'get_positions', { accountNumber: 'A1' }))
    expect(missing).toMatchObject({ mark: 99.5, averageOpenPrice: 100, quantity: 2 })
    for (const key of ['multiplier', 'marketValue', 'unrealizedPnl']) expect(missing).not.toHaveProperty(key)
    expect(complete).toMatchObject({ multiplier: 100, marketValue: 19900, unrealizedPnl: -100 })
  })

  it('get_orders keeps an order without a readable type cancellable alongside a complete one', async () => {
    const { ctx } = toolContext()
    const snapshot = ctx.session().snapshot('A1')
    const report = (id: number, type?: unknown) => mapOrder({
      id, 'account-number': 'A1', status: 'Live', 'order-type': type, 'time-in-force': 'Day', price: 21, 'price-effect': 'Debit',
      cancellable: true, editable: true, legs: [{ symbol: 'AMD', 'instrument-type': 'Equity', action: 'Buy to Open', quantity: 10, 'remaining-quantity': 5 }]
    })
    ctx.session().snapshot = () => ({ ...snapshot, orders: [report(1), report(2, {}), report(3, 'Limit')] })
    const [missing, unreadable, other] = json(await callTool(ctx, 'get_orders', { accountNumber: 'A1' }))
    for (const o of [missing, unreadable]) {
      expect(o).not.toHaveProperty('orderType')
      expect(o).toMatchObject({ status: 'Live', price: 21, editable: false, cancellable: true })
      expect(o.legs[0].remainingQuantity).toBe(5)
    }
    expect(other).toMatchObject({ id: '3', orderType: 'Limit', editable: true, cancellable: true })
  })

  for (const { how, replacement, order, other } of noLegReports) {
    it(`get_orders keeps both cancels with legs ${how}, replacement ${replacement}`, async () => {
      const { ctx } = toolContext()
      const snapshot = ctx.session().snapshot('A1')
      ctx.session().snapshot = () => ({ ...snapshot, orders: [order, other] })
      expect(json(await callTool(ctx, 'get_orders', { accountNumber: 'A1' }))).toMatchObject([
        { id: '81', legs: [], uncertain: 'legs unknown', status: 'Live, unconfirmed', editable: false, cancellable: true },
        { id: '80', status: replacement ? expect.stringContaining('change #81 unconfirmed') : 'Live', cancellable: true }
      ])
    })
  }

  it('saves both legs even when the first instrument type is missing or unreadable', () => {
    const { f } = toolContext()
    const leg = { action: 'Buy to Open', quantity: 1 }
    for (const [id, type] of [[83, undefined], [84, {}]] as const) {
      const o = mapOrder({ id, 'account-number': 'A1', status: 'Live', legs: [
        { ...leg, symbol: 'AMD', 'instrument-type': type }, { ...leg, symbol: 'INTC', 'instrument-type': 'Equity' }
      ] })
      f.engine.reconciler.learn('A1', o)
      expect(f.engine.intents.legs('mock', 'A1', o.id)).toMatchObject([{ symbol: 'AMD', instrumentType: '' }, { symbol: 'INTC', instrumentType: 'Equity' }])
    }
  })

  for (const { field, how, order, other } of legReports) {
    it(`get_orders keeps both orders when ${field} is ${how}`, async () => {
      const { ctx } = toolContext()
      const snapshot = ctx.session().snapshot('A1')
      const list = async (...orders: Order[]) => {
        ctx.session().snapshot = () => ({ ...snapshot, orders })
        return json(await callTool(ctx, 'get_orders', { accountNumber: 'A1' }))
      }
      const [incomplete, complete] = await list(order, other)
      expect(complete).toEqual((await list(other))[0])
      expect(incomplete).toMatchObject({ id: '81', editable: false, cancellable: true, status: expect.stringContaining('unconfirmed') })
      expect(incomplete.legs[0].action).toBe(order.legs[0]!.action)
      expect(incomplete.legs[0].symbol).toBe(order.legs[0]!.symbol)
    })
  }

  it('get_orders keeps the fill quantity without inventing a price', async () => {
    const { ctx } = toolContext()
    ctx.session().todayOrders = async () => [mapOrder({ id: 1, status: 'Filled', legs: [{ symbol: 'AMD', action: 'Buy to Open', quantity: 10, fills: [{ quantity: 10 }] }] })]
    const [order] = json(await callTool(ctx, 'get_orders', { accountNumber: 'A1', status: 'today' }))
    expect(order.legs[0].fills).toEqual([{ quantity: 10 }])
  })

  it('M20: get_orders says for which leg the fill prices are partial', async () => {
    const c = toolContext()
    const leg = (symbol: string, prices: number[]) => ({ instrumentType: 'Equity' as const, symbol, action: 'Buy to Open' as const, quantity: 2, remainingQuantity: 0, fills: prices.map((price) => ({ price, quantity: 1 })) })
    const order = { id: '1', accountNumber: 'A1', status: 'Filled', orderType: 'Limit', timeInForce: 'Day', legs: [leg('AAPL', [100]), leg('MSFT', [1, 3])], cancellable: false, editable: false } as Order
    c.ctx.session().todayOrders = async () => [order]
    const [aapl, msft] = json(await callTool(c.ctx, 'get_orders', { accountNumber: 'A1', status: 'today' }))[0].legs
    expect(aapl.fillsNote).toMatch(/^Partial fill prices: the fills listed cover 1 of the 2 filled/)
    expect(aapl.fills).toEqual([{ price: 100, quantity: 1 }])
    expect(msft.fillsNote).toBeUndefined()
  })

  it.each([false, true])('get_orders keeps the original when a replacement has no status and does not say the change ended (changed by this agent: %s)', async (own) => {
    const { ctx } = toolContext()
    const uncertain = 'one has no status'
    const snapshot = ctx.session().snapshot('A1')
    const original: Order = { ...limit(1), id: '1', accountNumber: 'A1', underlying: 'AAPL', status: 'Live', cancellable: true, editable: true }
    const change = { ...original, id: '2', replacesOrderId: '1', status: undefined, uncertain, cancellable: false, editable: false }
    ctx.session().snapshot = () => ({ ...snapshot, orders: [original, change] })
    ctx.session().todayOrders = async () => [original, change]
    if (own) ctx.engine().list = () => [{ id: 'c', accountNumber: 'A1', operation: 'replace', outcome: 'accepted', targetOrderId: '1', broker: { orderId: '2', orders: [{ id: '2', uncertain }] } } as unknown as OrderIntent]
    for (const status of ['working', 'today']) {
      const orders = json(await callTool(ctx, 'get_orders', { accountNumber: 'A1', status }))
      expect(orders).toMatchObject([{ id: '1', status: 'Not known whether it still works · change #2 unconfirmed', cancellable: true }, { id: '2', status: 'Status unknown, unconfirmed' }])
    }
  })

  it('says the same of a working order in both lists when its last report leaves out whether it can be cancelled', async () => {
    const { ctx } = toolContext()
    const report: Record<string, unknown> = rawOrder({ cancellable: undefined })
    const b = new Brokerage({ env: 'mock', transport: { request: async () => ({ data: { items: [report] } }), accessToken: async () => '', close() {} }, streamerUrl: '', onStatus() {}, onAccount() {} } as any)
    const store = (b as any).newStore('A1')
    Object.assign(b, { ready: true, store: () => store })
    ctx.session().todayOrders = () => b.todayOrders('A1')
    ctx.session().snapshot = () => store.snapshot()
    for (const [cancellable, can] of [[undefined, true], [false, false], [undefined, false], [true, true]]) {
      Object.assign(report, { cancellable, 'updated-at': (report['updated-at'] as number) + 1 })
      for (const status of ['today', 'working']) expect(json(await callTool(ctx, 'get_orders', { accountNumber: 'A1', status }))).toMatchObject([{ status: 'Live', cancellable: can }])
    }
    store.dispose()
  })

  for (const ended of ['Live', 'Filled', 'Cancelled'] as const)
    it(`get_orders: an order whose end is late is not "working" once tastytrade took on its replacement, which is ${ended}`, async () => {
      const c = toolContext()
      const order = (id: string, status: string, over: Partial<Order> = {}) =>
        ({ id, accountNumber: 'A1', status, orderType: 'Limit', timeInForce: 'Day', legs: [{ instrumentType: 'Equity', symbol: 'AAPL', action: 'Buy to Open', quantity: 2, remainingQuantity: status === 'Filled' ? 0 : 2, fills: [] }], cancellable: true, editable: true, ...over }) as Order
      const orders = [order('1', 'Live'), order('2', ended, { replacesOrderId: '1' }), order('3', 'Live')]
      const s = c.ctx.session()
      const snapshot = s.snapshot
      s.snapshot = (a) => ({ ...snapshot(a), orders })
      s.todayOrders = async () => orders
      const list = async (status: string) => json(await callTool(c.ctx, 'get_orders', { accountNumber: 'A1', status }))
      const get = async (status: string) => Object.fromEntries((await list(status)).map((o: Order) => [o.id, o.status]))
      const replaced = 'Replaced by #2 · its end and any last fills not reported yet'
      // of one that was cancelled nothing says that it ever worked, so the first may still
      const unsure = 'Not known whether it still works: it was changed to #2, which ended'
      expect(await get('working')).toEqual(ended === 'Live' ? { 2: 'Live', 3: 'Live' } : ended === 'Filled' ? { 3: 'Live' } : { 1: unsure, 3: 'Live' })
      expect(await get('today')).toEqual({ 1: ended === 'Cancelled' ? unsure : replaced, 2: ended, 3: 'Live' })
      // one that was replaced can't be cancelled or changed; one that may still work can
      const [first] = await list('today')
      const may = ended === 'Cancelled'
      expect({ cancellable: first.cancellable, editable: first.editable }).toEqual({ cancellable: may, editable: may })
    })

  it('get_orders lists the leg that a report leaves out, with what is known of it', async () => {
    const c = toolContext()
    const leg = (symbol: string, price: number) => ({ instrumentType: 'Equity' as const, symbol, action: 'Buy to Open' as const, quantity: 2, remainingQuantity: 0, fills: [{ price, quantity: 2 }] })
    const [a, b] = [leg('AAPL', 100), leg('MSFT', 1)]
    const order = { id: '1', accountNumber: 'A1', status: 'Filled', orderType: 'Limit', timeInForce: 'Day', legs: [a, b], cancellable: false, editable: false } as Order
    const { fills: _f, remainingQuantity: _r, ...known } = b
    let now = order
    c.ctx.session().todayOrders = async () => [now]
    const read = async () => json(await callTool(c.ctx, 'get_orders', { accountNumber: 'A1', status: 'today' }))[0]
    expect((await read()).legs).toEqual([a, b])
    now = { ...order, legs: [a], uncertain: 'one leaves out Buy to Open MSFT', missingLegs: [{ ...known, filled: 1 }] }
    expect(await read()).toMatchObject({ status: 'Filled, unconfirmed', legs: [a, { symbol: 'MSFT', action: 'Buy to Open', quantity: 2, filled: 1, fillsNote: expect.stringMatching(/leaves this leg out: its fill prices are not known/) }] })
  })

  it('get_orders does not call a leg left out that its report listed without its action', async () => {
    const c = toolContext()
    const known = { instrumentType: 'Equity' as const, symbol: 'MSFT', action: 'Buy to Open' as const, quantity: 10 }
    // the account's record has named it (`identified`)
    const listed = { ...known, remainingQuantity: 6, fills: [{ price: 5, quantity: 4 }] }
    c.ctx.session().todayOrders = async () => [{ id: '1', accountNumber: 'A1', status: 'Live', orderType: 'Limit', timeInForce: 'Day', legs: [listed], uncertain: "one can't be read (legs)", missingLegs: [known], cancellable: false, editable: false } as unknown as Order]
    expect(json(await callTool(c.ctx, 'get_orders', { accountNumber: 'A1', status: 'today' }))[0].legs).toEqual([listed])
  })

  it('get_orders: beside a replacement that is unconfirmed, the order before it is listed, and not said to be replaced by one that ended', async () => {
    const c = toolContext()
    const order = (id: string, over: Partial<Order> = {}) =>
      ({ id, accountNumber: 'A1', status: 'Live', orderType: 'Limit', timeInForce: 'Day', legs: [{ instrumentType: 'Equity', symbol: 'AAPL', action: 'Buy to Open', quantity: 2, remainingQuantity: 2, fills: [] }], cancellable: true, editable: true, ...over }) as Order
    const s = c.ctx.session()
    const snapshot = s.snapshot
    s.snapshot = (a) => ({ ...snapshot(a), orders: [order('1'), order('2', { replacesOrderId: '1', uncertain: 'the last list of live orders leaves it out' })] })
    const listed = json(await callTool(c.ctx, 'get_orders', { accountNumber: 'A1', status: 'working' }))
    expect(listed.map((o: Order) => o.status)).toEqual(['Not known whether it still works · change #2 unconfirmed', 'Live, unconfirmed'])
  })

  it('re-checks on call and audits the denial', async () => {
    const c = toolContext()
    const r = await callTool(c.ctx, 'place_order', { intentId: 'x', accountNumber: 'A1' })
    expect(r.isError).toBe(true)
    expect(text(r)).toMatch(/Permission denied: orders:place/)
    expect(c.f.broker.transmits).toHaveLength(0)
    expect(c.audit[0]).toMatchObject({ tool: 'place_order', outcome: 'denied', permission: 'orders:place' })
  })

  it('rejects unknown tools and bad arguments', async () => {
    const c = toolContext()
    expect((await callTool(c.ctx, 'nope', {})).isError).toBe(true)
    expect((await callTool(c.ctx, 'get_quotes', { symbols: [] })).isError).toBe(true)
    expect((await callTool(c.ctx, 'get_quotes', { symbols: Array.from({ length: 51 }, (_, i) => `S${i}`) })).isError).toBe(true)
    // every account tool needs an explicit account
    expect(text(await callTool(c.ctx, 'get_balances', {}))).toMatch(/accountNumber/)
  })

  it('agents only see and use accounts the owner enabled', async () => {
    const c = toolContext({ ...placing, accounts: ['A1'] })
    expect(json(await callTool(c.ctx, 'get_accounts', {})).accounts.map((a: { accountNumber: string }) => a.accountNumber)).toEqual(['A1'])
    const r = await callTool(c.ctx, 'preview_order', { accountNumber: 'B2', order: limit(1) })
    expect(r.isError).toBe(true)
    expect(text(r)).toMatch(/not enabled for agents/)
    expect(text(await callTool(c.ctx, 'get_positions', { accountNumber: 'B2' }))).toMatch(/not enabled/)
  })
})

describe('preview_order / place_order', () => {
  it('preview returns an intent id and the frozen request; nothing is sent', async () => {
    const c = toolContext()
    const r = json(await callTool(c.ctx, 'preview_order', { accountNumber: 'A1', order: limit(100, 2) }))
    expect(r.intentId).toBeTruthy()
    expect(r.request['external-identifier']).toBe(`td-${r.intentId}`)
    expect(r.agentLimits).toMatchObject({ ok: true, netPremium: 200 })
    expect(c.f.broker.transmits).toHaveLength(0)
  })

  it('refuses a quantity or price too small to send, and says why', async () => {
    const c = toolContext(placing)
    for (const [order, why] of [
      [limit(100, 0.000000001), /Quantity for AAPL is too small/],
      [limit(0.000000001), /Limit price is too small/]
    ] as const) {
      const r = await callTool(c.ctx, 'preview_order', { accountNumber: 'A1', order })
      expect(r.isError).toBe(true)
      expect(text(r)).toMatch(why)
    }
    expect(c.f.broker.dryRuns).toHaveLength(0)
  })

  it('refuses above the premium cap without asking', async () => {
    const c = toolContext(placing)
    const id = await previewId(c, limit(200, 10))
    const r = await callTool(c.ctx, 'place_order', { intentId: id, accountNumber: 'A1' })
    expect(r.isError).toBe(true)
    expect(text(r)).toMatch(/above the \$1000\.00 cap/)
    expect(c.approve).not.toHaveBeenCalled()
    expect(c.f.broker.transmits).toHaveLength(0)
    expect(c.audit.at(-1)?.outcome).toBe('denied')
  })

  it('refuses disallowed instrument types', async () => {
    const c = toolContext(placing)
    const opt: OrderRequest = { ...limit(1), legs: [{ instrumentType: 'Equity Option', symbol: 'AAPL  261218C00200000', quantity: 1, action: 'Buy to Open' }] }
    const id = await previewId(c, opt)
    expect(text(await callTool(c.ctx, 'place_order', { intentId: id, accountNumber: 'A1' }))).toMatch(/may not trade Equity Option/)
    expect(c.approve).not.toHaveBeenCalled()
  })

  it('values market orders at a fresh ask and refuses stale quotes (finding #9)', async () => {
    const c = toolContext(placing)
    const mkt: OrderRequest = { orderType: 'Market', timeInForce: 'Day', legs: [{ instrumentType: 'Equity', symbol: 'A', quantity: 11, action: 'Buy to Open' }] }
    const id = await previewId(c, mkt)
    c.f.quotes.set('A:ask', { reason: 'stale', ageMs: 30_000 })
    expect(text(await callTool(c.ctx, 'place_order', { intentId: id, accountNumber: 'A1' }))).toMatch(/No fresh ask/)
    c.f.quotes.set('A:ask', { price: 100, ageMs: 10 })
    expect(text(await callTool(c.ctx, 'place_order', { intentId: id, accountNumber: 'A1' }))).toMatch(/\$1100\.00/)
    expect(c.approve).not.toHaveBeenCalled()
  })

  it('re-checks a market quote after the approval', async () => {
    const c = toolContext(placing)
    const mkt: OrderRequest = { orderType: 'Market', timeInForce: 'Day', legs: [{ instrumentType: 'Equity', symbol: 'A', quantity: 1, action: 'Buy to Open' }] }
    const id = await previewId(c, mkt)
    c.f.quotes.set('A:ask', { price: 100, ageMs: 10 })
    c.approve.mockImplementationOnce(async () => {
      c.f.quotes.set('A:ask', { reason: 'disconnected' })
      return { approved: true, approvalId: 'a', deviceId: 'dev_owner' }
    })
    const r = await callTool(c.ctx, 'place_order', { intentId: id, accountNumber: 'A1' })
    expect(r.isError).toBe(true)
    expect(c.f.broker.transmits).toHaveLength(0)
  })

  it('values the premium at the final dispatch boundary, after the token and broker lookups (H5)', async () => {
    const c = toolContext(placing)
    const mkt: OrderRequest = { orderType: 'Market', timeInForce: 'Day', legs: [{ instrumentType: 'Equity', symbol: 'A', quantity: 1, action: 'Buy to Open' }] }
    const id = await previewId(c, mkt)
    c.f.quotes.set('A:ask', { price: 100, ageMs: 10 })
    c.f.broker.prepare = async () => {
      await new Promise((r) => setTimeout(r, 10))
      c.f.quotes.set('A:ask', { reason: 'stale', ageMs: 9000 })
    }
    const r = await callTool(c.ctx, 'place_order', { intentId: id, accountNumber: 'A1' })
    expect(r.isError).toBe(true)
    expect(text(r)).toMatch(/No fresh ask/)
    expect(c.f.broker.transmits).toHaveLength(0)
  })

  it('obeys read-only before asking', async () => {
    const c = toolContext(placing)
    const id = await previewId(c)
    c.f.readOnly.on = true
    const r = await callTool(c.ctx, 'place_order', { intentId: id, accountNumber: 'A1' })
    expect(text(r)).toMatch(/Read-only/)
    expect(c.approve).not.toHaveBeenCalled()
    expect(c.f.broker.transmits).toHaveLength(0)
  })

  it('sends only after approval of that exact intent, once', async () => {
    const c = toolContext(placing)
    const id = await previewId(c, limit(100, 2))
    const r = await callTool(c.ctx, 'place_order', { intentId: id, accountNumber: 'A1' })
    expect(r.isError).toBeUndefined()
    expect(json(r).outcome).toBe('accepted')
    expect(c.approve).toHaveBeenCalledTimes(1)
    const ask = (c.approve.mock.calls[0] as unknown as [ApprovalAsk])[0]
    expect(ask).toMatchObject({ intentId: id, accountNumber: 'A1', operation: 'place' })
    expect(ask.lines.join('\n')).toMatch(/Buy to Open 2 AAPL/)
    expect(c.f.broker.transmits).toHaveLength(1)
    expect(c.audit.at(-1)?.outcome).toBe('ok')
  })

  it('a dropped reply retried with the same intent id never sends twice, and concurrent retries share one approval', async () => {
    const c = toolContext(placing)
    const id = await previewId(c)
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    c.approve.mockImplementationOnce(async () => {
      await gate
      return { approved: true, approvalId: 'a', deviceId: 'dev_owner' }
    })
    const a = callTool(c.ctx, 'place_order', { intentId: id, accountNumber: 'A1' })
    const b = callTool(c.ctx, 'place_order', { intentId: id, accountNumber: 'A1' })
    release()
    const [ra, rb] = await Promise.all([a, b])
    // one call sent it; the other lost the claim and saw it in flight (or done)
    const outs = [json(ra).outcome, json(rb).outcome]
    expect(outs).toContain('accepted')
    expect(outs.every((o) => o === 'accepted' || o === 'pending')).toBe(true)
    expect(c.approve).toHaveBeenCalledTimes(1)
    const rc = await callTool(c.ctx, 'place_order', { intentId: id, accountNumber: 'A1' })
    expect(json(rc).outcome).toBe('accepted')
    expect(c.f.broker.transmits).toHaveLength(1)
  })

  it('approval revoked mid-flight (approving device loses the permission) sends nothing', async () => {
    const c = toolContext(placing)
    const id = await previewId(c)
    c.approve.mockImplementationOnce(async () => {
      c.devices.set('dev_owner', ['read'])
      return { approved: true, approvalId: 'a', deviceId: 'dev_owner' }
    })
    const r = await callTool(c.ctx, 'place_order', { intentId: id, accountNumber: 'A1' })
    expect(r.isError).toBe(true)
    expect(text(r)).toMatch(/revoked/)
    expect(c.f.broker.transmits).toHaveLength(0)
  })

  it('does not send when rejected, and a rejected intent stays rejected', async () => {
    const c = toolContext(placing)
    const id = await previewId(c)
    c.approve.mockResolvedValueOnce({ approved: false, approvalId: 'a' })
    const r = await callTool(c.ctx, 'place_order', { intentId: id, accountNumber: 'A1' })
    expect(r.isError).toBe(true)
    expect(c.audit.at(-1)?.outcome).toBe('rejected')
    expect(json(await callTool(c.ctx, 'get_intent', { intentId: id })).outcome).toBe('denied')
    expect((await callTool(c.ctx, 'place_order', { intentId: id, accountNumber: 'A1' })).isError).toBe(true)
    expect(c.approve).toHaveBeenCalledTimes(1)
    expect(c.f.broker.transmits).toHaveLength(0)
  })

  it('skips the prompt only when approval is turned off', async () => {
    const c = toolContext({ ...placing, requireApproval: false })
    const id = await previewId(c)
    await callTool(c.ctx, 'place_order', { intentId: id, accountNumber: 'A1' })
    expect(c.approve).not.toHaveBeenCalled()
    expect(c.f.broker.transmits).toHaveLength(1)
  })

  it('names the account: an intent cannot be placed into another account', async () => {
    const c = toolContext({ ...placing, accounts: ['A1', 'B2'] })
    const id = await previewId(c, limit(1), 'A1')
    expect(text(await callTool(c.ctx, 'place_order', { intentId: id, accountNumber: 'B2' }))).toMatch(/is for account A1/)
    expect(c.f.broker.transmits).toHaveLength(0)
  })

  it('rate-limits order actions', async () => {
    const c = toolContext({ ...placing, requireApproval: false, maxActionsPerMinute: 3 })
    const results = []
    for (let i = 0; i < 4; i++) results.push(await callTool(c.ctx, 'place_order', { intentId: await previewId(c, limit(1)), accountNumber: 'A1' }))
    expect(results.map((r) => !!r.isError)).toEqual([false, false, false, true])
    expect(text(results[3])).toMatch(/Rate limit/)
    expect(c.f.broker.transmits).toHaveLength(3)
  })

  it('cancel_order is idempotent on requestId', async () => {
    const c = toolContext({ ...placing, requireApproval: false, permissions: { ...DEFAULTS.permissions, 'orders:modify': true } })
    const held = c.f.broker.hold('A1')
    const a = json(await callTool(c.ctx, 'cancel_order', { accountNumber: 'A1', orderId: String(held.id), requestId: 'req-00000001' }))
    const b = json(await callTool(c.ctx, 'cancel_order', { accountNumber: 'A1', orderId: String(held.id), requestId: 'req-00000001' }))
    expect(a.intentId).toBe(b.intentId)
    expect(c.f.broker.transmits.filter((t) => t.kind === 'cancel')).toHaveLength(1)
  })

  it('cancel_order refuses a requestId already bound to another target (C1)', async () => {
    const c = toolContext({ ...placing, requireApproval: false, permissions: { ...DEFAULTS.permissions, 'orders:modify': true }, accounts: ['A1', 'B2'] })
    const one = c.f.broker.hold('A1')
    const two = c.f.broker.hold('B2')
    json(await callTool(c.ctx, 'cancel_order', { accountNumber: 'A1', orderId: String(one.id), requestId: 'req-00000002' }))
    const r = await callTool(c.ctx, 'cancel_order', { accountNumber: 'B2', orderId: String(two.id), requestId: 'req-00000002' })
    expect(r.isError).toBe(true)
    expect(text(r)).toMatch(/different request/)
    expect(c.f.broker.transmits.filter((t) => t.kind === 'cancel')).toHaveLength(1)
    expect(c.f.broker.transmits.every((t) => t.account === 'A1')).toBe(true)
  })

  it('cancel_order tells the agent what is known of the order, not a failed connection or a bare rejection', async () => {
    const c = toolContext({ ...placing, requireApproval: false, permissions: { ...DEFAULTS.permissions, 'orders:modify': true } })
    const cancel = (raw: { id: number }, requestId: string) => callTool(c.ctx, 'cancel_order', { accountNumber: 'A1', orderId: String(raw.id), requestId })
    const live = c.f.broker.hold('A1')
    c.f.broker.script = () => ({ kind: 'acknowledged', orderId: String(live.id), orders: [] })
    const answered = json(await cancel(live, 'req-00000005'))
    expect(answered.outcome).toBe('unknown')
    expect(answered.note).toMatch(/answered the cancel, but the order does not show/)
    expect(answered.note).not.toMatch(/connection/)
    // what the owner may cancel again is not the agent's to see
    expect((await c.f.engine.recheck(answered.intentId)).cancelAgain).toEqual([{ orders: [String(live.id)] }])
    for (const [tool, args] of [['get_intent', { intentId: answered.intentId }], ['list_intents', {}]] as const) {
      const shown = text(await callTool(c.ctx, tool, args))
      expect(shown).toContain(answered.intentId)
      expect(shown).not.toContain('cancelAgain')
    }
    const filling = c.f.broker.hold('A1')
    c.f.broker.script = () => {
      c.f.broker.store('A1').observeOrder({ ...c.f.broker.store('A1').order(String(filling.id))!, status: 'Filled' })
      return { kind: 'rejected', status: 422, errors: [], message: 'Order is not cancellable' }
    }
    expect(text(await cancel(filling, 'req-00000006'))).toMatch(/not cancellable.*result is "filled"/)
    c.f.broker.script = () => ({ kind: 'rejected', status: 422, errors: [], message: 'Order is not cancellable' })
    expect(text(await cancel(c.f.broker.hold('A1'), 'req-00000007'))).toMatch(/may just have filled: call get_intent/)
    // partly filled and still working, or being cancelled
    const leg = { 'instrument-type': 'Equity', symbol: 'AAPL', quantity: '10', 'remaining-quantity': '6', action: 'Buy to Open', fills: [] }
    for (const [status, requestId] of [['Live', 'req-00000008'], ['Cancel Requested', 'req-00000009']]) {
      const part = c.f.broker.hold('A1', { status, legs: [leg] })
      expect(text(await cancel(part, requestId))).toContain(`Order ${part.id} is ${status} with 4 of 10 filled`)
    }
  })

  it('cancel_order on a group that ended mixed says what each order did, and speaks of a fill only when there is one', async () => {
    const c = toolContext({ ...placing, requireApproval: false, permissions: { ...DEFAULTS.permissions, 'orders:modify': true } })
    const ends = async (complexOrderId: string, statuses: string[], requestId: string) => {
      const orders = statuses.map(() => c.f.broker.hold('A1', { 'complex-order-id': complexOrderId, 'complex-order-tag': 'OCO::order' }))
      c.f.broker.script = () => {
        orders.forEach((raw, k) => c.f.broker.store('A1').observeOrder({ ...c.f.broker.store('A1').order(String(raw.id))!, status: statuses[k] as 'Filled' }))
        return { kind: 'acknowledged', orderId: complexOrderId, orders: [] }
      }
      const r = json(await callTool(c.ctx, 'cancel_order', { accountNumber: 'A1', complexOrderId, requestId }))
      return { note: r.note as string, ids: orders.map((o) => String(o.id)) }
    }
    const none = await ends('91', ['Cancelled', 'Expired'], 'req-00000010')
    expect(none.note).toContain(`#${none.ids[0]} Cancelled`)
    expect(none.note).toContain(`#${none.ids[1]} Expired`)
    expect(none.note).not.toMatch(/fill/i)
    const one = await ends('92', ['Cancelled', 'Filled'], 'req-00000011')
    expect(one.note).toMatch(/filled 1 of 1.*positions/)
  })

  it("an agent's cancel waiting for approval does not hold up the owner's; approved too late, it is not sent", async () => {
    const c = toolContext({ ...placing, permissions: { ...DEFAULTS.permissions, 'orders:modify': true } })
    const held = c.f.broker.hold('A1')
    let owner: { outcome: string } | Error | undefined
    c.approve.mockImplementationOnce(async () => {
      owner = await c.f.engine.cancel(device('dev_owner'), { accountNumber: 'A1', orderId: String(held.id), clientRequestId: 'owner' }).catch((e: Error) => e)
      return { approved: true, approvalId: 'a', deviceId: 'dev_owner' }
    })
    const r = await callTool(c.ctx, 'cancel_order', { accountNumber: 'A1', orderId: String(held.id), requestId: 'req-00000003' })
    expect(owner).toMatchObject({ outcome: 'accepted' })
    expect(r.isError).toBe(true)
    expect(text(r)).toMatch(/already being cancelled.*accepted by tastytrade/)
    expect(c.f.broker.transmits.filter((t) => t.kind === 'cancel')).toHaveLength(1)
    // a cancel asked for after that does not bother the owner for an approval
    const again = await callTool(c.ctx, 'cancel_order', { accountNumber: 'A1', orderId: String(held.id), requestId: 'req-00000004' })
    expect(text(again)).toMatch(/already being cancelled/)
    expect(c.approve).toHaveBeenCalledTimes(1)
  })
})

// ------------------------------------------------------------------ HTTP

describe('HTTP endpoint', () => {
  const token = generateToken()
  const own = toolContext()
  fx = null // this describe closes its own fixture
  const { ctx, settings } = own
  let port = 0
  const handler = new McpHandler({
    token: () => token,
    permissions: () => settings.permissions,
    context: () => ctx,
    version: 'test',
    allowedHosts: () => loopbackHosts(port),
    allowedOrigins: () => [`http://127.0.0.1:${port}`]
  })
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: (req) => handler.handle(req) })
  port = server.port!
  const url = `http://127.0.0.1:${port}/mcp`
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}` }
  const rpc = (method: string, params: unknown, h: Record<string, string> = headers) =>
    fetch(url, { method: 'POST', headers: h, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })

  beforeAll(() => {})
  afterAll(() => {
    server.stop(true)
    own.f.close()
  })
  beforeEach(() => {
    settings.permissions = { ...DEFAULTS.permissions }
  })

  it('initializes and lists tools', async () => {
    const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } })
    expect(init.status).toBe(200)
    expect((await init.json()).result.serverInfo.name).toBe('tasty-desk')
    const list = await (await rpc('tools/list', {})).json()
    const names = list.result.tools.map((t: { name: string }) => t.name)
    expect(names).toContain('get_quotes')
    expect(names).not.toContain('place_order')
  })

  it('returns 401 without the right token', async () => {
    const { authorization: _a, ...noAuth } = headers
    expect((await rpc('tools/list', {}, noAuth)).status).toBe(401)
    expect((await rpc('tools/list', {}, { ...headers, authorization: 'Bearer nope' })).status).toBe(401)
  })

  it('returns 403 for a foreign Host or Origin', async () => {
    const status = (h: Record<string, string>) =>
      new Promise<number>((resolve, reject) => {
        const req = request({ host: '127.0.0.1', port, path: '/mcp', method: 'POST', headers: { ...headers, ...h } }, (res) => {
          res.resume()
          resolve(res.statusCode ?? 0)
        })
        req.on('error', reject)
        req.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }))
      })
    expect(await status({ host: `evil.example:${port}` })).toBe(403)
    expect(await status({ origin: 'http://evil.example' })).toBe(403)
    expect(await status({})).toBe(200)
  })

  it('refuses big bodies', async () => {
    const r = await fetch(url, { method: 'POST', headers, body: JSON.stringify({ x: 'a'.repeat(300 * 1024) }) })
    expect(r.status).toBe(413)
  })

  it('returns a tool error for a disabled permission', async () => {
    settings.permissions['market:read'] = false
    const r = await (await rpc('tools/call', { name: 'get_quotes', arguments: { symbols: ['AAPL'] } })).json()
    expect(r.result.isError).toBe(true)
    expect(r.result.content[0].text).toMatch(/Permission denied/)
  })
})
