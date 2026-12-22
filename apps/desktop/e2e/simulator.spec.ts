import { expect, test } from '@playwright/test'
import { mkdirSync, readFileSync, rmdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { expectConnected, launch, panel, pickSymbol, showTab, type Launched } from './app'

// Everything here runs against a simulator server (tdsrv start, env simulator): no network, no account.

let a: Launched
test.afterEach(async () => {
  await a?.close()
})

test('boots into the simulator with streaming prices', async () => {
  a = await launch()
  const { page } = a
  await expect(page.locator('.statusbar .env')).toHaveText('SIMULATOR')
  await expectConnected(page)
  const wlCanvas = panel(page, 'watchlist').locator('canvas.grid-canvas')
  await expect(wlCanvas).toBeVisible()
  const spyLast = () => wlCanvas.evaluate((el: any) => el.__grid?.getRow('SPY')?.last ?? '')
  await expect.poll(spyLast).toMatch(/\d+\.\d{2}/)
  // Prices must move.
  const first = await spyLast()
  await expect.poll(spyLast, { timeout: 15_000 }).not.toBe(first)
  await expect(panel(page, 'positions').locator('tbody tr').first()).toBeVisible()
  const chart = panel(page, 'chart')
  await expect(chart).toContainText('Enter a symbol')
  await pickSymbol(chart, 'SPY')
  await expect(chart.locator('canvas').first()).toBeVisible()
})

test('buys, fills, rests and cancels an order', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  const ticket = panel(page, 'ticket')
  const orders = panel(page, 'orders')
  await pickSymbol(ticket, 'AAPL')
  await expect(ticket.locator('.legs')).toContainText('AAPL')

  // Marketable limit: fills.
  await ticket.getByRole('button', { name: 'Buy', exact: true }).click()
  // Symbol lookups go through the server now; click Ask once the ticket has a quote.
  const priceInput = ticket.locator('.price-row input')
  await expect
    .poll(async () => {
      await ticket.getByRole('button', { name: 'Ask', exact: true }).click()
      return Number(await priceInput.inputValue())
    })
    .toBeGreaterThan(0)
  const askPx = Number(await priceInput.inputValue())
  await ticket.locator('.price-row input').fill(String(Math.round(askPx * 1.02 * 100) / 100))
  await ticket.getByRole('button', { name: 'Review' }).click()
  await expect(ticket.locator('.review.ok')).toBeVisible()
  await ticket.getByRole('button', { name: /^Send/ }).click()
  await expect(ticket.locator('.ok-box')).toContainText('Sent')
  await showTab(page, 'Orders')
  await orders.getByRole('button', { name: 'Filled' }).click()
  await expect(orders.locator('tbody tr', { hasText: 'AAPL' }).first()).toContainText('Filled', { timeout: 10_000 })

  // Far below market: rests, then cancel it.
  await ticket.locator('.price-row input').fill(String(Math.round(askPx * 0.5)))
  await ticket.getByRole('button', { name: 'Review' }).click()
  await ticket.getByRole('button', { name: /^Send/ }).click()
  await expect(ticket.locator('.ok-box')).toContainText('Sent')
  await orders.getByRole('button', { name: /^Working/ }).click()
  const row = orders.locator('tbody tr', { hasText: 'AAPL' }).first()
  await expect(row).toContainText('Live')
  await row.getByRole('button', { name: 'Cancel' }).click()
  await expect(orders.locator('tbody tr', { hasText: 'AAPL' })).toHaveCount(0)
})

test('holding or hammering Enter sends a reviewed order once (finding #2)', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  const ticket = panel(page, 'ticket')
  await pickSymbol(ticket, 'MSFT')
  await expect(ticket.locator('.legs')).toContainText('MSFT')
  const priceInput = ticket.locator('.price-row input')
  await expect
    .poll(async () => {
      await ticket.getByRole('button', { name: 'Bid', exact: true }).click()
      return Number(await priceInput.inputValue())
    })
    .toBeGreaterThan(0)
  // far below the market: it rests, so every accidental extra send would show up
  await priceInput.fill(String(Math.round(Number(await priceInput.inputValue()) * 0.5)))
  await priceInput.press('Enter')
  await expect(ticket.locator('.review.ok')).toBeVisible()
  // ⌘↵ sends (plain Enter only reviews). Key repeat: one press, then
  // auto-repeat events, then rapid presses, also of plain Enter.
  await priceInput.focus()
  await page.keyboard.down('Meta')
  await page.keyboard.down('Enter')
  await page.keyboard.down('Enter')
  await page.keyboard.down('Enter')
  await page.keyboard.up('Enter')
  await page.keyboard.press('Enter')
  await page.keyboard.press('Enter')
  await page.keyboard.up('Meta')
  await page.keyboard.press('Enter')
  await page.keyboard.press('Enter')
  await expect(ticket.locator('.ok-box')).toContainText('Sent')
  await page.waitForTimeout(1500)
  const sent = await page.evaluate(async () => {
    const list = await (window as any).tasty.intents()
    return list.filter((i: any) => i.operation === 'place' && i.dispatch !== undefined && i.summary.join(' ').includes('MSFT')).length
  })
  expect(sent).toBe(1)
  await showTab(page, 'Orders')
  const orders = panel(page, 'orders')
  await orders.getByRole('button', { name: /^Working/ }).click()
  await expect(orders.locator('tbody tr', { hasText: 'MSFT' })).toHaveCount(1)
})

test('an edit after review invalidates it: nothing unreviewed can be sent', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  const ticket = panel(page, 'ticket')
  await pickSymbol(ticket, 'AAPL')
  const priceInput = ticket.locator('.price-row input')
  await priceInput.fill('1')
  await ticket.getByRole('button', { name: 'Review' }).click()
  await expect(ticket.getByRole('button', { name: /^Send/ })).toBeVisible()
  await expect(ticket.locator('.review-frozen')).toContainText('Account 5WT00001')
  // change the quantity: the review is gone, Send with it
  await ticket.locator('input[type="number"]').first().fill('3')
  await expect(ticket.getByRole('button', { name: /^Send/ })).toHaveCount(0)
  await expect(ticket.getByRole('button', { name: 'Review' })).toBeVisible()
})

test('option chain stages a leg into the linked ticket', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  await page.locator('.dv-actions button[title="Add panel"]').first().click()
  await page.locator('.add-menu').getByText('Option Chain').click()
  const chain = panel(page, 'chain')
  await pickSymbol(chain, 'SPY')
  const chainCanvas = chain.locator('canvas.grid-canvas')
  await expect(chainCanvas).toBeVisible()
  await expect.poll(() => chainCanvas.evaluate((el: any) => el.__grid?.getRow(3)?.cAsk ?? '')).toMatch(/\d/)
  const box = (await chainCanvas.boundingBox())!
  const pt = (await chainCanvas.evaluate((el: any) => el.__grid?.cellPoint(3, 'cAsk'))) as { x: number; y: number }
  await page.mouse.click(box.x + pt.x, box.y + pt.y)
  const ticket = panel(page, 'ticket')
  await expect(ticket.locator('.legs')).toContainText(/SPY .*C/)
  await ticket.getByRole('button', { name: 'Review' }).click()
  await expect(ticket.locator('.review.ok')).toBeVisible()
})

test('a read-only server blocks sending and cancelling', async () => {
  a = await launch({ readOnly: true })
  const { page } = a
  await expectConnected(page)
  await expect(page.locator('.statusbar')).toContainText('READ-ONLY')
  const ticket = panel(page, 'ticket')
  await pickSymbol(ticket, 'AAPL')
  await ticket.getByRole('button', { name: 'Review' }).click()
  await expect(ticket.locator('.review')).toBeVisible()
  await expect(ticket.getByRole('button', { name: /^Send/ })).toHaveCount(0)
  await showTab(page, 'Orders')
  await expect(panel(page, 'orders').getByRole('button', { name: 'Cancel all' })).toBeDisabled()
  // Even a direct IPC call from the page is refused by the server.
  const res = await page.evaluate(() =>
    (window as any).tasty.cancelOrder({ accountNumber: '5WT00001', orderId: '1' }).then(
      () => 'sent',
      (e: Error) => e.message
    )
  )
  expect(res).toMatch(/read-only/i)
  const sub = await page.evaluate(async () => {
    const t = (window as any).tasty
    const i = await t.preview({ accountNumber: '5WT00001', order: { orderType: 'Market', timeInForce: 'Day', legs: [{ instrumentType: 'Equity', symbol: 'AAPL', quantity: 1, action: 'Buy to Open' }] } })
    return t.submitIntent({ intentId: i.id, accountNumber: i.accountNumber }).then(
      () => 'sent',
      (e: Error) => e.message
    )
  })
  expect(sub).toMatch(/read-only/i)
  // The checkbox cannot turn it off.
  await page.locator('.statusbar .env').click()
  const box = page.locator('.modal input[name="read-only"]')
  await box.uncheck({ force: true }).catch(() => {})
  await expect(box).toBeChecked()
  await expect(page.locator('.modal')).toContainText('locked by the server')
})

test('pops a panel into a second window and restores both after restart', async () => {
  a = await launch()
  const { app, page } = a
  await expectConnected(page)
  const popped = app.waitForEvent('window')
  await page.locator('.dv-groupview').filter({ has: page.locator('[data-panel="positions"]') }).locator('.dv-actions button[title^="Move to a new window"]').first().click()
  const w2 = await popped
  await expect(w2.locator('[data-panel="positions"] tbody tr').first()).toBeVisible()
  expect(app.windows().length).toBe(2)
  const { home, server } = a
  await a.close({ keepHome: true, keepServer: true })
  a = await launch({ home, server })
  await expect.poll(() => a.app.windows().length, { timeout: 15_000 }).toBe(2)
  // Windows render their saved layouts asynchronously; wait until both have.
  const kinds = async () =>
    Promise.all(a.app.windows().map((p) => p.locator('[data-panel]').evaluateAll((els) => els.map((e) => e.getAttribute('data-panel')))))
  await expect.poll(async () => (await kinds()).every((k) => k.length > 0), { timeout: 15_000 }).toBe(true)
  const restored = await kinds()
  expect(restored.flat()).toContain('positions')
  expect(restored.find((k) => k.length === 1)).toEqual(['positions'])
  // Reconnected with the stored device key, no new pairing.
  await expectConnected(a.page)
  await a.close()
  await server.stop()
})

test('a save that fails never blocks the app or its quit, and is written later', async () => {
  a = await launch()
  await expectConnected(a.page)
  const { home, server } = a
  const saved = () => JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).settings.flushIntervalMs
  const block = join(home, 'state.json.tmp') // a folder where the save writes its file

  mkdirSync(block)
  let log = ''
  a.app.process().stderr!.on('data', (d) => (log += d))
  await a.page.evaluate(() => window.tasty.updateSettings({ flushIntervalMs: 50 }))
  await expect.poll(() => log).toContain('state.json not saved')
  rmdirSync(block)
  await a.close({ keepHome: true, keepServer: true })
  expect(saved()).toBe(50)

  // Still failing when the app quits: it exits, and the last good file stays.
  a = await launch({ home, server })
  await expectConnected(a.page)
  mkdirSync(block)
  await a.page.evaluate(() => window.tasty.updateSettings({ flushIntervalMs: 60 }))
  await a.close({ keepHome: true })
  expect(saved()).toBe(50)
  await server.stop()
  rmSync(home, { recursive: true, force: true })
})
