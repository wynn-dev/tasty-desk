import { expect, test } from '@playwright/test'
import { startSimServer } from '../scripts/sim-server.mjs'
import { expectConnected, launch, panel, pickSymbol, showTab } from './app'

test('missing prices: positions and fills keep quantities and hide unknown prices', async () => {
  const server = await startSimServer({ preload: '../server/tests/missingPrices.ts' })
  try {
    const app = await launch({ server })
    try {
      const { page } = app
      await expectConnected(page)
      await showTab(page, 'Positions')
      const pos = panel(page, 'positions')
      const cells = (symbol: string) => pos.locator('tbody tr', { hasText: symbol }).locator('td')
      // Its day is known from tastytrade's own day basis, without what was paid.
      await expect(cells('AAPL')).toHaveText(['AAPL', '100', '—', /\d+\.\d\d/, /\d\.\d\d$/, '—', '100', 'Close'])
      await expect(cells('NVDA')).toHaveText([/NVDA/, '-2', '—', /\d+\.\d\d/, '—', '—', /\d/, 'Close'])
      await expect(cells('SPY').nth(2)).toHaveText('690.00')
      await expect(cells('SPY').nth(5)).toHaveText(/\d/)
      await expect(pos.locator('.totals.not-current')).toHaveAttribute('title', /AAPL \(average cost\)/)
      await expect(page.locator('.titlebar .not-current')).toHaveCount(2)
      await expect(pos.locator('.totals')).not.toHaveAttribute('title', /SPY|ES/)
      await showTab(page, 'Account')
      await expect(panel(page, 'account').locator('.not-current')).toHaveCount(2)
      await showTab(page, 'Orders')
      const orders = panel(page, 'orders')
      await orders.getByText('Filled', { exact: true }).click()
      const price = (symbol: string) => orders.locator('tbody tr', { hasText: symbol }).locator('td.status + td')
      await expect(price('AMD')).toHaveText('—')
      await expect(price('SPY')).toHaveText('690.00')

      const chart = panel(page, 'chart')
      const lines = () => chart.locator('.chart-canvas').evaluate((el: any) => el.__engine.positions.map((p: { price: number }) => p.price))
      await pickSymbol(chart, 'SPY')
      await expect.poll(lines).toEqual([690])
      await pickSymbol(chart, 'AAPL')
      await expect.poll(lines).toEqual([])

      await page.locator('.dv-actions button[title="Add panel"]').nth(1).click()
      await page.locator('.add-menu').getByText('Option Chain').click()
      const chain = panel(page, 'chain')
      await pickSymbol(chain, 'NVDA')
      const grid = chain.locator('canvas.grid-canvas')
      await expect.poll(() => grid.evaluate((el: any) => el.__grid?.getRow(0)?.put)).toMatch(/^NVDA /)
      await chain.locator('.exp-strip button').nth(2).click()
      const labels = () => grid.evaluate((el: any) => Array.from({ length: el.__grid.rowCount() }, (_, i) => el.__grid.describe(i)))
      await expect.poll(labels).toContain('Short 2 put, opened at —')
    } finally {
      await app.close()
    }
  } finally {
    await server.stop()
  }
})

test('missing multiplier keeps the option mark but hides P&L and delta', async () => {
  const server = await startSimServer({ preload: '../server/tests/missingMultiplier.ts' })
  try {
    const app = await launch({ server })
    try {
      await expectConnected(app.page)
      await showTab(app.page, 'Positions')
      const pos = panel(app.page, 'positions')
      const cells = (strike: string) => pos.locator('tbody tr', { hasText: strike }).locator('td')
      await expect(cells('675C')).toHaveText([/675C/, '2', '22.05', /\d/, /\d/, /\d/, /\d/, 'Close'])
      await expect(cells('670C')).toHaveText([/670C/, '2', '22.05', /\d/, '—', '—', '—', 'Close'])
      await expect(pos.locator('.totals.not-current')).toHaveAttribute('title', /670C \(contract size\)/)
    } finally {
      await app.close()
    }
  } finally {
    await server.stop()
  }
})
