import { expect, test } from '@playwright/test'
import { mkdirSync, readFileSync } from 'node:fs'
import { expectConnected, launch, panel, pickSymbol, showTab, type Launched } from './app'

/**
 * Live smoke test against a real tastytrade account. READ-ONLY by construction:
 * the app runs with TASTY_FORCE_READONLY=1 (main refuses submit/replace/cancel),
 * and this spec only ever clicks Review (a dry-run). Never Send, never Cancel.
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
test.afterAll(async () => {
  await a?.close() // also deletes the temp profile holding the encrypted credentials
})

test(`live ${env}: connects read-only and every panel shows real data`, async () => {
  test.setTimeout(150_000)
  a = await launch({ TASTY_ENV: env, TASTY_FORCE_READONLY: '1' })
  const { page } = a
  const shots = 'e2e-results/live'
  mkdirSync(shots, { recursive: true })

  // Safety first: prove the hard read-only switch is active before any credentials exist.
  await expect(page.locator('.statusbar')).toContainText('READ-ONLY')
  const refused = await page.evaluate(() => (window as any).tasty.cancel('0'))
  expect(refused.ok).toBe(false)
  expect(refused.error).toMatch(/read-only/i)

  // With no saved credentials the app opens the Connection dialog by itself.
  const modal = page.locator('.modal')
  await modal.waitFor({ timeout: 3000 }).catch(() => {})
  if (!(await modal.isVisible())) await page.locator('.statusbar .env').click()
  await modal.getByRole('button', { name: env === 'production' ? 'Live' : 'Sandbox', exact: true }).click()
  const inputs = modal.locator('input[type="password"]')
  await inputs.nth(0).fill(readFileSync(secretFile!, 'utf8').trim())
  await inputs.nth(1).fill(readFileSync(refreshFile!, 'utf8').trim())
  await expect(modal.locator('input[type="checkbox"]')).toBeChecked()
  await modal.getByRole('button', { name: 'Connect' }).click()
  await expect(modal).toHaveCount(0, { timeout: 30_000 })

  await expect(page.locator('.statusbar .env')).toHaveText(env === 'production' ? 'LIVE' : 'SANDBOX')
  await expectConnected(page)
  await expect(page.locator('.statusbar')).toContainText('READ-ONLY')

  // Watchlist: real-time quotes.
  const spy = panel(page, 'watchlist').locator('tr', { hasText: /^SPY/ }).first()
  await expect(spy.locator('td.num').first()).toHaveText(/\d+\.\d{2}/, { timeout: 20_000 })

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
  await expect(chain.locator('tbody tr:not(.spacer-row) td.ask').nth(5)).toHaveText(/\d+\.\d{2}/, { timeout: 20_000 })
  await page.screenshot({ path: `${shots}/chain.png` })
})
