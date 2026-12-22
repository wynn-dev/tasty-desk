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

test('without preview permission the ticket and Server say so, and how to allow it', async () => {
  const page = await open({ permissions: 'read' })
  const ticket = panel(page, 'ticket')
  await pickSymbol(ticket, 'AAPL')
  await ticket.locator('.price-row input').fill('1')
  await expect(ticket.locator('.note.warn')).toContainText('no preview permission')
  await expect(ticket.getByRole('button', { name: 'Review' })).toBeDisabled()
  await ticket.locator('.price-row input').press('Enter')
  await page.waitForTimeout(500)
  await expect(ticket.locator('.review.bad')).toHaveCount(0)
  await page.locator('.statusbar .env').click()
  const deviceId = JSON.parse(a.server.cli(['devices', 'list', '--json']))[0].id
  const dialog = page.locator('.server-dialog')
  await expect(dialog).not.toContainText('can review orders')
  await expect(dialog).toContainText(`tdsrv devices grant ${deviceId} preview trade modify`)
  // one grant and the dialog follows, without pairing again
  a.server.cli(['devices', 'grant', deviceId, 'preview'])
  await expect(dialog).toContainText('can review orders but not send them')
  await page.keyboard.press('Escape')
})

test('New order stays when the device loses its trade permission after a send', async () => {
  const page = await open()
  const { ticket, review, send, frozen } = await limitTicket(page)
  await review.click()
  await send.click()
  const again = ticket.getByRole('button', { name: 'New order' })
  await expect(again).toBeVisible()
  const { id } = JSON.parse(a.server.cli(['devices', 'list', '--json']))[0]
  a.server.cli(['devices', 'deny', id, 'trade'])
  await expect(ticket.locator('.note.warn')).toContainText('no trade permission')
  // no Review that does nothing: New order first, then it reviews
  await expect(review).toHaveCount(0)
  await again.click()
  await review.click()
  await expect(frozen).toBeVisible()
  await expect(send).toHaveCount(0)
})

test('quick send: New order with the same terms is a second order; after a lost answer it is not', async () => {
  const page = await open()
  await page.evaluate(() => (window as any).tasty.updateSettings({ confirmOrders: false }))
  const { ticket, price, send } = await limitTicket(page)
  const again = ticket.getByRole('button', { name: 'New order' })
  await send.click()
  await expect(ticket.locator('.ok-box')).toBeVisible()
  await again.click()
  await send.click()
  await expect(ticket.locator('.ok-box')).toBeVisible()
  await onlyOrders(page, [1, 1])
  // this one arrives, but its answer is lost: trying again finds it instead of sending another
  await price.fill('2')
  const held = await holdReviews()
  await send.click()
  await held.answered(0)
  await held.lose(0)
  await expect(ticket.locator('.review.bad')).toContainText('Connection lost')
  await again.click()
  await send.click()
  await held.answered(1)
  await held.release(1)
  await expect(ticket.locator('.ok-box')).toBeVisible()
  await onlyOrders(page, [2, 1, 1])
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

/** The server answers reviews and quick sends as usual, but each answer reaches the ticket only on release(n), or as a lost connection on lose(n). */
async function holdReviews() {
  await a.app.evaluate(({ ipcMain }) => {
    const held: { ok: () => void; no: () => void }[] = ((globalThis as any).__held = [])
    const real = (ipcMain as any)._invokeHandlers.get('order:preview')
    ipcMain.removeHandler('order:preview')
    ipcMain.handle('order:preview', async (e, p) => {
      const answer = await real(e, p)
      return new Promise((ok, no) => held.push({ ok: () => ok(answer), no: () => no(new Error('Connection lost')) }))
    })
  })
  const answered = (n: number) => expect.poll(() => a.app.evaluate(() => (globalThis as any).__held.length)).toBe(n + 1)
  return {
    answered,
    release: (n: number) => a.app.evaluate((_e, n) => (globalThis as any).__held[n].ok(), n),
    lose: (n: number) => a.app.evaluate((_e, n) => (globalThis as any).__held[n].no(), n)
  }
}

/** The AAPL orders are exactly these. The account snapshot follows a send on its own, so wait for it, then look again for one too many. */
async function onlyOrders(page: Page, prices: number[]) {
  const orders = () => page.evaluate(async () => (await (window as any).tasty.accountSnapshot()).orders.filter((o: any) => o.legs[0].symbol === 'AAPL').map((o: any) => o.price))
  await expect.poll(orders).toEqual(prices)
  await page.waitForTimeout(500)
  expect(await orders()).toEqual(prices)
}

async function limitTicket(page: Page) {
  const ticket = panel(page, 'ticket')
  await pickSymbol(ticket, 'AAPL')
  await expect(ticket.locator('.legs')).toContainText('AAPL')
  const price = ticket.locator('.price-row input')
  await price.fill('1')
  return { ticket, price, review: ticket.getByRole('button', { name: 'Review' }), send: ticket.locator('.ticket-actions').getByRole('button', { name: /^Send/ }), frozen: ticket.locator('.review-frozen') }
}

test('an edit while a review loads drops it: Review works at once, and the late answer is never shown or sendable', async () => {
  const page = await open()
  const { ticket, price, review, send, frozen } = await limitTicket(page)
  const { answered, release } = await holdReviews()
  await review.click()
  await answered(0)
  await expect(ticket.getByRole('button', { name: 'Checking…' })).toBeDisabled()
  await price.fill('2')
  // the new values are reviewed without waiting for the old answer
  await review.click()
  await answered(1)
  // the old answer comes while the new review loads: still loading, and a second click cannot start a third
  await release(0)
  await page.waitForTimeout(300)
  await expect(ticket.getByRole('button', { name: 'Checking…' })).toBeDisabled()
  await expect(frozen).toHaveCount(0)
  await expect(send).toHaveCount(0)
  await release(1)
  await expect(frozen).toContainText('2.00')
  await expect(send).toBeEnabled()
  // the other way round: the old answer comes last, over a finished review
  await price.fill('3')
  await review.click()
  await answered(2)
  await price.fill('4')
  await review.click()
  await answered(3)
  await release(3)
  await expect(frozen).toContainText('4.00')
  await release(2)
  await page.waitForTimeout(300)
  await expect(frozen).toContainText('4.00')
  await send.click()
  await expect(ticket.locator('.ok-box')).toBeVisible()
  await onlyOrders(page, [4])
})

for (const how of ['answered', 'lost'] as const)
  test(`an edit while a quick send is on its way leaves the ticket busy until that send is ${how}`, async () => {
    const page = await open()
    await page.evaluate(() => (window as any).tasty.updateSettings({ confirmOrders: false }))
    const { ticket, price, send } = await limitTicket(page)
    const held = await holdReviews()
    await send.click()
    await held.answered(0)
    await price.fill('2')
    // no Send that looks ready and does nothing
    await expect(ticket.getByRole('button', { name: 'Checking…' })).toBeDisabled()
    await expect(send).toHaveCount(0)
    await held[how === 'lost' ? 'lose' : 'release'](0)
    // what happened to it is said, never dropped; the new values are a new order
    if (how === 'lost') await expect(ticket.locator('.review.bad')).toContainText('Connection lost')
    else await expect(ticket.locator('.ok-box')).toBeVisible()
    await expect(send).toBeEnabled()
    await onlyOrders(page, [1])
  })
