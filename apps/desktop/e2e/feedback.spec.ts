import { expect, test, type Page } from '@playwright/test'
import { startSimServer } from '../scripts/sim-server.mjs'
import { expectConnected, launch, panel, pickSymbol, type LaunchOptions, type Launched } from './app'

// Positions and the ticket always say what happened (desktop sweep
// D7-D11, D13, P3-P5), against a simulator server.

let a: Launched
test.afterEach(async () => {
  await a?.close()
})

async function open(opts?: LaunchOptions): Promise<Page> {
  a = await launch(opts)
  await expectConnected(a.page)
  return a.page
}

async function setLink(page: Page, kind: string, color: string) {
  await panel(page, kind).locator('.link-picker > button').click()
  await panel(page, kind).locator(`.link-menu .link-${color}`).click()
}

const field = (page: Page, label: string) => panel(page, 'ticket').locator('label', { hasText: label }).locator('input, select')

test('D7: Close says when no ticket shares the link, and leaves other tickets alone', async () => {
  const page = await open()
  const ticket = panel(page, 'ticket')
  const positions = panel(page, 'positions')
  await pickSymbol(ticket, 'QQQ')
  await expect(ticket.locator('.legs')).toContainText('QQQ')
  await setLink(page, 'positions', 'purple')
  const close = positions.locator('tbody tr', { hasText: 'AAPL' }).first().getByRole('button', { name: 'Close' })
  await close.click()
  await expect(positions.locator('.warn-box')).toContainText('No open ticket')
  await expect(ticket.locator('.legs')).toContainText('QQQ')
  // on the ticket's link the same click stages it, and the message goes
  await setLink(page, 'positions', 'red')
  await expect(positions.locator('.warn-box')).toHaveCount(0)
  await close.click()
  await expect(ticket.locator('.legs')).toContainText('AAPL')
  await page.waitForTimeout(800)
  await expect(positions.locator('.warn-box')).toHaveCount(0)
})

test('D7: a ticket in another window counts', async () => {
  const page = await open()
  const second = a.app.waitForEvent('window')
  await page.evaluate(() => (window as any).tasty.popout({ component: 'ticket', params: { link: 'purple' } }, 200, 200))
  const other = await second
  await expect(panel(other, 'ticket')).toContainText('Enter a symbol')
  await setLink(page, 'positions', 'purple')
  await panel(page, 'positions').locator('tbody tr', { hasText: 'AAPL' }).first().getByRole('button', { name: 'Close' }).click()
  await expect(panel(other, 'ticket').locator('.legs')).toContainText('AAPL')
  await page.waitForTimeout(800)
  await expect(panel(page, 'positions').locator('.warn-box')).toHaveCount(0)
})

test('P3: one position is counted in the singular', async () => {
  const page = await open()
  await page.evaluate(() => (window as any).tasty.selectAccount('5WT00002'))
  await expect(panel(page, 'positions').getByText('1 position', { exact: true })).toBeVisible()
})

test('D10: without trade permission the ticket reviews, and says why it cannot send', async () => {
  const page = await open({ permissions: 'read,preview' })
  const ticket = panel(page, 'ticket')
  await pickSymbol(ticket, 'AAPL')
  await expect(ticket.locator('.note.warn')).toContainText('no trade permission')
  await ticket.locator('.price-row input').fill('1')
  await ticket.getByRole('button', { name: 'Review' }).click()
  await expect(ticket.locator('.review-frozen')).toBeVisible()
  await expect(ticket.getByRole('button', { name: /^Send/ })).toHaveCount(0)
  await expect(ticket.locator('.note.warn')).toContainText('no trade permission')
})

test('D11: a stop has no dollar estimate, whatever price was typed before', async () => {
  const page = await open()
  const ticket = panel(page, 'ticket')
  await pickSymbol(ticket, 'AAPL')
  await ticket.locator('.price-row input').fill('123')
  await expect(ticket.locator('.facts')).toContainText('$123.00')
  await field(page, 'Order type').selectOption('Stop')
  await field(page, 'Stop trigger').fill('500')
  await expect(ticket.locator('.facts')).not.toContainText('$')
  await expect(ticket.locator('.facts')).toContainText('Market price once triggered')
})

test('P5: the simulator is named as the checker', async () => {
  const page = await open()
  const ticket = panel(page, 'ticket')
  await pickSymbol(ticket, 'AAPL')
  await ticket.locator('.price-row input').fill('1')
  await ticket.getByRole('button', { name: 'Review' }).click()
  await expect(ticket.locator('.review.ok')).toHaveText('Order checked by the simulator. No warnings.')
})

test('P4: the review countdown never exceeds the time the review is valid', async () => {
  const page = await open()
  const ticket = panel(page, 'ticket')
  await pickSymbol(ticket, 'AAPL')
  await ticket.locator('.price-row input').fill('1')
  await page.waitForTimeout(4000)
  await page.evaluate(() => {
    const seen: number[] = ((window as any).__valid = [])
    new MutationObserver(() => {
      const m = /Review valid (\d+)s/.exec(document.querySelector('.review-frozen')?.textContent ?? '')
      if (m) seen.push(Number(m[1]))
    }).observe(document.body, { childList: true, subtree: true, characterData: true })
  })
  await ticket.getByRole('button', { name: 'Review' }).click()
  await expect(ticket.locator('.review.ok')).toBeVisible()
  await page.waitForTimeout(2200)
  const seen = await page.evaluate(() => (window as any).__valid as number[])
  expect(Math.max(...seen)).toBeLessThanOrEqual(120)
  // and it counts down
  expect(Math.min(...seen)).toBeLessThan(Math.max(...seen))
})

test('D13: a failed Recheck says so and keeps the outcome unresolved', async () => {
  const server = await startSimServer({ env: { TDSRV_SIM_FAULTS: JSON.stringify([{ on: 'submit', kind: 'fail-before' }]), TDSRV_SIM_RECONCILE: '600000,600000' } })
  try {
    const page = await open({ server })
    const ticket = panel(page, 'ticket')
    await pickSymbol(ticket, 'AAPL')
    await ticket.locator('.price-row input').fill('1')
    await ticket.getByRole('button', { name: 'Review' }).click()
    await ticket.getByRole('button', { name: /^Send/ }).click()
    const box = ticket.locator('.outcome-unknown')
    await expect(box).toContainText('Outcome unknown')
    await server.stop()
    await expect(page.locator('.statusbar .conn', { hasText: 'Server' })).not.toHaveClass(/conn-connected/, { timeout: 30_000 })
    await box.getByRole('button', { name: 'Recheck' }).click()
    await expect(box).toContainText('Recheck failed')
    await expect(box).toContainText('Outcome unknown')
  } finally {
    await a.close()
    await server.stop()
  }
})
