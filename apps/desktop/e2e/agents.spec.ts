import { expect, test, type Page } from '@playwright/test'
import { expectConnected, launch, pairPhone, panel, showTab, turn, type Launched } from './app'
import { dropProxy } from './dropProxy'
import { startSimServer } from '../scripts/sim-server.mjs'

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
  const dialog = page.locator('.settings')
  await expect(dialog).toBeVisible()
  await turn(dialog.locator('input[name="agent-enabled"]'), true)
  await expect(dialog.locator('.agent-running')).toContainText('/mcp')
  // Agents only see accounts the owner ticks.
  await turn(dialog.locator(`input[name="agent-account-${ACCT}"]`), true)
  for (const p of perms) await turn(dialog.locator(`input[name="perm-${p}"]`), true)
  await expect(page.locator('.statusbar .agents-btn .badge.on')).toBeVisible()
  return dialog
}

/** Click "Copy token" and read it back from the clipboard, like a user pasting it. */
async function token(a: Launched): Promise<string> {
  await a.app.evaluate(({ clipboard }) => clipboard.writeText(''))
  await a.page.locator('.settings').getByRole('button', { name: 'Copy token' }).click()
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
  await turn(dialog.locator('input[name="perm-orders:place"]'), true)
  await dialog.getByRole('button', { name: 'Close' }).click()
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
  const audit = page.locator('.settings .agent-audit')
  await expect(audit.locator('tr', { hasText: 'place_order' })).toHaveCount(4)
  await expect(audit.locator('tr', { hasText: 'get_quotes' })).toHaveCount(1)

  // Regenerating the token cuts off the old one at once.
  await page.locator('.settings').getByRole('button', { name: 'Regenerate' }).click()
  await expect.poll(async () => (await mcp.post('tools/list', {})).status).toBe(401)
  const fresh = await token(a)
  expect(fresh).not.toBe(tok)
  expect((await client(mcpUrl, fresh).post('tools/list', {})).status).toBe(200)

  // Turning it off hides the endpoint.
  await turn(page.locator('.settings input[name="agent-enabled"]'), false)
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
  await dialog.getByRole('button', { name: 'Close' }).click()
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
  const dialog = page.locator('.settings')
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

/** The app paired through a proxy that can delay or lose traffic, agents allowed to place orders, and another device to ask what the server really has. */
async function throughProxy() {
  const server = await startSimServer()
  const proxy = await dropProxy(server)
  a = await launch({ server, env: proxy.env() })
  const closeApp = a.close
  a.close = async () => {
    await closeApp()
    await proxy.stop()
    await server.stop()
  }
  await expectConnected(a.page)
  const phone = await pairPhone(server, 'read,admin')
  const real = async () => (await phone.call('agent.status')).settings
  const dialog = await enableAgents(a.page, ['orders:place'])
  return { proxy, phone, real, dialog, page: a.page, box: (name: string) => dialog.locator(`input[name="${name}"]`) }
}

test('with a slow server, approval is said to be on its way, and looks on only once the server asks', async () => {
  const { proxy, phone, real, dialog, page, box } = await throughProxy()
  const approval = box('agent-approval')
  const note = dialog.getByRole('group', { name: 'Order safety' }).getByRole('status')
  await turn(approval, false)
  const mcp = client(`${a.server.url}/mcp`, await token(a))
  const { intentId } = (await mcp.call('preview_order', limitBuy('MSFT', 1, 1))).json()
  /** where everything in the section is */
  const places = () => dialog.locator('.set-pane').evaluate((el) => [...el.querySelectorAll('*')].filter((x) => !x.closest('.agent-audit, .set-note')).map((x) => JSON.stringify(x.getBoundingClientRect())))
  await expect(note).toHaveCount(0)
  await approval.scrollIntoViewIfNeeded()
  const before = await places()

  proxy.slow(3500)
  await approval.click()
  await expect(note).toHaveText('Turning on approval…')
  await expect(approval).not.toBeChecked()
  expect(await places()).toEqual(before)
  // It went out at once, without waiting for a late answer to anything else.
  await expect.poll(async () => (await real()).requireApproval, { timeout: 1500 }).toBe(true)
  // A second press meanwhile asks for nothing.
  await approval.click({ force: true })
  await page.waitForTimeout(1000)
  await expect(note).toHaveText('Turning on approval…')
  const placing = mcp.call('place_order', { intentId, accountNumber: ACCT })
  await expect(approval).toBeChecked()
  await expect(note).toHaveCount(0)
  await page.locator('.approval').getByRole('button', { name: 'Reject' }).click()
  expect((await placing).text).toMatch(/rejected/i)
  await page.waitForTimeout(4000)
  await expect(approval).toBeChecked()
  expect((await real()).requireApproval).toBe(true)

  // Off again: on for as long as the server asks.
  await approval.click()
  await expect(note).toHaveText('Turning off approval…')
  await expect(approval).toBeChecked()
  await expect(approval).not.toBeChecked({ timeout: 20_000 })
  await expect(note).toHaveCount(0)
  expect((await real()).requireApproval).toBe(false)
  phone.close()
})

test('changes that never reach the server show as pending, then as unknown, then as the server has it', async () => {
  const { proxy, phone, real, dialog, page, box } = await throughProxy()
  const boxes = ['agent-enabled', `agent-account-${ACCT}`, 'perm-orders:place', 'inst-Equity']
  const numbers = { 'agent-max-notional': '1000', 'agent-rate': '10' }
  const before = await real()
  expect(before.requireApproval).toBe(true)
  const asBefore = async () => {
    for (const b of boxes) await expect(box(b), b).toBeChecked()
    for (const [n, value] of Object.entries(numbers)) await expect(box(n), n).toHaveValue(value)
  }
  await asBefore()
  proxy.lose('requests')
  for (const b of boxes) await box(b).click()
  for (const n of Object.keys(numbers)) {
    await box(n).fill('1')
    await box(n).blur()
  }
  await page.waitForTimeout(500)
  await asBefore()
  await expect(dialog.getByRole('status')).toHaveText([
    'Turning off…',
    'Turning off Place orders…',
    `Turning off ${ACCT}…`,
    'Turning off Equity… Changing the cap to $1… Changing order actions to 1 per minute…'
  ])

  proxy.cut()
  const tab = (name: string) => dialog.getByRole('tab', { name })
  await expect(tab('Agents')).toHaveText('AgentsUnknown')
  await expect(dialog.locator('.set-lead')).toContainText('Unknown while not connected')
  await expect(box('agent-enabled')).toHaveCount(0)
  await expect(page.locator('.statusbar .agents-btn')).toHaveText('Agents?')
  await tab('Orders & alerts').click()
  await expect(tab('Orders & alerts')).toHaveText('Orders & alertsUnknown')
  await expect(box('read-only')).toHaveJSProperty('indeterminate', true)
  await tab('Agents').click()

  // Changed by another device meanwhile: back again, nothing is said to be on until the server has answered.
  await phone.call('agent.update', { patch: { requireApproval: false } })
  proxy.slow(1500)
  proxy.restore()
  await expect(page.locator('.statusbar .env')).toHaveText('SIMULATOR', { timeout: 30_000 })
  await expect(tab('Agents')).toHaveText('AgentsUnknown', { timeout: 1 })
  await expect(page.locator('.statusbar .agents-btn')).toHaveText('Agents?', { timeout: 1 })
  await expect(box('agent-approval')).toHaveCount(0, { timeout: 1 })
  await expect(box('agent-approval')).not.toBeChecked()
  await asBefore()
  await expect(dialog.locator('.set-note')).toHaveCount(0)
  await expect(tab('Agents')).toHaveText('AgentsOn')
  expect(await real()).toEqual({ ...before, requireApproval: false })
  phone.close()
})

test('a change made while another device changes the same says what was asked for, and brings nothing back', async () => {
  const { proxy, phone, real, dialog, box } = await throughProxy()
  const set = (patch: object) => phone.call('agent.update', { patch: patch as never })
  await set({ allowedInstrumentTypes: ['Equity', 'Future'] })
  await expect(box('inst-Future')).toBeChecked()

  // Taken off by the other device, which this window does not know yet.
  proxy.slow(2000)
  await set({ allowedInstrumentTypes: ['Equity'] })
  await box('inst-Equity').click()
  const note = dialog.getByRole('group', { name: 'Order safety' }).getByRole('status')
  await expect(box('inst-Future')).not.toBeChecked()
  await expect(note).toHaveText('Turning off Equity…')
  await expect(note).toHaveCount(0)
  await expect(box('inst-Equity')).not.toBeChecked()
  await expect(box('inst-Future')).not.toBeChecked()
  expect((await real()).allowedInstrumentTypes).toEqual([])

  proxy.slow(0)
  await turn(box('agent-enabled'), false)
  proxy.slow(2300)
  await set({ enabled: true })
  await box('agent-enabled').click()
  const access = dialog.locator('.agent-state').getByRole('status')
  await expect(access).toHaveText('Turning on…')
  await expect(box('agent-enabled')).toBeChecked()
  await expect(access).toHaveText('Turning on…', { timeout: 1 })
  await expect(access).toHaveCount(0)
  await expect(box('agent-enabled')).toBeChecked()
  phone.close()
})
