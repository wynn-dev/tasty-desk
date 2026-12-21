import { request } from 'node:http'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentAuditEntry, AgentSettings, OrderRequest, Quote } from '@shared/types'

vi.mock('node:crypto', async (orig) => {
  const real = await orig<typeof import('node:crypto')>()
  return { ...real, timingSafeEqual: vi.fn(real.timingSafeEqual) }
})

const crypto = await import('node:crypto')
const { checkBearer, checkHost, checkOrigin, gateRequest, generateToken, maskToken } = await import('../src/main/mcp/security')
const { RateLimiter, checkInstrumentTypes, checkNotional, orderNotional } = await import('../src/main/mcp/guards')
const { callTool, listTools } = await import('../src/main/mcp/tools')
const { McpHttpServer } = await import('../src/main/mcp/server')
type ToolContext = import('../src/main/mcp/tools').ToolContext
type TradingSession = import('../src/main/mcp/tools').TradingSession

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
  maxActionsPerMinute: 10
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

  it('accepts only the exact token, compared in constant time', () => {
    const spy = vi.mocked(crypto.timingSafeEqual)
    spy.mockClear()
    expect(checkBearer(`Bearer ${token}`, token)).toBe(true)
    expect(spy).toHaveBeenCalledTimes(1)
    expect(checkBearer(`bearer ${token}`, token)).toBe(true)
    expect(checkBearer(`Bearer ${token}x`, token)).toBe(false)
    expect(checkBearer(`Bearer ${token.slice(0, -1)}`, token)).toBe(false)
    expect(checkBearer(`Bearer ${generateToken()}`, token)).toBe(false)
    expect(spy.mock.calls.length).toBeGreaterThanOrEqual(4)
  })

  it('rejects missing, malformed and empty values', () => {
    expect(checkBearer(undefined, token)).toBe(false)
    expect(checkBearer('', token)).toBe(false)
    expect(checkBearer(token, token)).toBe(false)
    expect(checkBearer(`Basic ${token}`, token)).toBe(false)
    expect(checkBearer('Bearer ', token)).toBe(false)
    expect(checkBearer([`Bearer ${token}`], token)).toBe(false)
    expect(checkBearer(`Bearer ${token}`, null)).toBe(false)
    expect(checkBearer('Bearer ', '')).toBe(false)
  })
})

describe('host and origin checks', () => {
  it('allows only loopback hosts on our port', () => {
    expect(checkHost('127.0.0.1:7457', 7457)).toBe(true)
    expect(checkHost('localhost:7457', 7457)).toBe(true)
    expect(checkHost('LOCALHOST:7457', 7457)).toBe(true)
    expect(checkHost('127.0.0.1:7458', 7457)).toBe(false)
    expect(checkHost('127.0.0.1', 7457)).toBe(false)
    expect(checkHost('evil.example:7457', 7457)).toBe(false)
    expect(checkHost('192.168.1.5:7457', 7457)).toBe(false)
    expect(checkHost(undefined, 7457)).toBe(false)
  })

  it('allows no Origin or a same-origin one', () => {
    expect(checkOrigin(undefined, 7457)).toBe(true)
    expect(checkOrigin('http://127.0.0.1:7457', 7457)).toBe(true)
    expect(checkOrigin('http://localhost:7457', 7457)).toBe(true)
    expect(checkOrigin('http://evil.example', 7457)).toBe(false)
    expect(checkOrigin('http://localhost:3000', 7457)).toBe(false)
    expect(checkOrigin('null', 7457)).toBe(false)
    expect(checkOrigin('https://127.0.0.1:7457', 7457)).toBe(false)
  })

  it('gates in order: host, origin, path, token, method', () => {
    const t = 'tok'
    const ok = { host: '127.0.0.1:7457', authorization: 'Bearer tok' }
    expect(gateRequest({ method: 'POST', url: '/mcp', headers: ok }, 7457, t)).toBeNull()
    expect(gateRequest({ method: 'POST', url: '/mcp', headers: { ...ok, host: 'evil:7457' } }, 7457, t)?.status).toBe(403)
    expect(gateRequest({ method: 'POST', url: '/mcp', headers: { ...ok, origin: 'http://evil' } }, 7457, t)?.status).toBe(403)
    expect(gateRequest({ method: 'POST', url: '/other', headers: ok }, 7457, t)?.status).toBe(404)
    expect(gateRequest({ method: 'POST', url: '/mcp', headers: { host: ok.host } }, 7457, t)?.status).toBe(401)
    expect(gateRequest({ method: 'GET', url: '/mcp', headers: ok }, 7457, t)?.status).toBe(405)
    expect(gateRequest({ method: 'POST', url: '/mcp', headers: ok }, 7457, null)?.status).toBe(401)
  })
})

// ------------------------------------------------------------------ guards

describe('order value', () => {
  it('uses limit price × quantity × multiplier', () => {
    expect(orderNotional(limit(150, 5), [{ multiplier: 1 }])).toEqual({ notional: 750 })
    const opt: OrderRequest = { ...limit(2.5, 3), legs: [{ instrumentType: 'Equity Option', symbol: 'X', quantity: 3, action: 'Buy to Open' }] }
    expect(orderNotional(opt, [{ multiplier: 100 }])).toEqual({ notional: 750 })
  })

  it('prices spreads per unit with the largest multiplier', () => {
    const spread: OrderRequest = {
      orderType: 'Limit',
      timeInForce: 'Day',
      price: 1.2,
      priceEffect: 'Credit',
      legs: [
        { instrumentType: 'Equity Option', symbol: 'A', quantity: 2, action: 'Sell to Open' },
        { instrumentType: 'Equity Option', symbol: 'B', quantity: 2, action: 'Buy to Open' }
      ]
    }
    const r = orderNotional(spread, [{ multiplier: 100 }, { multiplier: 100 }])
    expect('notional' in r && r.notional).toBeCloseTo(240)
  })

  it('uses the ask for market buys and the bid for market sells', () => {
    const buy: OrderRequest = { orderType: 'Market', timeInForce: 'Day', legs: [{ instrumentType: 'Equity', symbol: 'A', quantity: 10, action: 'Buy to Open' }] }
    const sell: OrderRequest = { ...buy, legs: [{ ...buy.legs[0], action: 'Sell to Close' }] }
    expect(orderNotional(buy, [{ multiplier: 1, bid: 99, ask: 101 }])).toEqual({ notional: 1010 })
    expect(orderNotional(sell, [{ multiplier: 1, bid: 99, ask: 101 }])).toEqual({ notional: 990 })
  })

  it('refuses when no price is known', () => {
    const buy: OrderRequest = { orderType: 'Market', timeInForce: 'Day', legs: [{ instrumentType: 'Equity', symbol: 'A', quantity: 1, action: 'Buy' }] }
    expect(orderNotional(buy, [{ multiplier: 1 }])).toHaveProperty('error')
    expect(orderNotional({ ...limit(1), price: undefined }, [{ multiplier: 1 }])).toHaveProperty('error')
    expect(orderNotional({ ...limit(1), orderType: 'Stop', stopTrigger: undefined }, [{ multiplier: 1 }])).toHaveProperty('error')
  })

  it('uses the higher of limit and trigger for stop limits', () => {
    const o: OrderRequest = { ...limit(10, 10), orderType: 'Stop Limit', stopTrigger: 12 }
    expect(orderNotional(o, [{ multiplier: 1 }])).toEqual({ notional: 120 })
  })

  it('checks the cap', () => {
    expect(checkNotional(1000, 1000)).toBeNull()
    expect(checkNotional(1000.01, 1000)).toMatch(/above/)
  })
})

describe('instrument types', () => {
  it('allows only listed types', () => {
    expect(checkInstrumentTypes(limit(1), ['Equity'])).toBeNull()
    const opt: OrderRequest = { ...limit(1), legs: [{ instrumentType: 'Equity Option', symbol: 'X', quantity: 1, action: 'Buy to Open' }] }
    expect(checkInstrumentTypes(opt, ['Equity'])).toMatch(/Equity Option/)
    expect(checkInstrumentTypes(limit(1), [])).toMatch(/none/)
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

// ------------------------------------------------------------------ tools

function fakeContext(over: Partial<AgentSettings> = {}, sessionOver: Partial<TradingSession> = {}) {
  const settings: AgentSettings = { ...DEFAULTS, ...over, permissions: { ...DEFAULTS.permissions, ...(over.permissions ?? {}) } }
  const audit: AgentAuditEntry[] = []
  const session: TradingSession = {
    env: 'mock',
    search: async () => [],
    resolve: async (s) => ({ symbol: s, instrumentType: 'Equity', streamerSymbol: s, multiplier: 1 }),
    chain: async () => ({ underlying: 'X', instrumentType: 'Equity Option', sharesPerContract: 100, expirations: [] }),
    snapshot: () => ({ accounts: [], selected: 'A1', positions: [], orders: [] }),
    todayOrders: async () => [],
    dryRun: async () => ({ ok: true, errors: [], warnings: [] }),
    dryRunBracket: async () => ({ ok: true, errors: [], warnings: [] }),
    submit: vi.fn(async () => ({ ok: true, orderId: '1', externalIdentifier: 'td-1' })),
    submitBracket: vi.fn(async () => ({ ok: true, orderId: '1', externalIdentifier: 'td-1' })),
    replace: vi.fn(async () => ({ ok: true, orderId: '1', externalIdentifier: 'td-1' })),
    cancel: vi.fn(async () => ({ ok: true })),
    assertCanTrade: () => {},
    ...sessionOver
  }
  const approve = vi.fn(async () => true)
  const ctx: ToolContext = {
    session: () => session,
    settings: () => settings,
    quotes: async (syms) => new Map<string, Quote>(syms.map((s) => [s, { bid: 99, ask: 100, last: 99.5 }])),
    approve,
    limiter: new RateLimiter(() => settings.maxActionsPerMinute),
    audit: (e) => audit.push(e)
  }
  return { ctx, session, approve, audit, settings }
}

const names = (perms: AgentSettings['permissions']) => listTools(perms).map((t) => t.name)

describe('tool permissions', () => {
  it('lists only enabled tools', () => {
    const def = names(DEFAULTS.permissions)
    expect(def).toEqual(expect.arrayContaining(['search_symbols', 'get_quotes', 'get_option_chain', 'get_accounts', 'get_balances', 'get_positions', 'get_orders', 'preview_order']))
    expect(def).not.toContain('place_order')
    expect(def).not.toContain('cancel_order')
    expect(def).not.toContain('replace_order')
    const none = Object.fromEntries(Object.keys(DEFAULTS.permissions).map((k) => [k, false])) as AgentSettings['permissions']
    expect(names(none)).toEqual([])
    expect(names({ ...none, 'orders:place': true })).toEqual(['place_order'])
    expect(names({ ...none, 'orders:modify': true }).sort()).toEqual(['cancel_order', 'replace_order'])
    for (const t of listTools(DEFAULTS.permissions)) expect(t.inputSchema.type).toBe('object')
  })

  it('re-checks on call and audits the denial', async () => {
    const { ctx, session, audit } = fakeContext()
    const r = await callTool(ctx, 'place_order', { order: limit(1) })
    expect(r.isError).toBe(true)
    expect(r.content[0].text).toMatch(/Permission denied: orders:place/)
    expect(session.submit).not.toHaveBeenCalled()
    expect(audit[0]).toMatchObject({ tool: 'place_order', outcome: 'denied', permission: 'orders:place' })
  })

  it('rejects unknown tools and bad arguments', async () => {
    const { ctx } = fakeContext()
    expect((await callTool(ctx, 'nope', {})).isError).toBe(true)
    const r = await callTool(ctx, 'get_quotes', { symbols: [] })
    expect(r.isError).toBe(true)
    expect((await callTool(ctx, 'get_quotes', { symbols: Array.from({ length: 51 }, (_, i) => `S${i}`) })).isError).toBe(true)
  })
})

describe('place_order guards', () => {
  const placing = { permissions: { ...DEFAULTS.permissions, 'orders:place': true } }

  it('refuses above max notional without asking', async () => {
    const { ctx, session, approve, audit } = fakeContext(placing)
    const r = await callTool(ctx, 'place_order', { order: limit(200, 10) })
    expect(r.isError).toBe(true)
    expect(r.content[0].text).toMatch(/above the \$1000\.00 limit/)
    expect(approve).not.toHaveBeenCalled()
    expect(session.submit).not.toHaveBeenCalled()
    expect(audit.at(-1)?.outcome).toBe('denied')
  })

  it('refuses disallowed instrument types', async () => {
    const { ctx, approve } = fakeContext(placing)
    const opt: OrderRequest = { ...limit(1), legs: [{ instrumentType: 'Equity Option', symbol: 'X', quantity: 1, action: 'Buy to Open' }] }
    const r = await callTool(ctx, 'place_order', { order: opt })
    expect(r.content[0].text).toMatch(/may not trade Equity Option/)
    expect(approve).not.toHaveBeenCalled()
  })

  it('values market orders at the ask', async () => {
    const { ctx, approve } = fakeContext(placing)
    const mkt: OrderRequest = { orderType: 'Market', timeInForce: 'Day', legs: [{ instrumentType: 'Equity', symbol: 'A', quantity: 11, action: 'Buy to Open' }] }
    const r = await callTool(ctx, 'place_order', { order: mkt })
    expect(r.content[0].text).toMatch(/\$1100\.00/)
    expect(approve).not.toHaveBeenCalled()
  })

  it('obeys read-only before asking', async () => {
    const { ctx, approve, session } = fakeContext(placing, {
      assertCanTrade: () => {
        throw new Error('Read-only mode is on.')
      }
    })
    const r = await callTool(ctx, 'place_order', { order: limit(1) })
    expect(r.content[0].text).toMatch(/Read-only/)
    expect(approve).not.toHaveBeenCalled()
    expect(session.submit).not.toHaveBeenCalled()
  })

  it('sends only after approval, once', async () => {
    const { ctx, approve, session, audit } = fakeContext(placing)
    const r = await callTool(ctx, 'place_order', { order: limit(100, 2) })
    expect(r.isError).toBeUndefined()
    expect(approve).toHaveBeenCalledTimes(1)
    const ask = approve.mock.calls[0] as unknown as [{ lines: string[] }]
    expect(ask[0].lines.join('\n')).toMatch(/Buy to Open 2 AAPL/)
    expect(session.submit).toHaveBeenCalledTimes(1)
    expect(audit.at(-1)?.outcome).toBe('ok')
  })

  it('does not send when rejected', async () => {
    const { ctx, approve, session, audit } = fakeContext(placing)
    approve.mockResolvedValueOnce(false)
    const r = await callTool(ctx, 'place_order', { order: limit(100) })
    expect(r.isError).toBe(true)
    expect(session.submit).not.toHaveBeenCalled()
    expect(audit.at(-1)?.outcome).toBe('rejected')
  })

  it('skips the prompt only when approval is turned off', async () => {
    const { ctx, approve, session } = fakeContext({ ...placing, requireApproval: false })
    await callTool(ctx, 'place_order', { order: limit(100) })
    expect(approve).not.toHaveBeenCalled()
    expect(session.submit).toHaveBeenCalledTimes(1)
  })

  it('rate-limits order actions', async () => {
    const { ctx, session } = fakeContext({ ...placing, requireApproval: false, maxActionsPerMinute: 3 })
    const results = []
    for (let i = 0; i < 4; i++) results.push(await callTool(ctx, 'place_order', { order: limit(1) }))
    expect(results.map((r) => !!r.isError)).toEqual([false, false, false, true])
    expect(results[3].content[0].text).toMatch(/Rate limit/)
    expect(session.submit).toHaveBeenCalledTimes(3)
  })
})

// ------------------------------------------------------------------ HTTP

describe('HTTP endpoint', () => {
  const port = 20000 + Math.floor(Math.random() * 20000)
  const token = generateToken()
  const { ctx, settings } = fakeContext()
  const server = new McpHttpServer({ port, token: () => token, permissions: () => settings.permissions, context: ctx, version: 'test' })
  const url = `http://127.0.0.1:${port}/mcp`
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}` }
  const rpc = (method: string, params: unknown, h: Record<string, string> = headers) =>
    fetch(url, { method: 'POST', headers: h, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })

  beforeAll(() => server.start())
  afterAll(() => server.stop())
  beforeEach(() => {
    settings.permissions = { ...DEFAULTS.permissions }
  })

  it('binds to loopback and refuses a second server on the port', async () => {
    const other = new McpHttpServer({ port, token: () => token, permissions: () => settings.permissions, context: ctx, version: 'test' })
    await expect(other.start()).rejects.toThrow(/in use/)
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
