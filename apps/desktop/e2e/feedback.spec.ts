import { expect, test, type Page } from '@playwright/test'
import { startSimServer } from '../scripts/sim-server.mjs'
import { dropProxy } from './dropProxy'
import { confirmCancel, doneResult, expectConnected, launch, pairPhone, panel, phoneCancels, pickSymbol, placeOrder, results, showTab, type LaunchOptions, type Launched } from './app'

// Positions, Orders and the ticket always say what happened (desktop sweep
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

const ACCT = '5WT00001'
const order = (o: Record<string, unknown> = {}, symbol = 'AAPL') => ({
  orderType: 'Limit',
  timeInForce: 'Day',
  price: 1,
  priceEffect: 'Debit',
  legs: [{ instrumentType: 'Equity', symbol, quantity: 1, action: 'Buy to Open' }],
  ...o
})
const stopOrder = (stopTrigger: number, symbol = 'AAPL') => order({ orderType: 'Stop', price: undefined, priceEffect: undefined, stopTrigger }, symbol)

async function setLink(page: Page, kind: string, color: string) {
  await panel(page, kind).locator('.link-picker > button').click()
  await panel(page, kind).locator(`.link-menu .link-${color}`).click()
}

async function ordersPanel(page: Page) {
  await showTab(page, 'Orders')
  return panel(page, 'orders')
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

test('D8: clicking the symbol of an order links it, like Positions', async () => {
  const page = await open()
  expect((await placeOrder(page, order({}, 'MSFT'))).ok).toBe(true)
  const orders = await ordersPanel(page)
  await orders.locator('tbody tr', { hasText: 'MSFT' }).locator('.sym').click()
  await expect(panel(page, 'ticket').locator('.legs')).toContainText('MSFT')
})

test('D9: a stop change starts from its trigger, and an invalid price says why', async () => {
  const page = await open()
  expect((await placeOrder(page, stopOrder(500))).ok).toBe(true)
  const orders = await ordersPanel(page)
  const row = orders.locator('tbody tr', { hasText: 'AAPL' }).first()
  await row.getByText('stop 500.00').click()
  const input = row.locator('input')
  await expect(input).toHaveValue('500')
  for (const bad of ['bad', '', '-1']) {
    await input.fill(bad)
    await input.press('Enter')
    await expect(orders.locator('.price-change')).toContainText('Enter a stop trigger')
  }
  await input.fill('510.125')
  await expect(orders.locator('.price-change')).not.toContainText('Enter a stop trigger')
  await orders.locator('.price-change').getByRole('button', { name: 'Review' }).click()
  await expect(orders.locator('.frozen-change')).toContainText('510.125')
  await orders.getByRole('button', { name: 'Discard' }).click()
  // reopened, it starts from the order again, not from what was typed
  await row.getByText('stop 500.00').click()
  await expect(input).toHaveValue('500')
  await orders.locator('.price-change').getByRole('button', { name: 'Discard' }).click()
  await expect(input).toHaveCount(0)
})

test('P3: Orders shows full prices and Eastern time, whatever the computer is set to', async () => {
  const page = await open({ env: { TZ: 'Asia/Tokyo' } })
  expect((await placeOrder(page, order({ price: 1 }))).ok).toBe(true)
  expect((await placeOrder(page, stopOrder(900.5, 'MSFT'))).ok).toBe(true)
  const orders = await ordersPanel(page)
  await expect(orders.locator('th').first()).toHaveText('Time ET')
  const row = orders.locator('tbody tr', { hasText: 'AAPL' }).first()
  await expect(row).toContainText('1.00 db')
  await expect(orders.locator('tbody tr', { hasText: 'MSFT' }).first()).toContainText('stop 900.50')
  const received = await page.evaluate(async () => (await (window as any).tasty.accountSnapshot()).orders.find((o: any) => o.legs[0].symbol === 'AAPL').receivedAt)
  const et = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).format(new Date(received))
  await expect(row.locator('td').first()).toHaveText(et)
})

test('P3: one position is counted in the singular', async () => {
  const page = await open()
  await page.evaluate(() => (window as any).tasty.selectAccount('5WT00002'))
  await expect(panel(page, 'positions').getByText('1 position', { exact: true })).toBeAttached()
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

test('without preview permission the ticket and Settings say so, and how to allow it', async () => {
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
  const dialog = page.locator('.settings')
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

test('D10: without modify permission Orders says why it cannot cancel or change', async () => {
  const page = await open({ permissions: 'read,preview' })
  const phone = await pairPhone(a.server, 'read,preview,trade')
  const i = await phone.preview({ accountNumber: ACCT, order: order() as never, clientRequestId: crypto.randomUUID() })
  await phone.submitIntent({ intentId: i.id, accountNumber: ACCT })
  const orders = await ordersPanel(page)
  const row = orders.locator('tbody tr', { hasText: 'AAPL' }).first()
  const cancel = row.getByRole('button', { name: 'Cancel' })
  await expect(cancel).toBeDisabled()
  await expect(cancel).toHaveAttribute('title', /no modify permission/)
  await expect(orders.getByRole('button', { name: 'Cancel all' })).toBeDisabled()
  await row.getByText('1.00 db').click()
  await expect(row.locator('input')).toHaveCount(0)
  phone.close()
  // and Settings has what that text promises, also for a device that may send
  const deviceId = JSON.parse(a.server.cli(['devices', 'list', '--json'])).find((d: { permissions: string[] }) => !d.permissions.includes('trade')).id
  a.server.cli(['devices', 'grant', deviceId, 'trade'])
  a.server.cli(['devices', 'deny', deviceId, 'modify'])
  await page.locator('.statusbar .env').click()
  const dialog = page.locator('.settings')
  await expect(dialog.locator('.server-perms')).toHaveText(/trade/)
  await expect(dialog).toContainText(`This device cannot change or cancel orders. To allow it, on the server run tdsrv devices grant ${deviceId} modify.`)
  a.server.cli(['devices', 'grant', deviceId, 'modify'])
  await expect(dialog).not.toContainText('cannot change or cancel')
  await page.keyboard.press('Escape')
  await expect(cancel).toBeEnabled()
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

test('D13: a failed Recheck or Dismiss says so and keeps the outcome unresolved', async () => {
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
    const row = (await ordersPanel(page)).locator('.inflight-row')
    await expect(row).toContainText('Outcome unknown')
    await server.stop()
    await expect(page.locator('.statusbar .conn', { hasText: 'Server' })).not.toHaveClass(/conn-connected/, { timeout: 30_000 })
    await box.getByRole('button', { name: 'Recheck' }).click()
    await expect(box).toContainText('Recheck failed')
    await expect(box).toContainText('Outcome unknown')
    for (const name of ['Recheck', 'Dismiss']) {
      await row.getByRole('button', { name }).click()
      if (name === 'Dismiss') await page.getByRole('button', { name: 'I checked, dismiss' }).click()
      await expect(row).toContainText(`${name} failed`)
      await expect(row).toContainText('Outcome unknown')
      await expect(row.getByRole('button', { name })).toBeEnabled()
    }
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
    ipcMain.handle('order:preview', async (e, ...args) => {
      const answer = await real(e, ...args)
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
    // what happened to it is said, under its own order; the new values are a new order
    // (the answer that was lost is known from the server: it did go out)
    await expect(doneResult(page)).toContainText(/BUY 1 AAPL · LMT 1\.00.*Sent #\d+/)
    await expect(send).toBeEnabled()
    await onlyOrders(page, [1])
  })

test('D9: a change with an unknown outcome closes its editor, which would say the order stays as it is', async () => {
  const server = await startSimServer()
  const proxy = await dropProxy(server)
  try {
    const page = await open({ server, permissions: false, env: proxy.env() })
    expect((await placeOrder(page, stopOrder(500))).ok).toBe(true)
    const orders = await ordersPanel(page)
    await orders.locator('tbody tr', { hasText: 'AAPL' }).first().getByText('stop 500.00').click()
    await orders.getByLabel('New stop trigger').fill('490')
    await orders.locator('.price-change').getByRole('button', { name: 'Review' }).click()
    await expect(orders.locator('.frozen-change')).toContainText('490')
    proxy.lose('requests')
    await orders.getByRole('button', { name: 'Send change' }).click()
    await page.waitForTimeout(700)
    proxy.cut()
    await page.evaluate(() => void (window as any).tasty.reconnectServer())
    await expect(orders.locator('.inflight-row')).toContainText('Outcome unknown')
    await expect(orders.locator('.frozen-change')).toHaveCount(0)
    await expect(orders).not.toContainText('The order stays as it is')
  } finally {
    await a.close()
    await proxy.stop()
    await server.stop()
  }
})

test('D13: a failed Dismiss of a late failure says so and keeps the notice', async () => {
  const server = await startSimServer({ env: { TDSRV_SIM_FAULTS: JSON.stringify([{ on: 'cancel', kind: 'fail-before' }]), TDSRV_SIM_RECONCILE: '600000,600000' } })
  const proxy = await dropProxy(server)
  const cut = (page: Page) => (proxy.cut(), page.evaluate(() => void (window as any).tasty.reconnectServer()))
  try {
    const page = await open({ server, permissions: false, env: proxy.env() })
    const id: string = (await placeOrder(page, order())).intent.broker.orderId
    const orders = await ordersPanel(page)
    await orders.locator('tbody tr').getByRole('button', { name: 'Cancel', exact: true }).click()
    const send = await confirmCancel(page)
    // another device's cancel is unknown, so this one is refused, and the refusal is lost on its way
    const phone = await pairPhone(server, 'read,preview,trade,modify')
    await phoneCancels(phone, id)
    proxy.lose('answers')
    await send.click()
    await page.waitForTimeout(700)
    await cut(page)
    await expect(orders.locator('.inflight-row')).toHaveCount(2)
    proxy.restore()
    await page.evaluate(() => void (window as any).tasty.reconnectServer())
    const notice = results(page).filter({ hasText: 'Refused: ' })
    await expect(notice).toHaveCount(1)
    await cut(page)
    await expect(page.locator('.statusbar .conn', { hasText: 'Server' })).not.toHaveClass(/conn-connected/)
    await notice.getByRole('button', { name: 'Dismiss' }).click()
    await expect(notice).toContainText('Dismiss failed')
    await expect(notice).not.toContainText('still unknown')
    phone.close()
  } finally {
    await a.close()
    await proxy.stop()
    await server.stop()
  }
})
