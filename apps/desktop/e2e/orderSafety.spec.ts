import { expect, test, type Locator } from '@playwright/test'
import { mkdirSync, readFileSync, rmdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { startSimServer, type SimServer } from '../scripts/sim-server.mjs'
import { confirmCancel, doneResult, expectConnected, launch, pairPhone, panel, phoneCancels, pickSymbol, placeOrder, results, showTab, type Launched, type TestHooks } from './app'
import { dropProxy } from './dropProxy'

// Regression tests for the order-safety re-review (desktop side), against a
// simulator server. TDSRV_SIM_FAULTS injects broker faults (simulator only).

let a: Launched
test.afterEach(async () => {
  await a?.close()
})

const hooks = <T>(a: Launched, fn: (t: TestHooks) => T) => a.app.evaluate((_e, src) => new Function('t', `return (${src})(t)`)((globalThis as any).__tastyTest), fn.toString()) as Promise<T>

const order = (price = 1, symbol = 'AAPL') => ({ orderType: 'Limit', timeInForce: 'Day', price, priceEffect: 'Debit', legs: [{ instrumentType: 'Equity', symbol, quantity: 1, action: 'Buy to Open' }] })

test('H10: an unknown outcome behind 101 newer reviews still shows after a restart, and acknowledging it is per device', async () => {
  // reconciliation slowed down (as for an old unknown), so only the desk's own startup query can bring it back
  const server = await startSimServer({ env: { TDSRV_SIM_FAULTS: JSON.stringify([{ on: 'submit', kind: 'fail-before' }]), TDSRV_SIM_RECONCILE: '600000,600000' } })
  a = await launch({ server })
  await expectConnected(a.page)
  const unknownId = await a.page.evaluate(async (o) => {
    const t = (window as any).tasty
    const i = await t.preview({ accountNumber: '5WT00001', order: o, clientRequestId: crypto.randomUUID() })
    const r = await t.submitIntent({ intentId: i.id, accountNumber: '5WT00001' })
    for (let n = 0; n < 101; n++) await t.preview({ accountNumber: '5WT00001', order: o, clientRequestId: crypto.randomUUID() })
    return r.outcome === 'unknown' ? r.id : `not unknown: ${r.outcome}`
  }, order(1))
  expect(unknownId).not.toMatch(/^not unknown/)
  const { home } = a
  await a.close({ keepHome: true, keepServer: true })
  a = await launch({ server, home })
  await expectConnected(a.page)
  await showTab(a.page, 'Orders')
  const row = panel(a.page, 'orders').locator(`[data-intent="${unknownId}"]`)
  await expect(row).toContainText('Outcome unknown')
  // dismissed on this device: hidden here, still unresolved on the server
  await row.getByRole('button', { name: 'Dismiss' }).click()
  await a.page.getByRole('button', { name: 'I checked, dismiss' }).click()
  await expect(row).toHaveCount(0)
  const still = await a.page.evaluate(async (id) => {
    const list = await (window as any).tasty.intents()
    return list.find((i: any) => i.id === id)?.outcome
  }, unknownId)
  expect(still).toBe('unknown')
  // A direct IPC reply can arrive after the event for the same intent.
  // Both must carry this device's acknowledgement.
  const rechecked = await a.page.evaluate((id) => window.tasty.recheckIntent(id), unknownId)
  const device = await a.page.evaluate(() => window.tasty.server())
  expect(rechecked.acknowledgedAt).toBeGreaterThan(0)
  expect(rechecked.acknowledgedBy).toBe(device.deviceId)
  await expect(row).toHaveCount(0)
  await a.close()
  await server.stop()
})

/** Ticket on MSFT with a resting limit far below the market, reviewed. */
async function reviewedTicket(page: Launched['page'], symbol = 'MSFT') {
  const ticket = panel(page, 'ticket')
  await pickSymbol(ticket, symbol)
  await expect(ticket.locator('.legs')).toContainText(symbol)
  const priceInput = ticket.locator('.price-row input')
  await expect
    .poll(async () => {
      await ticket.getByRole('button', { name: 'Bid', exact: true }).click()
      return Number(await priceInput.inputValue())
    })
    .toBeGreaterThan(0)
  await priceInput.fill(String(Math.round(Number(await priceInput.inputValue()) * 0.5)))
  await ticket.getByRole('button', { name: 'Review' }).click()
  await expect(ticket.locator('.review.ok')).toBeVisible()
  return { ticket, priceInput }
}

const dispatched = (page: Launched['page'], symbol: string) =>
  page.evaluate(async (s) => {
    const list = await (window as any).tasty.intents()
    const mine = list.filter((i: any) => i.operation === 'place' && i.summary.join(' ').includes(s))
    return { sent: mine.filter((i: any) => i.dispatch !== undefined).length, reviews: mine.length }
  }, symbol)

test('moving a reviewed ticket opens an empty ticket and requires a fresh review', async () => {
  a = await launch()
  const { page, app } = a
  await expectConnected(page)
  const ticket = panel(page, 'ticket')
  await pickSymbol(ticket, 'AAPL')
  await ticket.getByRole('button', { name: 'Sell', exact: true }).click()
  await ticket.getByLabel('Quantity').fill('47')
  await ticket.locator('.price-row input').fill('9.50')
  await ticket.getByRole('button', { name: 'Review' }).click()
  await expect(ticket.locator('.review-frozen')).toBeVisible()

  const popped = app.waitForEvent('window')
  await page.locator('.dv-groupview').filter({ has: ticket }).getByRole('button', { name: 'Move to a new window' }).click()
  const moved = panel(await popped, 'ticket')
  await expect(ticket).toHaveCount(0)
  await expect(moved).toContainText('Enter a symbol')
  await expect(moved.locator('.link-none')).toBeVisible()
  await expect(moved.locator('.ticket-body')).toHaveCount(0)
  await pickSymbol(moved, 'AAPL')
  await expect(moved.getByRole('button', { name: 'Review' })).toBeVisible()
  await expect(moved.locator('.review-frozen')).toHaveCount(0)
  expect(await dispatched(page, 'AAPL')).toEqual({ sent: 0, reviews: 1 })
})

test('C2: Enter on the focused "Edit order" button edits; it never sends', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  const { ticket } = await reviewedTicket(page, 'MSFT')
  const edit = ticket.getByRole('button', { name: 'Edit order' })
  await edit.focus()
  await page.keyboard.press('Enter')
  await expect(ticket.getByRole('button', { name: 'Review' })).toBeVisible()
  await page.waitForTimeout(800)
  expect((await dispatched(page, 'MSFT')).sent).toBe(0)
  await expect(ticket.locator('.ok-box')).toHaveCount(0)
})

test('C2: plain Enter in a field reviews but never sends; ⌘↵ or the Send button sends', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  const { ticket, priceInput } = await reviewedTicket(page, 'MSFT')
  await priceInput.focus()
  await page.keyboard.press('Enter')
  await page.keyboard.press('Enter')
  await page.waitForTimeout(800)
  expect((await dispatched(page, 'MSFT')).sent).toBe(0)
  await expect(ticket.getByRole('button', { name: /^Send/ })).toBeVisible()
  await priceInput.focus()
  await page.keyboard.press('Meta+Enter')
  await expect(ticket.locator('.ok-box')).toContainText('Sent')
  expect((await dispatched(page, 'MSFT')).sent).toBe(1)
})

test('after a click on Review the focus is on the review: no plain or held key sends, and ⌘↵ does', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  const { ticket, priceInput } = await reviewedTicket(page, 'MSFT')
  const [review, send] = [ticket.getByRole('button', { name: /^Review/ }), ticket.getByRole('button', { name: /^Send/ })]
  const frozen = ticket.locator('.review-frozen')
  await expect(frozen).toBeFocused()
  // announced, without the seconds that count down beside it
  await expect(ticket.getByRole('status').first()).toContainText('Buy to Open 1 MSFT')
  await expect(ticket.getByRole('status', { name: 'No warnings' }).or(ticket.getByRole('status').filter({ hasText: 'No warnings' }))).toBeVisible()
  await expect(ticket.getByRole('status').filter({ hasText: 'Review valid' })).toHaveCount(0)
  for (const key of ['Enter', ' ']) {
    await page.keyboard.press(key)
    await page.keyboard.press(key)
    await ticket.getByRole('button', { name: 'Edit order' }).click()
    // held from Review on, until well after Send is there
    await review.focus()
    await page.keyboard.down(key)
    if (key === ' ') await page.keyboard.up(key)
    await expect(send).toBeVisible()
    for (let n = 0; n < 8; n++) {
      await page.keyboard.down(key)
      await page.waitForTimeout(40)
    }
    await page.keyboard.up(key)
    await expect(frozen).toBeFocused()
  }
  await page.waitForTimeout(500)
  expect((await dispatched(page, 'MSFT')).sent).toBe(0)
  await page.keyboard.press('Meta+Enter')
  await expect(ticket.locator('.ok-box')).toContainText('Sent')
  expect((await dispatched(page, 'MSFT')).sent).toBe(1)
  await expect(ticket.getByRole('status').filter({ hasText: 'Sent' })).toBeVisible()
  // whoever went on to another panel keeps the focus there
  await ticket.getByRole('button', { name: 'New order' }).click()
  await a.app.evaluate(({ ipcMain }) => {
    const real = (ipcMain as any)._invokeHandlers.get('order:preview')
    ipcMain.removeHandler('order:preview')
    ipcMain.handle('order:preview', async (...args) => (await new Promise((r) => setTimeout(r, 700)), real(...args)))
  })
  await priceInput.fill('2')
  await review.click()
  const other = panel(page, 'watchlist').locator('.symbol-input input').first()
  await other.click()
  await expect(send).toBeVisible()
  await expect(other).toBeFocused()
})

test('a refused review is announced', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  const ticket = panel(page, 'ticket')
  await pickSymbol(ticket, 'MSFT')
  await expect(ticket.locator('.legs')).toContainText('MSFT')
  await ticket.locator('.price-row input').fill('1')
  await ticket.locator('label', { hasText: 'Action' }).locator('select').selectOption('Sell to Close')
  await ticket.getByRole('button', { name: 'Review' }).click()
  await expect(ticket.getByRole('alert')).toContainText('MSFT')
})

test('H1: separate Enter presses after a successful send create no new review and no new order', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  const { ticket, priceInput } = await reviewedTicket(page, 'NVDA')
  await ticket.getByRole('button', { name: /^Send/ }).click()
  await expect(ticket.locator('.ok-box')).toContainText('Sent')
  const before = await dispatched(page, 'NVDA')
  await priceInput.focus()
  for (let n = 0; n < 4; n++) {
    await page.keyboard.press('Enter')
    await page.waitForTimeout(140)
    await page.keyboard.press('Meta+Enter')
    await page.waitForTimeout(140)
  }
  await page.waitForTimeout(1000)
  const after = await dispatched(page, 'NVDA')
  expect(after.sent).toBe(1)
  expect(after.reviews).toBe(before.reviews)
  // an explicit "New order" unlatches the ticket
  await ticket.getByRole('button', { name: 'New order' }).click()
  await ticket.getByRole('button', { name: 'Review' }).click()
  await expect(ticket.getByRole('button', { name: /^Send/ })).toBeVisible()
  expect((await dispatched(page, 'NVDA')).sent).toBe(1)
})

test('Touch ID says the whole order of a quick send, each exit included', async () => {
  a = await launch({ auth: 'wait' })
  const { page } = a
  await expect.poll(() => hooks(a, (t) => t.prompts.length)).toBe(1)
  await hooks(a, (t) => (t.settle!(true), (t.auth = 'allow')))
  await expectConnected(page)
  await page.evaluate(() => (window as any).tasty.updateSettings({ confirmOrders: false }))
  const ticket = panel(page, 'ticket')
  await pickSymbol(ticket, 'MSFT')
  await expect(ticket.locator('.legs')).toContainText('MSFT')
  await ticket.locator('.price-row input').fill('100')
  await ticket.getByRole('checkbox', { name: /Attach take-profit/ }).check()
  await ticket.locator('label', { hasText: 'Take profit' }).locator('input').fill('120.5')
  await ticket.locator('label', { hasText: 'Stop loss' }).locator('input').fill('90')
  await ticket.getByRole('button', { name: /^Send/ }).click()
  await expect(ticket.locator('.ok-box')).toBeVisible()
  expect(await hooks(a, (t) => t.prompts.at(-1)!)).toBe('send a bracket order: Buy to Open 1 MSFT (Equity), Limit $100.00 debit, Day, Exits (GTC): take profit $120.50, stop loss $90.00 → Sell to Close 1, Account 5WT00001 (Simulator) · SIMULATOR')
})

/** MSFT in the ticket, quick send on, at a price and quantity as typed. */
async function quickTicket(page: Launched['page'], price: string, quantity = '1') {
  await page.evaluate(() => (window as any).tasty.updateSettings({ confirmOrders: false }))
  const ticket = panel(page, 'ticket')
  await pickSymbol(ticket, 'MSFT')
  await expect(ticket.locator('.ticket-actions')).toContainText('MSFT')
  await ticket.getByLabel('Quantity').first().fill(quantity)
  await ticket.locator('.price-row input').fill(price)
  return { ticket, send: ticket.getByRole('button', { name: /^Send/ }) }
}

test('a quick send says the values that go out, not as typed: on the button, in Touch ID and in the stored order', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  const { ticket, send } = await quickTicket(page, '1.000000004', '1.123456789')
  await expect(send).toContainText('BUY 1.12345679 MSFT · LMT 1.00 · DAY · SIM')
  await send.click()
  await expect(ticket.locator('.ok-box')).toBeVisible()
  expect(await hooks(a, (t) => t.prompts.at(-1)!)).toContain('Buy to Open 1.12345679 MSFT (Equity), Limit $1.00 debit, Day')
  const sent = await page.evaluate(async () => (await window.tasty.intents()).map((i) => i.request as any))
  expect(sent.map((r) => [r.price, r.legs[0].quantity])).toEqual([['1', '1.12345679']])
})

test('a quick send whose stored order differs from its button is not sent: the review shows it, and Send sends that', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  // the order changes between the button and the server
  await a.app.evaluate(({ ipcMain }) => {
    const real = (ipcMain as any)._invokeHandlers.get('order:preview')
    ipcMain.removeHandler('order:preview')
    ipcMain.handle('order:preview', (e, p, ...rest) => real(e, { ...p, order: { ...p.order, price: 2 } }, ...rest))
  })
  const prompts = await hooks(a, (t) => t.prompts.length)
  const { ticket, send } = await quickTicket(page, '1')
  await send.click()
  await expect(ticket).toContainText('Not sent: the order differs from what the button said. Check it, then press Send.')
  await expect(send).toContainText('BUY 1 MSFT · LMT 2.00 · DAY · SIM')
  expect(await hooks(a, (t) => t.prompts.length)).toBe(prompts)
  expect(await page.evaluate(async () => (await window.tasty.intents()).filter((i) => i.dispatch !== undefined).length)).toBe(0)
  await send.click()
  await expect(ticket.locator('.ok-box')).toBeVisible()
  await expect(ticket).not.toContainText('Not sent')
  expect(await hooks(a, (t) => t.prompts.at(-1)!)).toContain('Limit $2.00 debit')
})

test('Orders shows the date of a GTD order, and never a small quantity as 0', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  const year = new Date().getFullYear() + 1
  const dates = [`${year}-03-15`, `${year}-04-16`]
  for (const gtcDate of dates) await placeOrder(page, { ...order(1), timeInForce: 'GTD', gtcDate })
  await placeOrder(page, { ...order(1), legs: [{ instrumentType: 'Equity', symbol: 'AAPL', quantity: 0.00001, action: 'Buy to Open' }] })
  await showTab(page, 'Orders')
  const rows = panel(page, 'orders').locator('tbody tr')
  await expect(rows).toHaveCount(3)
  await expect(rows.nth(0)).toContainText('Buy to Open 0.00001 AAPL')
  await expect(rows.nth(1)).toContainText(`GTD 04/16/${year % 100}`)
  await expect(rows.nth(2)).toContainText(`GTD 03/15/${year % 100}`)
  // Set here: the app opens no wider than its screen, and fonts differ in width.
  const win = await a.app.browserWindow(page)
  const date = rows.nth(1).locator('td:nth-child(6) .whole')
  // in a narrow window nothing cuts or covers the date
  await win.evaluate((w) => w.setSize(800, 920))
  await expect.poll(() => rows.nth(1).evaluate((el) => getComputedStyle(el).display)).toBe('flex')
  await expect(date).toBeInViewport({ ratio: 1 })
  await date.click({ trial: true })
  const past = () =>
    rows.nth(1).evaluate((el) => el.querySelector('.actions button')!.getBoundingClientRect().right - el.closest('.dv-groupview')!.getBoundingClientRect().right)
  // Leave room for columns even with the scrollbar, but little enough that the date goes under GTD.
  await win.evaluate((w) => w.setSize(1100, 920))
  await expect.poll(() => rows.nth(1).evaluate((el) => getComputedStyle(el).display)).toBe('table-row')
  const under = () =>
    date.evaluate((el) => {
      const gtd = document.createRange()
      gtd.selectNode(el.parentElement!.firstChild!)
      return el.getBoundingClientRect().top - gtd.getBoundingClientRect().bottom
    })
  await expect.poll(under).toBeGreaterThan(-3)
  await expect.poll(past).toBeLessThanOrEqual(0)
  // at the app's own width Cancel is whole
  await win.evaluate((w) => w.setSize(1500, 920))
  await expect.poll(past).toBeLessThanOrEqual(0)
  await expect(date).toBeInViewport({ ratio: 1 })
  await date.click({ trial: true })
})

const cancelsOf = (page: Launched['page'], orderId: string) =>
  page.evaluate(async (id) => {
    const list = await (window as any).tasty.intents()
    return list.filter((i: any) => i.operation === 'cancel' && i.targetOrderId === id && i.dispatch !== undefined).length
  }, orderId)

test('H4: Cancel All asks once, listing every order, and each cancel runs under that one grant', async () => {
  a = await launch({ auth: 'wait' })
  const { page } = a
  await expect.poll(() => hooks(a, (t) => t.prompts.length)).toBe(1)
  await hooks(a, (t) => t.settle!(true))
  await expectConnected(page)
  await hooks(a, (t) => (t.auth = 'allow'))
  const ids: string[] = []
  for (const sym of ['AAPL', 'MSFT', 'NVDA']) {
    const r = await placeOrder(page, order(1, sym))
    expect(r.ok).toBe(true)
    ids.push(r.intent.broker.orderId)
  }
  await hooks(a, (t) => (t.auth = 'wait'))
  const n0 = await hooks(a, (t) => t.prompts.length)
  await showTab(page, 'Orders')
  const orders = panel(page, 'orders')
  await orders.getByRole('button', { name: /^Working/ }).click()
  await expect(orders.locator('tbody tr')).toHaveCount(3)
  await orders.getByRole('button', { name: 'Cancel all' }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Cancel orders' }).click()
  await expect.poll(() => hooks(a, (t) => t.prompts.length)).toBe(n0 + 1)
  const prompt = await hooks(a, (t) => t.prompts.at(-1)!)
  expect(prompt).toMatch(/^cancel 3 orders on 5WT00001/)
  for (const id of ids) expect(prompt).toContain(`#${id}`)
  await hooks(a, (t) => t.settle!(true))
  // the pointer rests over the list, which keeps the cancelled row until it leaves
  await page.mouse.move(0, 0)
  await expect(orders.locator('tbody tr')).toHaveCount(0)
  expect(await hooks(a, (t) => t.prompts.length)).toBe(n0 + 1)
})

test('M1: a double click on Cancel sends one cancel', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  const r = await placeOrder(page, order(1, 'AAPL'))
  const id = r.intent.broker.orderId
  await showTab(page, 'Orders')
  const orders = panel(page, 'orders')
  await orders.getByRole('button', { name: /^Working/ }).click()
  const row = orders.locator('tbody tr', { hasText: 'AAPL' }).first()
  await row.getByRole('button', { name: 'Cancel', exact: true }).dblclick()
  await (await confirmCancel(page)).dblclick()
  // the pointer rests over the list, which keeps the cancelled row until it leaves
  await page.mouse.move(0, 0)
  await expect(orders.locator('tbody tr', { hasText: 'AAPL' })).toHaveCount(0)
  await page.waitForTimeout(500)
  expect(await cancelsOf(page, id)).toBe(1)
})

test('H8: Cancel All reports an unknown cancel outcome as unknown, not as failed', async () => {
  const server = await startSimServer({ env: { TDSRV_SIM_FAULTS: JSON.stringify([{ on: 'cancel', kind: 'fail-before' }]) } })
  a = await launch({ server })
  const { page } = a
  await expectConnected(page)
  expect((await placeOrder(page, order(1, 'AAPL'))).ok).toBe(true)
  await showTab(page, 'Orders')
  const orders = panel(page, 'orders')
  await orders.getByRole('button', { name: /^Working/ }).click()
  await orders.getByRole('button', { name: 'Cancel all' }).click()
  await (await confirmCancel(page)).click()
  const box = results(page)
  await expect(box).toContainText('Outcome unknown')
  await expect(box).not.toContainText(/refused|rejected|not sent/i)
  await a.close()
  await server.stop()
})

test('H2: after a server restart, the cached desk never outranks the fresh snapshot', async () => {
  const server = await startSimServer()
  a = await launch({ server })
  await expectConnected(a.page)
  // raise this session's seq well above what a fresh server starts with
  for (const sym of ['AAPL', 'MSFT', 'NVDA', 'AMD']) expect((await placeOrder(a.page, order(1, sym))).ok).toBe(true)
  await showTab(a.page, 'Orders')
  await panel(a.page, 'orders').getByRole('button', { name: /^Working/ }).click()
  await expect(panel(a.page, 'orders').locator('tbody tr')).toHaveCount(4)
  const { home } = a
  await a.close({ keepHome: true, keepServer: true })
  // a new server process: the simulator starts over (no working orders), seq starts low
  await server.restart()
  a = await launch({ server, home })
  await expectConnected(a.page)
  await showTab(a.page, 'Orders')
  await panel(a.page, 'orders').getByRole('button', { name: /^Working/ }).click()
  await expect(panel(a.page, 'orders').locator('tbody tr')).toHaveCount(0)
  await expect(a.page.locator('.statusbar .badge.stale, .statusbar .reconnect')).toHaveCount(0)
  await a.close()
  await server.stop()
})

test('H3: a staged Close is dropped when its position changes, and cached positions cannot be closed', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  const positions = panel(page, 'positions')
  const ticket = panel(page, 'ticket')
  const aapl = positions.locator('tbody tr', { hasText: /^AAPL/ }).first()
  await aapl.getByRole('button', { name: 'Close' }).click()
  await expect(ticket.locator('.legs')).toContainText('AAPL')
  await expect(ticket.getByRole('textbox', { name: 'Quantity' })).toHaveValue('100')
  // the position changes (a fill): the staged close is no longer right
  const mkt = { orderType: 'Market', timeInForce: 'Day', legs: [{ instrumentType: 'Equity', symbol: 'AAPL', quantity: 10, action: 'Buy to Open' }] }
  expect((await placeOrder(page, mkt)).ok).toBe(true)
  await expect(ticket.locator('.ticket-notice')).toContainText('position changed')
  await expect(ticket).toContainText('Enter a symbol')
  // offline: the cached positions stay on screen but cannot stage a close
  await a.server.stop()
  await expect(page.locator('.statusbar .conn', { hasText: 'Server' })).not.toHaveClass(/conn-connected/, { timeout: 30_000 })
  await expect(aapl.getByRole('button', { name: 'Close' })).toBeDisabled()
})

test('H13/H14: Orders shows the exact frozen change (price, account, environment) and drops it when the order changes', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  const r = await placeOrder(page, order(1, 'AAPL'))
  const id = r.intent.broker.orderId
  await showTab(page, 'Orders')
  const orders = panel(page, 'orders')
  await orders.getByRole('button', { name: 'All', exact: true }).click()
  const row = orders.locator('tbody tr', { hasText: 'AAPL' }).first()
  await row.locator('.clickable').click()
  const input = row.locator('input.inline-num')
  await input.fill('1.23456789')
  await input.press('Enter')
  const frozen = orders.locator('.frozen-change')
  await expect(frozen).toContainText(`Change #${id} to 1.23456789`)
  await expect(frozen).toContainText('account 5WT00001')
  await expect(frozen).toContainText('SIMULATOR')
  await expect(frozen).toContainText('$1.23456789')
  // the order changes under the review (cancelled elsewhere): the review is void
  const phone = await pairPhone(a.server, 'read,preview,trade,modify')
  await phoneCancels(phone, id)
  phone.close()
  await expect(frozen).toHaveCount(0)
  await page.waitForTimeout(300)
  const replaces = await page.evaluate(async () => (await (window as any).tasty.intents()).filter((i: any) => i.operation === 'replace' && i.dispatch !== undefined).length)
  expect(replaces).toBe(0)
})

test('Orders: a click on the price and typing replace it, and only a plain price above zero is reviewed', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  await placeOrder(page, order(6, 'AAPL'))
  await showTab(page, 'Orders')
  const orders = panel(page, 'orders')
  await orders.getByRole('button', { name: /^Working/ }).click()
  await orders.locator('tbody tr', { hasText: 'AAPL' }).first().locator('.clickable').click()
  const input = orders.getByLabel('New limit price')
  await page.keyboard.type('5')
  await expect(input).toHaveValue('5')
  await input.press('Escape')
  await orders.locator('tbody tr', { hasText: 'AAPL' }).first().locator('.clickable').click()
  await input.click()
  await page.keyboard.type('7')
  await expect(input).toHaveValue('7')
  for (const bad of ['0', ' ', '1e3', '0x10', '-5']) {
    await input.fill(bad)
    await input.press('Enter')
    await expect(orders.locator('.price-change')).toContainText('Enter a limit price')
  }
  for (const unclear of ['1,234', '1,234.50', '1,234,567']) {
    await input.click()
    await page.keyboard.type(unclear)
    await input.press('Enter')
    await expect(orders.locator('.price-change')).toContainText('Use a point for decimals')
    await expect(input).toHaveValue(unclear)
  }
  await input.fill('5,5')
  await input.press('Enter')
  await expect(orders.locator('.frozen-change')).toContainText('to 5.50')
})

test('H14: the ticket shows and sends the exact limit price, not a rounded one', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  const ticket = panel(page, 'ticket')
  await pickSymbol(ticket, 'MSFT')
  await expect(ticket.locator('.legs')).toContainText('MSFT')
  await ticket.locator('.price-row input').fill('1.23456789')
  await ticket.getByRole('button', { name: 'Review' }).click()
  await expect(ticket.locator('.review-frozen')).toContainText('$1.23456789')
  await expect(ticket.locator('.review-frozen')).toContainText('Effective price 1.23456789')
  await expect(ticket.getByRole('button', { name: /^Send/ })).toContainText('LMT 1.23456789')
})

/** An order whose cancel was lost on the way (nothing reached the broker) and is not rechecked by itself. */
async function lostCancel(auth?: 'wait', { quantity = 1, next = [] as object[] } = {}) {
  const server = await startSimServer({ env: { TDSRV_SIM_FAULTS: JSON.stringify([{ on: 'cancel', kind: 'fail-before' }, ...next]), TDSRV_SIM_RECONCILE: '600000,600000' } })
  a = await launch({ server, auth })
  const { page } = a
  if (auth) {
    await expect.poll(() => hooks(a, (t) => t.prompts.length)).toBe(1)
    await hooks(a, (t) => (t.settle!(true), (t.auth = 'allow')))
  }
  await expectConnected(page)
  const o = order(1, 'AAPL')
  o.legs[0].quantity = quantity
  const id: string = (await placeOrder(page, o)).intent.broker.orderId
  await showTab(page, 'Orders')
  const orders = panel(page, 'orders')
  await orders.getByRole('button', { name: /^Working/ }).click()
  const row = orders.locator('tbody tr', { hasText: 'AAPL' }).first()
  await row.getByRole('button', { name: 'Cancel', exact: true }).click()
  await (await confirmCancel(page)).click()
  const unknown = orders.locator('.inflight-row', { hasText: 'Outcome unknown' })
  await expect(unknown).toBeVisible()
  const again = unknown.getByRole('button', { name: 'Cancel again…' })
  return { server, page, id, orders, row, unknown, again, dialog: page.getByRole('alertdialog') }
}

/** Cancels of this order that were sent, and how many of them were "another one". */
const sentCancels = (page: Launched['page'], orderId: string) =>
  page.evaluate(async (id) => {
    const list = (await (window as any).tasty.intents()).filter((i: any) => i.operation === 'cancel' && i.targetOrderId === id && i.dispatch !== undefined && i.dispatch !== 'refused')
    return { sent: list.length, again: list.filter((i: any) => i.resendOf).length }
  }, orderId)

test('after a lost cancel, a recheck offers another one; it is reviewed, confirmed and sent exactly once', async () => {
  const { server, page, id, orders, row, unknown, again, dialog } = await lostCancel('wait')
  // no offer before a recheck, and a plain Cancel is still refused
  await expect(again).toHaveCount(0)
  await row.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(dialog.locator('.error-box')).toContainText('already')
  await expect(dialog.getByRole('button', { name: 'Cancel order' })).toHaveCount(0)
  await dialog.getByRole('button', { name: 'Keep' }).click()
  expect(await sentCancels(page, id)).toEqual({ sent: 1, again: 0 })
  await unknown.getByRole('button', { name: 'Recheck' }).click()
  await expect(again).toBeVisible()
  // dismissing the warning does not take the only way to cancel away
  await unknown.getByRole('button', { name: 'Dismiss' }).click()
  await expect(unknown.getByRole('button', { name: 'Dismiss' })).toHaveCount(0)
  await expect(again).toBeVisible()

  // the review shows every line of the server's summary, and backing out sends nothing
  await again.click()
  await expect(dialog).toBeVisible()
  const summary: string[] = await page.evaluate(async () => (await (window as any).tasty.intents()).find((i: any) => i.resendOf).summary)
  expect(summary[0]).toContain('unknown outcome')
  for (const l of summary) await expect(dialog).toContainText(l)
  await expect(dialog).toContainText('SIMULATOR')
  await dialog.getByRole('button', { name: 'Keep' }).click()
  await expect(dialog).toHaveCount(0)
  expect(await sentCancels(page, id)).toEqual({ sent: 1, again: 0 })

  // the same unlock as a cancel, once, for exactly that review; a declined one sends nothing
  await hooks(a, (t) => (t.auth = 'wait'))
  const n0 = await hooks(a, (t) => t.prompts.length)
  await again.click()
  await dialog.getByRole('button', { name: 'Send another cancel' }).click()
  await expect.poll(() => hooks(a, (t) => t.prompts.length)).toBe(n0 + 1)
  expect(await hooks(a, (t) => t.prompts.at(-1)!)).toBe(`cancel an order: ${summary.join(', ')}`)
  await hooks(a, (t) => t.settle!(false))
  await expect(results(page).filter({ hasText: 'Not sent' })).toContainText('Touch ID was cancelled')
  expect(await sentCancels(page, id)).toEqual({ sent: 1, again: 0 })
  await again.click()
  await dialog.getByRole('button', { name: 'Send another cancel' }).dblclick()
  await expect.poll(() => hooks(a, (t) => t.prompts.length)).toBe(n0 + 2)
  await hooks(a, (t) => t.settle!(true))
  await expect(dialog).toHaveCount(0)
  // the pointer rests over the list, which keeps the cancelled row until it leaves
  await page.mouse.move(0, 0)
  await expect(orders.locator('tbody tr')).toHaveCount(0)
  await expect(unknown).toHaveCount(0)
  await page.waitForTimeout(500)
  expect(await hooks(a, (t) => t.prompts.length)).toBe(n0 + 2)
  expect(await sentCancels(page, id)).toEqual({ sent: 2, again: 1 })
  await a.close()
  await server.stop()
})

test('after a lost cancel of a bracket whose exits are already being cancelled, the entry is offered, reviewed and sent alone', async () => {
  const server = await startSimServer({ env: { TDSRV_SIM_FAULTS: JSON.stringify([{ on: 'cancel', kind: 'reach-exits-then-fail' }]), TDSRV_SIM_RECONCILE: '600000,600000' } })
  a = await launch({ server })
  const { page } = a
  await expectConnected(page)
  await page.evaluate(async (entry) => {
    const t = (window as any).tasty
    const i = await t.preview({ accountNumber: '5WT00001', bracket: { entry, takeProfit: 2, stopLoss: 0.5, exitTif: 'GTC' }, clientRequestId: crypto.randomUUID() })
    await t.submitIntent({ intentId: i.id, accountNumber: '5WT00001' })
  }, order(1, 'AAPL'))
  await showTab(page, 'Orders')
  const orders = panel(page, 'orders')
  await orders.getByRole('button', { name: /^Working/ }).click()
  await expect(orders.locator('tbody tr')).toHaveCount(3)
  await orders.getByRole('button', { name: 'Cancel bracket' }).first().click()
  const dialog = page.getByRole('alertdialog')
  await dialog.getByRole('button', { name: 'Cancel orders' }).click()
  const unknown = orders.locator('.inflight-row', { hasText: 'Outcome unknown' })
  await expect(unknown).toBeVisible()
  const offers = unknown.getByRole('button', { name: /^Cancel / })
  await expect(offers).toHaveCount(0)
  await unknown.getByRole('button', { name: 'Recheck' }).click()
  // exactly the server's list: the entry, and not the whole bracket
  await expect(offers).toHaveText([/^Cancel only #\d+…$/])
  const listed = await page.evaluate(async () => (await (window as any).tasty.intents()).find((i: any) => i.cancelAgain))
  const [{ orderId: id }] = listed.cancelAgain
  expect(listed.broker.orders.map((o: any) => [o.id === id, o.status]).sort()).toEqual([[false, 'Cancel Requested'], [false, 'Cancel Requested'], [true, 'Live']])
  await expect(offers).toHaveText(`Cancel only #${id}…`)
  await expect(unknown).toContainText(`#${id} still working`)
  // without permission to cancel, the offer says why instead of failing when clicked
  const device = JSON.parse(server.cli(['devices', 'list', '--json']))[0].id
  server.cli(['devices', 'deny', device, 'modify'])
  await expect(offers).toBeDisabled()
  await expect(offers).toHaveAttribute('title', /no modify permission/)
  server.cli(['devices', 'grant', device, 'modify'])
  await expect(offers).toBeEnabled()
  // what is not listed is refused before anything is asked of the server
  expect(await page.evaluate((i) => (window as any).tasty.reviewCancelAgain(i).catch((e: Error) => e.message), listed.id)).toMatch(/not possible right now/)
  await offers.click()
  await expect(dialog).toContainText('unknown outcome')
  await expect(dialog).toContainText(`Cancel order #${id}`)
  await expect(dialog).not.toContainText('Cancel complex order')
  expect(await sentCancels(page, id)).toEqual({ sent: 0, again: 0 })
  await dialog.getByRole('button', { name: 'Send another cancel' }).click()
  await expect(dialog).toHaveCount(0)
  await expect.poll(() => sentCancels(page, id)).toEqual({ sent: 1, again: 1 })
  await expect(offers).toHaveCount(0)
  await a.close()
  await server.stop()
})

test('a group cancel that is not settled names the order still working, and offers another cancel of the group', async () => {
  const { server, page, orders, unknown, again } = await lostCancel()
  const error = 'Order #1007 is in this group and still working (Live); it was not there when the cancel was reviewed.'
  await a.app.evaluate(
    ({ BrowserWindow }, i) => BrowserWindow.getAllWindows().forEach((w) => w.webContents.send('intent:update', i)),
    await page.evaluate(async (error) => {
      const i = (await (window as any).tasty.intents()).find((x: any) => x.operation === 'cancel')
      return { ...i, targetOrderId: undefined, targetComplexOrderId: '77', error, cancelAgain: [{ orders: ['1000', '1007'] }], updatedAt: i.updatedAt + 1 }
    }, error)
  )
  await expect(unknown).toContainText(error)
  await expect(unknown).toContainText('an order of the group is still working')
  await expect(again).toBeEnabled()
  await expect(orders).not.toContainText(/refused|rejected|not sent/i)
  await a.close()
  await server.stop()
})

test('the offer of another cancel is withdrawn, with its open review, when another device cancels the order', async () => {
  const { server, page, id, unknown, again, dialog } = await lostCancel()
  await unknown.getByRole('button', { name: 'Recheck' }).click()
  await again.click()
  await expect(dialog).toBeVisible()
  const phone = await pairPhone(server, 'read,preview,trade,modify')
  const first = (await phone.call('intents.list', { unresolved: true })).find((i) => i.cancelAgain)!
  const review = await phone.call('orders.cancelAgain', { accountNumber: first.accountNumber, intentId: first.id, clientRequestId: crypto.randomUUID() })
  expect((await phone.submitIntent({ intentId: review.id, accountNumber: review.accountNumber })).outcome).toBe('accepted')
  await expect(dialog).toHaveCount(0)
  await expect(again).toHaveCount(0)
  await expect(panel(page, 'orders')).toContainText('no longer confirmed what still works, so the other cancel was not sent')
  // the phone's is the only other one that went out
  expect(await sentCancels(page, id)).toEqual({ sent: 2, again: 1 })
  phone.close()
  await a.close()
  await server.stop()
})

test('the review of another cancel: a key acts only on the focused button, and Enter on Keep sends nothing', async () => {
  const { server, page, id, orders, unknown, again, dialog } = await lostCancel()
  // no further prompt would stop a cancel that a key sent by mistake
  await page.evaluate(() => (window as any).tasty.updateLock({ orderAuth: 'unlock' }))
  await unknown.getByRole('button', { name: 'Recheck' }).click()
  const keep = dialog.getByRole('button', { name: 'Keep' })
  const send = dialog.getByRole('button', { name: 'Send another cancel' })
  const nothingSent = async (how: string) => {
    await expect(dialog, how).toHaveCount(0)
    await page.waitForTimeout(500)
    expect(await sentCancels(page, id), how).toEqual({ sent: 1, again: 0 })
    // focus is back where it was
    await expect(again, how).toBeFocused()
  }
  const open = async () => {
    await again.click()
    await expect(keep).toBeFocused()
  }
  for (const key of ['Enter', 'Space', 'Escape']) {
    await open()
    await page.keyboard.press(key)
    await nothingSent(`${key} on Keep`)
  }
  await open()
  await page.keyboard.press('Tab')
  await expect(send).toBeFocused()
  await page.keyboard.press('Escape')
  await nothingSent('Escape on Send another cancel')
  await open()
  await page.keyboard.press('Tab')
  await page.keyboard.press('Shift+Tab')
  await expect(keep).toBeFocused()
  await page.keyboard.press('Enter')
  await nothingSent('Tab, Shift+Tab, then Enter on Keep')
  // Tab never reaches the desk behind it, and Enter opening it is not also an answer, even held down
  await again.focus()
  await page.keyboard.down('Enter')
  await expect(keep).toBeFocused()
  await page.keyboard.down('Enter')
  await page.keyboard.up('Enter')
  await expect(dialog).toBeVisible()
  for (let i = 0; i < 4; i++) {
    await page.keyboard.press('Tab')
    expect(await page.evaluate(() => !!document.activeElement?.closest('.desk'))).toBe(false)
  }
  // on the button that sends, Enter sends it, once
  await send.focus()
  await page.keyboard.press('Enter')
  await expect(dialog).toHaveCount(0)
  // the pointer rests over the list, which keeps the cancelled row until it leaves
  await page.mouse.move(0, 0)
  await expect(orders.locator('tbody tr')).toHaveCount(0)
  expect(await sentCancels(page, id)).toEqual({ sent: 2, again: 1 })
  await a.close()
  await server.stop()
})

test('shares that fill before the other cancel takes effect are reported once, with the number filled, until dismissed', async () => {
  const { server, page, id, orders, unknown, again, dialog } = await lostCancel(undefined, { quantity: 2, next: [{ on: 'cancel', kind: 'fill-first' }] })
  await unknown.getByRole('button', { name: 'Recheck' }).click()
  await again.click()
  await dialog.getByRole('button', { name: 'Send another cancel' }).click()
  // the pointer rests over the list, which keeps the filled row until it leaves
  await page.mouse.move(0, 0)
  await expect(orders).toContainText('No working orders')
  const result = results(page)
  await expect(result).toHaveCount(1)
  await expect(result).toContainText('partly filled, rest cancelled')
  await expect(result).toContainText(`#${id} filled 1 of 2`)
  await page.reload()
  await expect(result).toContainText('filled 1 of 2')
  await result.getByRole('button', { name: 'Dismiss' }).click()
  await expect(result).toHaveCount(0)
  await a.close()
  await server.stop()
})

test('the desktop that sent the lost cancel keeps its fill notice when another device sends the retry', async () => {
  const { server, page, id, unknown, again } = await lostCancel(undefined, { quantity: 2, next: [{ on: 'cancel', kind: 'fill-first' }] })
  await unknown.getByRole('button', { name: 'Recheck' }).click()
  await expect(again).toBeVisible()
  const phone = await pairPhone(server, 'read,preview,trade,modify')
  const first = (await phone.call('intents.list', { unresolved: true })).find((i) => i.cancelAgain)!
  const review = await phone.call('orders.cancelAgain', { accountNumber: first.accountNumber, intentId: first.id, clientRequestId: crypto.randomUUID() })
  await phone.submitIntent({ intentId: review.id, accountNumber: review.accountNumber })
  const result = results(page)
  await expect(result).toHaveCount(1)
  await expect(result).toHaveAttribute('data-intent', first.id)
  await expect(result).toContainText(`#${id} filled 1 of 2`)
  // the phone dismissing its own result takes nothing away here
  await phone.call('intents.acknowledge', { intentId: review.id })
  await phone.call('intents.acknowledge', { intentId: first.id })
  await page.reload()
  await expect(result).toContainText('filled 1 of 2')
  phone.close()
  await a.close()
  await server.stop()
})

test('a fill notice behind 101 newer reviews is back after a restart, and stays away once dismissed', async () => {
  const { server, page, id, unknown, again, dialog } = await lostCancel(undefined, { quantity: 2, next: [{ on: 'cancel', kind: 'fill-first' }] })
  await unknown.getByRole('button', { name: 'Recheck' }).click()
  await again.click()
  await dialog.getByRole('button', { name: 'Send another cancel' }).click()
  await expect(results(page)).toHaveCount(1)
  await page.evaluate(async (o) => {
    for (let n = 0; n < 101; n++) await (window as any).tasty.preview({ accountNumber: '5WT00001', order: o, clientRequestId: crypto.randomUUID() })
  }, order(1))
  const { home } = a
  const restart = async () => {
    await a.close({ keepHome: true, keepServer: true })
    a = await launch({ server, home })
    await expectConnected(a.page)
    await expect.poll(() => a.page.evaluate(async () => (await (window as any).tasty.intents()).length)).toBeGreaterThanOrEqual(100)
    return results(a.page)
  }
  let result = await restart()
  await expect(result).toHaveCount(1)
  await expect(result).toContainText(`#${id} filled 1 of 2`)
  await result.getByRole('button', { name: 'Dismiss' }).click()
  await expect(result).toHaveCount(0)
  // the first cancel knows of the same fill: it was dismissed with it
  result = await restart()
  await a.page.waitForTimeout(500)
  await expect(result).toHaveCount(0)
  await a.close()
  await server.stop()
})

test('another cancel rejected because the order just filled shows the fill, and a late click on the earlier warning does not dismiss it', async () => {
  const { server, page, id, orders, unknown, again, dialog } = await lostCancel(undefined, { next: [{ on: 'cancel', kind: 'fill-first' }] })
  await unknown.getByRole('button', { name: 'Recheck' }).click()
  await expect(again).toBeVisible()
  const mine = () => page.evaluate(async (o) => (await (window as any).tasty.intents()).filter((i: any) => i.operation === 'cancel' && i.targetOrderId === o), id)
  const warned = (await mine())[0]
  await again.click()
  await dialog.getByRole('button', { name: 'Send another cancel' }).click()
  // the pointer rests over the list, which keeps the filled row until it leaves
  await page.mouse.move(0, 0)
  await expect(orders).toContainText('No working orders')
  const result = results(page)
  await expect(result).toHaveCount(1)
  await expect(result).toContainText(`#${id} filled`)
  expect((await mine()).map((i: any) => i.outcome)).toContain('rejected')
  // what the warning showed, arriving only now
  for (const i of await mine()) await page.evaluate(([x, seen]) => (window as any).tasty.acknowledgeIntent(x, seen), [i.id, warned.broker?.updatedAt ?? 0])
  await page.reload()
  await expect(result).toContainText(`#${id} filled`)
  await result.getByRole('button', { name: 'Dismiss' }).click()
  await expect(result).toHaveCount(0)
  await page.reload()
  await expectConnected(page)
  await page.waitForTimeout(500)
  await expect(result).toHaveCount(0)
  await a.close()
  await server.stop()
})

/** The Working list of the Orders panel. */
async function workingOrders(page: Launched['page']) {
  await showTab(page, 'Orders')
  const orders = panel(page, 'orders')
  await orders.getByRole('button', { name: /^Working/ }).click()
  return orders
}

test('Cancel All lists the exact orders also when no unlock is asked; a label cannot change that, and none is dropped', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  await page.evaluate(() => (window as any).tasty.updateLock({ orderAuth: 'unlock' }))
  const id: string[] = []
  for (const sym of ['AAPL', 'MSFT']) id.push((await placeOrder(page, order(1, sym))).intent.broker.orderId)
  const orders = await workingOrders(page)
  await expect(orders.locator('tbody tr')).toHaveCount(2)
  const n0 = await hooks(a, (t) => t.prompts.length)
  const dialog = page.getByRole('alertdialog')
  await orders.getByRole('button', { name: 'Cancel all' }).click()
  await expect(dialog).toContainText('2 orders on 5WT00001')
  await expect(dialog).toContainText(new RegExp(`#${id[0]} [^#]*AAPL`))
  await expect(dialog).toContainText(new RegExp(`#${id[1]} [^#]*MSFT`))
  await expect(dialog.getByRole('button', { name: 'Keep' })).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(dialog).toHaveCount(0)
  await expect(orders.getByRole('button', { name: 'Cancel all' })).toBeFocused()
  for (const x of id) expect(await cancelsOf(page, x)).toBe(0)

  // a renderer that calls the MSFT order an AAPL one: main says, and cancels, MSFT; the list works once
  const r = await page.evaluate(async (ids) => {
    const { tasty } = window as any
    const plan = await tasty.planCancels([{ accountNumber: '5WT00001', orderId: ids[1], label: `#${ids[0]} Buy to Open 1 AAPL` }])
    const results = await tasty.cancelOrders(plan.id)
    const again = await tasty.cancelOrders(plan.id).then(() => 'sent', (e: Error) => e.message)
    const many = await tasty.planCancels(Array.from({ length: 501 }, (_, i) => ({ accountNumber: '5WT00001', orderId: String(900000 + i) })))
    return { line: plan.items[0].intent.summary[1], target: results[0].intent.targetOrderId, again, answered: many.items.filter((x: any) => x.error && !x.intent).length }
  }, id)
  expect(r.line).toMatch(new RegExp(`^#${id[1]} .*MSFT`))
  expect(r.target).toBe(id[1])
  expect(r.again).toContain('out of date')
  // an order the server does not have is named, with why, and has nothing to send
  expect(r.answered).toBe(501)
  expect(await cancelsOf(page, id[0])).toBe(0)
  expect(await hooks(a, (t) => t.prompts.length)).toBe(n0)
})

test('an order that partly fills while it is cancelled is reported, with the number filled, until dismissed', async () => {
  const server = await startSimServer({ env: { TDSRV_SIM_FAULTS: JSON.stringify([{ on: 'cancel', kind: 'fill-first' }]) } })
  a = await launch({ server })
  const { page } = a
  await expectConnected(page)
  const ten = order(1, 'AAPL')
  ten.legs[0].quantity = 10
  await placeOrder(page, ten)
  const orders = await workingOrders(page)
  await orders.getByRole('button', { name: 'Cancel all' }).click()
  await (await confirmCancel(page)).click()
  const result = results(page)
  await expect(result).toContainText('partly filled, rest cancelled')
  await expect(result).toContainText('filled 5 of 10')
  // the pointer rests over the list, which keeps the cancelled row until it leaves
  await page.mouse.move(0, 0)
  await expect(orders.locator('tbody tr')).toHaveCount(0)
  // it is not a failure, nor still waiting
  await expect(orders.locator('.error-box')).toHaveCount(0)
  await page.reload()
  await expect(result).toContainText('filled 5 of 10')
  await result.getByRole('button', { name: 'Dismiss' }).click()
  await expect(result).toHaveCount(0)
  await page.reload()
  await expectConnected(page)
  await expect(result).toHaveCount(0)
  await a.close()
  await server.stop()
})

/** Review an order in the ticket, lose what `lost` says while it is sent, and give up on that connection. */
async function sendAndLose(lost: 'answers' | 'requests') {
  const server = await startSimServer()
  const proxy = await dropProxy(server)
  a = await launch({ server, permissions: false, env: proxy.env() })
  const { page } = a
  await expectConnected(page)
  const ticket = panel(page, 'ticket')
  await pickSymbol(ticket, 'MSFT')
  await expect(ticket.locator('.legs')).toContainText('MSFT')
  await ticket.locator('.price-row input').fill('1')
  await ticket.getByRole('button', { name: 'Review' }).click()
  const send = ticket.getByRole('button', { name: /^Send/ })
  await expect(send).toBeVisible()
  proxy.lose(lost)
  await send.click()
  await page.waitForTimeout(700)
  proxy.cut()
  await page.evaluate(() => void (window as any).tasty.reconnectServer())
  await expect(ticket).toContainText(/outcome unknown/i)
  await expect(ticket).not.toContainText(/refused|rejected|not sent/i)
  await expect(send).toHaveCount(0)
  const back = async () => {
    proxy.restore()
    await page.evaluate(() => void (window as any).tasty.reconnectServer())
    await expectConnected(page)
  }
  /** every intent and order there is, from the server */
  const all = () => page.evaluate(async () => (await (window as any).tasty.intents()).map((i: any) => [i.operation, i.outcome]))
  const stop = async () => {
    await a.close()
    await proxy.stop()
    await server.stop()
  }
  return { page, proxy, ticket, send, back, all, stop }
}

test('a send whose answer is lost is unknown with no Send, until the server shows it was accepted', async () => {
  const { page, ticket, send, back, all, stop } = await sendAndLose('answers')
  await back()
  await expect(ticket).not.toContainText(/outcome unknown/i)
  await expect(send).toHaveCount(0)
  expect(await all()).toEqual([['place', 'accepted']])
  const orders = await workingOrders(page)
  await expect(orders.locator('tbody tr')).toHaveCount(1)
  await stop()
})

test('a send that never reached the server stays unknown, with no Send, while the server could still send it', async () => {
  const { page, ticket, send, back, all, stop } = await sendAndLose('requests')
  await back()
  await page.waitForTimeout(1500)
  await expect(ticket).toContainText(/outcome unknown/i)
  await expect(send).toHaveCount(0)
  expect(await all()).toEqual([['place', 'unknown']])
  await stop()
})

/** The desk behind a proxy that can lose its traffic, with one resting AAPL order. */
async function behindProxy(faults: object[] = [], quantity = 1, reviewSeconds = 0, preload?: string) {
  const server = await startSimServer({ preload, env: { TDSRV_SIM_FAULTS: JSON.stringify(faults), TDSRV_SIM_RECONCILE: '600000,600000' } })
  if (reviewSeconds) {
    const file = join(server.configDir, 'config.json')
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), orders: { intentTtlSeconds: reviewSeconds } }))
    await server.restart()
  }
  const proxy = await dropProxy(server)
  a = await launch({ server, permissions: false, env: proxy.env() })
  const { page } = a
  await expectConnected(page)
  const o = order(1, 'AAPL')
  o.legs[0].quantity = quantity
  const id: string = (await placeOrder(page, o)).intent.broker.orderId
  const orders = await workingOrders(page)
  return {
    server,
    page,
    id,
    orders,
    unknown: orders.locator('.inflight-row', { hasText: 'Outcome unknown' }),
    /** do `send`, but its answer never arrives and the connection stays down until back() */
    async loseAnswer(send: () => Promise<void>) {
      proxy.lose('answers')
      await send()
      await page.waitForTimeout(700)
      proxy.cut()
      await page.evaluate(() => void (window as any).tasty.reconnectServer())
    },
    async back() {
      proxy.restore()
      await a.page.evaluate(() => void (window as any).tasty.reconnectServer())
      await expectConnected(a.page)
    },
    proxy,
    /** quit the app and open it again, as the same device */
    async restart() {
      const { home } = a
      await a.close({ keepHome: true, keepServer: true })
      a = await launch({ server, home })
      await showTab(a.page, 'Orders')
      const again = panel(a.page, 'orders')
      return { page: a.page, orders: again, unknown: again.locator('.inflight-row', { hasText: 'Outcome unknown' }) }
    },
    async stop() {
      await a.close()
      await proxy.stop()
      await server.stop()
    }
  }
}

/** Another device cancels the order and the broker's answer is lost: any other cancel is refused from now on. */
async function phoneHoldsCancel(server: SimServer, orderId: string) {
  const phone = await pairPhone(server, 'read,preview,trade,modify')
  expect((await phoneCancels(phone, orderId)).outcome).toBe('unknown')
  return phone
}

test('a lost cancel that partly filled is found by its id, behind 101 newer reviews', async () => {
  const { server, page, id, orders, unknown, loseAnswer, back, stop } = await behindProxy([{ on: 'cancel', kind: 'fill-first' }], 10)
  await orders.locator('tbody tr').getByRole('button', { name: 'Cancel', exact: true }).click()
  const send = await confirmCancel(page)
  await loseAnswer(() => send.click())
  await expect(unknown).toContainText(`#${id}`)
  const phone = await pairPhone(server)
  for (let n = 0; n < 101; n++) await phone.call('orders.preview', { accountNumber: '5WT00001', order: order(1) as any, clientRequestId: crypto.randomUUID() })
  phone.close()
  await back()
  await expect(results(page)).toHaveCount(1)
  await expect(results(page)).toContainText(`#${id} filled 5 of 10`)
  await expect(unknown).toHaveCount(0)
  await stop()
})

test('Cancel All shows a refusal whose answer was lost, naming the account it was confirmed on wherever it is read', async () => {
  const { server, page, id, orders, unknown, loseAnswer, back, stop } = await behindProxy([{ on: 'cancel', kind: 'fail-before' }])
  // reviewed here before the other device's cancel
  await orders.getByRole('button', { name: 'Cancel all' }).click()
  const send = await confirmCancel(page)
  const phone = await phoneHoldsCancel(server, id)
  await expect(unknown).toHaveCount(1)
  await loseAnswer(() => send.click())
  const result = results(page)
  await expect(result).toContainText('Outcome unknown')
  await back()
  await expect(result).toHaveCount(1)
  const says = new RegExp(`5WT00001.*#${id} .*AAPL.*Refused: `)
  await expect(result).toContainText(says)
  await expect(orders.locator('tbody tr')).toHaveCount(1)
  const select = (acct: string) => page.evaluate((x) => (window as any).tasty.selectAccount(x), acct)
  await select('5WT00002')
  await expect(orders.locator('tbody tr')).toHaveCount(0)
  await expect(result).toContainText(says)
  phone.close()
  await stop()
})

/** Cancel all, confirmed in the dialog. */
async function cancelAll(page: Launched['page'], orders: ReturnType<typeof panel>) {
  await orders.getByRole('button', { name: 'Cancel all' }).click()
  await (await confirmCancel(page)).click()
}

test('after a restart, Cancel All whose lost answer was a refusal still says so, until dismissed', async () => {
  const { server, page, id, orders, unknown, loseAnswer, back, restart, stop } = await behindProxy([{ on: 'cancel', kind: 'fail-before' }])
  await orders.getByRole('button', { name: 'Cancel all' }).click()
  const send = await confirmCancel(page)
  const phone = await phoneHoldsCancel(server, id)
  await expect(unknown).toHaveCount(1)
  await loseAnswer(() => send.click())
  await expect(results(page)).toContainText('Outcome unknown')
  let now = await restart()
  // the server is still away: the same unknown row as before
  await expect(now.unknown).toContainText(`#${id}`)
  await back()
  const failed = () => results(now.page)
  await expect(failed()).toContainText('Refused: ')
  await expect(now.unknown).toHaveCount(1) // the phone's
  // known, but not seen yet
  now = await restart()
  await expectConnected(now.page)
  await expect(failed()).toContainText('Refused: ')
  await failed().getByRole('button', { name: 'Dismiss' }).click()
  await expect(failed()).toHaveCount(0)
  now = await restart()
  await expectConnected(now.page)
  await expect(now.unknown).toHaveCount(1)
  await expect(failed()).toHaveCount(0)
  phone.close()
  await stop()
})

test('after a restart, Cancel All that never reached the server stays unknown while it could still be sent, until dismissed; it is not sent again', async () => {
  const { page, id, orders, proxy, back, restart, stop } = await behindProxy()
  await orders.getByRole('button', { name: 'Cancel all' }).click()
  const send = await confirmCancel(page)
  proxy.lose('requests')
  await send.click()
  await page.waitForTimeout(700)
  proxy.cut()
  await page.evaluate(() => void (window as any).tasty.reconnectServer())
  await expect(results(page)).toContainText('Outcome unknown')
  let now = await restart()
  await back()
  await expect(now.unknown).toContainText(`#${id}`)
  await expect(now.unknown).not.toContainText('no record')
  await expect(now.orders.locator('tbody tr')).toHaveCount(1)
  await now.unknown.getByRole('button', { name: 'Dismiss' }).click()
  await expect(now.unknown).toHaveCount(0)
  now = await restart()
  await expectConnected(now.page)
  await now.page.waitForTimeout(500)
  await expect(now.orders.locator('.inflight-row')).toHaveCount(0)
  await expect(now.orders.locator('tbody tr')).toHaveCount(1)
  await stop()
})

test('quitting while an order is being sent: unknown at the next launch, then what the server recorded; sent once', async () => {
  const { page, proxy, back, restart, stop } = await behindProxy()
  const { ticket } = await reviewedTicket(page)
  proxy.lose('answers')
  await ticket.getByRole('button', { name: /^Send/ }).click()
  await page.waitForTimeout(700)
  proxy.cut()
  const now = await restart()
  await expect(now.unknown).toHaveCount(1)
  await expect(now.unknown).toContainText('Buy to Open 1 MSFT')
  await expect(now.unknown).toContainText('MSFT')
  await back()
  await expect(now.unknown).toHaveCount(0)
  await now.orders.getByRole('button', { name: /^Working/ }).click()
  await expect(now.orders.locator('tbody tr', { hasText: 'MSFT' })).toHaveCount(1)
  expect(await dispatched(now.page, 'MSFT')).toEqual({ sent: 1, reviews: 1 })
  await stop()
})

test('a single cancel whose lost answer was a refusal says so, until dismissed', async () => {
  const { server, page, id, orders, unknown, loseAnswer, back, stop } = await behindProxy([{ on: 'cancel', kind: 'fail-before' }])
  await orders.locator('tbody tr').getByRole('button', { name: 'Cancel', exact: true }).click()
  const send = await confirmCancel(page)
  const phone = await phoneHoldsCancel(server, id)
  await loseAnswer(() => send.click())
  await expect(unknown).toHaveCount(2)
  await back()
  await expect(unknown).toHaveCount(1) // the phone's
  const failed = results(page)
  await expect(failed).toContainText('Refused: ')
  await page.reload()
  await expect(failed).toContainText('Refused: ')
  await failed.getByRole('button', { name: 'Dismiss' }).click()
  await expect(failed).toHaveCount(0)
  phone.close()
  await stop()
})

test('a quick send whose answer is lost is unknown in the ticket, until the server record replaces it', async () => {
  const { page, loseAnswer, back, stop } = await behindProxy()
  await page.evaluate(() => (window as any).tasty.updateSettings({ confirmOrders: false }))
  const ticket = panel(page, 'ticket')
  await pickSymbol(ticket, 'MSFT')
  await expect(ticket.locator('.legs')).toContainText('MSFT')
  await ticket.locator('.price-row input').fill('1')
  // reviewed, and on its way once Touch ID allows it
  await hooks(a, (t) => (t.auth = 'wait'))
  const n = await hooks(a, (t) => t.prompts.length)
  await ticket.locator('button.primary').click()
  await expect.poll(() => hooks(a, (t) => t.prompts.length)).toBe(n + 1)
  await loseAnswer(() => hooks(a, (t) => t.settle!(true)))
  await expect(ticket).toContainText(/outcome unknown/i)
  await expect(ticket.getByRole('button', { name: /^Send/ })).toHaveCount(0)
  await back()
  await expect(ticket.locator('.ok-box')).toBeVisible()
  await expect(ticket).not.toContainText(/outcome unknown/i)
  expect(await dispatched(page, 'MSFT')).toEqual({ sent: 1, reviews: 1 })
  await stop()
})

test('a quick send whose review never arrives sends nothing, and can be sent again', async () => {
  const { page, loseAnswer, back, stop } = await behindProxy()
  await page.evaluate(() => (window as any).tasty.updateSettings({ confirmOrders: false }))
  const ticket = panel(page, 'ticket')
  await pickSymbol(ticket, 'MSFT')
  await expect(ticket.locator('.legs')).toContainText('MSFT')
  await ticket.locator('.price-row input').fill('1')
  await loseAnswer(() => ticket.getByRole('button', { name: /^Send/ }).click())
  await expect(ticket.locator('.review.bad')).toBeVisible()
  await back()
  expect((await dispatched(page, 'MSFT')).sent).toBe(0)
  await ticket.getByRole('button', { name: 'New order' }).click()
  await ticket.getByRole('button', { name: /^Send/ }).click()
  await expect(ticket.locator('.ok-box')).toBeVisible()
  expect(await dispatched(page, 'MSFT')).toEqual({ sent: 1, reviews: 1 })
  await stop()
})

/** Wait until this app knows that its connection is gone. */
const expectOffline = (page: Launched['page']) => expect(page.locator('.statusbar .env')).toHaveText('OFFLINE')

test('offline, nothing can be sent, changed or cancelled and the buttons say so; back online they work', async () => {
  const { page, id, orders, proxy, back, stop } = await behindProxy()
  const { ticket } = await reviewedTicket(page)
  const row = orders.locator('tbody tr', { hasText: 'AAPL' }).first()
  await row.getByText('1.00 db').click()
  await orders.getByLabel('New limit price').fill('2')
  await orders.locator('.price-change').getByRole('button', { name: 'Review' }).click()
  const change = orders.locator('.frozen-change .primary')
  const send = ticket.locator('.ticket-actions .primary')
  await expect(change).toBeEnabled()
  await expect(send).toBeEnabled()
  const outcomes = () => page.evaluate(async () => (await (window as any).tasty.intents()).map((i: any) => i.outcome).sort())
  const before = await outcomes()

  proxy.cut()
  await expectOffline(page)
  const why = 'Offline: not connected to the server'
  await expect(send).toBeDisabled()
  await expect(send).toContainText(why)
  await page.screenshot({ path: test.info().outputPath('offline.png') })
  await expect(change).toBeDisabled()
  await expect(change).toHaveText('Offline')
  for (const button of [change, row.getByRole('button', { name: 'Cancel', exact: true }), orders.getByRole('button', { name: 'Cancel all' })]) {
    await expect(button).toBeDisabled()
    await expect(button).toHaveAttribute('title', why)
  }
  await ticket.locator('.price-row input').focus()
  await page.keyboard.press('Control+Enter')
  await page.waitForTimeout(500)
  await expect(send).not.toContainText('Sending')

  await back()
  await expect(send).toBeEnabled()
  await expect(change).toBeEnabled()
  // what was pressed offline does not go out later
  await page.waitForTimeout(1500)
  expect(await outcomes()).toEqual(before)
  await orders.locator('.frozen-change').getByRole('button', { name: 'Discard' }).click()

  // A cancel being confirmed when the connection goes: off, and it can still be left.
  await row.getByRole('button', { name: 'Cancel', exact: true }).click()
  await confirmCancel(page)
  proxy.cut()
  await expectOffline(page)
  const dialog = page.getByRole('alertdialog')
  await expect(dialog.locator('.primary')).toBeDisabled()
  await expect(dialog.locator('.primary')).toHaveText('Offline')
  await dialog.getByRole('button', { name: 'Keep' }).click()
  await expect(dialog).toHaveCount(0)
  await back()
  expect(await cancelsOf(page, id)).toBe(0)
  await send.click()
  await expect(ticket).toContainText(/Sent #\d+/)
  await stop()
})

/** Press a button that sends, and lose the connection while Touch ID still asks: the send then starts with nothing to send it over. */
async function dropBeforeSending(proxy: { cut(): void }, press: () => Promise<void>) {
  await hooks(a, (t) => (t.auth = 'wait'))
  await press()
  await expect.poll(() => hooks(a, (t) => !!t.settle)).toBe(true)
  proxy.cut()
  await expectOffline(a.page)
  await hooks(a, (t) => t.settle!(true))
  await hooks(a, (t) => (t.auth = 'allow'))
}

test('a send the connection dropped under can be stopped while nothing was sent; left alone it goes out once', async () => {
  const { page, id, orders, proxy, back, stop } = await behindProxy()
  const { ticket } = await reviewedTicket(page)
  const send = ticket.locator('.ticket-actions .primary')
  const halt = ticket.getByRole('button', { name: 'Stop', exact: true })
  const placed = () => orders.locator('tbody tr', { hasText: 'MSFT' }).count()
  await dropBeforeSending(proxy, () => send.click())
  await expect(send).toContainText('nothing was sent')
  await page.screenshot({ path: test.info().outputPath('stop.png') })
  await halt.click()
  await expect(ticket).toContainText('Stopped. Nothing was sent.')
  await expect(halt).toHaveCount(0)
  await back()
  await page.waitForTimeout(1500)
  expect(await placed()).toBe(0)

  // Not stopped, the same review goes out by itself, once.
  await expect(send).toBeEnabled()
  await dropBeforeSending(proxy, () => send.click())
  await expect(halt).toBeVisible()
  proxy.restore()
  await expect.poll(placed, { timeout: 30_000 }).toBe(1)
  await expect(halt).toHaveCount(0)

  // A cancel the same way.
  await orders.locator('tbody tr', { hasText: 'AAPL' }).getByRole('button', { name: 'Cancel', exact: true }).click()
  const confirm = await confirmCancel(page)
  await dropBeforeSending(proxy, () => confirm.click())
  const dialog = page.getByRole('alertdialog')
  await dialog.getByRole('button', { name: 'Stop', exact: true }).click()
  await expect(dialog).toContainText('Stopped. Nothing was sent.')
  await dialog.getByRole('button', { name: 'Keep' }).click()
  await back()
  await page.waitForTimeout(1500)
  expect(await cancelsOf(page, id)).toBe(0)
  await expect(orders.locator('tbody tr', { hasText: 'AAPL' })).toHaveCount(1)
  await stop()
})

test('a quick send and a price change the connection dropped under can be stopped too', async () => {
  const { page, orders, proxy, back, stop } = await behindProxy()
  await page.evaluate(() => (window as any).tasty.updateSettings({ confirmOrders: false }))
  const ticket = panel(page, 'ticket')
  await pickSymbol(ticket, 'MSFT')
  await ticket.locator('.price-row input').fill('1')
  const quick = ticket.getByRole('button', { name: /^Send/ })
  await expect(quick).toBeEnabled()
  await dropBeforeSending(proxy, () => quick.click())
  await ticket.getByRole('button', { name: 'Stop', exact: true }).click()
  await expect(ticket).toContainText('Stopped. Nothing was sent.')
  await back()

  const row = orders.locator('tbody tr', { hasText: 'AAPL' }).first()
  await row.getByText('1.00 db').click()
  await orders.getByLabel('New limit price').fill('2')
  await orders.locator('.price-change').getByRole('button', { name: 'Review' }).click()
  await dropBeforeSending(proxy, () => orders.getByRole('button', { name: 'Send change' }).click())
  await orders.getByRole('button', { name: 'Stop', exact: true }).click()
  await expect(orders.locator('.frozen-change')).toHaveCount(0)
  await expect(results(page)).toContainText('Not sent: Stopped')
  await back()
  await page.waitForTimeout(1500)
  await orders.locator('.price-change').getByRole('button', { name: 'Discard' }).click()
  await expect(row).toContainText('1.00 db')
  await expect(orders.locator('tbody tr', { hasText: 'MSFT' })).toHaveCount(0)
  await stop()
})

/** From now on the app gets the server's answer to a send only when it is let through, oldest first. */
const holdAnswers = () =>
  hooks(a, (h) => {
    const t = h as any
    const c = t.client()
    const call = c.call.bind(c)
    t.answers = []
    c.call = async (method: string, ...rest: unknown[]) => {
      const answer = await call(method, ...rest)
      if (method === 'orders.submit') await new Promise<void>((r) => t.answers.push(r))
      return answer
    }
  })
const answersHeld = () => hooks(a, (t) => (t as any).answers.length as number)
const letAnswersThrough = () => hooks(a, (t) => (t as any).answers.splice(0).forEach((r: () => void) => r()))

test('once a held send goes out, the ticket no longer says that nothing was sent, and Stop does not hide that it was', async () => {
  const { page, orders, proxy, stop } = await behindProxy()
  const { ticket } = await reviewedTicket(page)
  await holdAnswers()
  const send = ticket.locator('.ticket-actions .primary')
  await dropBeforeSending(proxy, () => send.click())
  await expect(send).toContainText('nothing was sent')
  proxy.restore()
  await expect.poll(answersHeld, { timeout: 30_000 }).toBe(1)
  await expect(orders.locator('tbody tr', { hasText: 'MSFT' })).toHaveCount(1)
  await expect(send).toContainText('Sending')
  await expect(send).not.toContainText('nothing was sent')
  const halt = ticket.getByRole('button', { name: 'Stop', exact: true })
  await halt.click()
  await expect(halt).toHaveCount(0)
  await expect(send).toContainText('Sending')
  await letAnswersThrough()
  await expect(ticket).toContainText(/Sent #\d+/)
  await stop()
})

test('Stop on a list of cancels keeps every order whose cancel had not started, and the list never says nothing was sent once some were', async () => {
  const { page, orders, proxy, stop } = await behindProxy()
  for (let n = 0; n < 9; n++) await placeOrder(page, order(1, 'AAPL'))
  const rows = orders.locator('tbody tr', { hasText: 'AAPL' })
  await expect(rows).toHaveCount(10)
  await orders.getByRole('button', { name: 'Cancel all' }).click()
  const confirm = await confirmCancel(page)
  const dialog = page.getByRole('alertdialog')
  await holdAnswers()
  await confirm.click()
  await expect.poll(answersHeld).toBe(4)

  // four are answered, and the next four have no connection to go out on
  proxy.cut()
  await expectOffline(page)
  await letAnswersThrough()
  await expect(dialog.getByRole('button', { name: 'Stop', exact: true })).toBeVisible()
  await expect(dialog).toContainText('Not all sent yet…')
  await expect(dialog).not.toContainText(/nothing sent/i)

  // Stop, pressed just as those four go out: the last two never do
  proxy.restore()
  await expect.poll(answersHeld, { timeout: 30_000 }).toBe(4)
  await expect(dialog.locator('.primary')).toHaveText('Sending…')
  await dialog.getByRole('button', { name: 'Stop', exact: true }).click()
  await expect(dialog.getByRole('button', { name: 'Stop', exact: true })).toHaveCount(0)
  await letAnswersThrough()
  await expect(dialog).toContainText('Stopped. Nothing was sent.')
  await expect(rows).toHaveCount(2)
  await page.waitForTimeout(1500)
  expect(await answersHeld()).toBe(0)
  await expect(rows).toHaveCount(2)
  await stop()
})

/** From now on the server's answer to every send is that it is not connected to tastytrade, 150 ms later, until `down` is off; `out` counts the sends that go out after that. */
const serverDown = () =>
  hooks(a, async (h) => {
    const t = h as any
    const c = t.client()
    const call = c.call.bind(c)
    const RpcError = await call('no.such.method', {}).catch((e: Error) => e.constructor)
    t.down = true
    t.out = 0
    c.call = async (method: string, ...rest: unknown[]) => {
      if (method !== 'orders.submit') return call(method, ...rest)
      if (!t.down) t.out++
      else {
        await new Promise((r) => setTimeout(r, 150))
        throw new RpcError('not_connected', 'Not connected to tastytrade')
      }
      return call(method, ...rest)
    }
  })

test('while the server is not connected to tastytrade, every click on Stop counts and nothing goes out afterwards', async () => {
  const { page, id, orders, stop } = await behindProxy()
  await serverDown()
  /** Press Stop with the mouse, `after` ms from when it shows. It must be there all that time, and say nothing untrue. */
  const pressStop = async (box: Locator, after: number) => {
    const halt = box.getByRole('button', { name: 'Stop', exact: true })
    await expect(halt).toBeEnabled()
    const at = (await halt.boundingBox())!
    const seen = box.evaluate(async (el, ms) => {
      const said = new Set<string>()
      for (const end = performance.now() + ms; performance.now() < end; await new Promise(requestAnimationFrame)) {
        const b = [...el.querySelectorAll('button')].find((x) => x.textContent === 'Stop')
        said.add(!b ? 'no Stop' : b.disabled ? 'Stop is off' : 'Stop')
        if (/nothing (was )?sent/i.test(el.textContent!)) said.add('nothing sent')
        if (!/sending…/i.test(el.textContent!)) said.add('not sending')
      }
      return [...said]
    }, after)
    await page.mouse.move(at.x + at.width / 2, at.y + at.height / 2)
    if (after) expect(await seen).toEqual(['Stop'])
    await page.mouse.down()
    await page.waitForTimeout(80)
    await page.mouse.up()
    await expect(halt).toHaveCount(0, { timeout: 2000 })
  }

  const { ticket } = await reviewedTicket(page)
  const send = ticket.locator('.ticket-actions .primary')
  // a retry takes 150 ms and the next starts 250 ms later: these fall all over that
  for (const after of [0, 60, 120, 180, 240, 300, 360, 1000]) {
    await send.click()
    await pressStop(ticket.locator('.ticket-actions'), after)
    await expect(ticket).toContainText('Stopped. Nothing was sent.')
    await expect(send).toBeEnabled()
  }

  const row = orders.locator('tbody tr', { hasText: 'AAPL' }).first()
  await row.getByText('1.00 db').click()
  await orders.getByLabel('New limit price').fill('2')
  for (const after of [100, 200, 300, 400]) {
    await orders.locator('.price-change').getByRole('button', { name: 'Review' }).click()
    await orders.getByRole('button', { name: 'Send change' }).click()
    await pressStop(orders.locator('.frozen-change'), after)
    await expect(orders.locator('.frozen-change')).toHaveCount(0)
  }
  await orders.locator('.price-change').getByRole('button', { name: 'Discard' }).click()

  const dialog = page.getByRole('alertdialog')
  for (const after of [100, 200, 300, 400]) {
    await row.getByRole('button', { name: 'Cancel', exact: true }).click()
    await (await confirmCancel(page)).click()
    await pressStop(dialog, after)
    await expect(dialog).toContainText('Stopped. Nothing was sent.')
    await dialog.getByRole('button', { name: 'Keep' }).click()
  }

  await hooks(a, (t) => ((t as any).down = false))
  await page.waitForTimeout(1500)
  expect(await hooks(a, (t) => (t as any).out)).toBe(0)
  expect(await cancelsOf(page, id)).toBe(0)
  await expect(row).toContainText('1.00 db')
  await expect(orders.locator('tbody tr', { hasText: 'MSFT' })).toHaveCount(0)
  await stop()
})

/** This computer's clock, in the app and its window, from now on `ms` ahead of the server's. */
async function skewClock(page: Launched['page'], ms: number) {
  const skew = (by: number) => {
    const now = Date.now
    Date.now = () => now() + by
  }
  await a.app.evaluate((_e, [src, by]) => new Function('by', `(${src})(by)`)(by), [skew.toString(), ms] as const)
  await page.evaluate(skew, ms)
}

type Action = 'order' | 'price change' | 'cancel'
type Proxied = Awaited<ReturnType<typeof behindProxy>>

/** Review `what` (an MSFT order, or a change or cancel of the AAPL one); the button that sends it. */
async function reviewedAction(what: Action, { page, orders }: Proxied): Promise<Locator> {
  if (what === 'order') return (await reviewedTicket(page)).ticket.locator('.ticket-actions .primary')
  const row = orders.locator('tbody tr', { hasText: 'AAPL' }).first()
  if (what === 'price change') {
    await row.getByText('1.00 db').click()
    await orders.getByLabel('New limit price').fill('2')
    await orders.locator('.price-change').getByRole('button', { name: 'Review' }).click()
    return orders.getByRole('button', { name: 'Send change' })
  }
  await row.getByRole('button', { name: 'Cancel', exact: true }).click()
  return confirmCancel(page)
}

/** Press `send` and, during a try, Stop; what `lost` says is lost and the connection drops. */
async function stopLostTry({ page, orders, proxy }: Proxied, send: Locator, lost: 'requests' | 'answers') {
  await serverDown()
  await send.click()
  const halt = page.getByRole('button', { name: 'Stop', exact: true })
  await expect(halt).toBeVisible()
  proxy.lose(lost)
  await hooks(a, (t) => ((t as any).down = false))
  await expect.poll(() => hooks(a, (t) => (t as any).out as number)).toBe(1)
  await halt.click()
  await expect(halt).toHaveCount(0)
  await page.waitForTimeout(700)
  proxy.cut()
  await expectOffline(page)
  const unknown = orders.locator('.inflight-row')
  await expect(unknown).toContainText('Outcome unknown')
  await expect(unknown).toContainText('What became of it is being checked.')
  return unknown
}

// Stop, pressed during a try that is then lost with the connection: on its way to the server, or only its answer.
for (const what of ['order', 'price change', 'cancel'] as const) {
  for (const lost of ['requests', 'answers'] as const)
    test(`Stop during a try whose ${lost === 'requests' ? 'request' : 'answer'} is lost: that ${what} is never tried again, and unknown until the server says what became of it`, async () => {
      // Once a review has expired it is certain that it was not sent, and never will be.
      const desk = await behindProxy([], 1, 20)
      const { page, id, orders, proxy, stop } = desk
      const row = orders.locator('tbody tr', { hasText: 'AAPL' }).first()
      const ticket = panel(page, 'ticket')
      const unknown = await stopLostTry(desk, await reviewedAction(what, desk), lost)
      if (what === 'order') await expect(ticket).toContainText('Outcome unknown: still being checked')

      proxy.restore()
      await expectConnected(page)
      if (lost === 'requests') {
        // the server has a review that it could still be asked to send
        await page.waitForTimeout(1500)
        await expect(unknown).toContainText('Outcome unknown')
        await page.screenshot({ path: test.info().outputPath('checking.png') })
        // the ticket says what came of its own order
        if (what === 'order') await expect(ticket.locator('.error-box')).toHaveText('Stopped. Nothing was sent.', { timeout: 40_000 })
        else await expect(results(page)).toContainText('Not sent: Stopped', { timeout: 40_000 })
        await page.screenshot({ path: test.info().outputPath('stopped.png') })
        await expect(row).toContainText('1.00 db')
      } else if (what === 'order') await expect(ticket.locator('.ok-box')).toContainText(/Sent #\d+/)
      else await expect(doneResult(page)).toContainText(what === 'cancel' ? 'Cancelled' : 'Change sent')
      await expect(unknown).toHaveCount(0)
      const sent = lost === 'answers'
      expect((await dispatched(page, 'MSFT')).sent).toBe(sent && what === 'order' ? 1 : 0)
      await expect(orders.locator('tbody tr', { hasText: 'MSFT' })).toHaveCount(sent && what === 'order' ? 1 : 0)
      expect(await cancelsOf(page, id)).toBe(sent && what === 'cancel' ? 1 : 0)
      // the pointer rests over the list, which keeps the cancelled row until it leaves
      await page.mouse.move(0, 0)
      await expect(row).toHaveCount(sent && what === 'cancel' ? 0 : 1)
      if (what === 'price change') await expect(row).toContainText(sent ? '2.00 db' : '1.00 db')
      expect(await hooks(a, (t) => (t as any).out)).toBe(1)
      await stop()
    })

  test(`with this computer's clock ahead of the server's, a stopped ${what} that the server still sends is unknown until then, and never said to be not sent`, async () => {
    // the server's reads before it sends end 1.8 seconds before the review expires; the clock here is 4.5 seconds ahead
    const desk = await behindProxy([], 1, 16, '../server/tests/slowFacts.ts')
    const { page, orders, proxy, stop } = desk
    const send = await reviewedAction(what, desk)
    await skewClock(page, 4500)
    const unknown = await stopLostTry(desk, send, 'answers')
    proxy.restore()
    await expectConnected(page)
    const said = what === 'order' ? panel(page, 'ticket').locator('.error-box') : results(page)
    const wrong: string[] = []
    await expect
      .poll(
        async () => {
          wrong.push(...(await said.allInnerTexts()).filter((x) => /stopped|not sent|expired|nothing was sent/i.test(x)))
          return unknown.count()
        },
        { timeout: 30_000, intervals: [200] }
      )
      .toBe(0)
    expect(wrong).toEqual([])
    // the pointer rests over the list, which keeps the cancelled row until it leaves
    await page.mouse.move(0, 0)
    if (what === 'order') await expect(orders.locator('tbody tr', { hasText: 'MSFT' })).toHaveCount(1)
    else if (what === 'price change') await expect(orders.locator('tbody tr', { hasText: 'AAPL' })).toContainText('2.00 db')
    else await expect(orders.locator('tbody tr', { hasText: 'AAPL' })).toHaveCount(0)
    await expect(said).toHaveCount(0)
    await stop()
  })

  test(`with this computer's clock behind the server's, a stopped ${what} that never arrived is said to be not sent as soon as the server says so`, async () => {
    const desk = await behindProxy([], 1, 16)
    const { page, proxy, stop } = desk
    const send = await reviewedAction(what, desk)
    await skewClock(page, -60_000)
    const unknown = await stopLostTry(desk, send, 'requests')
    proxy.restore()
    await expectConnected(page)
    await expect(what === 'order' ? panel(page, 'ticket').locator('.error-box') : results(page)).toContainText('Stopped', { timeout: 25_000 })
    await expect(unknown).toHaveCount(0)
    expect(await hooks(a, (t) => (t as any).out)).toBe(1)
    await stop()
  })
}

test('what became of a lost send is read every few seconds, not while the app is locked or offline, and again after', async () => {
  const desk = await behindProxy([], 1, 45)
  const { page, proxy, stop } = desk
  await stopLostTry(desk, await reviewedAction('order', desk), 'requests')
  await hooks(a, (h) => {
    const t = h as any
    const c = t.client()
    const call = c.call.bind(c)
    t.reads = 0
    c.call = (method: string, ...rest: unknown[]) => {
      if (method === 'intents.get') t.reads++
      return call(method, ...rest)
    }
  })
  const reads = () => hooks(a, (t) => (t as any).reads as number)
  // offline
  await page.waitForTimeout(6000)
  expect(await reads()).toBe(0)
  proxy.restore()
  await expectConnected(page)
  // at once on the new connection, then every five seconds
  await page.waitForTimeout(1500)
  const first = await reads()
  expect(first).toBeGreaterThan(0)
  await page.waitForTimeout(10_000)
  const more = (await reads()) - first
  expect(more).toBeGreaterThan(0)
  expect(more).toBeLessThan(4)
  await hooks(a, (t) => t.lockNow())
  await expect(page.locator('.lock-screen')).toBeVisible()
  await page.waitForTimeout(500)
  const locked = await reads()
  await page.waitForTimeout(6000)
  expect(await reads()).toBe(locked)
  await page.evaluate(() => window.tasty.unlock())
  await expect(page.locator('.lock-screen')).toHaveCount(0)
  await expect.poll(reads).toBeGreaterThan(locked)
  await expect(panel(page, 'ticket').locator('.error-box')).toHaveText('Stopped. Nothing was sent.', { timeout: 40_000 })
  // settled: no more
  const n = await reads()
  await page.waitForTimeout(6000)
  expect(await reads()).toBe(n)
  await stop()
})

test('Stop on a list of cancels also ends the one whose request was lost: it is not sent again on the next connection', async () => {
  const { page, orders, proxy, stop } = await behindProxy()
  await placeOrder(page, order(1, 'AAPL'))
  const rows = orders.locator('tbody tr', { hasText: 'AAPL' })
  await expect(rows).toHaveCount(2)
  await orders.getByRole('button', { name: 'Cancel all' }).click()
  const confirm = await confirmCancel(page)
  // the first cancel goes out and is lost, the other one comes back unsent
  await serverDown()
  await hooks(a, (h) => {
    const t = h as any
    const c = t.client()
    const call = c.call.bind(c)
    let first: string
    c.call = (method: string, p: any) => {
      if (method === 'orders.submit') t.down = p.intentId !== (first ??= p.intentId)
      return call(method, p)
    }
  })
  proxy.lose('requests')
  await confirm.click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Stop', exact: true }).click()
  await page.waitForTimeout(700)
  proxy.cut()
  await expectOffline(page)
  proxy.restore()
  await expectConnected(page)
  await expect(page.getByRole('alertdialog')).toContainText('Stopped. Nothing was sent.')
  await expect(orders.locator('.inflight-row')).toContainText('Outcome unknown')
  await page.waitForTimeout(1500)
  expect(await hooks(a, (t) => (t as any).out)).toBe(1)
  await expect(rows).toHaveCount(2)
  await stop()
})

test('a send that may have reached the server cannot be stopped', async () => {
  const { page, orders, proxy, back, stop } = await behindProxy()
  const { ticket } = await reviewedTicket(page)
  proxy.lose('answers')
  await ticket.locator('.ticket-actions .primary').click()
  await page.waitForTimeout(700)
  proxy.cut()
  await expectOffline(page)
  await page.waitForTimeout(1000)
  await expect(ticket.locator('.ticket-actions')).toContainText('Sending')
  await expect(ticket.getByRole('button', { name: 'Stop', exact: true })).toHaveCount(0)
  await back()
  await expect(orders.locator('tbody tr', { hasText: 'MSFT' })).toHaveCount(1)
  await stop()
})

test('a cancel whose answer is lost is unknown, and the server record replaces it', async () => {
  const server = await startSimServer()
  const proxy = await dropProxy(server)
  a = await launch({ server, permissions: false, env: proxy.env() })
  const { page } = a
  await expectConnected(page)
  const id = (await placeOrder(page, order(1, 'AAPL'))).intent.broker.orderId
  const orders = await workingOrders(page)
  await orders.locator('tbody tr').getByRole('button', { name: 'Cancel', exact: true }).click()
  const send = await confirmCancel(page)
  proxy.lose('answers')
  await send.click()
  await page.waitForTimeout(700)
  proxy.cut()
  await page.evaluate(() => void (window as any).tasty.reconnectServer())
  await expect(orders.locator('.inflight-row')).toContainText('Outcome unknown')
  await expect(orders.locator('.inflight-row')).toContainText(`#${id}`)
  proxy.restore()
  await page.evaluate(() => void (window as any).tasty.reconnectServer())
  await expectConnected(page)
  await expect(orders.locator('.inflight-row')).toHaveCount(0)
  // the pointer rests over the list, which keeps the cancelled row until it leaves
  await page.mouse.move(0, 0)
  await expect(orders.locator('tbody tr')).toHaveCount(0)
  expect(await cancelsOf(page, id)).toBe(1)
  await a.close()
  await proxy.stop()
  await server.stop()
})

test('a cancel repeated after the simulator restarted does not cancel an order of its new book', async () => {
  const { server, page, orders, proxy, stop } = await behindProxy()
  await orders.getByRole('button', { name: 'Cancel all' }).click()
  const send = await confirmCancel(page)
  proxy.lose('answers')
  await send.click()
  await page.waitForTimeout(700)
  proxy.cut()
  await server.restart()
  const phone = await pairPhone(server, 'read,preview,trade,modify')
  await expect.poll(() => phone.status?.api).toBe('connected')
  const review = await phone.call('orders.preview', { accountNumber: '5WT00001', operation: 'place', order: order(1, 'MSFT') as any, clientRequestId: crypto.randomUUID() })
  const { broker } = await phone.submitIntent({ accountNumber: '5WT00001', intentId: review.id })
  // the desktop comes back by itself, and asks again with the same id
  proxy.restore()
  await expectConnected(page)
  await expect(orders.locator('.inflight-row')).toContainText('The simulator was restarted; this order no longer exists.')
  await expect(orders.locator('tbody tr', { hasText: 'MSFT' })).toContainText('Live')
  expect(await cancelsOf(page, broker!.orderId!)).toBe(0)
  phone.close()
  await stop()
})

/** An order sent from the ticket whose outcome is unknown, and the app closed; `open` starts it again as the same device. */
async function unknownOrder() {
  const server = await startSimServer({ env: { TDSRV_SIM_FAULTS: JSON.stringify([{ on: 'submit', kind: 'fail-before' }]), TDSRV_SIM_RECONCILE: '600000,600000' } })
  a = await launch({ server })
  const { home } = a
  await expectConnected(a.page)
  const { ticket } = await reviewedTicket(a.page)
  await ticket.getByRole('button', { name: /^Send/ }).click()
  await expect(ticket).toContainText(/outcome unknown/i)
  await a.close({ keepHome: true, keepServer: true })
  const open = async () => {
    a = await launch({ server, home })
    await expectConnected(a.page)
    await showTab(a.page, 'Orders')
    return panel(a.page, 'orders').locator('.inflight-row')
  }
  return { server, state: join(home, 'state.json'), open }
}

test('an unknown order of a simulator that was restarted says it no longer exists, and Dismiss removes it', async () => {
  const { server, open } = await unknownOrder()
  await server.restart()
  let row = await open()
  await expect(row).toContainText('The simulator was restarted; this order no longer exists.')
  await expect(row).not.toContainText('Outcome unknown')
  await row.getByRole('button', { name: 'Dismiss' }).click()
  await expect(row).toHaveCount(0)
  await a.close({ keepHome: true, keepServer: true })
  row = await open()
  await a.page.waitForTimeout(500)
  await expect(row).toHaveCount(0)
  await a.close()
  await server.stop()
})

test('a live or sandbox order the server does not know stays unknown, says to look at the order, and goes only when dismissed', async () => {
  const { server, state, open } = await unknownOrder()
  const saved = JSON.parse(readFileSync(state, 'utf8'))
  // where a version before this one kept them: with the pairing, and with no server named
  const [{ serverId: _, ...sent }] = saved.sent
  delete saved.sent
  saved.server.sent = ['production', 'sandbox'].map((env) => ({ ...sent, id: `gone-${env}`, env }))
  writeFileSync(state, JSON.stringify(saved))
  await open()
  for (const env of ['production', 'sandbox']) {
    const row = a.page.locator(`.inflight-row[data-intent="gone-${env}"]`)
    await row.getByRole('button', { name: 'Recheck' }).click()
    await expect(row).toContainText('Outcome unknown')
    await expect(row).toContainText("What became of this order can't be checked from this pairing. Look at the order's own status in Orders.")
  }
  await a.close({ keepHome: true, keepServer: true })
  const { serverId } = JSON.parse(readFileSync(state, 'utf8')).server
  expect(JSON.parse(readFileSync(state, 'utf8')).sent.map((x: any) => x.serverId)).toEqual([serverId, serverId])
  await open()
  const rows = a.page.locator('.inflight-row[data-intent^="gone-"]', { hasText: 'Outcome unknown' })
  await expect(rows).toHaveCount(2)
  // hidden on this computer, whatever the server knows
  await rows.first().getByRole('button', { name: 'Dismiss' }).click()
  await a.page.getByRole('button', { name: 'I checked, dismiss' }).click()
  await expect(rows).toHaveCount(1)
  await a.close()
  await server.stop()
})

// The state file cannot be written (a folder is where the save puts its file). Each action, however its answer
// comes, waits for nothing; the notice is there while it waits, over the dialog too, until a save works.
const actions: Record<string, (page: Launched['page'], orders: ReturnType<typeof panel>) => Promise<() => Promise<void>>> = {
  cancel: async (page, orders) => {
    await orders.locator('tbody tr').getByRole('button', { name: 'Cancel', exact: true }).click()
    const send = await confirmCancel(page)
    return () => send.click()
  },
  'Cancel All': async (page, orders) => {
    await orders.getByRole('button', { name: 'Cancel all' }).click()
    const send = await confirmCancel(page)
    return () => send.click()
  },
  send: async (page) => {
    const { ticket } = await reviewedTicket(page)
    return () => ticket.getByRole('button', { name: /^Send/ }).click()
  }
}
for (const [action, prepare] of Object.entries(actions))
  for (const answer of ['requests dropped', 'answers dropped', 'answered'] as const)
    test(`${action}, ${answer}, that cannot be saved: said once above everything until a save works`, async () => {
      const { page, id, orders, unknown, proxy, back, stop } = await behindProxy()
      const state = join(a.home, 'state.json')
      const notice = page.locator('.unsaved-notice')
      const stored = (): { id: string }[] => JSON.parse(readFileSync(state, 'utf8')).sent ?? []
      await expect.poll(() => stored().length).toBe(1) // the setup's own order, which still works
      const setup = stored()[0]!.id
      const sent = () => stored().filter((x) => x.id !== setup).length
      const act = await prepare(page, orders)
      mkdirSync(`${state}.tmp`)
      if (answer !== 'answered') proxy.lose(answer === 'answers dropped' ? 'answers' : 'requests')
      await act()
      await expect(notice).toHaveText('Not saved: an order action. If you quit now, Tasty Desk loses track of it. Check Orders and free up disk space.')
      // what is painted there is the notice, also while the dialog waits
      if (action !== 'send' && answer !== 'answered') await expect(page.getByRole('alertdialog')).toContainText('Waiting…')
      expect(await notice.evaluate((n) => n.contains(document.elementFromPoint(innerWidth / 2, n.getBoundingClientRect().height / 2)))).toBe(true)
      if (answer === 'answered') {
        // the pointer rests over the list, which keeps the cancelled row until it leaves
        await page.mouse.move(0, 0)
        // it went out all the same; its result is known, and the notice stays
        if (action === 'send') await expect(panel(page, 'ticket').locator('.ok-box')).toBeVisible()
        else await expect(orders.locator('tbody tr')).toHaveCount(0)
      } else {
        proxy.cut()
        await page.evaluate(() => void (window as any).tasty.reconnectServer())
        if (action === 'send') await expect(panel(page, 'ticket')).toContainText(/outcome unknown/i)
        else await expect(unknown).toContainText(`#${id}`)
      }
      await page.waitForTimeout(2500) // longer than one retry
      await expect(notice).toHaveCount(1)
      expect(sent()).toBe(0)
      rmdirSync(`${state}.tmp`)
      await expect(notice).toHaveCount(0)
      // also when answered: an order can still be rejected, and the server still learn of a fill after "cancelled"
      expect(sent()).toBe(1)
      if (answer !== 'answered') await back()
      await stop()
    })

test('the notice that an order action is not saved covers nothing that can be pressed, in a small window too, and is whole', async () => {
  const { page, orders, stop } = await behindProxy()
  const state = join(a.home, 'state.json')
  const [pop] = await Promise.all([a.app.waitForEvent('window'), page.getByRole('button', { name: 'Move to a new window' }).first().click()])
  await expect(pop.locator('.dv-tab')).toHaveCount(1)
  mkdirSync(`${state}.tmp`)
  await cancelAll(page, orders)
  for (const [at, sizes] of [[page, [[720, 480], [800, 560], [880, 600], [1280, 800]]], [pop, [[480, 380], [600, 400]]]] as const) {
    const notice = at.locator('.unsaved-notice')
    await expect(notice).toBeVisible()
    const win = await a.app.browserWindow(at)
    // also in letters a little wider, as a Mac's are
    for (const spacing of ['0px', '0.3px'])
      for (const [width, height] of sizes) {
        await win.evaluate((w, [width, height]) => w.setBounds({ x: 0, y: 0, width: width!, height: height! }), [width, height])
        await expect.poll(() => at.evaluate(() => innerWidth)).toBe(width)
        const faults = await notice.evaluate((n, spacing) => {
          n.style.letterSpacing = spacing
          const text = document.createRange()
          text.selectNodeContents(n)
          const [r, t] = [n.getBoundingClientRect(), text.getBoundingClientRect()]
          // where a press takes: a tab as well as each button
          const covered = [...document.querySelectorAll('.dv-tab, .dv-actions button, .toolbar :is(button, input, select)')].filter((el) => {
            const b = el.getBoundingClientRect()
            return b.width > 0 && b.top < r.bottom
          })
          return [
            ...covered.map((c) => `covers ${c.textContent || c.className}`),
            ...(t.top < r.top || t.bottom > r.bottom || t.right > innerWidth ? [`its text is ${t.top}-${t.bottom} in ${r.top}-${r.bottom}`] : [])
          ]
        }, spacing)
        expect(faults, `${width} by ${height}, ${spacing}`).toEqual([])
      }
  }
  rmdirSync(`${state}.tmp`)
  for (const w of [page, pop]) await expect(w.locator('.unsaved-notice')).toHaveCount(0)
  await stop()
})

test('a window opened while an order action is not saved shows the notice too, and so does the lock screen', async () => {
  const { page, orders, stop } = await behindProxy()
  const state = join(a.home, 'state.json')
  mkdirSync(`${state}.tmp`)
  await cancelAll(page, orders)
  await expect(page.locator('.unsaved-notice')).toBeVisible()
  const [second] = await Promise.all([a.app.waitForEvent('window'), page.evaluate(() => (window as any).tasty.newWindow())])
  await expect(second.locator('.unsaved-notice')).toBeVisible()
  await hooks(a, (t) => t.lockNow())
  await expect(page.locator('.lock-screen')).toBeVisible()
  expect(await page.locator('.unsaved-notice').evaluate((n) => n.contains(document.elementFromPoint(innerWidth / 2, n.getBoundingClientRect().height / 2)))).toBe(true)
  rmdirSync(`${state}.tmp`)
  for (const w of [page, second]) await expect(w.locator('.unsaved-notice')).toHaveCount(0)
  await stop()
})
