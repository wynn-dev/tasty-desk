import { expect, test, type Page } from '@playwright/test'
import { expectConnected, launch, panel, showTab, type Launched } from './app'

// Agent access (MCP) against the simulator. The token is read from main via a
// TASTY_E2E-only hook; the renderer never has it.

let a: Launched
test.afterEach(async () => {
  await a?.close()
})

const randomPort = () => 30000 + Math.floor(Math.random() * 20000)

async function enableAgents(page: Page, port: number, perms: string[] = []) {
  await page.locator('.statusbar .agents-btn').click()
  const dialog = page.locator('.agent-dialog')
  await expect(dialog).toBeVisible()
  const portInput = dialog.locator('input[name="agent-port"]')
  await portInput.fill(String(port))
  await portInput.press('Enter')
  await dialog.locator('input[name="agent-enabled"]').check()
  await expect(dialog.locator('.agent-running')).toContainText(`127.0.0.1:${port}/mcp`)
  for (const p of perms) await dialog.locator(`input[name="perm-${p}"]`).check()
  await expect(page.locator('.statusbar .agents-btn .badge.on')).toBeVisible()
  return dialog
}

async function token(a: Launched): Promise<string> {
  const t = await a.app.evaluate(() => (globalThis as any).__tastyE2E?.agentToken() as string | null)
  expect(t).toMatch(/^[A-Za-z0-9_-]{43}$/)
  return t!
}

function client(port: number, tok: string | null) {
  let id = 0
  const post = (method: string, params: unknown) =>
    fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...(tok ? { authorization: `Bearer ${tok}` } : {})
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params })
    })
  const call = async (name: string, args: unknown) => {
    const r = await post('tools/call', { name, arguments: args })
    expect(r.status).toBe(200)
    const body = await r.json()
    const result = body.result as { isError?: boolean; content: { text: string }[] }
    return { isError: !!result.isError, text: result.content[0].text, json: () => JSON.parse(result.content[0].text) }
  }
  return { post, call }
}

const limitBuy = (symbol: string, qty: number, price: number) => ({
  order: {
    orderType: 'Limit',
    timeInForce: 'Day',
    price,
    priceEffect: 'Debit',
    legs: [{ instrumentType: 'Equity', symbol, quantity: qty, action: 'Buy to Open' }]
  }
})

test('agents read data, need the token, and every order is approved in the app', async () => {
  a = await launch({ TASTY_E2E: '1' })
  const { page } = a
  await expectConnected(page)
  await expect(page.locator('.statusbar .agents-btn .badge.on')).toHaveCount(0)
  const port = randomPort()
  const dialog = await enableAgents(page, port)
  const tok = await token(a)
  // The renderer only ever sees the last four characters.
  expect(await page.content()).not.toContain(tok)
  await expect(dialog.locator('.agent-token code')).toHaveText(`••••${tok.slice(-4)}`)

  const mcp = client(port, tok)
  const init = await mcp.post('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e', version: '1' } })
  expect(init.status).toBe(200)
  expect((await init.json()).result.serverInfo.name).toBe('tasty-desk')
  const tools = (await (await mcp.post('tools/list', {})).json()).result.tools.map((t: { name: string }) => t.name)
  expect(tools).toContain('get_quotes')
  expect(tools).not.toContain('place_order')

  const quotes = await mcp.call('get_quotes', { symbols: ['AAPL', 'SPY'] })
  expect(quotes.isError).toBe(false)
  const [aapl, spy] = quotes.json()
  expect(aapl.symbol).toBe('AAPL')
  expect(aapl.bid).toBeGreaterThan(0)
  expect(aapl.ask).toBeGreaterThan(0)
  expect(spy.last ?? spy.bid).toBeGreaterThan(0)

  // The other read tools.
  const exps = await mcp.call('get_option_chain', { symbol: 'SPY' })
  expect(exps.isError, exps.text).toBe(false)
  const exp = exps.json().expirations[1]
  const chain = await mcp.call('get_option_chain', { symbol: 'SPY', expiration: exp.date, strikes: 3 })
  expect(chain.isError, chain.text).toBe(false)
  const strikes = chain.json().strikes
  expect(strikes).toHaveLength(7)
  expect(strikes[3].call.ask).toBeGreaterThan(0)
  expect(strikes[3].call.delta).toBeDefined()
  const positions = await mcp.call('get_positions', {})
  expect(positions.isError).toBe(false)
  expect(positions.json().find((p: { symbol: string }) => p.symbol === 'AAPL')?.mark).toBeGreaterThan(0)
  expect((await mcp.call('get_balances', {})).json().balances.netLiq).toBeGreaterThan(0)
  expect((await mcp.call('get_orders', { status: 'today' })).isError).toBe(false)
  const preview = await mcp.call('preview_order', limitBuy('AAPL', 1, 1))
  expect(preview.isError, preview.text).toBe(false)
  expect(preview.json()).toMatchObject({ ok: true, agentLimits: { ok: true, value: 1 } })

  // No token, wrong token.
  expect((await client(port, null).post('tools/list', {})).status).toBe(401)
  expect((await client(port, 'x'.repeat(43)).post('tools/list', {})).status).toBe(401)

  // Disabled permission.
  const denied = await mcp.call('place_order', limitBuy('AAPL', 1, 1))
  expect(denied.isError).toBe(true)
  expect(denied.text).toMatch(/Permission denied: orders:place/)

  // Turn on placing.
  await dialog.locator('input[name="perm-orders:place"]').check()
  await dialog.getByRole('button', { name: 'Done' }).click()
  const listed = (await (await mcp.post('tools/list', {})).json()).result.tools.map((t: { name: string }) => t.name)
  expect(listed).toContain('place_order')

  // Resting order far below the market: approve it in the app.
  const restPx = Math.max(1, Math.round(aapl.bid * 0.5))
  const pending = mcp.call('place_order', limitBuy('AAPL', 1, restPx))
  const modal = page.locator('.approval')
  await expect(modal).toBeVisible()
  await expect(modal).toContainText('Buy to Open 1 AAPL')
  await expect(modal).toContainText('SIMULATOR')
  await expect(modal).toContainText(`Limit $${restPx.toFixed(2)}`)
  await modal.getByRole('button', { name: 'Approve' }).click()
  const placed = await pending
  expect(placed.isError, placed.text).toBe(false)
  expect(placed.json().orderId).toBeTruthy()
  await expect(modal).toHaveCount(0)
  await showTab(page, 'Orders')
  const orders = panel(page, 'orders')
  await orders.getByRole('button', { name: /^Working/ }).click()
  await expect(orders.locator('tbody tr', { hasText: 'AAPL' }).first()).toContainText('Live')

  // A second one, rejected in the app.
  const second = mcp.call('place_order', limitBuy('AAPL', 1, restPx))
  await expect(modal).toBeVisible()
  await modal.getByRole('button', { name: 'Reject' }).click()
  const rejected = await second
  expect(rejected.isError).toBe(true)
  expect(rejected.text).toMatch(/rejected/i)

  // Above the $1,000 cap: refused without asking.
  const big = await mcp.call('place_order', limitBuy('AAPL', 100, Math.round(aapl.ask)))
  expect(big.isError).toBe(true)
  expect(big.text).toMatch(/above the \$1000\.00 limit/)
  await expect(modal).toHaveCount(0)
  await expect(orders.locator('tbody tr', { hasText: 'AAPL' })).toHaveCount(1)

  // The dialog shows the audit trail.
  await page.locator('.statusbar .agents-btn').click()
  const audit = page.locator('.agent-dialog .agent-audit')
  await expect(audit.locator('tr', { hasText: 'place_order' })).toHaveCount(4)
  await expect(audit.locator('tr', { hasText: 'get_quotes' })).toHaveCount(1)

  // Regenerating the token cuts off the old one at once.
  await page.locator('.agent-dialog').getByRole('button', { name: 'Regenerate' }).click()
  await expect.poll(async () => (await mcp.post('tools/list', {})).status).toBe(401)
  const fresh = await token(a)
  expect(fresh).not.toBe(tok)
  expect((await client(port, fresh).post('tools/list', {})).status).toBe(200)

  // Turning it off stops the server.
  await page.locator('.agent-dialog input[name="agent-enabled"]').uncheck()
  await expect(page.locator('.statusbar .agents-btn .badge.on')).toHaveCount(0)
  await expect(client(port, fresh).post('tools/list', {})).rejects.toThrow()
})

test('agents cannot trade when the app is forced read-only', async () => {
  a = await launch({ TASTY_E2E: '1', TASTY_FORCE_READONLY: '1' })
  const { page } = a
  await expectConnected(page)
  const port = randomPort()
  const dialog = await enableAgents(page, port, ['orders:place', 'orders:modify'])
  await expect(dialog).toContainText('Read-only mode is on')
  await dialog.getByRole('button', { name: 'Done' }).click()
  const mcp = client(port, await token(a))
  const r = await mcp.call('place_order', limitBuy('AAPL', 1, 1))
  expect(r.isError).toBe(true)
  expect(r.text).toMatch(/read-only/i)
  await expect(page.locator('.approval')).toHaveCount(0)
  // Reads still work.
  expect((await mcp.call('get_balances', {})).isError).toBe(false)
})

test('a busy port is reported in the dialog', async () => {
  a = await launch({ TASTY_E2E: '1' })
  const { page } = a
  await expectConnected(page)
  const net = await import('node:net')
  const blocker = net.createServer()
  const port = randomPort()
  await new Promise<void>((r) => blocker.listen(port, '127.0.0.1', () => r()))
  try {
    await page.locator('.statusbar .agents-btn').click()
    const dialog = page.locator('.agent-dialog')
    await dialog.locator('input[name="agent-port"]').fill(String(port))
    await dialog.locator('input[name="agent-port"]').press('Enter')
    await dialog.locator('input[name="agent-enabled"]').check()
    await expect(dialog.locator('.error-box')).toContainText(`Port ${port} is already in use`)
    await expect(page.locator('.statusbar .agents-btn .badge.on')).toHaveCount(0)
    // Changing the port recovers without a restart.
    const port2 = port + 1
    await dialog.locator('input[name="agent-port"]').fill(String(port2))
    await dialog.locator('input[name="agent-port"]').press('Enter')
    await expect(dialog.locator('.agent-running')).toContainText(`127.0.0.1:${port2}/mcp`)
  } finally {
    blocker.close()
  }
})

test('the official MCP SDK client connects, lists tools and calls one', async () => {
  a = await launch({ TASTY_E2E: '1' })
  const { page } = a
  await expectConnected(page)
  const port = randomPort()
  await enableAgents(page, port)
  const tok = await token(a)
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js')
  const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js')
  const c = new Client({ name: 'e2e', version: '1.0.0' })
  await c.connect(
    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${tok}` } }
    })
  )
  expect(c.getServerVersion()?.name).toBe('tasty-desk')
  const names = (await c.listTools()).tools.map((t) => t.name)
  expect(names).toContain('get_quotes')
  expect(names).toContain('preview_order')
  expect(names).not.toContain('place_order')
  const r = (await c.callTool({ name: 'get_quotes', arguments: { symbols: ['SPY', 'AAPL'] } })) as { isError?: boolean; content: { type: string; text: string }[] }
  expect(r.isError).toBeFalsy()
  expect(r.content[0].text).toContain('SPY')
  // Wrong token: the SDK surfaces the 401.
  const bad = new Client({ name: 'e2e-bad', version: '1.0.0' })
  await expect(
    bad.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), { requestInit: { headers: { Authorization: 'Bearer nope' } } }))
  ).rejects.toThrow()
  await c.close()
})
