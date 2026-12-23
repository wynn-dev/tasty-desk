import { expect, test } from '@playwright/test'
import { mkdirSync } from 'node:fs'
import { startSimServer, type SimServer } from '../scripts/sim-server.mjs'
import { expectConnected, launch, panel, pickSymbol, showTab, type Launched } from './app'

/**
 * Live smoke test against a real tastytrade account. READ-ONLY by construction:
 * the server runs with `start --read-only` (the TASTY_FORCE_READONLY equivalent:
 * it refuses every submit, replace and cancel, and no client can switch it off),
 * and this spec only ever clicks Review (a dry-run). Never Send, never Cancel.
 * The credentials go to the server with `tdsrv login --secret-file/--refresh-file`;
 * the app never sees them.
 *
 *   TASTY_LIVE_SECRET_FILE=... TASTY_LIVE_REFRESH_FILE=... pnpm test:e2e:live
 */
const secretFile = process.env.TASTY_LIVE_SECRET_FILE
const refreshFile = process.env.TASTY_LIVE_REFRESH_FILE
const env = process.env.TASTY_LIVE_ENV === 'sandbox' ? 'sandbox' : 'production'

test.skip(!secretFile || !refreshFile, 'set TASTY_LIVE_SECRET_FILE and TASTY_LIVE_REFRESH_FILE')
// Traces would record typed credentials; keep them off.
test.use({ trace: 'off', screenshot: 'off' })

let a: Launched
let server: SimServer
test.afterAll(async () => {
  await a?.close()
  await server?.stop() // also deletes the server config holding the encrypted credentials
})

test(`live ${env}: connects read-only and every panel shows real data`, async () => {
  test.setTimeout(150_000)
  server = await startSimServer({
    readOnly: true,
    initArgs: ['--env', env],
    setup: (cli) => cli(['login', '--secret-file', secretFile!, '--refresh-file', refreshFile!])
  })
  a = await launch({ server, env: { TASTY_DESK_PAIR: server.pair('all').link } })
  const { page } = a
  const shots = 'e2e-results/live'
  mkdirSync(shots, { recursive: true })

  // Safety first: prove the hard read-only switch is active.
  await expect(page.locator('.statusbar')).toContainText('READ-ONLY', { timeout: 30_000 })
  await expect.poll(() => page.evaluate(() => (window as any).tasty.status().then((s: any) => s.readOnlyLocked))).toBe(true)
  // A cancel is refused before anything else happens (the account number is irrelevant: read-only is checked first).
  const refused = await page.evaluate(() =>
    (window as any).tasty.planCancels([{ accountNumber: 'none', orderId: '0' }]).then(
      () => 'sent',
      (e: Error) => e.message
    )
  )
  expect(refused).toMatch(/read-only/i)

  await expect(page.locator('.statusbar .env')).toHaveText(env === 'production' ? 'LIVE' : 'SANDBOX')
  await expectConnected(page)
  await expect(page.locator('.statusbar')).toContainText('READ-ONLY')

  // Watchlist: real-time quotes.
  await expect.poll(() => panel(page, 'watchlist').locator('canvas.grid-canvas').evaluate((el: any) => el.__grid?.getRow('SPY')?.last ?? ''), { timeout: 20_000 }).toMatch(/\d+\.\d{2}/)

  // Positions with marks.
  await showTab(page, 'Positions')
  const rows = panel(page, 'positions').locator('tbody tr:not(.group-row)')
  await expect(rows.first()).toBeVisible({ timeout: 20_000 })
  const n = await rows.count()
  expect(n).toBeGreaterThan(0)
  await expect.poll(async () => (await rows.allTextContents()).filter((t) => /\d+\.\d{2}/.test(t)).length, { timeout: 20_000 }).toBe(n)

  // Account balances.
  await showTab(page, 'Account')
  await expect(panel(page, 'account')).toContainText(/Net Liq/i)
  await expect(panel(page, 'account')).toContainText(/\$[\d,]+\.\d{2}/)

  // Orders: visible but every cancel control is disabled.
  await showTab(page, 'Orders')
  const orders = panel(page, 'orders')
  await expect(orders.getByRole('button', { name: 'Cancel all' })).toBeDisabled()
  for (const b of await orders.getByRole('button', { name: /^Cancel$|all$/ }).all()) await expect(b).toBeDisabled()

  // Chart draws real candles.
  await expect(panel(page, 'chart').locator('canvas').first()).toBeVisible()

  // Ticket: dry-run only. No Send button may exist.
  const ticket = panel(page, 'ticket')
  await pickSymbol(ticket, 'SPY')
  await expect(ticket.locator('.legs')).toContainText('SPY')
  await ticket.locator('.price-row input').fill('100') // far below market even if it could be sent
  await ticket.getByRole('button', { name: 'Review' }).click()
  await expect(ticket.locator('.review')).toBeVisible({ timeout: 20_000 })
  await expect(ticket.getByRole('button', { name: /^Send/ })).toHaveCount(0)
  await page.screenshot({ path: `${shots}/desk.png` })

  // Option chain for a real symbol, with live quotes.
  await page.locator('.dv-actions button[title="Add panel"]').first().click()
  await page.locator('.add-menu').getByText('Option Chain').click()
  const chain = panel(page, 'chain')
  await pickSymbol(chain, 'SPY')
  await expect.poll(() => chain.locator('canvas.grid-canvas').evaluate((el: any) => el.__grid?.getRow(5)?.cAsk ?? ''), { timeout: 20_000 }).toMatch(/\d+\.\d{2}/)
  await page.screenshot({ path: `${shots}/chain.png` })
})
