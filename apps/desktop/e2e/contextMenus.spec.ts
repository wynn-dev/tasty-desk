import { expect, test, type Locator, type Page } from '@playwright/test'
import { EVT, QF_ASK, QF_BID } from '../src/shared/ipc'
import { clickOption, confirmCancel, expectConnected, launch, pairPhone, panel, phoneCancels, pickSymbol, placeOrder, showTab, type Launched } from './app'

// The right-click menus. No item sends, changes or cancels anything: it fills the
// ticket or opens the review or confirmation there already is. A menu is about
// the row it was opened on, whatever the list does meanwhile.

let a: Launched
test.afterEach(async () => {
  await a?.close()
})

async function open(opts: Parameters<typeof launch>[0] = {}): Promise<Page> {
  a = await launch(opts)
  await expectConnected(a.page)
  return a.page
}

/** The mouse off every panel; the screen's own pointer too, which the browser reports when a menu closes over it. */
const mouseAway = async (page: Page) => {
  await a.app.evaluate(({ BrowserWindow, screen }) => {
    const at = screen.getCursorScreenPoint()
    BrowserWindow.getAllWindows()[0]!.setPosition(at.x + 2, at.y + 2)
  })
  await page.mouse.move(2, 2)
}

const menu = (page: Page) => page.getByRole('menu')
/** exactly that item, whatever its hint */
const item = (page: Page, name: string) => menu(page).locator('.ctx-item').filter({ has: page.getByText(name, { exact: true }) })
const said = (page: Page) => page.locator('.press-again.said')
const copied = () => a.app.evaluate(({ clipboard }) => clipboard.readText())

const buy = (symbol: string, price: number) => ({ orderType: 'Limit', timeInForce: 'Day', price, priceEffect: 'Debit', legs: [{ instrumentType: 'Equity', symbol, quantity: 1, action: 'Buy to Open' }] })
const place = async (page: Page, symbol: string, price: number) => (await placeOrder(page, buy(symbol, price))).intent.broker.orderId as string
const row = (page: Page, id: string) => panel(page, 'orders').locator('tbody tr', { hasText: `#${id}` }).first()

/** What this device sent, and what it only had checked. */
const intents = (page: Page) =>
  page.evaluate(async () => {
    const all = await (window as any).tasty.intents()
    return { sent: all.filter((i: any) => i.dispatch !== undefined).length, all: all.length }
  })

/** The ticket of the panel, as the words on its button: exactly the order it has. */
const inTicket = (page: Page) => panel(page, 'ticket').locator('.ticket-actions .primary')

async function chartReady(page: Page, symbol: string) {
  const chart = panel(page, 'chart')
  await pickSymbol(chart, symbol)
  await expect(chart.locator('.overlay-note')).toHaveCount(0, { timeout: 20_000 })
  const canvas = chart.locator('.chart-canvas')
  await expect.poll(() => canvas.evaluate((el: any) => (el.__engine.hitTest(0, 0), el.__engine.series.length)), { timeout: 20_000 }).toBeGreaterThan(50)
  return canvas
}
/** Right-clicks where the chart's `part` of the height is, in the middle of the plot. */
async function chartMenu(page: Page, canvas: Locator, part: number) {
  const b = (await canvas.boundingBox())!
  const top = await canvas.evaluate((el: any) => el.__engine.mainPane)
  await page.mouse.click(b.x + b.width * 0.4, b.y + top.top + top.height * part, { button: 'right' })
  await expect(menu(page)).toBeVisible()
}

const otherWindow = async () => {
  const [pop] = await Promise.all([a.app.waitForEvent('window'), a.page.evaluate(() => (window as any).tasty.popout({ component: 'orders', params: { link: 'none' } }, 200, 200))])
  await expect(pop.locator('[data-panel]').first()).toBeAttached()
  return pop
}

test('an order menu acts on its own order while the list changes, and only asks', async () => {
  const page = await open()
  await showTab(page, 'Orders')
  const first = await place(page, 'AAPL', 1)
  await expect(row(page, first)).toBeVisible()
  await row(page, first).click({ button: 'right', position: { x: 200, y: 8 } })
  await expect(menu(page)).toContainText(`#${first} Buy to Open 1 AAPL`)

  // others come in above it: the row under the menu is another one now
  const second = await place(page, 'MSFT', 2)
  await expect(row(page, second)).toBeVisible()
  await expect(menu(page)).toContainText(`#${first} Buy to Open 1 AAPL`)
  await expect(row(page, first)).toHaveClass(/menu-open/)
  const before = await intents(page)
  await item(page, 'Cancel order…').click()
  const dialog = page.getByRole('alertdialog')
  await confirmCancel(page)
  await expect(dialog).toContainText('AAPL')
  await expect(dialog).not.toContainText('MSFT')
  expect((await intents(page)).sent).toBe(before.sent)
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)

  // Change opens the price to be typed and reviewed, of that order
  await row(page, first).click({ button: 'right', position: { x: 200, y: 8 } })
  await item(page, 'Change the limit price…').click()
  await expect(row(page, first).getByLabel('New limit price')).toBeFocused()
  await expect(row(page, second).getByLabel('New limit price')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await page.waitForTimeout(400)
  expect((await intents(page)).sent).toBe(before.sent)
})

test('an order that ended under its menu: what would change it is off and says so, and a press does nothing', async () => {
  const page = await open()
  const phone = await pairPhone(a.server, 'read,preview,trade,modify')
  await showTab(page, 'Orders')
  const id = await place(page, 'AAPL', 1)
  await place(page, 'MSFT', 2)
  await row(page, id).click({ button: 'right', position: { x: 200, y: 8 } })
  const cancel = item(page, 'Cancel order…')
  await expect(cancel).toBeVisible()
  await phoneCancels(phone, id)
  // it goes with its menu
  await expect(row(page, id)).toHaveClass(/dim/)
  // the other device's cancel is in the list too
  const before = await intents(page)
  await expect(menu(page)).toContainText(`#${id} Buy to Open 1 AAPL`)
  await expect(menu(page)).toContainText('This changed while the menu was open.')
  for (const i of [cancel, item(page, 'Change the limit price…')]) {
    await expect(i).toHaveAttribute('aria-disabled', 'true')
    await i.click({ force: true })
  }
  await page.waitForTimeout(400)
  await expect(page.getByRole('alertdialog')).toHaveCount(0)
  expect(await intents(page)).toEqual(before)
  phone.close()
})

test('read-only: changing and cancelling are off with the reason of their buttons', async () => {
  const page = await open()
  await showTab(page, 'Orders')
  const id = await place(page, 'AAPL', 1)
  await page.evaluate(() => (window as any).tasty.updateSettings({ readOnly: true }))
  await expect(row(page, id).getByRole('button', { name: 'Cancel', exact: true })).toBeDisabled()
  await row(page, id).click({ button: 'right', position: { x: 200, y: 8 } })
  await expect(item(page, 'Cancel order…')).toHaveAttribute('aria-disabled', 'true')
  await expect(item(page, 'Change the limit price…')).toHaveAttribute('aria-disabled', 'true')
  await expect(menu(page).locator('.ctx-why')).toHaveText('Read-only mode')
  await item(page, 'Cancel order…').click({ force: true })
  await expect(page.getByRole('alertdialog')).toHaveCount(0)
  // the rest still works: it is only reading
  await item(page, 'Copy order number').click()
  await expect.poll(copied).toBe(id)
})

test('the connection goes while a menu is open: what needs it goes off, and a cached position cannot be closed', async () => {
  const page = await open()
  await showTab(page, 'Orders')
  const id = await place(page, 'AAPL', 1)
  const chart = await chartReady(page, 'AAPL')
  await row(page, id).click({ button: 'right', position: { x: 200, y: 8 } })
  await expect(item(page, 'Cancel order…')).not.toHaveAttribute('aria-disabled', 'true')
  await a.server.stop()
  await expect(item(page, 'Cancel order…')).toHaveAttribute('aria-disabled', 'true')
  await expect(menu(page).locator('.ctx-why')).toHaveText('Offline: not connected to the server')
  await page.keyboard.press('Escape')
  await chartMenu(page, chart, 0.3)
  await expect(item(page, 'Close position in ticket')).toHaveAttribute('aria-disabled', 'true')
  await expect(menu(page)).toContainText('Waiting for live account data: a cached position cannot be closed from here')
})

test('the chart: the price clicked goes into the ticket as the order it can be there, and nothing is sent', async () => {
  const page = await open()
  const chart = await chartReady(page, 'AAPL')
  const before = await intents(page)
  const priceOf = async (word: string) => (await menu(page).locator('.ctx-item', { hasText: word }).innerText()).match(/[\d,.]+/)![0]

  // above the market a buy limit would fill at once: there it is a buy stop, or a sell limit
  await chartMenu(page, chart, 0.06)
  await expect(menu(page)).not.toContainText('Buy limit')
  const high = await priceOf('Sell limit')
  await expect(menu(page)).toContainText(`AAPL at ${high}`)
  // what the menu says stays, with prices moving under it
  await page.waitForTimeout(1200)
  await item(page, `Buy stop ${high} in ticket`).click()
  await expect(inTicket(page)).toContainText(`BUY 1 AAPL · STP ${high}`, { ignoreCase: true })

  await chartMenu(page, chart, 0.06)
  const again = await priceOf('Sell limit')
  await item(page, `Sell limit ${again} in ticket`).click()
  await expect(inTicket(page)).toContainText(new RegExp(`SELL .*1 AAPL · LMT ${again.replace('.', '\\.')}`, 'i'))

  // the whole position, from its own data
  await chartMenu(page, chart, 0.06)
  await item(page, 'Close position in ticket').click()
  await expect(inTicket(page)).toContainText(/SELL TO CLOSE 100 AAPL/i)

  // a chart that shows something else by now takes no press for what it was
  const pop = await otherWindow()
  await chartMenu(page, chart, 0.06)
  await pop.evaluate(async () => {
    const t = (window as any).tasty
    t.pickLink('red')
    t.setLink('red', await t.resolve('MSFT'))
  })
  await expect(menu(page)).toContainText('The chart now shows MSFT.')
  await expect(menu(page)).toContainText('AAPL at')
  await menu(page).locator('.ctx-item', { hasText: 'Sell limit' }).click({ force: true })
  await page.keyboard.press('Escape')
  await page.waitForTimeout(400)
  await expect(inTicket(page)).toContainText('BUY 1 MSFT', { ignoreCase: true })
  expect(await intents(page)).toEqual(before)
})

test('the chart: an order drawn there is cancelled by asking, a drawing and an indicator have their own menus', async () => {
  const page = await open()
  const chart = await chartReady(page, 'AAPL')
  const last = await chart.evaluate((el: any) => el.__engine.series.close.at(-1) as number)
  const id = await place(page, 'AAPL', Math.round(last - 1))
  await expect.poll(() => chart.evaluate((el: any) => el.__engine.orders.length)).toBe(1)
  const before = await intents(page)
  /** where the engine has something, in the window */
  const point = async (get: (el: any) => number[]) => {
    const [x, y] = await chart.evaluate(get)
    const b = (await chart.boundingBox())!
    return [b.x + x!, b.y + y!] as const
  }
  await expect(async () => {
    await page.keyboard.press('Escape')
    await page.mouse.click(...(await point((el) => [el.__engine.plotWidth * 0.3, el.__engine.mainScale.toY(el.__engine.orders[0].price)])), { button: 'right' })
    await expect(menu(page)).toContainText('Buy to Open 1 AAPL', { timeout: 1000 })
  }).toPass()
  await item(page, 'Cancel order…').click()
  await confirmCancel(page)
  await expect(page.getByRole('alertdialog')).toContainText(id)
  await page.keyboard.press('Escape')
  await expect(page.getByRole('alertdialog')).toHaveCount(0)
  expect((await intents(page)).sent).toBe(before.sent)

  await chartMenu(page, chart, 0.1)
  await item(page, 'Horizontal line here').click()
  const drawings = () => chart.evaluate((el: any) => el.__engine.getDrawings().map((d: any) => [d.type, !!d.locked]))
  expect(await drawings()).toEqual([['hline', false]])
  const onLine = () => point((el) => [el.__engine.plotWidth * 0.3, el.__engine.mainScale.toY(el.__engine.getDrawings()[0].points[0].price)])
  await page.waitForTimeout(400)
  await page.mouse.click(...(await onLine()), { button: 'right' })
  await item(page, 'Lock in place').click()
  expect(await drawings()).toEqual([['hline', true]])
  await page.waitForTimeout(400)
  await page.mouse.click(...(await onLine()), { button: 'right' })
  await item(page, 'Remove').click()
  expect(await drawings()).toEqual([])

  await chart.evaluate((el: any) => el.__engine.addIndicator('rsi'))
  await page.waitForTimeout(400)
  await page.mouse.click(...(await point((el) => [el.__engine.plotWidth * 0.3, el.__engine.mainPane.bottom + 30])), { button: 'right' })
  await expect(menu(page)).toContainText('RSI')
  await item(page, 'Settings…').click()
  await expect(panel(page, 'chart').locator('.ind-params')).toBeVisible()
})

test('the option chain: a price goes into the ticket, a heading hides its column, a tab moves out', async () => {
  const page = await open()
  await panel(page, 'chart').locator('.symbol-input input').first().waitFor()
  await page.locator('.dv-tab', { hasText: 'SPY' }).first().click({ button: 'right' })
  await item(page, 'Add panel…').click()
  await item(page, 'Option Chain').click()
  const chain = panel(page, 'chain')
  const at = await clickOption(page, chain, 'cAsk', { rows: 2 })
  await page.waitForTimeout(400)
  const before = await intents(page)
  await page.mouse.click(at.x, at.y, { button: 'right' })
  await expect(menu(page)).toContainText(`${at.strike}C`)
  await item(page, 'Sell in ticket').click()
  await expect(inTicket(page)).toContainText(new RegExp(`SELL .*1 SPY .*${at.strike}C`, 'i'))
  expect(await intents(page)).toEqual(before)

  const grid = chain.locator('canvas.grid-canvas')
  const columns = () => grid.evaluate((el: any) => el.__grid.columns() as string[])
  expect(await columns()).toContain('cDelta')
  const box = (await grid.boundingBox())!
  const head = await grid.evaluate((el: any) => el.__grid.cellPoint(0, 'cDelta')?.x)
  await page.mouse.click(box.x + head, box.y + 26, { button: 'right' })
  await expect(menu(page)).toContainText('Delta')
  await item(page, 'Hide this column').click()
  await expect.poll(columns).not.toContain('cDelta')

  await page.locator('.dv-tab', { hasText: 'Chain' }).click({ button: 'right' })
  const [pop] = await Promise.all([a.app.waitForEvent('window'), item(page, 'Move to a new window').click()])
  // a menu of a small window stays inside it, and fills the ticket of the other
  const canvas = pop.locator('canvas.grid-canvas')
  await expect.poll(() => canvas.evaluate((el: any) => el.__grid?.still() && !!el.__grid.getRow(0)?.strike)).toBe(true)
  const c = (await canvas.boundingBox())!
  await pop.mouse.click(c.x + c.width - 16, c.y + c.height - 8, { button: 'right' })
  const m = (await menu(pop).boundingBox())!
  const [w, h] = await pop.evaluate(() => [innerWidth, innerHeight])
  expect(m.x).toBeGreaterThanOrEqual(0)
  expect(m.y).toBeGreaterThanOrEqual(0)
  expect(m.x + m.width).toBeLessThanOrEqual(w!)
  expect(m.y + m.height).toBeLessThanOrEqual(h!)
  const name = await menu(pop).locator('.ctx-title b').innerText()
  await item(pop, 'Buy in ticket').click()
  await expect(inTicket(page)).toContainText(new RegExp(`BUY .*1 ${name}`, 'i'))
  expect(await intents(page)).toEqual(before)
})

test('keyboard, a click elsewhere, and copying as a spreadsheet takes it', async () => {
  const page = await open()
  await showTab(page, 'Orders')
  const id = await place(page, 'AAPL', 1)
  await place(page, 'MSFT', 2.5)
  await row(page, id).click({ button: 'right', position: { x: 200, y: 8 } })

  // a click beside the menu closes it and presses nothing there
  await panel(page, 'orders').getByRole('button', { name: 'Cancel all' }).click({ force: true })
  await expect(menu(page)).toHaveCount(0)
  await page.waitForTimeout(400)
  await expect(page.getByRole('alertdialog')).toHaveCount(0)

  // the menu key opens the menu of what has the focus; arrows go round
  const button = row(page, id).getByRole('button', { name: 'Cancel', exact: true })
  await button.focus()
  await page.keyboard.press('Shift+F10')
  const lit = menu(page).locator('.ctx-item.hi')
  await expect(lit).toHaveText('Change the limit price…')
  await page.keyboard.press('ArrowUp')
  await expect(lit).toHaveText('Copy table')
  await page.keyboard.press('Enter')
  await expect(menu(page)).toHaveCount(0)
  await expect.poll(copied).toContain('MSFT')
  const lines = (await copied()).split('\n').map((l) => l.split('\t'))
  expect(lines.map((l) => l.length)).toEqual([8, 8, 8])
  expect(lines[0]).toEqual(['Time ET', 'Order', 'Type', 'Price', 'Mid', 'TIF', 'Status', 'Fill'])
  // a new order waits below while the list is in use
  expect(lines.find((l) => l[1].includes('MSFT'))).toEqual([expect.stringMatching(/^\d\d:\d\d:\d\d$/), expect.stringMatching(/^#\d+ Buy to Open 1 MSFT$/), 'Limit', '2.50 db', expect.any(String), 'Day', expect.any(String), ''])
  // the focus is back where it was
  await expect(button).toBeFocused()
  await page.keyboard.press('Shift+F10')
  await page.keyboard.press('Escape')
  await expect(menu(page)).toHaveCount(0)
  await page.keyboard.press('Shift+F10')
  await page.keyboard.press('Meta+c')
  await expect.poll(copied).toMatch(new RegExp(`^[\\d:]+\\t#${id} Buy to Open 1 AAPL\\tLimit\\t1.00 db`))
  await expect(menu(page)).toHaveCount(0)

  // without a menu, the row marked by the arrows
  const third = await place(page, 'NVDA', 3.5)
  await expect(row(page, third)).toBeVisible()
  const orders = panel(page, 'orders')
  const at = (n: number) => orders.locator('tr[data-key]').nth(n)
  const numberOf = async (tr: Locator) => (await tr.locator('.sym .muted').first().innerText()).trim()
  const cancelOf = (n: number) => at(n).getByRole('button', { name: 'Cancel', exact: true })
  await orders.locator('.orders-list').focus()
  for (let i = 0; i < 3; i++) await page.keyboard.press('ArrowUp')
  await expect(at(0)).toHaveClass(/current/)
  const numbers = [await numberOf(at(0)), await numberOf(at(1)), await numberOf(at(2))]
  await a.app.evaluate(({ clipboard }) => clipboard.clear())
  await page.keyboard.press('Meta+c')
  await expect.poll(copied).toContain(`\t${numbers[0]} Buy to Open 1 `)
  expect((await copied()).split('\n')).toHaveLength(1)

  // Tab goes on to the buttons of another order: then every key is about that one
  for (let i = 0; i < 40 && !(await cancelOf(2).evaluate((el) => el === document.activeElement)); i++) await page.keyboard.press('Tab')
  await expect(cancelOf(2)).toBeFocused()
  await expect(at(0)).toHaveClass(/current/)
  await page.keyboard.press('Meta+c')
  await expect.poll(copied).toContain(`\t${numbers[2]} Buy to Open 1 `)
  await page.keyboard.press('Shift+F10')
  await expect(menu(page).locator('.ctx-title b')).toContainText(numbers[2])
  await page.keyboard.press('Escape')
  await expect(cancelOf(2)).toBeFocused()
  await page.keyboard.press('ArrowUp')
  await expect(orders.locator('tr.current')).toContainText(numbers[1])
  // and on a heading about the marked one
  await orders.locator('th button').first().focus()
  await page.keyboard.press('Meta+c')
  await expect.poll(copied).toContain(`\t${numbers[1]} Buy to Open 1 `)
  await page.keyboard.press('Shift+F10')
  await expect(menu(page).locator('.ctx-title b')).toContainText(numbers[1])
  await page.keyboard.press('Escape')
  await expect(menu(page)).toHaveCount(0)

  // text fields: what they always could, and only what works now
  const qty = panel(page, 'ticket').getByLabel('Quantity')
  await qty.fill('37')
  await qty.selectText()
  await qty.click({ button: 'right' })
  await expect(menu(page).locator('.ctx-item')).toHaveText([/^Cut/, /^Copy/, /^Paste/])
  await item(page, 'Copy').click()
  await expect.poll(copied).toBe('37')
  await expect(qty).toHaveValue('37')
  await item(page, 'Copy').waitFor({ state: 'detached' })
  await qty.selectText()
  await qty.click({ button: 'right' })
  await item(page, 'Cut').click()
  await expect(qty).toHaveValue('')
  await qty.click({ button: 'right' })
  await expect(item(page, 'Cut')).toHaveAttribute('aria-disabled', 'true')
  await item(page, 'Paste').click()
  await expect(qty).toHaveValue('37')
  await expect(said(page)).toHaveCount(0)
})

test('no key sends an order from behind an open menu: it closes the menu, and does only that', async () => {
  const page = await open()
  const ticket = panel(page, 'ticket')
  await pickSymbol(ticket, 'MSFT')
  await expect(ticket.locator('.legs')).toContainText('MSFT')
  const qty = ticket.getByLabel('Quantity')
  await qty.fill('3')
  await ticket.locator('.price-row input').fill('2')
  await ticket.getByRole('button', { name: 'Review' }).click()
  const send = ticket.getByRole('button', { name: /^Send/ })
  await expect(send).toBeVisible()
  const before = await intents(page)
  const nothingSent = async () => {
    await page.waitForTimeout(400)
    await expect(send).toBeVisible()
    expect(await intents(page)).toEqual(before)
  }

  // the text menu leaves the focus in the field, where these keys send
  for (const key of ['Meta+Enter', 'Control+Enter', 'Meta+b']) {
    await qty.click({ button: 'right' })
    await expect(item(page, 'Paste')).toBeVisible()
    await expect(qty).toBeFocused()
    await page.keyboard.press(key)
    await expect(menu(page)).toHaveCount(0)
    await nothingSent()
  }
  // the shortcuts its items show still do what they say
  await qty.selectText()
  await qty.click({ button: 'right' })
  await page.keyboard.press('Meta+c')
  await expect.poll(copied).toBe('3')
  await expect(menu(page)).toHaveCount(0)

  // whatever else is open over a panel, with the focus gone back to the ticket
  await chartReady(page, 'MSFT')
  await expect(send).toBeVisible()
  const chart = panel(page, 'chart')
  for (const [button, list] of [
    [chart.getByRole('button', { name: 'Indicators' }), chart.locator('.ind-menu')],
    [panel(page, 'positions').getByRole('button', { name: 'Columns' }), page.locator('.col-menu')],
    [page.locator('.statusbar').getByRole('button', { name: 'Price alerts' }), page.locator('.alert-list')],
    [ticket.locator('.link-dot').first(), ticket.locator('.link-menu')]
  ] as const)
    for (const at of [qty, send]) {
      await button.click()
      await expect(list).toBeVisible()
      await at.focus()
      await page.keyboard.press(at === send ? 'Enter' : 'Meta+Enter')
      await expect(list).toHaveCount(0)
      await nothingSent()
    }

  // with nothing open the same key sends, as before
  await qty.focus()
  await page.keyboard.press('Meta+Enter')
  await expect(ticket.getByRole('button', { name: 'New order' })).toBeVisible()
  await expect.poll(async () => (await intents(page)).sent).toBe(before.sent + 1)
})

test('"Close position" does only what it said: not when the position turned round while the menu was open', async () => {
  const page = await open()
  const chart = await chartReady(page, 'AAPL')
  const market = (action: string, quantity: number) => ({ orderType: 'Market', timeInForce: 'Day', legs: [{ instrumentType: 'Equity', symbol: 'AAPL', quantity, action }] })
  const close = item(page, 'Close position in ticket')
  const qty = panel(page, 'ticket').getByLabel('Quantity')
  await expect(qty).toHaveValue('1')

  await chartMenu(page, chart, 0.06)
  await expect(close).toContainText('sell 100')
  const held = panel(page, 'positions').locator('tbody tr', { hasText: /^AAPL/ })
  await placeOrder(page, market('Sell to Close', 100))
  await expect(held).toHaveCount(0)
  await placeOrder(page, market('Sell to Open', 50))
  await expect(held.first()).toContainText('-50')
  // an open menu looks again four times a second
  await page.waitForTimeout(600)
  // it still says what it said, and is off
  await expect(close).toContainText('sell 100')
  await expect(close).toHaveAttribute('aria-disabled', 'true')
  await expect(menu(page)).toContainText('This changed while the menu was open.')
  await close.click({ force: true })
  await page.waitForTimeout(400)
  await expect(qty).toHaveValue('1')

  // opened again it says what it does now, and does it
  await page.keyboard.press('Escape')
  await chartMenu(page, chart, 0.06)
  await expect(close).toContainText('buy 50')
  await close.click()
  await expect(inTicket(page)).toContainText(/BUY TO CLOSE 50 AAPL/i)
})

test('what a tab menu moves out goes back from its menu there, and what it closes can be reopened', async () => {
  const page = await open()
  const tabs = () => page.locator('.dv-tab').allInnerTexts()
  await expect(page.locator('.dv-tab', { hasText: 'Orders' })).toBeVisible()
  const before = await tabs()
  const orders = page.locator('.dv-tab', { hasText: 'Orders' })
  await orders.click({ button: 'right' })
  const [pop] = await Promise.all([a.app.waitForEvent('window'), item(page, 'Move to a new window').click()])
  await expect(orders).toHaveCount(0)
  await expect(pop.getByRole('button', { name: 'Move back' })).toBeVisible()
  await pop.locator('.dv-tab').click({ button: 'right' })
  // Moving the last tab can close its window before Playwright gets the click's reply.
  await Promise.all([
    pop.waitForEvent('close'),
    item(pop, 'Move back').click().catch((e) => {
      if (!pop.isClosed()) throw e
    })
  ])
  await expect.poll(tabs).toEqual(before)

  await orders.click({ button: 'right' })
  await item(page, 'Close').click()
  await expect(orders).toHaveCount(0)
  await a.app.evaluate(({ Menu }) => Menu.getApplicationMenu()!.getMenuItemById('reopen')!.click())
  await expect.poll(tabs).toEqual(before)
})

/** A panel from the menu of the chain's or chart's tab, in the same group. */
async function add(page: Page, tab: string, name: string) {
  await page.locator('.dv-tab', { hasText: tab }).first().click({ button: 'right' })
  await item(page, 'Add panel…').click()
  await item(page, name).click()
}

test('a chart whose bars are not here yet offers no price', async () => {
  const page = await open()
  const chart = await chartReady(page, 'AAPL')
  await chart.evaluate(async (el: any) => {
    const t = (window as any).tasty
    t.setLink('red', await t.resolve('MSFT'))
    const e = el.__engine
    await new Promise<void>((done) => {
      const look = () => (e.symbol === 'MSFT' && !e.series.length ? done() : setTimeout(look, 0))
      look()
    })
    const b = el.getBoundingClientRect()
    el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: b.x + b.width * 0.4, clientY: b.y + b.height * 0.25, button: 2 }))
  })
  await expect(menu(page).locator('.ctx-title')).toHaveText('MSFT')
  await expect(menu(page)).not.toContainText(/limit|stop|price|line here/i)
  // nor when they come under the open menu
  await expect.poll(() => chart.evaluate((el: any) => el.__engine.series.length), { timeout: 20_000 }).toBeGreaterThan(50)
  await page.waitForTimeout(400)
  await expect(menu(page)).not.toContainText(/limit|stop/i)
})

test('a fifth leg is refused with the reason, and the order in the ticket stays as it was', async () => {
  const page = await open()
  await add(page, 'SPY', 'Option Chain')
  const chain = panel(page, 'chain')
  // the grid stands still and has its quotes
  await clickOption(page, chain, 'cAsk')
  await page.waitForTimeout(400)
  // A contract that is on the screen at that moment, as CI's window has few rows and they move with the price: one not used yet, or one that is a leg.
  const legs: string[] = []
  const pick = async (name: string, used = false) => {
    const at = await chain.locator('canvas.grid-canvas').evaluate(
      (el: any, { legs, used }) => {
        const g = el.__grid
        const b = el.getBoundingClientRect()
        return Array.from({ length: g.rowCount() as number }, (_, r) =>
          ['cAsk', 'pAsk'].map((column) => {
            const p = g.cellPoint(r, column)
            return { x: b.x + p.x, y: b.y + p.y, name: `${g.getRow(r).strike}${column === 'cAsk' ? 'C' : 'P'}` }
          })
        ).flat().find((p) => legs.some((l) => l.endsWith(` ${p.name}`)) === used && p.y > b.y + 45 && document.elementFromPoint(p.x, p.y) === el)! // below its two heading lines
      },
      { legs, used }
    )
    await page.mouse.click(at.x, at.y, { button: 'right' })
    // the menu says which one it is
    const title = (await menu(page).locator('.ctx-title b').textContent())!
    expect(legs.includes(title)).toBe(used)
    await item(page, name).click()
    await page.waitForTimeout(400)
    return title
  }
  for (const name of ['Buy in ticket', 'Add a bought leg', 'Add a bought leg', 'Add a bought leg']) legs.push(await pick(name))
  const ticket = panel(page, 'ticket')
  await expect(ticket.locator('table tbody tr')).toHaveCount(4)
  await ticket.getByLabel('Limit price').fill('9.87')
  const fifth = await pick('Add a bought leg')
  await expect(ticket.locator('.ticket-notice')).toContainText('at most four legs: SPY')
  await expect(ticket.locator('.ticket-notice')).toContainText(`${fifth.split(' ').at(-1)} was not added`)
  await expect(ticket.getByLabel('Limit price')).toHaveValue('9.87')
  // one that is there already only changes its side
  await pick('Add a sold leg', true)
  await expect(ticket.locator('.ticket-notice')).toHaveCount(0)
})

test('a print goes into the ticket at the exact price its menu names, and is one that is on the screen', async () => {
  const page = await open()
  await add(page, 'SPY', 'Time & Sales')
  const tape = panel(page, 'timesales')
  await pickSymbol(tape, 'SPY')
  const canvas = tape.locator('canvas.grid-canvas')
  await expect(canvas).toBeVisible({ timeout: 20_000 })
  await a.server.stop()
  const print = (size: number, price: number) => ({ symbol: 'SPY', items: [{ time: Date.now(), price, size, bid: price, ask: price, side: 'BUY', exchange: 'Q' }] })
  const send = (u: unknown) => a.app.evaluate(({ BrowserWindow }, u) => BrowserWindow.getAllWindows()[0]!.webContents.send('md:ts', u), u)
  await send(print(222, 123.4567))
  await page.waitForTimeout(300)
  // the next one is known, but not drawn yet
  await canvas.evaluate((el: any) => {
    const off = (window as any).tasty.on('timesales', () => {
      off()
      const b = el.getBoundingClientRect()
      el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: b.x + 20, clientY: b.y + 30, button: 2 }))
    })
  })
  await send(print(111, 100))
  await expect(menu(page)).toContainText('222 at')
  await item(page, 'Buy at 123.4567 in ticket').click()
  await expect(panel(page, 'ticket').getByLabel('Limit price')).toHaveValue('123.4567')
})

test('the contract marked by keyboard stays the marked one while the price moves, and no other takes its place', async () => {
  const page = await open()
  await add(page, 'SPY', 'Option Chain')
  await mouseAway(page)
  const grid = panel(page, 'chain').locator('canvas.grid-canvas')
  await expect.poll(() => grid.evaluate((el: any) => el.__grid?.still() && el.__grid.levels().spot > 0)).toBe(true)
  await a.server.stop()
  const scroll = panel(page, 'chain').locator('.grid-scroll')
  const title = menu(page).locator('.ctx-title b')
  const spot = () => grid.evaluate((el: any) => el.__grid.levels().price as number)
  /** the strikes there are now: the window of them follows the price */
  const listed = () => grid.evaluate((el: any) => Array.from({ length: el.__grid.rowCount() }, (_, r) => el.__grid.getRow(r).strike as number))
  const start = await spot()
  const priceAt = async (p: number) => {
    await a.app.evaluate(({ BrowserWindow }, q) => BrowserWindow.getAllWindows()[0]!.webContents.send('md:quotes', q), { defs: [[99_999, 'SPY']], ts: Date.now(), data: [99_999, QF_BID | QF_ASK, p, p] })
    await expect.poll(spot).toBe(p)
    await page.waitForTimeout(150)
  }
  /** opens the menu by key and reads what it is about */
  const named = async () => {
    await page.keyboard.press('Shift+F10')
    return title.innerText()
  }
  await scroll.focus()
  await page.keyboard.press('ArrowDown')
  const marked = await named()
  const strike = Number(marked.match(/([\d.]+)C$/)![1])

  // with its menu open, and between two menus
  for (const [far, open] of [[30, true], [-30, true], [30, false], [10, true], [-20, false], [0, true]] as const) {
    const before = await listed()
    if (!open) await page.keyboard.press('Escape')
    await priceAt(start + far)
    if (far === 30) expect(await listed()).not.toEqual(before)
    // an open menu keeps its contract
    if (open) {
      await expect(title).toHaveText(marked)
      await page.keyboard.press('Escape')
    }
    await expect(scroll).toBeFocused()
    expect(await listed()).toContain(strike)
    expect(await named(), `${far} away`).toBe(marked)
  }
  await page.keyboard.press('Escape')

  // An arrow goes on from the contract, wherever it is drawn now.
  await priceAt(start + 30)
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('ArrowRight')
  expect(await named()).toBe(marked.replace(/C$/, 'P'))

  // Gone from the list, its mark goes too: the keys start anew, in the middle of what is in view, not at the strike in its place.
  await priceAt(start + 200)
  await page.keyboard.press('Escape')
  const now = await listed()
  expect(now).not.toContain(strike)
  const [first, last] = await grid.evaluate((el: any) => el.__grid.visibleRows() as [number, number])
  const row = now.indexOf(Number((await named()).match(/([\d.]+)C$/)![1]))
  expect(Math.abs(row - (first + last) / 2)).toBeLessThanOrEqual(1)
  await page.keyboard.press('Escape')
  await priceAt(start)
  expect(await listed()).toContain(strike)
})

test('the print marked by keyboard stays the marked one while new ones come in', async () => {
  const page = await open()
  await add(page, 'SPY', 'Time & Sales')
  const tape = panel(page, 'timesales')
  await pickSymbol(tape, 'SPY')
  await expect(tape.locator('canvas.grid-canvas')).toBeVisible({ timeout: 20_000 })
  await a.server.stop()
  let price = 100
  const prints = async (count: number) => {
    const items = Array.from({ length: count }, () => ({ time: Date.now(), price: price++, size: 5, bid: 1, ask: 1, side: 'BUY', exchange: 'Q' }))
    await a.app.evaluate(({ BrowserWindow }, u) => BrowserWindow.getAllWindows()[0]!.webContents.send('md:ts', u), { symbol: 'SPY', items })
    await page.waitForTimeout(150)
  }
  const scroll = tape.locator('.grid-scroll')
  const title = menu(page).locator('.ctx-title b')
  const named = async () => {
    await page.keyboard.press('Shift+F10')
    return title.innerText()
  }
  await mouseAway(page)
  await prints(10)
  await scroll.focus()
  await page.keyboard.press('ArrowDown')
  await prints(1)
  expect(await named()).toBe('SPY 108.00')
  await prints(3)
  await expect(title).toHaveText('SPY 108.00')
  await page.keyboard.press('Escape')
  // far below what is in view by now, on a tape not drawn that long yet
  await page.evaluate(() => {
    const off = (window as any).tasty.on('timesales', () => {
      off()
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F10', shiftKey: true, cancelable: true }))
    })
  })
  await prints(60)
  await expect(title).toHaveText('SPY 108.00')
  await page.keyboard.press('Escape')
  await page.keyboard.press('ArrowUp')
  expect(await named()).toBe('SPY 109.00')
  await page.keyboard.press('Escape')
  // No longer listed: the keys start at the first one in view.
  await tape.getByTitle('Back to the newest trade (Home)').click()
  await prints(300)
  await mouseAway(page)
  expect(await named()).toBe(`SPY ${price - 1}.00`)
})

test('by keyboard alone: the chart, a contract, a print and a row of the account have their menus', async () => {
  const page = await open()
  const chart = await chartReady(page, 'SPY')
  // away from every panel that has the focus here
  await mouseAway(page)
  const last = await chart.evaluate((el: any) => el.__engine.series.close.at(-1) as number)
  await chart.locator('.tdc-chart').focus()
  await page.keyboard.press('Shift+F10')
  await expect(menu(page).locator('.ctx-title')).toContainText(/^SPY at \d/)
  const at = Number((await menu(page).locator('.ctx-title').innerText()).match(/[\d.]+$/)![0])
  expect(Math.abs(at - last)).toBeLessThan(last * 0.02)
  await expect(menu(page)).toContainText('Buy limit')
  await page.keyboard.press('Escape')
  await expect(chart.locator('.tdc-chart')).toBeFocused()

  await add(page, 'SPY', 'Option Chain')
  await mouseAway(page)
  const grid = panel(page, 'chain').locator('canvas.grid-canvas')
  await expect.poll(() => grid.evaluate((el: any) => el.__grid?.still() && !!el.__grid.getRow(0)?.strike)).toBe(true)
  const scroll = panel(page, 'chain').locator('.grid-scroll')
  const title = menu(page).locator('.ctx-title b')
  const named = async () => {
    await page.keyboard.press('Shift+F10')
    const t = await title.innerText()
    await page.keyboard.press('Escape')
    await expect(menu(page)).toHaveCount(0)
    await expect(scroll).toBeFocused()
    return t
  }
  await scroll.focus()
  const strikes = await grid.evaluate((el: any) => Array.from({ length: el.__grid.rowCount() }, (_, i) => el.__grid.getRow(i).strike as number))
  const strikeOf = (t: string) => Number(t.match(/([\d.]+)[CP]?$/)![1])
  const first = await named()
  expect(first).toMatch(/^SPY .*C$/)
  await page.keyboard.press('ArrowDown')
  const below = await named()
  expect(strikes.indexOf(strikeOf(below))).toBe(strikes.indexOf(strikeOf(first)) + 1)
  await page.keyboard.press('ArrowRight')
  expect(await named()).toMatch(/\d$/)
  await page.keyboard.press('ArrowRight')
  expect(await named()).toBe(below.replace(/C$/, 'P'))
  // past the edge the grid scrolls, to the last strike
  for (let i = 0; i < strikes.length; i++) {
    await page.keyboard.press('ArrowDown')
    await page.waitForTimeout(20)
  }
  await page.waitForTimeout(200)
  expect(strikeOf(await named())).toBe(strikes.at(-1))

  await add(page, 'Chain', 'Time & Sales')
  await pickSymbol(panel(page, 'timesales'), 'SPY')
  await expect(panel(page, 'timesales').locator('canvas.grid-canvas')).toBeVisible({ timeout: 20_000 })
  await mouseAway(page)
  await panel(page, 'timesales').locator('.grid-scroll').focus()
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Shift+F10')
  await expect(menu(page)).toContainText(/Buy at [\d,.]+ in ticket/)
  await page.keyboard.press('Escape')

  await showTab(page, 'Account')
  await mouseAway(page)
  await panel(page, 'account').locator('table').focus()
  // out of the table and back in: Tab lands on its first row
  await page.keyboard.press('Shift+Tab')
  await page.keyboard.press('Tab')
  await expect(panel(page, 'account').locator('tbody tr').first()).toBeFocused()
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Shift+F10')
  await expect(title).toHaveText('Day P/L (marks)')
  await expect(item(page, 'Copy value')).toBeVisible()
})

test('by keyboard, wherever the pointer rests on the chart: its menu is about the price', async () => {
  const page = await open()
  const chart = await chartReady(page, 'SPY')
  const el = chart.locator('.tdc-chart')
  const b = (await el.boundingBox())!
  const title = menu(page).locator('.ctx-title')
  // on the time axis, which has no menu: with the focus from a click there, and from a Tab
  await page.mouse.click(b.x + 72, b.y + b.height - 6)
  await expect(el).toBeFocused()
  await page.keyboard.press('Shift+F10')
  await expect(title).toContainText(/^SPY at \d/)
  await page.keyboard.press('Escape')
  await page.keyboard.press('Shift+Tab')
  await page.keyboard.press('Tab')
  await expect(el).toBeFocused()
  await page.keyboard.press('Shift+F10')
  await expect(title).toContainText(/^SPY at \d/)
  await page.keyboard.press('Escape')
  // on the price axis: a hand on the mouse means that, one that came with Tab does not
  await page.mouse.move(b.x + b.width - 20, b.y + 40)
  await page.keyboard.press('Shift+F10')
  await expect(title).toContainText('Price scale')
  await page.keyboard.press('Escape')
  await page.keyboard.press('Shift+Tab')
  await page.keyboard.press('Tab')
  await page.keyboard.press('Shift+F10')
  await expect(title).toContainText(/^SPY at \d/)
})

test('by keyboard in a narrow option chain: the side the arrows go to scrolls into view and has its menu', async () => {
  const page = await open()
  await add(page, 'SPY', 'Option Chain')
  const grid = panel(page, 'chain').locator('canvas.grid-canvas')
  const scroll = panel(page, 'chain').locator('.grid-scroll')
  await expect.poll(() => grid.evaluate((el: any) => el.__grid?.still() && !!el.__grid.getRow(0)?.strike)).toBe(true)
  await scroll.evaluate((el) => void (el.style.width = '190px'))
  await expect.poll(() => grid.evaluate((el: any) => el.__grid.still() && el.clientWidth <= 190 && el.__grid.roomy())).toBe(true)
  await mouseAway(page)
  await scroll.focus()
  const named = async () => {
    await page.keyboard.press('Shift+F10')
    const t = await menu(page).locator('.ctx-title b').innerText()
    await page.keyboard.press('Escape')
    await expect(scroll).toBeFocused()
    return t
  }
  const call = await named()
  expect(call).toMatch(/^SPY .*C$/)
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('ArrowRight')
  const put = await named()
  expect(put).toBe(call.replace(/C$/, 'P'))
  // and back, also once the reader has scrolled away from it
  await page.keyboard.press('ArrowLeft')
  await page.keyboard.press('ArrowLeft')
  expect(await named()).toBe(call)
  await scroll.evaluate((el) => void (el.scrollLeft = el.scrollWidth))
  await page.waitForTimeout(100)
  expect(await named()).toBe(call)
})

test('by keyboard, the arrows reach the last print of the tape at any height, and the menu names the marked one', async () => {
  const page = await open()
  await add(page, 'SPY', 'Time & Sales')
  const tape = panel(page, 'timesales')
  await pickSymbol(tape, 'SPY')
  await expect(tape.locator('canvas.grid-canvas')).toBeVisible({ timeout: 20_000 })
  await a.server.stop()
  const items = Array.from({ length: 300 }, (_, i) => ({ time: Date.now(), price: 100 + i, size: i + 1, bid: 1, ask: 1, side: 'BUY', exchange: 'Q' }))
  await a.app.evaluate(({ BrowserWindow }, u) => BrowserWindow.getAllWindows()[0]!.webContents.send('md:ts', u), { symbol: 'SPY', items })
  const scroll = tape.locator('.grid-scroll')
  const title = menu(page).locator('.ctx-title b')
  const height = async (px: number) => {
    await scroll.evaluate((el, px) => {
      el.style.flex = 'none'
      el.style.height = `${px}px`
    }, px)
    await page.waitForTimeout(100)
  }
  const named = async () => {
    await page.keyboard.press('Shift+F10')
    const t = await title.innerText()
    await page.keyboard.press('Escape')
    return t
  }
  await mouseAway(page)
  // every way the last row can be cut
  for (const px of [176, 180, 185, 190]) {
    await height(px)
    await scroll.focus()
    await scroll.evaluate((el) => void (el.scrollTop = el.scrollHeight))
    await page.waitForTimeout(100)
    for (let i = 0; i < 14; i++) await page.keyboard.press('ArrowDown')
    expect(await named()).toBe('SPY 100.00')
    await page.keyboard.press('ArrowUp')
    expect(await named()).toBe('SPY 101.00')
  }
  // a tape made lower under the mark
  await height(100)
  expect(await named()).toBe('SPY 101.00')
})

test('a menu in place of another takes the very next key', async () => {
  const page = await open()
  const tab = page.locator('.dv-tab', { hasText: 'SPY' }).first()
  await tab.click({ button: 'right' })
  /** both in one task: no time for anything between them */
  const keys = (...names: string[]) => page.evaluate(async (names) => {
    for (const key of names) {
      window.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
      await new Promise((r) => setTimeout(r, 0))
    }
  }, names)
  await keys('ArrowUp', 'ArrowUp', 'ArrowUp')
  while ((await menu(page).locator('.hi').innerText()) !== 'Add panel…') await keys('ArrowDown')
  await keys('Enter', 'ArrowDown')
  await expect(menu(page).locator('.ctx-title')).toHaveText('Add panel')
  await expect(menu(page).locator('.hi')).toHaveCount(1, { timeout: 100 })
  await keys('Escape')
  await expect(menu(page)).toHaveCount(0, { timeout: 100 })
})

test('a ticket behind another tab, in another window, comes forward with what was put in it', async () => {
  const page = await open()
  await page.locator('.dv-tab', { hasText: 'Ticket' }).first().click({ button: 'right' })
  await item(page, 'Add panel…').click()
  await item(page, 'Account').click()
  await expect(panel(page, 'ticket').locator('.ticket-actions')).toBeHidden()
  const [pop] = await Promise.all([
    a.app.waitForEvent('window'),
    page.evaluate(() => (window as any).tasty.popout({ component: 'chart', params: { link: 'red' } }, 200, 200))
  ])
  const chart = await chartReady(pop, 'AAPL')
  await chartMenu(pop, chart, 0.06)
  await item(pop, 'Close position in ticket').click()
  await expect(panel(page, 'ticket').locator('.ticket-actions .primary')).toBeVisible()
  await expect(inTicket(page)).toContainText(/SELL TO CLOSE 100 AAPL/i)
})

// ---- positions and the watchlist

/** what the ticket holds, without its price, which follows the market */
const draft = async (page: Page) => {
  await expect(inTicket(page)).toContainText('LMT')
  return (await inTicket(page).textContent())!.replace(/LMT [\d.,]+/, '')
}
const heldRow = (page: Page, name: string) => panel(page, 'positions').locator('tbody tr', { has: page.locator('td.sym', { hasText: new RegExp(`^${name}$`) }) })
const watchGrid = (page: Page) => panel(page, 'watchlist').locator('canvas.grid-canvas')
/** where the rows and headings of the watchlist are, in the page */
const watchAt = async (page: Page, symbol?: string, column = 'last') => {
  const b = (await watchGrid(page).boundingBox())!
  const { row, head, x } = await watchGrid(page).evaluate(
    (el: any, { symbol, column }) => {
      const c = el.__grid.columns().find((c: any) => c.id === column)
      const n = el.__grid.rowCount()
      const spacer = el.closest('.grid-scroll').querySelector('.grid-spacer').offsetHeight
      const h = Array.from({ length: n }, (_, r) => el.__grid.getRow(r).symbol).indexOf(symbol)
      // the heading and the rows are as high as the look has them: 24 and 22 here
      return { row: h, head: spacer - n * 22, x: c.x + c.w / 2 }
    },
    { symbol, column }
  )
  return { x: b.x + x, y: b.y + (symbol ? head + (row + 0.5) * 22 : head / 2) }
}
const watchMenu = async (page: Page, symbol?: string, column?: string) => {
  const at = await watchAt(page, symbol, column)
  await page.mouse.click(at.x, at.y, { button: 'right' })
  await expect(menu(page)).toBeVisible()
}
const editLists = (page: Page, edit: Record<string, unknown>) => page.evaluate((e) => (window as any).tasty.editWatchlists(e), edit)
const listed = (page: Page) => watchGrid(page).evaluate((el: any) => Array.from({ length: el.__grid.rowCount() }, (_, r) => el.__grid.getRow(r).symbol as string))

test('a position menu fills the ticket with all of its own position, and only a new order takes the usual size', async () => {
  const page = await open()
  const ticket = panel(page, 'ticket')
  const qty = ticket.getByLabel('Quantity')
  await expect(heldRow(page, 'AAPL')).toBeVisible()
  await pickSymbol(ticket, 'MSFT')
  await qty.fill('40')
  await ticket.getByLabel('Limit price').fill('2')
  await inTicket(page).click()
  await ticket.getByRole('button', { name: /^Send/ }).click()
  await expect(ticket.getByRole('button', { name: 'New order' })).toBeVisible()
  const before = await intents(page)

  await heldRow(page, 'AAPL').click({ button: 'right', position: { x: 30, y: 8 } })
  await expect(menu(page).locator('.ctx-title')).toHaveText(/AAPL.*long 100/)
  // another position comes in above it: the menu keeps its own, and says so in the row
  await placeOrder(page, buy('AA', 900))
  await expect(heldRow(page, 'AA')).toBeVisible()
  await expect(heldRow(page, 'AAPL')).toHaveClass(/menu-open/)
  await item(page, 'Close position in ticket').click()
  await expect(inTicket(page)).toContainText(/SELL TO CLOSE 100 AAPL/)
  await expect(qty).toHaveValue('100')

  await heldRow(page, 'SPY').click({ button: 'right', position: { x: 30, y: 8 } })
  await expect(menu(page).locator('.ctx-title')).toHaveText(/SPY.*short 50/)
  await item(page, 'Close position in ticket').click()
  await expect(inTicket(page)).toContainText(/BUY TO CLOSE 50 SPY/)
  await heldRow(page, 'SPY').click({ button: 'right', position: { x: 30, y: 8 } })
  await item(page, 'Add to position in ticket').click()
  await expect(inTicket(page)).toContainText(/SELL (TO OPEN )?40 SPY/)

  // the same from the watchlist
  await watchMenu(page, 'AAPL')
  await item(page, 'Close position in ticket').click()
  await expect(inTicket(page)).toContainText(/SELL TO CLOSE 100 AAPL/)
  await watchMenu(page, 'NVDA')
  await expect(item(page, 'Close position in ticket')).toHaveCount(0)
  await item(page, 'Buy in ticket').click()
  await expect(inTicket(page)).toContainText(/BUY (TO OPEN )?40 NVDA/)
  // only what the order placed above added
  const after = await intents(page)
  expect(after.sent).toBe(before.sent + 1)
})

test('a position that is gone, or only a cached one, cannot be closed from its menu', async () => {
  const page = await open()
  await placeOrder(page, buy('MSFT', 900))
  await heldRow(page, 'MSFT').click({ button: 'right', position: { x: 30, y: 8 } })
  await expect(item(page, 'Close position in ticket')).toBeVisible()
  await placeOrder(page, { ...buy('MSFT', 1), priceEffect: 'Credit', legs: [{ instrumentType: 'Equity', symbol: 'MSFT', quantity: 1, action: 'Sell to Close' }] })
  await expect(heldRow(page, 'MSFT')).toHaveClass(/dim/)
  await expect(menu(page)).toContainText('MSFT is no longer among your positions.')
  const drafted = await draft(page)
  await item(page, 'Close position in ticket').click({ force: true })
  await page.waitForTimeout(300)
  expect(await draft(page)).toBe(drafted)
  await page.keyboard.press('Escape')

  await heldRow(page, 'AAPL').click({ button: 'right', position: { x: 30, y: 8 } })
  await a.server.stop()
  await expect(item(page, 'Close position in ticket')).toHaveAttribute('aria-disabled', 'true')
  await expect(menu(page)).toContainText('Waiting for live account data: a cached position cannot be closed from here')
  // which way adding goes is not known either
  await expect(item(page, 'Add to position in ticket')).toHaveAttribute('aria-disabled', 'true')
  await expect(menu(page)).toContainText('Waiting for live account data: this position may have changed')
  await page.keyboard.press('Escape')
  await watchMenu(page, 'AAPL')
  await expect(item(page, 'Close position in ticket')).toHaveAttribute('aria-disabled', 'true')
  await expect(item(page, 'Remove from Main')).toHaveAttribute('aria-disabled', 'true')
})

test('a watchlist menu is about its symbol while the list changes under it', async () => {
  const page = await open()
  const before = await listed(page)
  const [first, second, third] = before
  await watchMenu(page, third)
  await expect(menu(page).locator('.ctx-title b')).toHaveText(third)
  await editLists(page, { op: 'remove', list: 'Main', symbol: first })
  await expect.poll(() => listed(page)).not.toContain(first)
  // the row under the menu is another one now
  await item(page, 'Remove from Main').click()
  await expect.poll(() => listed(page)).toEqual(before.filter((s) => s !== first && s !== third))

  await watchMenu(page, second)
  await editLists(page, { op: 'remove', list: 'Main', symbol: second })
  await expect(menu(page)).toContainText(`${second} is no longer in Main.`)
  for (const i of await menu(page).locator('.ctx-item').all()) await expect(i).toHaveAttribute('aria-disabled', 'true')
  const drafted = await draft(page)
  await item(page, 'Buy in ticket').click({ force: true })
  await page.waitForTimeout(300)
  expect(await draft(page)).toBe(drafted)
  await page.keyboard.press('Escape')

  await editLists(page, { op: 'create', list: 'Tech' })
  const left = (await listed(page))[0]
  await watchMenu(page, left)
  await item(page, 'Add to watchlist Tech').click()
  await expect(said(page)).toHaveText(`${left} is in Tech now.`)
})

test('a symbol is removed from the list its menu was opened in, also when the panel shows another by then', async () => {
  const page = await open()
  const main = await listed(page)
  await editLists(page, { op: 'create', list: 'Tech' })
  const which = panel(page, 'watchlist').locator('select').first()
  await which.selectOption('Tech')
  await editLists(page, { op: 'delete', list: 'Tech' })
  await expect.poll(() => listed(page)).toEqual(main)
  await watchMenu(page, 'QQQ')
  await editLists(page, { op: 'create', list: 'Tech' })
  await editLists(page, { op: 'add', list: 'Tech', item: { symbol: 'QQQ', instrumentType: 'Equity', streamerSymbol: 'QQQ' } })
  await expect.poll(() => listed(page)).toEqual(['QQQ'])
  await item(page, 'Remove from Main').click()
  await which.selectOption('Main')
  await expect.poll(() => listed(page)).toEqual(main.filter((s) => s !== 'QQQ'))
  await which.selectOption('Tech')
  await expect.poll(() => listed(page)).toEqual(['QQQ'])
})

test('copying from a watchlist menu never gives another list the panel shows by then', async () => {
  const page = await open()
  const main = await listed(page)
  await editLists(page, { op: 'create', list: 'Tech' })
  await panel(page, 'watchlist').locator('select').first().selectOption('Tech')
  await editLists(page, { op: 'delete', list: 'Tech' })
  await expect.poll(() => listed(page)).toEqual(main)
  await a.app.evaluate(({ clipboard }) => clipboard.writeText('from before'))
  await watchMenu(page, 'QQQ')
  await editLists(page, { op: 'create', list: 'Tech' })
  await editLists(page, { op: 'add', list: 'Tech', item: { symbol: 'AMD', instrumentType: 'Equity', streamerSymbol: 'AMD' } })
  await expect.poll(() => listed(page)).toEqual(['AMD'])
  await expect(menu(page)).toContainText('This panel now shows Tech, not Main.')
  for (const name of ['Copy row', 'Copy table']) {
    await expect(item(page, name)).toHaveAttribute('aria-disabled', 'true')
    await item(page, name).click({ force: true })
  }
  await page.waitForTimeout(300)
  expect(await copied()).toBe('from before')
  // what is about the symbol alone still works
  await item(page, 'Copy symbol').click()
  await expect.poll(copied).toBe('QQQ')
})

test('a position whose quote symbol is not known yet is watched, and closed in the ticket, with prices', async () => {
  const page = await open()
  const snapshot = await page.evaluate(() => window.tasty.accountSnapshot())
  const put = snapshot.positions.find((p) => p.instrumentType === 'Equity Option')!
  // as the account comes just after a fill, while the server still looks the contract up
  const positions = snapshot.positions.map((p) => (p === put ? { ...p, streamerSymbol: undefined } : p))
  await (await a.app.browserWindow(page)).evaluate((w, { channel, data }) => w.webContents.send(channel, data), { channel: EVT.account, data: { ...snapshot, positions } })
  const held = panel(page, 'positions').locator('tbody tr', { has: page.locator(`td.sym[title="${put.symbol}"]`) })
  await held.click({ button: 'right', position: { x: 30, y: 8 } })
  await item(page, 'Add to watchlist Main').click()
  await expect(said(page)).toContainText('is in Main now.')
  await expect.poll(() => watchGrid(page).evaluate((el: any, s) => el.__grid.getRow(s)?.bid, put.symbol)).toMatch(/\d/)

  await held.click({ button: 'right', position: { x: 30, y: 8 } })
  await item(page, 'Close position in ticket').click()
  await expect(inTicket(page)).toContainText(/BUY TO CLOSE 2 NVDA.* LMT \d/)
  await expect(panel(page, 'ticket').locator('.quote-strip .qs-cell b').first()).toHaveText(/\d/)
})

test("the menus of an underlying and of a heading say so when it is another account's, or no longer a column", async () => {
  const page = await open()
  const accounts = await page.evaluate(async () => (await window.tasty.accountSnapshot()).accounts.map((x) => x.accountNumber))
  const option = (await page.evaluate(() => window.tasty.accountSnapshot())).positions.find((p) => p.instrumentType === 'Equity Option')!.symbol
  // two of NVDA in this account, and some in the other
  await placeOrder(page, buy('NVDA', 900))
  const group = panel(page, 'positions').locator('.group-row', { hasText: 'NVDA' })
  await expect(group).toBeVisible()
  await page.evaluate((n) => window.tasty.selectAccount(n), accounts[1])
  await expect(group).toHaveCount(0)
  await placeOrder(page, buy('NVDA', 900))
  await placeOrder(page, { ...buy('NVDA', 900), legs: [{ instrumentType: 'Equity Option', symbol: option, quantity: 1, action: 'Buy to Open' }] })
  await page.evaluate((n) => window.tasty.selectAccount(n), accounts[0])
  await expect(heldRow(page, 'AAPL')).toBeVisible()
  await group.click({ button: 'right', position: { x: 30, y: 8 } })
  await expect(item(page, 'Copy table')).not.toHaveAttribute('aria-disabled', 'true')
  await page.evaluate((n) => window.tasty.selectAccount(n), accounts[1])
  await expect(heldRow(page, 'MSFT')).toBeVisible()
  await expect(menu(page)).toContainText('NVDA is no longer among your positions.')
  await page.keyboard.press('Escape')

  // a column hidden in another window, in both tables
  const columns = async (key: string, value: string[]) =>
    (await a.app.browserWindow(page)).evaluate((w, { channel, data }) => w.webContents.send(channel, data), { channel: EVT.userState, data: { key, value } })
  await panel(page, 'positions').locator('thead th', { hasText: 'Value' }).click({ button: 'right' })
  await columns('positions/columns', ['qty', 'mark'])
  await expect(menu(page)).toContainText('Market value is no longer shown here.')
  await expect(item(page, 'Hide this column')).toHaveAttribute('aria-disabled', 'true')
  await page.keyboard.press('Escape')
  await watchMenu(page, undefined, 'chg')
  await columns('watchlist/columns', ['last', 'bid'])
  await expect(menu(page)).toContainText('Change is no longer shown here.')
  await page.keyboard.press('Escape')
  // the table itself goes with its last position: the columns still open
  await panel(page, 'positions').locator('thead th').first().click({ button: 'right' })
  const snapshot = await page.evaluate(() => window.tasty.accountSnapshot())
  await (await a.app.browserWindow(page)).evaluate((w, { channel, data }) => w.webContents.send(channel, data), { channel: EVT.account, data: { ...snapshot, positions: [] } })
  await expect(heldRow(page, 'MSFT')).toHaveClass(/dim/)
  await item(page, 'Choose columns…').click()
  // The menu can close over the list. Its faded rows stay put until the pointer leaves.
  await page.mouse.move(2, 2)
  await expect(panel(page, 'positions').locator('table')).toHaveCount(0)
  await expect(page.getByLabel('Market value', { exact: true })).not.toBeChecked()
})

test('a future is charted as the contract held, and its group is watched as one with prices', async () => {
  const page = await open()
  const front = await page.evaluate(async () => (await (window as any).tasty.resolve('/ES')).symbol as string)
  const [, month, year] = front.match(/^\/ES([HMUZ])(\d)$/)!
  const later = `/ES${month === 'Z' ? `H${(Number(year) + 1) % 10}` : `${'HMUZ'['HMUZ'.indexOf(month!) + 1]}${year}`}`
  await placeOrder(page, { ...buy(later, 9000), legs: [{ instrumentType: 'Future', symbol: later, quantity: 1, action: 'Buy' }] })
  await heldRow(page, later).click({ button: 'right', position: { x: 30, y: 8 } })
  await item(page, `Chart ${later}`).click()
  await expect(panel(page, 'chart').locator('.symbol-input input').first()).toHaveValue(later)
  await expect(panel(page, 'ticket').locator('.symbol-input input').first()).toHaveValue(later)

  await panel(page, 'positions').locator('.group-row', { hasText: '/ES' }).click({ button: 'right', position: { x: 30, y: 8 } })
  await item(page, 'Add to watchlist Main').click()
  await expect(said(page)).toHaveText(`${front} is in Main now.`)
  await expect.poll(() => watchGrid(page).evaluate((el: any, s) => el.__grid.getRow(s)?.bid, front)).toMatch(/\d/)
})

test('by keyboard: without a link, a row of the watchlist is marked for its menu and nothing else follows', async () => {
  const page = await open()
  await mouseAway(page)
  const watch = panel(page, 'watchlist')
  await watch.locator('.link-dot, .link-picker button').first().click()
  await page.locator('.link-menu .link-none').click()
  const shown = await panel(page, 'chart').locator('.symbol-input input').first().inputValue()
  await watch.locator('.grid-scroll').focus()
  for (const symbol of (await listed(page)).slice(0, 3)) {
    await page.keyboard.press('ArrowDown')
    await page.keyboard.press('Shift+F10')
    await expect(menu(page).locator('.ctx-title b')).toHaveText(symbol)
    await page.keyboard.press('Escape')
    await page.keyboard.press('Meta+c')
    await expect.poll(copied).toMatch(new RegExp(`^${symbol}\\t`))
  }
  await expect(panel(page, 'chart').locator('.symbol-input input').first()).toHaveValue(shown)
})

test('both tables copy what they show, and a heading hides its column', async () => {
  const page = await open()
  await expect(heldRow(page, 'AAPL')).toBeVisible()
  const lines = async () => (await copied()).split('\n').map((l) => l.split('\t'))
  const heads = panel(page, 'positions').locator('thead th')
  await heads.filter({ hasText: 'Value' }).click({ button: 'right' })
  await expect(menu(page).locator('.ctx-title b')).toHaveText('Market value')
  await item(page, 'Hide this column').click()
  await expect(heads.filter({ hasText: 'Value' })).toHaveCount(0)
  await heads.first().click({ button: 'right' })
  await expect(item(page, 'Hide this column')).toHaveCount(0)
  await item(page, 'Choose columns…').click()
  await expect(page.getByLabel('Market value', { exact: true })).not.toBeChecked()
  await page.keyboard.press('Escape')

  await heldRow(page, 'AAPL').click({ button: 'right', position: { x: 30, y: 8 } })
  await item(page, 'Copy table').click()
  await expect.poll(lines).toHaveLength((await panel(page, 'positions').locator('tbody tr:not(.group-row)').count()) + 1)
  const table = await lines()
  expect(table[0]).toEqual((await heads.allTextContents()).filter(Boolean))
  expect(table.find((l) => l[0] === 'AAPL')!.slice(0, 2)).toEqual(['AAPL', '100'])
  expect(table.find((l) => l[0] === 'SPY')!.slice(0, 2)).toEqual(['SPY', '-50'])

  await watchMenu(page, undefined, 'chg')
  await expect(menu(page).locator('.ctx-title b')).toHaveText('Change')
  await item(page, 'Hide this column').click()
  await expect.poll(() => watchGrid(page).evaluate((el: any) => el.__grid.columns().map((c: any) => c.id))).not.toContain('chg')
  await watchMenu(page, undefined, 'sym')
  await expect(item(page, 'Hide this column')).toHaveCount(0)
  await item(page, 'Choose columns…').click()
  await expect(page.getByLabel('Change', { exact: true })).not.toBeChecked()
  await page.keyboard.press('Escape')
  await a.server.stop()
  await watchMenu(page, 'QQQ')
  await item(page, 'Copy table').click()
  const names: Record<string, string> = { sym: 'Symbol', last: 'Last price', pct: 'Change %', bid: 'Bid', ask: 'Ask', vol: 'Volume', high: 'High', low: 'Low' }
  const ids: string[] = await watchGrid(page).evaluate((el: any) => el.__grid.columns().map((c: any) => c.id as string))
  await expect.poll(async () => (await lines())[0]).toEqual(ids.filter((id) => id !== 'act').map((id) => names[id]))
  expect((await lines()).slice(1).map((l) => l[0])).toEqual(await listed(page))
  const shown = await watchGrid(page).evaluate((el: any) => el.__grid.getRow('QQQ'))
  expect((await lines()).find((l) => l[0] === 'QQQ')!.slice(0, 2)).toEqual(['QQQ', shown.last.replace('−', '-')])
})

test('by keyboard: the picked row of the watchlist and the row of a position have their menus and are copied', async () => {
  const page = await open()
  await expect(heldRow(page, 'AAPL')).toBeVisible()
  await mouseAway(page)
  const title = menu(page).locator('.ctx-title b')
  const list = panel(page, 'watchlist').locator('.grid-scroll')
  const symbols = await listed(page)
  await list.focus()
  for (let i = 0; i < symbols.length; i++) {
    await page.keyboard.press('ArrowDown')
    // Every window is told of the pick, this one too. Told late, it would go back to it from the next one.
    await page.evaluate(() => (window as any).tasty.linkState())
  }
  // the picked one is out of view, and another one goes from above it
  await list.evaluate((el) => {
    el.style.flex = 'none'
    el.style.height = '120px'
    el.scrollTop = 0
  })
  await editLists(page, { op: 'remove', list: 'Main', symbol: symbols[1] })
  await expect.poll(() => listed(page)).not.toContain(symbols[1])
  await page.keyboard.press('Shift+F10')
  await expect(title).toHaveText(symbols.at(-1)!)
  const [m, b] = [(await menu(page).boundingBox())!, (await list.boundingBox())!]
  expect(m.y).toBeGreaterThan(b.y)
  expect(m.y).toBeLessThan(b.y + b.height + 1)
  await page.keyboard.press('Escape')
  await expect(list).toBeFocused()
  await page.keyboard.press('Meta+c')
  await expect.poll(copied).toMatch(new RegExp(`^${symbols.at(-1)}\\t`))

  await panel(page, 'positions').getByRole('button', { name: 'Columns' }).focus()
  await page.keyboard.press('Tab')
  await expect(panel(page, 'positions').locator('.positions-list')).toBeFocused()
  // to the first row, a future, and one down
  for (let i = 0; i < 5; i++) await page.keyboard.press('ArrowUp')
  await page.keyboard.press('ArrowDown')
  await expect(heldRow(page, 'AAPL')).toHaveClass(/current/)
  await page.keyboard.press('Meta+c')
  await expect.poll(copied).toMatch(/^AAPL\t100\t/)
  await page.keyboard.press('Shift+F10')
  await expect(title).toHaveText('AAPL')
  await page.keyboard.press('Escape')
  await expect(heldRow(page, 'AAPL')).toHaveClass(/current/)
  await expect(panel(page, 'positions').locator('.positions-list')).toBeFocused()
})
