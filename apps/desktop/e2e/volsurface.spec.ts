import { expect, test } from '@playwright/test'
import { expectConnected, launch, panel, type Launched } from './app'

let a: Launched
test.afterAll(async () => a?.close())

test('Vol Surface follows a linked option to its underlying', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  // A slow start shows the pairing dialog before the automatic pairing is done.
  const cancel = page.locator('.modal').getByRole('button', { name: 'Cancel' })
  if (await cancel.isVisible()) await cancel.click()
  await page.locator('.dv-actions button[title="Add panel"]').first().click()
  await page.locator('.add-menu').getByText('Vol Surface').click()
  const surface = panel(page, 'surface')
  await expect(surface).toBeVisible()
  // the default link group of a new panel, set to an option as the watchlist does
  await page.evaluate(async () => {
    const t = (window as any).tasty
    const u = await t.resolve('AAPL')
    const chain = await t.chain(u)
    const option = { symbol: chain.expirations[2].strikes[10].call, instrumentType: 'Equity Option', streamerSymbol: chain.expirations[2].strikes[10].callStreamer }
    for (const c of ['red', 'green', 'blue', 'yellow', 'purple']) t.setLink(c, option)
  })
  await expect(page.locator('.dv-tab', { hasText: 'Vol Surface · AAPL' })).toBeVisible()
  await expect(surface.locator('tbody tr').first()).toContainText(/\d+\.\d/, { timeout: 30_000 })
})
