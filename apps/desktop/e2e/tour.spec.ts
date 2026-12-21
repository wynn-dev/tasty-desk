import { expect, test } from '@playwright/test'
import { mkdirSync } from 'node:fs'
import { expectConnected, launch, panel, pickSymbol, showTab, type Launched } from './app'

// Visual tour: screenshots of every panel in the simulator, for design review.
const out = 'e2e-results/tour'
let a: Launched
test.afterAll(async () => a?.close())

test('tour', async () => {
  mkdirSync(out, { recursive: true })
  a = await launch()
  const { page } = a
  await page.setViewportSize({ width: 1680, height: 1000 }).catch(() => {})
  await expectConnected(page)
  const ticket = panel(page, 'ticket')
  await pickSymbol(ticket, 'AAPL')
  await ticket.getByRole('button', { name: 'Review' }).click()
  await page.waitForTimeout(1500)
  await page.screenshot({ path: `${out}/1-desk.png` })

  // Chart: indicators, drawings, a resting order and the indicator picker.
  const chart = panel(page, 'chart')
  await expect.poll(() => chart.locator('.chart-canvas').evaluate((el: any) => el.__engine.series.length), { timeout: 20_000 }).toBeGreaterThan(50)
  await chart.locator('.chart-canvas').evaluate((el: any) => {
    const e = el.__engine
    e.hitTest(0, 0)
    e.addIndicator('ema', { length: 21 })
    e.addIndicator('vwap')
    e.addIndicator('rsi')
    const n = e.series.length
    const t = (k: number) => e.series.time[n - 1 - k]
    const c = (k: number) => e.series.close[n - 1 - k]
    let lo = Infinity, hi = -Infinity
    for (let k = 10; k < 70; k++) {
      lo = Math.min(lo, e.series.low[n - 1 - k])
      hi = Math.max(hi, e.series.high[n - 1 - k])
    }
    e.addDrawing({ id: 'fib', type: 'fib-retracement', points: [{ time: t(70), price: lo }, { time: t(10), price: hi }] })
    e.addDrawing({ id: 'tl', type: 'trend', points: [{ time: t(90), price: c(90) }, { time: t(30), price: c(30) }] })
    e.showLast(120)
  })
  const px = await chart.locator('.chart-canvas').evaluate((el: any) => Math.round(el.__engine.series.close[el.__engine.series.length - 1] * 0.996 * 100) / 100)
  await page.evaluate(
    (price) =>
      (window as any).tasty.submit({ orderType: 'Limit', timeInForce: 'Day', price, priceEffect: 'Debit', legs: [{ instrumentType: 'Equity', symbol: 'AAPL', quantity: 10, action: 'Buy to Open' }] }),
    px
  )
  await page.waitForTimeout(1200)
  const b = (await chart.locator('.chart-canvas').boundingBox())!
  await page.mouse.move(b.x + b.width * 0.62, b.y + b.height * 0.35)
  await page.waitForTimeout(300)
  await page.screenshot({ path: `${out}/2-chart.png` })
  await chart.getByRole('button', { name: 'Indicators' }).click()
  await page.waitForTimeout(200)
  await page.screenshot({ path: `${out}/3-indicators.png` })
  await page.keyboard.press('Escape')
  await chart.getByRole('button', { name: 'More tools' }).first().click()
  await page.waitForTimeout(200)
  await page.screenshot({ path: `${out}/4-drawing-tools.png` })
  await page.keyboard.press('Escape')
  await page.mouse.click(b.x + 5, b.y + 5)

  await showTab(page, 'Orders')
  await showTab(page, 'Account')
  await page.waitForTimeout(300)
  await page.screenshot({ path: `${out}/5-account.png` })
  await page.locator('.dv-actions button[title="Add panel"]').first().click()
  await page.screenshot({ path: `${out}/6-add-menu.png` })
  await page.locator('.add-menu').getByText('Option Chain').click()
  await pickSymbol(panel(page, 'chain'), 'SPY')
  await page.waitForTimeout(1500)
  await page.screenshot({ path: `${out}/7-chain.png` })
  await page.locator('.dv-actions button[title="Add panel"]').nth(1).click()
  await page.locator('.add-menu').getByText('Time & Sales').click()
  await page.waitForTimeout(2000)
  await page.screenshot({ path: `${out}/8-timesales.png` })
  await page.locator('.statusbar .env').click()
  await page.waitForTimeout(300)
  await page.screenshot({ path: `${out}/9-server.png` })
  await page.keyboard.press('Escape')
  await page.locator('.modal').getByRole('button', { name: /^(Close|Cancel)$/ }).click()
  await page.locator('.statusbar .agents-btn').click()
  await page.waitForTimeout(300)
  await page.screenshot({ path: `${out}/10-agents.png` })
  await page.locator('.modal-backdrop').click({ position: { x: 5, y: 5 } })
  await expect(page.locator('.modal')).toHaveCount(0)

  // Lock screen.
  await page.getByRole('button', { name: 'Lock Tasty Desk' }).click()
  await expect(page.locator('.lock-screen')).toBeVisible()
  await page.screenshot({ path: `${out}/11-locked.png` })

  // Next launch with the server down: the cached desk, marked stale.
  const { home, server } = a
  await a.close({ keepHome: true, keepServer: true })
  await server.stop()
  a = await launch({ home, server })
  await a.page.setViewportSize({ width: 1680, height: 1000 }).catch(() => {})
  await expect(a.page.locator('.conn-banner')).toBeVisible({ timeout: 5000 })
  await a.page.waitForTimeout(500)
  await a.page.screenshot({ path: `${out}/12-cached-offline.png` })
})
