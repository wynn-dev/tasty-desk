import { test } from '@playwright/test'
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
  await showTab(page, 'Orders')
  await showTab(page, 'Account')
  await page.waitForTimeout(300)
  await page.screenshot({ path: `${out}/2-account.png` })
  await page.locator('.dv-actions button[title="Add panel"]').first().click()
  await page.screenshot({ path: `${out}/3-add-menu.png` })
  await page.locator('.add-menu').getByText('Option Chain').click()
  await pickSymbol(panel(page, 'chain'), 'SPY')
  await page.waitForTimeout(1500)
  await page.screenshot({ path: `${out}/4-chain.png` })
  await page.locator('.dv-actions button[title="Add panel"]').nth(1).click()
  await page.locator('.add-menu').getByText('Time & Sales').click()
  await page.waitForTimeout(2000)
  await page.screenshot({ path: `${out}/5-timesales.png` })
  await page.locator('.statusbar .env').click()
  await page.waitForTimeout(300)
  await page.screenshot({ path: `${out}/6-connection.png` })
  await page.keyboard.press('Escape')
  await page.locator('.modal').getByRole('button', { name: 'Cancel' }).click().catch(() => {})
  await page.locator('.statusbar .agents-btn').click()
  await page.waitForTimeout(300)
  await page.screenshot({ path: `${out}/7-agents.png` })
})
