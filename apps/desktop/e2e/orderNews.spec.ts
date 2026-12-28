import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { expect, test } from '@playwright/test'
import { startSimServer, type SimServer } from '../scripts/sim-server.mjs'
import { confirmCancel, expectConnected, launch, pairPhone, panel, phoneCancels, placeOrder, showTab, tryPlaceOrder, type Launched } from './app'

// Fills, rejections and cancels are said once, whoever sent the order, until
// clicked. What is news and its words: tests/orderNews.test.ts.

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

/** The app on the server of lateFill.ts, where an order fills only when told to. */
async function open() {
  child = spawn('bun', ['../server/tests/lateFill.ts'], { stdio: ['pipe', 'pipe', 'inherit'] })
  const lines = createInterface({ input: child.stdout! })[Symbol.asyncIterator]()
  read = async () => JSON.parse(String((await lines.next()).value))
  const links = await read()
  a = await launch({ server: { pair: () => links } as any })
  await expectConnected(a.page)
  await say('plain')
}
const say = (command: string) => (child!.stdin!.write(`${command}\n`), read())
const quit = () => a.close({ keepHome: true, keepServer: true })
async function reopen() {
  a = await launch({ server: a.server, home: a.home })
  await expectConnected(a.page)
}

const line = (page = a.page) => page.locator('.order-news button')
const log = () => a.app.evaluate(() => (globalThis as any).__tastyTest.news.log as { sounds: number; notices: { title: string; body: string; subtitle?: string }[] })
const inFront = (front: boolean) => a.app.evaluate(({ BrowserWindow }, front) => void (BrowserWindow.getFocusedWindow = () => (front ? BrowserWindow.getAllWindows()[0]! : null)), front)
const order = (symbol: string, o: { sell?: boolean; quantity?: number; stop?: number } = {}) => ({
  timeInForce: 'Day',
  ...(o.stop ? { orderType: 'Stop', stopTrigger: o.stop } : { orderType: 'Limit', price: 1, priceEffect: o.sell ? 'Credit' : 'Debit' }),
  legs: [{ instrumentType: 'Equity', symbol, quantity: o.quantity ?? 10, action: o.sell ? 'Sell to Close' : 'Buy to Open' }]
})
const place = async (o: object) => (await placeOrder(a.page, o as any)).intent.broker.orderId as string

test('a stop that fills is said until clicked, in every window, and the click shows its order', async () => {
  await open()
  await inFront(true)
  const { page, app } = a
  await showTab(page, 'Positions')
  const id = await place(order('AAPL', { sell: true, stop: 1 }))
  await place(order('MSFT'))
  await expect(line()).toHaveCount(0)
  const [pop] = await Promise.all([app.waitForEvent('window'), page.locator('.dv-groupview', { has: page.locator('[data-panel="chart"]') }).getByRole('button', { name: 'Move to a new window' }).click()])
  await expectConnected(pop)
  expect(await say('fill Stop')).toBe('Filled')
  for (const p of [page, pop]) await expect(line(p)).toHaveText(/^Sold 10 AAPL at \d+\.\d\d · stop/)
  expect(await log()).toEqual({ sounds: 1, notices: [] })
  // from the window without Orders to the one that has it
  await line(pop).click()
  const row = panel(page, 'orders').locator(`tr[data-key="5WT00001:${id}"]`)
  await expect(row).toHaveClass(/lit/)
  await expect(row).toBeInViewport()
  await expect(panel(page, 'orders').locator('.seg .on')).toHaveText('Filled')
  for (const p of [page, pop]) await expect(line(p)).toHaveCount(0)
  await expect(row).not.toHaveClass(/lit/)
})

test('fills at once are one line and one sound, and a partial fill is said once', async () => {
  await open()
  await inFront(true)
  await place(order('AAPL'))
  await say('part')
  await expect(line()).toHaveText(/^Bought 3 of 10 AAPL at /)
  await say('part')
  await expect(line()).toHaveText(/^Bought [5-9](\.\d+)? of 10 AAPL at /)
  expect((await log()).sounds).toBe(1)
  await place(order('MSFT'))
  await place(order('SPY'))
  await a.page.waitForTimeout(3100)
  await say('fillAll')
  await expect(line().locator('.news-more')).toHaveText('+2')
  expect((await log()).sounds).toBe(2)
  await line().click()
  await expect(line()).toHaveCount(0)
  await expect(panel(a.page, 'orders').locator('tr.lit')).toHaveCount(3)
})

test('what happened while the app was closed is said once, with its time, and never after a click', async () => {
  await open()
  await place(order('AAPL'))
  await place(order('MSFT'))
  await quit()
  await say('fillAll')
  await reopen()
  await expect(line().locator('.news-more')).toHaveText('+1')
  expect((await log()).sounds).toBe(1)
  // not clicked: it is still there, without another sound
  await quit()
  await reopen()
  await expect(line().locator('.news-more')).toHaveText('+1')
  expect(await log()).toEqual({ sounds: 0, notices: [] })
  await line().click()
  await expect(line()).toHaveCount(0)
  await quit()
  await reopen()
  await a.page.waitForTimeout(500)
  await expect(line()).toHaveCount(0)
})

test("the owner's own cancel is silent, here or on the phone; one on tastytrade's own site is said", async () => {
  sim = await startSimServer()
  a = await launch({ server: sim })
  const { page } = a
  await expectConnected(page)
  const phone = await pairPhone(sim, 'read,preview,trade,modify')
  await phoneCancels(phone, await place(order('AAPL')))
  await place(order('MSFT'))
  await showTab(page, 'Orders')
  await panel(page, 'orders').getByRole('button', { name: 'Cancel all' }).click()
  await (await confirmCancel(page)).click()
  await panel(page, 'orders').getByRole('button', { name: 'All', exact: true }).click()
  await expect(panel(page, 'orders').locator('td.status-cancelled', { hasText: 'Cancelled' })).toHaveCount(2)
  // longer than a cancel is held back for its reason
  await page.waitForTimeout(6000)
  await expect(line()).toHaveCount(0)
  expect((await log()).sounds).toBe(0)
  phone.close()
})

test('a cancel nobody here sent is said, but not at once', async () => {
  await open()
  await place(order('AAPL'))
  expect(await say('elsewhere')).toBe('Cancelled')
  await expect(line()).toHaveText('Cancelled: Buy 10 AAPL · limit 1.00', { useInnerText: true })
  await line().click()
  await expect(panel(a.page, 'orders').locator('tr.lit')).toContainText('Cancelled')
})

test('with nobody in front of the app a notification says it, without an account, and its click goes there', async () => {
  await open()
  const { page } = a
  await inFront(false)
  await place(order('AAPL'))
  await place(order('MSFT', { quantity: 5 }))
  await say('fillAll')
  await expect.poll(async () => (await log()).notices.length).toBe(1)
  const [notice] = (await log()).notices
  expect(notice).toEqual({ title: expect.stringMatching(/^Bought (10 AAPL|5 MSFT) at [\d.]+$/), body: expect.stringMatching(/^Bought (10 AAPL|5 MSFT) at [\d.]+$/), subtitle: 'Simulator' })
  expect(JSON.stringify(notice)).not.toContain('5WT')

  // behind the lock: Touch ID first
  await a.app.evaluate(() => ((globalThis as any).__tastyTest.auth = 'wait', (globalThis as any).__tastyTest.lockNow()))
  await expect(page.locator('.lock-screen')).toBeVisible()
  await a.app.evaluate(() => (globalThis as any).__tastyTest.news.click())
  await expect.poll(() => a.app.evaluate(() => !!(globalThis as any).__tastyTest.settle)).toBe(true)
  await expect(panel(page, 'orders').locator('tr.lit')).toHaveCount(0)
  await a.app.evaluate(() => (globalThis as any).__tastyTest.settle(true))
  await expect(panel(page, 'orders').locator('tr.lit')).toHaveCount(2)
  await expect(line()).toHaveCount(0)
})

test('the sound stays off once turned off, by keyboard too', async () => {
  await open()
  const sound = () => a.page.getByRole('button', { name: 'Order and alert sound' })
  await expect(sound()).toHaveAttribute('aria-pressed', 'true')
  await sound().focus()
  await a.page.keyboard.press('Enter')
  await expect(sound()).toHaveAttribute('aria-pressed', 'false')
  await place(order('AAPL'))
  await say('fill')
  await expect(line()).toContainText('Bought 10 AAPL')
  expect((await log()).sounds).toBe(0)
  await quit()
  await reopen()
  await expect(sound()).toHaveAttribute('aria-pressed', 'false')
})

/** What is wrong with a status bar that has order news in it. Runs in the page. */
const faultsAt = (width: number) => {
  const bar = document.querySelector('.statusbar')!
  const all = [...bar.children].filter((c) => c.getBoundingClientRect().width > 0)
  const cut = (el: Element | null) => !!el && el.scrollWidth > el.clientWidth
  const faults: string[] = []
  all.forEach((c, n) => {
    const r = c.getBoundingClientRect()
    if (r.right > innerWidth || (n && r.left < all[n - 1]!.getBoundingClientRect().right)) faults.push(`${c.className} at ${r.left}-${r.right}`)
  })
  const firm = [...bar.querySelectorAll('.env, .agents-btn, .badge.warn, .settings-btn, .lock-btn, .results-bar :is(.outcome, .ghost)')]
  for (const el of firm) if (cut(el) || !el.checkVisibility()) faults.push(`${el.className} is cut`)
  // beside a result a light that is fine may go (styles.css); beside news alone it may not
  if (!bar.querySelector('.order-results.some')) for (const el of bar.querySelectorAll('.conn')) if (cut(el) || !el.checkVisibility()) faults.push(`the light "${el.textContent}" is cut`)
  if (bar.querySelector('.acct-select')!.getBoundingClientRect().width < 24) faults.push('no account')
  // a part is whole or out of sight; the words may end in "…"
  const parts = bar.querySelector('.news-parts')!
  for (const el of [...parts.children].slice(1)) if (el.getBoundingClientRect().top < parts.getBoundingClientRect().bottom && cut(el)) faults.push(`half of "${el.textContent}"`)
  if (!bar.querySelector('.order-news button')!.checkVisibility()) faults.push('no news')
  return faults.map((f) => `${width}: ${f}`)
}

test('at any width, in every look, order news pushes neither LIVE, READ-ONLY, the account nor the gear out of the status bar', async () => {
  test.setTimeout(240_000)
  sim = await startSimServer({ env: { TDSRV_SIM_FAULTS: JSON.stringify([{ on: 'submit', kind: 'fail-before' }]), TDSRV_SIM_RECONCILE: '600000,600000' } })
  a = await launch({ server: sim })
  const { page, app } = a
  await expectConnected(page)
  const win = await app.browserWindow(page)
  const news = (told: number, n: number) => ({ id: `5WT00002:${n}`, accountNumber: '5WT00002', orderId: `${n}`, kind: 'fill', words: 'Sold 6 of 10 SPY 12/19/26 590/600P vertical', price: ' at 12.4567cr avg', rest: ' · take profit · rest cancelled', at: told - 7_200_000, told })
  const sweep = async (state: string, widths: number[]) => {
    for (const look of ['graphite', 'workstation', 'terminal', 'daylight']) {
      await page.evaluate((l) => (window as any).tasty.setLook(l), look)
      await expect(page.locator('html')).toHaveAttribute('data-look', look)
      const faults: string[] = []
      for (const width of widths) {
        await win.evaluate((w, width) => w.setBounds({ x: 0, y: 0, width, height: 480 }), width)
        await page.waitForFunction((w) => innerWidth === w, width)
        await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))
        faults.push(...(await page.evaluate(faultsAt, width)))
      }
      expect.soft(faults, `${state}, ${look}`).toEqual([])
    }
  }
  await page.evaluate(() => Promise.all([(window as any).tasty.updateAgent({ enabled: true }), (window as any).tasty.updateSettings({ readOnly: true })]))
  await expect(page.locator('.statusbar').getByText('READ-ONLY')).toBeAttached()
  await expect(page.locator('.agents-btn .badge.on')).toBeAttached()
  await win.evaluate((w, items) => w.webContents.send('news:update', { items, muted: false }), [news(Date.now(), 1), news(Date.now() - 1, 2), news(Date.now() - 2, 3)])
  await expect(line()).toBeAttached()
  // LIVE is shorter than SIMULATOR
  const widths = [720, 760, 800, 820, 900, 1000, 1024, 1100, 1101, 1280, 1400, 1401, 1512, 1920]
  await sweep('a full bar', widths)
  await page.evaluate(() => (window as any).tasty.updateSettings({ readOnly: false }))
  await tryPlaceOrder(page, order('MSFT'))
  await page.evaluate(() => (window as any).tasty.updateSettings({ readOnly: true }))
  await expect(page.locator('.results-bar .outcome')).toHaveText('Outcome unknown')
  await sweep('and an unknown order', widths.filter((w) => w > 800))
})

test('in the smallest window order news keeps the side, the quantity and the symbol, in every look', async () => {
  a = await launch()
  const { page, app } = a
  await expectConnected(page)
  const [pop] = await Promise.all([app.waitForEvent('window'), page.evaluate(() => window.tasty.popout({ component: 'positions', params: { link: 'none' } }, 200, 200))])
  await expectConnected(pop)
  const win = await app.browserWindow(pop)
  await win.evaluate((w) => w.setSize(480, 380))
  await pop.waitForFunction(() => innerWidth === 480)
  const items = ['Bought 10 AAPL', 'Sold 4 MSFT'].map((words, n) => ({ id: `5WT00001:${n}`, accountNumber: '5WT00001', orderId: `${n}`, kind: 'fill', words, price: ' at 182.41', at: Date.now(), told: Date.now() - n }))
  await win.evaluate((w, items) => w.webContents.send('news:update', { items, muted: false }), items)
  const words = pop.locator('.news-words')
  await expect(words).toHaveText('Bought 10 AAPL')
  for (const look of ['graphite', 'workstation', 'terminal', 'daylight']) {
    await page.evaluate((l) => window.tasty.setLook(l as any), look)
    await expect(pop.locator('html')).toHaveAttribute('data-look', look)
    await expect.poll(() => words.evaluate((el) => el.clientWidth > 0 && el.scrollWidth <= el.clientWidth), look).toBe(true)
    for (const name of ['.news-more', '.env', '.acct-select', '.agents-btn', '.settings-btn', '.lock-btn']) await expect(pop.locator(`.statusbar ${name}`), `${name}, ${look}`).toBeInViewport({ ratio: 1 })
  }
  // the warning stays too, with agents on, and then which server it is stands in the title bar alone
  await page.evaluate(async () => {
    await window.tasty.updateAgent({ enabled: true })
    await window.tasty.updateSettings({ readOnly: true })
  })
  await expect(pop.locator('.statusbar .badge.warn')).toBeVisible()
  for (const look of ['graphite', 'workstation', 'terminal', 'daylight']) {
    await page.evaluate((l) => window.tasty.setLook(l as any), look)
    await expect(pop.locator('html')).toHaveAttribute('data-look', look)
    await expect.poll(() => words.evaluate((el) => el.clientWidth > 0 && el.scrollWidth <= el.clientWidth), `READ-ONLY, ${look}`).toBe(true)
    for (const name of ['.titlebar .env-tag', '.statusbar .badge.warn', '.statusbar .acct-select', '.statusbar .agents-btn', '.statusbar .settings-btn', '.statusbar .lock-btn']) await expect(pop.locator(name), `${name}, ${look}`).toBeInViewport({ ratio: 1 })
  }
  // a light that is not fine stays
  const light = pop.locator('.statusbar .conn').first()
  await expect(light).toBeHidden()
  await light.evaluate((el) => el.setAttribute('class', 'conn conn-reconnecting'))
  await expect(light).toBeVisible()
})
