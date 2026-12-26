import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { expect, test, type Page } from '@playwright/test'
import { startSimServer, type SimServer } from '../scripts/sim-server.mjs'
import { expectConnected, launch, panel, pickSymbol, placeOrder, showTab, type Launched } from './app'

// Price alerts from setting one to being told. When one is reached: apps/server/tests/alerts.test.ts; its words: tests/alerts.test.ts.

let a: Launched
let child: ReturnType<typeof spawn> | undefined
let sim: SimServer | undefined
let read: () => Promise<any>
test.afterEach(async () => {
  await a?.close()
  if (child) {
    const exited = once(child, 'exit')
    child.stdin!.end()
    await exited
  }
  await sim?.stop()
  child = sim = undefined
})

/** The app on the server of lateFill.ts, where a symbol also trades at a price when told to. */
async function open() {
  child = spawn('bun', ['../server/tests/lateFill.ts'], { stdio: ['pipe', 'pipe', 'inherit'] })
  const lines = createInterface({ input: child.stdout! })[Symbol.asyncIterator]()
  read = async () => JSON.parse(String((await lines.next()).value))
  const links = await read()
  a = await launch({ server: { pair: () => links } as any })
  await expectConnected(a.page)
}
const say = (command: string) => (child!.stdin!.write(`${command}\n`), read())
const quit = () => a.close({ keepHome: true, keepServer: true })
async function reopen() {
  a = await launch({ server: a.server, home: a.home })
  await expectConnected(a.page)
}

const line = () => a.page.locator('.order-news button')
const list = () => a.page.getByRole('dialog', { name: 'Price alerts' })
const bell = () => a.page.locator('.statusbar').getByRole('button', { name: 'Price alerts' })
const log = () => a.app.evaluate(() => (globalThis as any).__tastyTest.news.log as { sounds: number; notices: { title: string; body: string }[] })
const inFront = (front: boolean) => a.app.evaluate(({ BrowserWindow }, front) => void (BrowserWindow.getFocusedWindow = () => (front ? BrowserWindow.getAllWindows()[0]! : null)), front)
const alerts = (page: Page) => page.evaluate(async () => (await (window as any).tasty.init()).boot.alerts.alerts as { symbol: string; price: number; side: string; reached?: object }[])
const orders = (page: Page) => page.evaluate(async () => JSON.stringify((await (window as any).tasty.init()).boot.orders))

test('from the watchlist: set, moved in the list, reached once, and a click shows it', async () => {
  await open()
  const { page } = a
  await inFront(true)
  const before = await orders(page)
  const wl = panel(page, 'watchlist')
  const rows = wl.locator('canvas.grid-canvas')
  await expect.poll(() => rows.evaluate((el: any) => el.__grid?.getRow(4)?.symbol)).toBe('MSFT')
  await rows.click({ position: { x: 20, y: 24 + 4.5 * 22 } })
  await wl.getByRole('button', { name: 'Price alert' }).click()
  await expect(list().getByLabel('Alert price')).toBeFocused()
  await expect(list()).toContainText(/MSFT last traded at \d/)
  await page.keyboard.type('4000')
  await expect(list()).toContainText('Says so once, when MSFT trades at 4000.00 or above.')
  await page.keyboard.press('Enter')
  const price = list().getByLabel('Alert price of MSFT')
  await expect(price).toHaveValue('4000.00')
  await expect(bell()).toHaveText('1')

  // another price, taken with Enter; Escape puts back what was typed, then closes
  await price.fill('5000')
  await price.press('Enter')
  await expect.poll(() => alerts(page)).toMatchObject([{ symbol: 'MSFT', price: 5000, side: 'above' }])
  await price.fill('6000')
  await price.press('Escape')
  await expect(price).toHaveValue('5000.00')
  await price.press('Escape')
  await expect(list()).toHaveCount(0)
  await expect(wl.getByRole('button', { name: 'Price alert' })).toBeFocused()

  await say('trade MSFT 4500')
  await page.waitForTimeout(500)
  await expect(line()).toHaveCount(0)
  await say('trade MSFT 5100')
  await expect(line()).toHaveText('MSFT reached 5000.00 · last 5100.00', { useInnerText: true })
  await expect(bell()).toHaveText('')
  await say('trade MSFT 5200')
  await page.waitForTimeout(500)
  expect(await log()).toEqual({ sounds: 1, notices: [] })
  await line().click()
  await expect(line()).toHaveCount(0)
  await expect(list().locator('.reached')).toContainText('MSFT')
  await list().getByRole('button', { name: 'Clear' }).click()
  await expect(list()).toContainText('None yet')
  // no order was made, changed or cancelled by any of it, and no ticket was filled
  expect(await orders(page)).toBe(before)
  await expect(page.locator('.order-results .result')).toHaveCount(0)
})

test('reached with the app closed: told on the next start, with its time, once', async () => {
  await open()
  await inFront(false)
  const { page } = a
  await bell().click()
  await expect(list().locator('.symbol-input input')).toBeFocused()
  await page.keyboard.type('AAPL')
  await page.keyboard.press('Enter')
  await expect(list().getByLabel('Alert price')).toBeFocused()
  await expect(list()).toContainText('AAPL last traded at')
  await page.keyboard.type('1')
  await page.keyboard.press('Enter')
  await expect.poll(() => alerts(page)).toMatchObject([{ symbol: 'AAPL', price: 1, side: 'below' }])
  await quit()
  await say('trade AAPL 0.5')
  await reopen()
  await expect(line()).toHaveText('AAPL reached 1.00 · last 0.50', { useInnerText: true })
  await expect(line()).toHaveAttribute('title', /\d\d:\d\d ET/)
  expect((await log()).sounds).toBe(1)
  await quit()
  await reopen()
  await expect(line()).toContainText('AAPL reached 1.00')
  expect(await log()).toEqual({ sounds: 0, notices: [] })
})

test('in the background a notification says it; its click opens the list, behind the lock only after Touch ID', async () => {
  await open()
  const { page } = a
  await inFront(false)
  await page.evaluate(() => (window as any).tasty.addAlert({ symbol: 'MSFT', instrumentType: 'Equity', streamerSymbol: 'MSFT', price: 5000 }))
  await say('trade MSFT 5000')
  await expect.poll(async () => (await log()).notices).toEqual([expect.objectContaining({ title: 'MSFT reached 5000.00', body: '' })])
  await a.app.evaluate(() => ((globalThis as any).__tastyTest.auth = 'wait', (globalThis as any).__tastyTest.lockNow()))
  await expect(page.locator('.lock-screen')).toBeVisible()
  await a.app.evaluate(() => (globalThis as any).__tastyTest.news.click())
  await expect.poll(() => a.app.evaluate(() => !!(globalThis as any).__tastyTest.settle)).toBe(true)
  await expect(list()).toHaveCount(0)
  await a.app.evaluate(() => (globalThis as any).__tastyTest.settle(true))
  await expect(list().locator('.reached')).toContainText('MSFT')
  await expect(line()).toHaveCount(0)
})

test('on the chart: set at the pointer by the bell and by keyboard, dragged, also on a read-only server', async () => {
  sim = await startSimServer({ readOnly: true })
  a = await launch({ server: sim })
  const { page } = a
  await expectConnected(page)
  const chart = panel(page, 'chart')
  await pickSymbol(chart, 'MSFT')
  await expect(chart.locator('.overlay-note')).toHaveCount(0)
  const host = chart.locator('.chart-canvas')
  const engine = <T,>(fn: (e: any, x: any) => T, x?: unknown) => host.evaluate((el: any, [fn, x]) => (0, eval)(`(${fn})`)(el.__engine, x), [String(fn), x] as const) as Promise<T>
  await expect.poll(() => engine((e) => e.series.length)).toBeGreaterThan(50)
  // laid out, also while the window has not painted yet
  await expect.poll(() => engine((e) => (e.hitTest(0, 0), e.mainPane.height))).toBeGreaterThan(50)
  const box = (await host.boundingBox())!
  const plot = await engine((e) => ({ w: e.plotWidth, top: e.mainPane.top, h: e.mainPane.height }))
  const y = plot.top + plot.h * 0.12
  await page.mouse.move(box.x + plot.w / 2, box.y + y)
  const at = chart.locator('.alert-at')
  await expect(at).toBeVisible()
  await page.mouse.move(box.x + plot.w - 10, box.y + y, { steps: 5 })
  const said = (await at.textContent())!
  expect(said).toMatch(/^Alert at \d+\.\d\d$/)
  await page.mouse.down()
  await page.mouse.up()
  await expect.poll(() => alerts(page)).toHaveLength(1)
  const [first] = await alerts(page)
  expect(`Alert at ${first!.price.toFixed(2)}`).toBe(said)

  // its line is taken and dropped lower
  const lineY = await engine((e, p) => e.mainScale.toY(p), first!.price)
  await page.mouse.move(box.x + plot.w / 3, box.y + lineY)
  await page.mouse.down()
  await page.mouse.move(box.x + plot.w / 3, box.y + lineY + plot.h * 0.1, { steps: 5 })
  await page.mouse.up()
  await expect.poll(async () => (await alerts(page))[0]!.price).toBeLessThan(first!.price)

  // Alt+A at the pointer, and with the pointer elsewhere the list for this symbol
  await page.mouse.move(box.x + plot.w / 2, box.y + plot.top + plot.h * 0.92)
  await page.keyboard.press('Alt+KeyA')
  await expect.poll(async () => (await alerts(page)).map((x) => x.side).sort()).toEqual(['above', 'below'])
  await page.locator('.statusbar').hover({ position: { x: 2, y: 2 } })
  await page.keyboard.press('Alt+KeyA')
  await expect(list()).toContainText('MSFT last traded at')
  await expect(list().getByLabel('Alert price of MSFT')).toHaveCount(2)
  for (const n of [1, 0]) {
    await list().getByRole('button', { name: /^Remove the alert/ }).first().click()
    await expect(list().getByLabel('Alert price of MSFT')).toHaveCount(n)
  }
  await page.keyboard.press('Escape')

  // the right-click menu sets one at the price it names, and has that also on the alert's own line
  const menu = page.getByRole('menu')
  const item = menu.locator('.ctx-item', { hasText: 'Alert at' })
  await page.mouse.click(box.x + plot.w / 2, box.y + y, { button: 'right' })
  const named = (await item.locator('span').textContent())!
  await item.click()
  await expect.poll(async () => (await alerts(page)).map((x) => `Alert at ${x.price.toFixed(2)}`)).toEqual([named])
  await page.waitForTimeout(400)
  await page.mouse.click(box.x + plot.w / 2, box.y + (await engine((e, p) => e.mainScale.toY(p), (await alerts(page))[0]!.price)), { button: 'right' })
  await expect(item).toBeVisible()
  await page.keyboard.press('Escape')
  // by keyboard it opens the list, for a price to be typed
  await host.locator('.tdc-chart').focus()
  await page.locator('.statusbar').hover({ position: { x: 2, y: 2 } })
  await page.keyboard.press('Shift+F10')
  await menu.getByText('Price alert…').click()
  await expect(list().getByLabel('Alert price', { exact: true })).toBeFocused()
  await expect(list()).toContainText('MSFT last traded at')
})

test('on the chart of a future from the watchlist an alert is set and dragged to prices that trade', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  // its tick is looked up, and that takes until the test lets it
  const es = await page.evaluate(() => window.tasty.resolve('/ES'))
  await a.app.evaluate(({ ipcMain }, es) => {
    ipcMain.removeHandler('sym:resolve')
    ipcMain.handle('sym:resolve', () => new Promise((ok) => ((globalThis as any).__answers ??= []).push(() => ok(es))))
  }, es)
  // as a row of the watchlist gives it: without the tick
  const symbol = es.symbol
  await page.evaluate(({ symbol, instrumentType, streamerSymbol }) => window.tasty.setLink('red', { symbol, instrumentType, streamerSymbol }), es)
  const chart = panel(page, 'chart')
  await expect(chart.locator('.symbol-input input')).toHaveValue(symbol)
  await expect(chart.locator('.overlay-note')).toHaveCount(0)
  const host = chart.locator('.chart-canvas')
  const engine = <T,>(fn: (e: any, x: any) => T, x?: unknown) => host.evaluate((el: any, [fn, x]) => (0, eval)(`(${fn})`)(el.__engine, x), [String(fn), x] as const) as Promise<T>
  await expect.poll(() => engine((e, symbol) => (e.hitTest(0, 0), e.symbol === symbol && e.series.length > 50 && e.mainPane.height > 50), symbol)).toBe(true)
  await host.locator('.tdc-chart').focus()
  const box = (await host.boundingBox())!
  const plot = await engine((e) => ({ w: e.plotWidth, top: e.mainPane.top, h: e.mainPane.height }))
  const x = box.x + plot.w / 3
  const prices = async () => (await alerts(page)).map((x) => x.price)
  // until then no price can be picked here: Alt+A opens the list, and a line cannot be dragged
  await page.evaluate(({ symbol, instrumentType, streamerSymbol }) => window.tasty.addAlert({ symbol, instrumentType, streamerSymbol, price: 5000 }), es)
  await expect.poll(() => engine((e) => e.alerts.map((l: any) => l.draggable))).toEqual([false])
  await page.evaluate(async () => window.tasty.removeAlerts((await (window as any).tasty.init()).boot.alerts.alerts.map((x: any) => x.id)))
  await page.mouse.move(x, box.y + plot.top + plot.h * 0.13, { steps: 3 })
  await page.keyboard.press('Alt+KeyA')
  await expect(page.getByRole('dialog', { name: 'Price alerts' })).toBeVisible()
  await expect(chart.locator('.alert-at')).toHaveCount(0)
  expect(await prices()).toEqual([])
  await page.keyboard.press('Escape')
  // a menu opened before the answer keeps the price it was opened at, so it sets none after it either
  await page.mouse.click(x, box.y + plot.top + plot.h * 0.13, { button: 'right' })
  const item = page.getByRole('menu').locator('.ctx-item').filter({ hasText: /^Alert at/ })
  await expect(item).toHaveAttribute('title', /Looking up the prices/)
  await a.app.evaluate(() => (globalThis as any).__answers.forEach((f: () => void) => f()))
  await expect(chart.locator('.alert-at')).toHaveCount(1)
  await expect(item).toHaveAttribute('title', /Open this menu again/)
  await item.click({ force: true })
  expect(await prices()).toEqual([])
  await page.keyboard.press('Escape')
  await host.locator('.tdc-chart').focus()

  const seen: number[] = []
  // one place alone could be on the tick by chance
  for (const part of [0.13, 0.17, 0.22]) {
    await page.mouse.move(x, box.y + plot.top + plot.h * part, { steps: 3 })
    await expect(chart.locator('.alert-at')).toBeVisible() // the chart knows where the pointer is
    await page.keyboard.press('Alt+KeyA')
    await expect.poll(async () => (await prices()).length).toBe(seen.length + 1)
    seen.push((await prices()).find((p) => !seen.includes(p))!)
  }
  const y = box.y + (await engine((e, p) => e.mainScale.toY(p), seen[2]))
  await page.mouse.move(x, y)
  await page.mouse.down()
  await page.mouse.move(x, y + plot.h * 0.071, { steps: 5 })
  await page.mouse.up()
  await expect.poll(prices).not.toContain(seen[2])
  expect([...seen, ...(await prices())].filter((p) => p % 0.25 !== 0)).toEqual([])
})

test('a letter typed with the list open stays there', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  const chart = panel(page, 'chart')
  await pickSymbol(chart, 'MSFT')
  await bell().click()
  // on the list itself, as after a click on a reached one or a removal
  await list().evaluate((el) => el.focus())
  await page.keyboard.type('nv/')
  await expect(list()).toBeFocused()
  await expect(chart.locator('.symbol-input input')).toHaveValue('MSFT')
})

test('Cut, Copy and Paste work in the fields of the list, and in those of the indicators', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  const menu = page.getByRole('menu')
  const filter = panel(page, 'chart').locator('.ind-filter')
  await panel(page, 'chart').locator('.ind-btn').click()
  await filter.fill('SMA')
  await filter.selectText()
  await filter.click({ button: 'right' })
  await menu.locator('.ctx-item', { hasText: 'Cut' }).click()
  await expect.soft(filter).toHaveValue('', { timeout: 3000 })
  await page.keyboard.press('Escape')
  await expect(filter).toHaveCount(0)
  await page.waitForTimeout(400)

  await bell().click()
  const price = list().getByLabel('Alert price', { exact: true })
  const pick = async (name: string) => {
    await price.click({ button: 'right' })
    await menu.locator('.ctx-item', { hasText: name }).click()
    await expect(menu).toHaveCount(0)
    await expect(price).toBeFocused()
    await page.waitForTimeout(400) // presses are held back until then
  }
  await price.fill('480')
  await price.selectText()
  await pick('Cut')
  await expect(price).toHaveValue('')
  await pick('Paste')
  await expect(price).toHaveValue('480')
  await price.fill('490')
  await price.selectText()
  await pick('Copy')
  await price.fill('')
  await pick('Paste')
  await expect(price).toHaveValue('490')
  // a press beside the menu closes only the menu; the next one beside the list closes that
  await price.click({ button: 'right' })
  await page.mouse.click(5, 300)
  await expect(menu).toHaveCount(0)
  await expect(list()).toBeVisible()
  await page.waitForTimeout(400)
  await page.locator('.statusbar').click({ position: { x: 2, y: 2 } })
  await expect(list()).toHaveCount(0)
})

test('the list is whole in the window where the chart fills it, also in one of its own', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  await pickSymbol(panel(page, 'chart'), 'MSFT')
  const opensWhole = async (page: Page) => {
    const chart = panel(page, 'chart')
    await expect(chart.locator('.overlay-note')).toHaveCount(0)
    await expect.poll(() => chart.locator('.chart-canvas').evaluate((el: any) => (el.__engine.hitTest(0, 0), el.__engine.series.length))).toBeGreaterThan(50)
    await chart.locator('.tdc-chart').focus()
    await page.locator('.statusbar').hover({ position: { x: 2, y: 2 } })
    await page.keyboard.press('Shift+F10')
    await page.getByRole('menu').getByText('Price alert…').click()
    const list = page.getByRole('dialog', { name: 'Price alerts' })
    await expect(list.getByLabel('Alert price', { exact: true })).toBeFocused()
    for (const el of [list, list.getByLabel('Alert price', { exact: true }), list.locator('.alert-words'), list.locator('.alert-note')]) await expect(el).toBeInViewport({ ratio: 1 })
    const whole = await list.evaluate((el) => el.scrollHeight <= el.clientHeight)
    expect(whole).toBe(true)
    await page.keyboard.press('Escape')
    await expect(list).toHaveCount(0)
  }
  await panel(page, 'chart').locator('.tdc-chart').focus()
  await page.keyboard.press('Alt+Enter')
  await expect(panel(page, 'watchlist')).toBeHidden()
  await opensWhole(page)
  await page.keyboard.press('Alt+Enter')

  const group = page.locator('.dv-groupview').filter({ has: panel(page, 'chart') })
  const [pop] = await Promise.all([a.app.waitForEvent('window'), group.getByRole('button', { name: 'Move to a new window' }).click()])
  await opensWhole(pop)
  // at the least size such a window has
  const height = await pop.evaluate(() => innerHeight)
  await a.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().forEach((w) => w.getMinimumSize()[0]! < 720 && w.setSize(480, 380)))
  await expect.poll(() => pop.evaluate(() => innerHeight)).toBeLessThan(height)
  await opensWhole(pop)
})

// "Price alert…" in the menu of a row: for the contract of the row it was opened on, whatever the list does meanwhile.
const rowItem = (page: Page) => page.getByRole('menu').locator('.ctx-item', { hasText: 'Price alert…' })
/** Sets one with the list the menu opened, and says what the server took. */
async function setAt(page: Page, price: number) {
  await expect(list().getByLabel('Alert price', { exact: true })).toBeFocused()
  await expect(list()).toBeInViewport({ ratio: 1 })
  await page.keyboard.type(String(price))
  await page.keyboard.press('Enter')
  await expect.poll(() => alerts(page)).toHaveLength(1)
  return (await alerts(page))[0]!
}

test('from the menu of a watchlist row: on that row, not on the picked one, also by keyboard', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  const wl = panel(page, 'watchlist')
  const rows = wl.locator('canvas.grid-canvas')
  const symbol = (r: number) => rows.evaluate((el: any, r) => el.__grid?.getRow(r)?.symbol as string, r)
  const at = (r: number) => ({ x: 20, y: 24 + (r + 0.5) * 22 })
  await expect.poll(() => symbol(4)).toBe('MSFT')
  const other = await symbol(2)
  await rows.click({ position: at(4) })
  await rows.click({ position: at(2), button: 'right' })
  await page.getByRole('menu').getByText('Price alert…').click()
  await expect(list().getByLabel('Alert price', { exact: true })).toBeFocused()
  await expect(list()).toContainText(`${other} last traded at`)
  await page.keyboard.type('4000')
  await page.keyboard.press('Enter')
  await expect.poll(() => alerts(page)).toMatchObject([{ symbol: other, price: 4000, side: 'above' }])
  await page.keyboard.press('Escape')
  await expect(list()).toHaveCount(0)

  await wl.locator('.grid-scroll').focus()
  await page.keyboard.press('Shift+F10')
  await expect(page.getByRole('menu').locator('.ctx-title')).toContainText('MSFT')
  await page.getByRole('menu').getByText('Price alert…').click()
  await expect(list().getByLabel('Alert price', { exact: true })).toBeFocused()
  await expect(list()).toContainText('MSFT last traded at')
})

test('from the menu of a watchlist row: on its symbol, also when the rows moved; off without the server', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  const rows = panel(page, 'watchlist').locator('canvas.grid-canvas')
  const symbolAt = (r: number) => rows.evaluate((el: any, r) => el.__grid?.getRow(r)?.symbol as string, r)
  const at = { x: 60, y: 24 + 4.5 * 22 }
  await expect.poll(() => symbolAt(4)).toBe('MSFT')
  await rows.click({ button: 'right', position: at })
  await page.evaluate((symbol) => (window as any).tasty.editWatchlists({ op: 'remove', list: 'Main', symbol }), await symbolAt(0))
  await expect.poll(() => symbolAt(3)).toBe('MSFT')
  await rowItem(page).click()
  await expect(list()).toContainText(/MSFT last traded at \d/)
  // where the menu was
  const [box, grid] = [(await list().boundingBox())!, (await rows.boundingBox())!]
  expect(Math.abs(box.x - (grid.x + at.x))).toBeLessThan(2)
  expect(box.y).toBeGreaterThan(grid.y + at.y)
  expect(await setAt(page, 5000)).toMatchObject({ symbol: 'MSFT', streamerSymbol: 'MSFT', price: 5000 })
  await page.keyboard.press('Escape')
  await expect(list()).toHaveCount(0)

  await a.server.stop()
  await rows.click({ button: 'right', position: at })
  await expect(rowItem(page)).toHaveAttribute('aria-disabled', 'true')
})

test('from the menu of a position: on the option held, whose row stays where it is, not on its underlying', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  const put = (await page.evaluate(() => window.tasty.accountSnapshot())).positions.find((p) => p.instrumentType === 'Equity Option')!
  const held = panel(page, 'positions').locator('tbody tr', { has: page.locator(`td.sym[title="${put.symbol}"]`) })
  await held.click({ button: 'right', position: { x: 30, y: 8 } })
  const top = (await held.boundingBox())!.y
  // a new one of the same underlying comes in, and nothing moves under the open menu
  await placeOrder(page, { orderType: 'Limit', timeInForce: 'Day', price: 900, priceEffect: 'Debit', legs: [{ instrumentType: 'Equity', symbol: 'NVDA', quantity: 1, action: 'Buy to Open' }] })
  await expect(panel(page, 'positions').locator('tbody tr', { has: page.locator('td.sym[title="NVDA"]') })).toBeVisible()
  expect((await held.boundingBox())!.y).toBe(top)
  await rowItem(page).click()
  await expect(list()).toContainText(/NVDA \S+ \d+P last traded at/)
  expect(await setAt(page, 900)).toMatchObject({ symbol: put.symbol, instrumentType: 'Equity Option', streamerSymbol: put.streamerSymbol, price: 900 })
})

test('from the menu of an order: on its contract, also when others came in; not for a spread', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  await showTab(page, 'Orders')
  const put = (await page.evaluate(() => window.tasty.accountSnapshot())).positions.find((p) => p.instrumentType === 'Equity Option')!.symbol
  const call = put.replace(/P(?=\d{8}$)/, 'C')
  const place = async (...legs: [string, string, string][]) =>
    (await placeOrder(page, { orderType: 'Limit', timeInForce: 'Day', price: 0.05, priceEffect: 'Debit', legs: legs.map(([instrumentType, symbol, action]) => ({ instrumentType, symbol, quantity: 1, action })) })).intent.broker.orderId as string
  const row = (id: string) => panel(page, 'orders').locator('tbody tr', { hasText: `#${id}` }).first()
  const one = await place(['Equity Option', call, 'Buy to Open'])
  await row(one).click({ button: 'right', position: { x: 200, y: 8 } })
  const spread = await place(['Equity Option', call, 'Buy to Open'], ['Equity Option', put, 'Buy to Close'])
  await rowItem(page).click()
  await expect(list()).toContainText(/NVDA \S+ \d+C last traded at/)
  expect(await setAt(page, 900)).toMatchObject({ symbol: call, instrumentType: 'Equity Option', price: 900 })
  await page.keyboard.press('Escape')

  await row(spread).click({ button: 'right', position: { x: 200, y: 8 } })
  await expect(page.getByRole('menu')).toContainText('Copy order number')
  await expect(rowItem(page)).toHaveCount(0)
})
