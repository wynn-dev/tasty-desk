import { expect, test } from '@playwright/test'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { startSimServer } from '../scripts/sim-server.mjs'
import { expectConnected, launch, panel, pickSymbol, type Launched } from './app'

// Instant start: the last session's desk is painted from the disk cache on the
// first frame, marked stale, before (here: without) a server connection.

let a: Launched
test.afterEach(async () => a?.close())

test('an early update for another account never chooses the account on startup', async () => {
  const server = await startSimServer({ env: { TDSRV_SIM_EARLY_ACCOUNT: '1' } })
  try {
    a = await launch({ server })
    await expectConnected(a.page)
    const picker = a.page.locator('.acct-select')
    await expect(picker).toHaveValue('5WT00001')
    await a.page.evaluate(() => window.tasty.selectAccount('5WT00002'))
    await expect(picker).toHaveValue('5WT00002')

    // Keep the paired device but load its saved choice from the server alone.
    const { home } = a
    await a.close({ keepHome: true })
    rmSync(join(home, 'cache.json'), { force: true })
    a = await launch({ server, home })
    await expectConnected(a.page)
    await expect(a.page.locator('.acct-select')).toHaveValue('5WT00002')
  } finally {
    await server.stop()
  }
})

test('paints the cached desk on the first frame while the server is down', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  const positions = panel(page, 'positions').locator('tbody tr')
  await expect(positions.first()).toBeVisible()
  const firstPosition = (await positions.first().locator('td').first().textContent())!.trim()
  const netLiq = page.locator('.titlebar .kv', { hasText: 'Net liq' }).locator('b')
  await expect(netLiq).toHaveText(/\$/)
  await expect.poll(() => panel(page, 'watchlist').locator('canvas.grid-canvas').evaluate((el: any) => el.__grid?.getRow('SPY')?.last ?? '')).toMatch(/\d+\.\d{2}/)
  await pickSymbol(panel(page, 'chart'), 'SPY')
  await expect.poll(() => panel(page, 'chart').locator('.chart-canvas').evaluate((el: any) => el.__engine.series.length)).toBeGreaterThan(50)
  await expect(page.locator('.app')).not.toHaveClass(/stale/)

  // Quit, take the server away, start again.
  const { home, server } = a
  await a.close({ keepHome: true, keepServer: true })
  await server.stop()
  a = await launch({ home, server })
  const p2 = a.page

  // The desk is there with the last values, marked as cached.
  await expect(panel(p2, 'positions').locator('tbody tr').first()).toContainText(firstPosition, { timeout: 5000 })
  await expect(p2.locator('.titlebar .kv', { hasText: 'Net liq' }).locator('b')).toHaveText(/\$[\d,]+\.\d{2}/)
  await expect.poll(() => panel(p2, 'watchlist').locator('canvas.grid-canvas').evaluate((el: any) => el.__grid?.getRow('SPY')?.last ?? '')).toMatch(/\d+\.\d{2}/)
  await expect.poll(() => panel(p2, 'chart').locator('.chart-canvas').evaluate((el: any) => el.__engine.series.length)).toBeGreaterThan(50)
  await expect(panel(p2, 'chart').locator('.symbol-input input')).toHaveValue('SPY')
  await expect(panel(p2, 'chart').locator('.chart-host')).toHaveClass(/stale/)
  await expect(p2.locator('.app')).toHaveClass(/stale/)
  await expect(p2.locator('.statusbar .badge.stale')).toContainText('CACHED')
  await expect(p2.locator('.statusbar .env')).toHaveText('OFFLINE')
  await expect(p2.locator('.statusbar .conn', { hasText: 'Server' })).not.toHaveClass(/conn-connected/)
  // OFFLINE says what is going on, with the way to try now beside it.
  await expect(p2.getByRole('button', { name: 'Reconnect' })).toBeEnabled({ timeout: 5000 })
  await expect(p2.locator('.statusbar .env')).toHaveAttribute('title', /Not connected[^]*Showing data from/)

  // It painted without the server: first content was reported.
  const t = (await a.app.evaluate(() => (globalThis as any).__tastyTest.startup())) as { launchedAt: number; marks: Record<string, number> }
  expect(t.marks['first-content']).toBeGreaterThan(t.launchedAt)
  expect(t.marks['first-live-quote']).toBeUndefined()
})
