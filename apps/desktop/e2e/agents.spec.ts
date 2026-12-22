import { expect, test, type Page } from '@playwright/test'
import { expectConnected, launch, pairPhone, panel, showTab, type Launched } from './app'

// Agent access (MCP) now lives on the server (/mcp on the same listener). The
// app configures it (admin devices only) and shows the approval prompts. The
// token goes from the server to the clipboard; the renderer never has it.

let a: Launched
test.afterEach(async () => {
  await a?.close()
})

const ACCT = '5WT00001'

async function enableAgents(page: Page, perms: string[] = []) {
  await page.locator('.statusbar .agents-btn').click()
  const dialog = page.locator('.agent-dialog')
  await expect(dialog).toBeVisible()
  await dialog.locator('input[name="agent-enabled"]').check()
  await expect(dialog.locator('.agent-running')).toContainText('/mcp')
  // Agents only see accounts the owner ticks.
  await dialog.locator(`input[name="agent-account-${ACCT}"]`).check()
  for (const p of perms) await dialog.locator(`input[name="perm-${p}"]`).check()
  await expect(page.locator('.statusbar .agents-btn .badge.on')).toBeVisible()
  return dialog
}

/** Click "Copy token" and read it back from the clipboard, like a user pasting it. */
async function token(a: Launched): Promise<string> {
  await a.app.evaluate(({ clipboard }) => clipboard.writeText(''))
  await a.page.locator('.agent-dialog').getByRole('button', { name: 'Copy token' }).click()
  await expect.poll(() => a.app.evaluate(({ clipboard }) => clipboard.readText())).toMatch(/^[A-Za-z0-9_-]{43}$/)
  return a.app.evaluate(({ clipboard }) => clipboard.readText())
}

function client(url: string, tok: string | null) {
  let id = 0
  const post = (method: string, params: unknown) =>
    fetch(url, {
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
  accountNumber: ACCT,
  order: {
    orderType: 'Limit',
    timeInForce: 'Day',
    price,
    priceEffect: 'Debit',
    legs: [{ instrumentType: 'Equity', symbol, quantity: qty, action: 'Buy to Open' }]
  }
})

test('agents read data, need the token, and every order is approved in the app', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  await expect(page.locator('.statusbar .agents-btn .badge.on')).toHaveCount(0)
  const mcpUrl = `${a.server.url}/mcp`
  // Off: the endpoint does not exist.
  expect((await fetch(mcpUrl, { method: 'POST' })).status).toBe(404)
  const dialog = await enableAgents(page)
  await expect(dialog.locator('.agent-running')).toContainText(mcpUrl)
  const tok = await token(a)
  // The renderer only ever sees the last four characters.
  expect(await page.content()).not.toContain(tok)
  await expect(dialog.locator('.agent-token code')).toHaveText(`••••${tok.slice(-4)}`)

  const mcp = client(mcpUrl, tok)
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
  // Account tools name their account; only enabled accounts are visible.
  expect((await mcp.call('get_accounts', {})).json().accounts.map((x: { accountNumber: string }) => x.accountNumber)).toEqual([ACCT])
  expect((await mcp.call('get_balances', { accountNumber: '5WT00002' })).text).toMatch(/not enabled for agents/)
  const positions = await mcp.call('get_positions', { accountNumber: ACCT })
  expect(positions.isError).toBe(false)
  expect(positions.json().find((p: { symbol: string }) => p.symbol === 'AAPL')?.mark).toBeGreaterThan(0)
  expect((await mcp.call('get_balances', { accountNumber: ACCT })).json().balances.netLiq).toBeGreaterThan(0)
  expect((await mcp.call('get_orders', { accountNumber: ACCT, status: 'today' })).isError).toBe(false)
  const preview = await mcp.call('preview_order', limitBuy('AAPL', 1, 1))
  expect(preview.isError, preview.text).toBe(false)
  expect(preview.json()).toMatchObject({ outcome: 'reviewed', dryRun: { ok: true }, agentLimits: { ok: true, netPremium: 1 } })
  const intentId = preview.json().intentId as string

  // No token, wrong token.
  expect((await client(mcpUrl, null).post('tools/list', {})).status).toBe(401)
  expect((await client(mcpUrl, 'x'.repeat(43)).post('tools/list', {})).status).toBe(401)

  // Disabled permission.
  const denied = await mcp.call('place_order', { intentId, accountNumber: ACCT })
  expect(denied.isError).toBe(true)
  expect(denied.text).toMatch(/Permission denied: orders:place/)

  // Turn on placing.
  await dialog.locator('input[name="perm-orders:place"]').check()
  await dialog.getByRole('button', { name: 'Done' }).click()
  const listed = (await (await mcp.post('tools/list', {})).json()).result.tools.map((t: { name: string }) => t.name)
  expect(listed).toContain('place_order')

  // Resting order far below the market: approve it in the app.
  const restPx = Math.max(1, Math.round(aapl.bid * 0.5))
  const review = (qty: number, px: number) => mcp.call('preview_order', limitBuy('AAPL', qty, px)).then((r) => r.json().intentId as string)
  const first = await review(1, restPx)
  const pending = mcp.call('place_order', { intentId: first, accountNumber: ACCT })
  const modal = page.locator('.approval')
  await expect(modal).toBeVisible()
  await expect(modal).toContainText('Buy to Open 1 AAPL')
  await expect(modal).toContainText('SIMULATOR')
  await expect(modal).toContainText(`Limit $${restPx.toFixed(2)}`)
  await modal.getByRole('button', { name: 'Approve' }).click()
  const placed = await pending
  expect(placed.isError, placed.text).toBe(false)
  expect(placed.json().outcome).toBe('accepted')
  expect(placed.json().broker.orderId).toBeTruthy()
  await expect(modal).toHaveCount(0)
  await showTab(page, 'Orders')
  const orders = panel(page, 'orders')
  await orders.getByRole('button', { name: /^Working/ }).click()
  await expect(orders.locator('tbody tr', { hasText: 'AAPL' }).first()).toContainText('Live')

  // A second one, rejected in the app.
  const second = mcp.call('place_order', { intentId: await review(1, restPx), accountNumber: ACCT })
  await expect(modal).toBeVisible()
  await modal.getByRole('button', { name: 'Reject' }).click()
  const rejected = await second
  expect(rejected.isError).toBe(true)
  expect(rejected.text).toMatch(/rejected/i)

  // Above the $1,000 cap: refused without asking.
  const big = await mcp.call('place_order', { intentId: await review(100, Math.round(aapl.ask)), accountNumber: ACCT })
  expect(big.isError).toBe(true)
  expect(big.text).toMatch(/above the \$1000\.00 cap/)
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
  expect((await client(mcpUrl, fresh).post('tools/list', {})).status).toBe(200)

  // Turning it off hides the endpoint.
  await page.locator('.agent-dialog input[name="agent-enabled"]').uncheck()
  await expect(page.locator('.statusbar .agents-btn .badge.on')).toHaveCount(0)
  expect((await client(mcpUrl, fresh).post('tools/list', {})).status).toBe(404)
})

test('agents cannot trade when the server is forced read-only', async () => {
  a = await launch({ readOnly: true })
  const { page } = a
  await expectConnected(page)
  const dialog = await enableAgents(page, ['orders:place', 'orders:modify'])
  await expect(dialog).toContainText('Read-only mode is on')
  const mcp = client(`${a.server.url}/mcp`, await token(a))
  await dialog.getByRole('button', { name: 'Done' }).click()
  const p = await mcp.call('preview_order', limitBuy('AAPL', 1, 1))
  expect(p.isError, p.text).toBe(false)
  const r = await mcp.call('place_order', { intentId: p.json().intentId, accountNumber: ACCT })
  expect(r.isError).toBe(true)
  expect(r.text).toMatch(/read-only/i)
  await expect(page.locator('.approval')).toHaveCount(0)
  // Reads still work.
  expect((await mcp.call('get_balances', { accountNumber: ACCT })).isError).toBe(false)
})

test('revoking an admin device says it may know the agent token, and changes it only when asked', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  const dialog = await enableAgents(page)
  const tok = await token(a)
  const mcp = client(`${a.server.url}/mcp`, tok)
  const notice = dialog.locator('.agent-token-known')
  const phone = await pairPhone(a.server, 'read,admin')
  await expect(notice).toHaveCount(0)
  a.server.cli(['devices', 'revoke', phone.device!.id, '--yes'])
  phone.close()
  // The open dialog hears it; the owner's agents keep working until they choose.
  await expect(notice).toContainText('e2e phone was revoked but may still know the agent token')
  expect((await mcp.post('tools/list', {})).status).toBe(200)
  await notice.getByRole('button', { name: 'Regenerate token' }).click()
  await expect(notice).toHaveCount(0)
  await expect.poll(async () => (await mcp.post('tools/list', {})).status).toBe(401)
})

test('a device without admin sees agent settings but cannot change them', async () => {
  a = await launch({ permissions: 'read,preview' })
  const { page } = a
  await expectConnected(page)
  await page.locator('.statusbar .agents-btn').click()
  const dialog = page.locator('.agent-dialog')
  await expect(dialog.locator('.agent-locked')).toContainText('tdsrv devices grant')
  await expect(dialog.locator('input[name="agent-enabled"]')).toBeDisabled()
  await expect(dialog.getByRole('button', { name: 'Copy token' })).toBeDisabled()
  // Even a direct IPC call is refused by the server.
  const err = await page.evaluate(() => (window as any).tasty.updateAgent({ enabled: true }).then(() => null, (e: Error) => e.message))
  expect(err).toMatch(/admin/)
})

test('the official MCP SDK client connects, lists tools and calls one', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  await enableAgents(page)
  const tok = await token(a)
  const mcpUrl = new URL(`${a.server.url}/mcp`)
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js')
  const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js')
  const c = new Client({ name: 'e2e', version: '1.0.0' })
  await c.connect(
    new StreamableHTTPClientTransport(mcpUrl, {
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
    bad.connect(new StreamableHTTPClientTransport(mcpUrl, { requestInit: { headers: { Authorization: 'Bearer nope' } } }))
  ).rejects.toThrow()
  await c.close()
})
