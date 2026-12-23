import { expect, test } from '@playwright/test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { startSimServer } from '../scripts/sim-server.mjs'
import { expectConnected, launch, panel, pickSymbol, type Launched } from './app'

// Pairing through the Server dialog, live permission changes and revocation,
// all driven from the server CLI the way an owner would.

let a: Launched
test.afterEach(async () => {
  await a?.close()
})

test('background pairing closes only the automatic Server prompt', async () => {
  a = await launch({ permissions: false })
  const { page, app, server } = a
  const prompt = page.locator('.modal.server-dialog')
  await expect(prompt).toBeVisible()

  const next = app.waitForEvent('window')
  await page.evaluate(() => window.tasty.newWindow())
  const other = await next
  const settings = other.locator('.modal.server-dialog')
  await settings.getByRole('button', { name: 'Cancel' }).click()
  await other.locator('.statusbar .env').click()
  await expect(settings).toBeVisible()

  // Complete pairing outside either dialog, just as startup provisioning does.
  await page.evaluate((link) => window.tasty.pairServer({ link }), server.pair().link)
  await expectConnected(page)
  await expect(prompt).toBeHidden()
  await expect(settings.locator('.server-perms')).toContainText('read')
})

test('pairs with a link, trades only after a grant, and drops at once when revoked', async () => {
  a = await launch({ permissions: false })
  const { page, server } = a
  // Unpaired: the dialog opens by itself and nothing streams.
  const modal = page.locator('.modal.server-dialog')
  await expect(modal).toBeVisible()
  await expect(page.locator('.statusbar .env')).toHaveText('NOT PAIRED')

  // A wrong code is refused and nothing is saved.
  await modal.locator('input[name="pair-input"]').fill('AAAAA-AAAAA')
  await modal.locator('input[name="server-url"]').fill(server.url)
  await modal.getByRole('button', { name: 'Pair', exact: true }).click()
  await expect(modal.locator('.error-box')).toContainText(/Wrong or expired/)

  // The link from `tdsrv pair` with the default permissions.
  const pairing = server.pair('read,preview')
  await modal.locator('input[name="pair-input"]').fill(pairing.link)
  await modal.locator('input[name="device-name"]').fill('e2e desk')
  await modal.getByRole('button', { name: 'Pair', exact: true }).click()
  await expect(modal.locator('.ok-box')).toContainText('Paired')
  await expect(modal.locator('.server-perms')).toHaveText('read, preview')
  await expect(modal).toContainText('tdsrv devices grant')
  await modal.getByRole('button', { name: 'Close' }).click()
  await expectConnected(page)
  await expect(page.locator('.statusbar .env')).toHaveText('SIMULATOR')

  const devices = JSON.parse(server.cli(['devices', 'list', '--json'])) as { id: string; name: string }[]
  expect(devices).toHaveLength(1)
  expect(devices[0].name).toBe('e2e desk')
  const id = devices[0].id

  // Review works; sending is refused by the server.
  const ticket = panel(page, 'ticket')
  await pickSymbol(ticket, 'AAPL')
  await ticket.locator('.price-row input').fill('1')
  await ticket.getByRole('button', { name: 'Review' }).click()
  await expect(ticket.locator('.review.ok')).toBeVisible()
  const denied = await page.evaluate(async () => {
    const t = (window as any).tasty
    const i = await t.preview({
      accountNumber: '5WT00001',
      order: { orderType: 'Limit', timeInForce: 'Day', price: 1, priceEffect: 'Debit', legs: [{ instrumentType: 'Equity', symbol: 'AAPL', quantity: 1, action: 'Buy to Open' }] }
    })
    return t.submitIntent({ intentId: i.id, accountNumber: i.accountNumber }).then(
      () => 'sent',
      (e: Error) => e.message
    )
  })
  expect(denied).toMatch(/"trade" permission/)

  // Grant on the server: applies to the live connection.
  server.cli(['devices', 'grant', id, 'trade', 'modify'])
  await page.locator('.statusbar .env').click()
  await expect(modal.locator('.server-perms')).toHaveText('read, preview, trade, modify')
  await modal.getByRole('button', { name: 'Close' }).click()
  // The review from before the grant is still on screen: send it.
  await ticket.getByRole('button', { name: /^Send/ }).click()
  await expect(ticket.locator('.ok-box')).toContainText('Sent')

  // Revoke on the server: the app drops within a second and says why.
  server.cli(['devices', 'revoke', id, '--yes'])
  await expect(page.locator('.statusbar .env')).toHaveText('OFFLINE', { timeout: 5000 })
  await page.locator('.statusbar .env').click()
  await expect(modal.locator('.error-box')).toContainText(/revoked/)
})

async function launchSelected() {
  a = await launch({ permissions: false })
  const { page, server } = a
  const modal = page.locator('.server-dialog')
  await modal.locator('input[name="pair-input"]').fill(server.pair('read,preview').link)
  await modal.getByRole('button', { name: 'Pair', exact: true }).click()
  await modal.getByRole('button', { name: 'Close' }).click()
  await expectConnected(page)
  await page.locator('.acct-select').selectOption('5WT00002')
  await expect(panel(page, 'positions')).toContainText('MSFT')
  return a
}

test('Enter in any field of the pairing window pairs, once per press', async () => {
  a = await launch({ permissions: false })
  const { page, server } = a
  const modal = page.locator('.modal.server-dialog')
  const input = modal.locator('input[name="pair-input"]')
  await page.evaluate(() => {
    // the button says so each time a code is tried
    let busy = false
    ;(window as any).tries = 0
    new MutationObserver(() => {
      const now = document.querySelector('.server-dialog .primary')?.textContent === 'Pairing…'
      if (now && !busy) (window as any).tries++
      busy = now
    }).observe(document.body, { subtree: true, childList: true, characterData: true })
  })
  const tries = () => page.evaluate(() => (window as any).tries)
  await input.press('Enter')
  expect(await tries()).toBe(0)
  await input.fill('AAAAA-AAAAA')
  await modal.locator('input[name="server-url"]').fill(server.url)
  await page.keyboard.down('Enter')
  await expect(modal.locator('.error-box')).toContainText(/Wrong or expired/)
  for (let n = 0; n < 5; n++) await page.keyboard.down('Enter')
  await page.keyboard.up('Enter')
  expect(await tries()).toBe(1)
  await input.fill(server.pair('read,preview').link)
  await modal.locator('input[name="device-name"]').fill('by key')
  await modal.locator('input[name="device-name"]').press('Enter')
  await expect(modal.locator('.ok-box')).toContainText('Paired')
  expect((JSON.parse(server.cli(['devices', 'list', '--json'])) as { name: string }[]).map((d) => d.name)).toEqual(['by key'])
})

test('Pair again drops the previous desk, including late replies and the offline cache', async () => {
  const { page, home, app } = await launchSelected()
  const account = page.locator('.acct-select')
  await page.evaluate(async () => {
    const t = window.tasty
    t.setUserState('only-on-a', 1)
    await t.preview({
      accountNumber: '5WT00002',
      order: { orderType: 'Limit', timeInForce: 'Day', price: 1, priceEffect: 'Debit', legs: [{ instrumentType: 'Equity', symbol: 'MSFT', quantity: 1, action: 'Buy to Open' }] }
    })
  })

  // Hold a real response at the SDK boundary, past the lifetime of A's socket.
  await app.evaluate(() => {
    const hooks = (globalThis as any).__tastyTest
    const c = hooks.client()
    const call = c.call.bind(c)
    c.call = async (method: string, ...args: unknown[]) => {
      const result = await call(method, ...args)
      if (method === 'account.select') await new Promise((resolve) => (hooks.release = resolve))
      return result
    }
  })
  await page.evaluate(() => {
    void window.tasty.selectAccount('5WT00001').catch(() => {})
  })
  await expect.poll(() => app.evaluate(() => !!(globalThis as any).__tastyTest.release)).toBe(true)

  const b = await startSimServer({
    initArgs: ['--data', join(home, 'server-b')],
    env: { TDSRV_SIM_ACCOUNT_PREFIX: '2ND' }
  })
  try {
    await page.locator('.statusbar .env').click()
    const modal = page.locator('.server-dialog')
    await modal.getByRole('button', { name: /Pair again/ }).click()
    await modal.locator('input[name="pair-input"]').fill(b.pair('read,preview').link)
    await modal.getByRole('button', { name: 'Pair', exact: true }).click()
    await expect(page.locator('.statusbar .env')).toHaveAttribute('title', `Server: ${b.url}`)
    await expect(account).toHaveValue('2ND00001', { timeout: 5000 })
    await app.evaluate(() => (globalThis as any).__tastyTest.release())
    await expectConnected(page)
    expect(await page.evaluate(() => window.tasty.intents())).toEqual([])
    expect(await page.evaluate(async () => (await window.tasty.accountSnapshot()).accountNumber)).toBe('2ND00001')
    await expect(account).not.toContainText('5WT')
    await expect(panel(page, 'positions')).toContainText('AAPL')
    await a.close({ keepHome: true })
  } finally {
    await b.stop()
  }

  const cache = readFileSync(join(home, 'cache.json'), 'utf8')
  expect(cache).not.toMatch(/5WT|only-on-a/)
  a = await launch({ home, server: b })
  await expect(a.page.locator('.acct-select')).toHaveValue('2ND00001')
  await expect(a.page.locator('.statusbar .badge.stale')).toContainText('CACHED')
})

test('the same server at a new address keeps the cached desk before connecting', async () => {
  const { home, server, page } = await launchSelected()
  await page.evaluate(() => window.tasty.reconnectServer())
  await expectConnected(page)
  await expect(page.locator('.acct-select')).toHaveValue('5WT00002')
  await a.close({ keepHome: true })
  const file = join(home, 'state.json')
  const state = JSON.parse(readFileSync(file, 'utf8'))
  state.server.url = 'http://127.0.0.1:1'
  writeFileSync(file, JSON.stringify(state))
  a = await launch({ home, server })
  await expect(a.page.locator('.acct-select')).toHaveValue('5WT00002', { timeout: 5000 })
  await expect(a.page.locator('.statusbar .badge.stale')).toContainText('CACHED')
})

test('Pair again on the same server uses only the new code’s grants and survives restart', async () => {
  a = await launch({ permissions: false })
  const { home, server, page } = a
  const modal = page.locator('.server-dialog')
  const input = modal.locator('input[name="pair-input"]')
  const pair = modal.getByRole('button', { name: 'Pair', exact: true })
  await input.fill(server.pair('read,preview').link)
  await pair.click()
  await expect(modal.locator('.ok-box')).toContainText('Paired')
  const original = await page.evaluate(() => window.tasty.server())
  expect(original.permissions).toEqual(['read', 'preview'])
  await modal.getByRole('button', { name: /Pair again/ }).click()
  await expect(modal).toContainText('creates a new device')
  await expect(modal.locator('.ok-box')).toBeHidden()
  await expect(modal.locator('input[name="server-url"]')).toHaveValue(server.url)
  const key = () => readFileSync(join(home, 'device-key.bin'))
  const originalKey = key()
  await input.fill('AAAAA-AAAAA')
  await pair.click()
  await expect(modal.locator('.error-box')).toContainText(/Wrong or expired/)
  // Not expectConnected: it would put the open dialog away.
  await expect(page.locator('.statusbar .conn', { hasText: 'Server' })).toHaveClass(/conn-connected/)
  expect(await page.evaluate(() => window.tasty.server())).toMatchObject({ deviceId: original.deviceId, permissions: original.permissions })

  expect(key().equals(originalKey)).toBe(true)
  const code = server.pair('all')
  await input.fill(code.link)
  await pair.click()
  await expect(modal.locator('.ok-box, .error-box')).toContainText('Paired')
  const next = await page.evaluate(() => window.tasty.server())
  expect(next.deviceId).not.toBe(original.deviceId)
  expect(next.permissions).toEqual(code.permissions)
  expect(next.permissions).toContain('trade')
  await a.close({ keepHome: true, keepServer: true })
  try {
    a = await launch({ home, server })
    await expectConnected(a.page)
    expect(await a.page.evaluate(() => window.tasty.server())).toMatchObject({ deviceId: next.deviceId, permissions: code.permissions })
    server.cli(['devices', 'revoke', next.deviceId!, '--yes'])
    await expect(a.page.locator('.statusbar .env')).toHaveText('OFFLINE')
    const restricted = await a.page.evaluate((link) => window.tasty.pairServer({ link }), server.pair('read,preview').link)
    expect(restricted.permissions).toEqual(['read', 'preview'])
    expect(restricted.deviceId).not.toBe(next.deviceId)
    const devices = JSON.parse(server.cli(['devices', 'list', '--json'])) as { id: string; revokedAt?: number; permissions: string[] }[]
    expect(devices.find((d) => d.id === original.deviceId)?.permissions).toEqual(original.permissions)
    expect(devices.find((d) => d.id === next.deviceId)?.revokedAt).toBeTruthy()
  } finally {
    await server.stop()
  }
})

test('offline restarts preserve the last account refresh time', async () => {
  const { home, server, page } = await launchSelected()
  await server.stop()
  await expect(page.locator('.statusbar .env')).toHaveText('OFFLINE')
  const stale = await page.evaluate(async () => (await window.tasty.init()).boot.freshness)
  expect(stale.asOf).toBeGreaterThan(0)
  await a.close({ keepHome: true })
  const cache = () => JSON.parse(readFileSync(join(home, 'cache.json'), 'utf8'))
  const first = cache()
  a = await launch({ home, server })
  await expect(a.page.locator('.statusbar .badge.stale')).toHaveAttribute('title', /Showing data from/)
  const restarted = await a.page.evaluate(async () => (await window.tasty.init()).boot.freshness)
  await a.close({ keepHome: true })
  const second = cache()
  expect(second.account).toEqual(first.account)
  expect(second.savedAt).toBe(first.savedAt)
  expect(restarted).toEqual(stale)
  expect(first.savedAt).toBe(stale.asOf)
})
