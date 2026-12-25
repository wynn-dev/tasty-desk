import { expect, test, type Page } from '@playwright/test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { EVT } from '../src/shared/ipc'
import { expectConnected, launch, panel, type Launched } from './app'

// More than one window: each shows true sums by itself, opens where it can be seen, and comes back as it was left.
let a: Launched
test.afterEach(async () => a?.close())

const bounds = async (page: Page) => (await a.app.browserWindow(page)).evaluate((w) => w.getBounds())
const area = () => a.app.evaluate(({ screen }) => screen.getPrimaryDisplay().workArea)
const newWindow = async () => (await Promise.all([a.app.waitForEvent('window'), a.page.evaluate(() => window.tasty.newWindow())]))[0]
/** Move one panel's kind into a window of its own. */
const popout = async (component: string) =>
  (await Promise.all([a.app.waitForEvent('window'), a.page.evaluate((c) => window.tasty.popout({ component: c as any, params: { link: 'none' } }, 200, 200), component)]))[0]

test('the day and open P&L are live in a window without Positions, in its title bar and in Account', async () => {
  a = await launch()
  await expectConnected(a.page)
  for (const kind of ['ticket', 'account']) {
    const page = await popout(kind)
    const sums = [page.locator('.titlebar .kv', { hasText: 'Day P&L' }).locator('b'), page.locator('.titlebar .kv', { hasText: 'Unrealized' }).locator('b')]
    if (kind === 'account') for (const row of ['Day P/L', 'Open P/L']) sums.push(panel(page, 'account').locator('tr', { hasText: row }).locator('td.num'))
    for (const sum of sums) {
      const seen = new Set<string>()
      await expect.poll(async () => seen.add((await sum.textContent())!).size, { message: `${kind}: a moving sum`, timeout: 15_000 }).toBeGreaterThan(3)
      await expect(sum).not.toHaveClass(/not-current/)
    }
    await page.close()
  }
})

test('a new window opens beside the desk, whole on the screen, and never exactly over another', async () => {
  a = await launch()
  await expectConnected(a.page)
  const screen = await area()
  const all = [await bounds(a.page)]
  for (let i = 0; i < 4; i++) {
    const b = await bounds(await newWindow())
    for (const other of all) expect([Math.abs(b.x - other.x) >= 20 || Math.abs(b.y - other.y) >= 20, b, other]).toEqual([true, b, other])
    expect(b.x >= screen.x && b.y >= screen.y && b.x + b.width <= screen.x + screen.width && b.y + b.height <= screen.y + screen.height, JSON.stringify({ b, screen })).toBe(true)
    all.push(b)
  }
})

test('on a small screen a new window hides no other whole, also once the steps reach its edge', async () => {
  a = await launch()
  await expectConnected(a.page)
  // from where the real one starts: macOS moves a window out from under its menu bar
  const { x, y } = await area()
  const screen = { x, y, width: 800, height: 600 }
  await a.app.evaluate(({ screen: s }, workArea) => {
    const small = { ...s.getPrimaryDisplay(), workArea }
    s.getPrimaryDisplay = s.getDisplayMatching = () => small
  }, screen)
  await (await a.app.browserWindow(a.page)).evaluate((w, b) => w.setBounds(b), screen)
  await expect.poll(async () => (await bounds(a.page)).width).toBeLessThanOrEqual(800)
  const all = [await bounds(a.page)]
  for (let i = 0; i < 9; i++) {
    const b = await bounds(await newWindow())
    for (const o of all) expect([b.x > o.x || b.y > o.y || b.x + b.width < o.x + o.width || b.y + b.height < o.y + o.height, b, o]).toEqual([true, b, o])
    expect(b.x + b.width <= x + 800 && b.y + b.height <= y + 600, JSON.stringify(b)).toBe(true)
    all.push(b)
  }
})

test('a window moved and resized in one step, as window tools do, comes back there after a restart', async () => {
  a = await launch()
  await expectConnected(a.page)
  const { x, y } = await area()
  const set = { x: x + 24, y: y + 16, width: 860, height: 540 }
  await (await a.app.browserWindow(a.page)).evaluate((w, b) => w.setBounds(b), set)
  await expect.poll(() => bounds(a.page)).toEqual(set)
  const { home, server } = a
  // at once: the quit itself still reads it
  await a.close({ keepHome: true, keepServer: true })
  try {
    const saved: any = Object.values(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).layouts)[0]
    expect(saved.windows[0].bounds).toEqual(set)
    a = await launch({ home, server })
    expect(await bounds(a.page)).toEqual(set)
  } finally {
    await a.close()
    await server.stop()
  }
})

test('the Panels menu names Time & Sales with its &', async () => {
  a = await launch()
  const labels = await a.app.evaluate(({ Menu }) => Menu.getApplicationMenu()!.items.find((i) => i.submenu?.items.some((x) => x.label === 'Order Ticket'))!.submenu!.items.map((x) => x.label))
  // a single & in a menu marks the next letter as its key, and is not shown
  expect(labels).toContain('Time && Sales')
})

test('native window titles follow the active panel and leave out private tab text', async () => {
  a = await launch()
  await expectConnected(a.page)
  const title = async (page: Page) => (await a.app.browserWindow(page)).evaluate((w) => w.getTitle())
  const other = await newWindow()
  await expectConnected(other)
  await expect.poll(() => title(other)).toBe('Watchlist — Tasty Desk')
  await expect.poll(() => title(a.page)).toBe('Positions — Tasty Desk')
  await a.page.locator('.dv-tab', { hasText: 'Account' }).click()
  await expect.poll(() => title(a.page)).toBe('Account — Tasty Desk')
  expect(await title(other)).toBe('Watchlist — Tasty Desk')
  const ticket = await popout('ticket')
  await expect.poll(() => title(ticket)).toBe('Order Ticket — Tasty Desk')
})

test('View keeps zoom and full screen, with reload and developer tools only in development', async () => {
  const view = () => a.app.evaluate(({ Menu }) => {
    const menu = Menu.getApplicationMenu()!.items.find((i) => i.label === 'View')!
    return menu.submenu!.items.map((i) => i.role?.toLowerCase()).filter(Boolean)
  })
  const normal = ['resetzoom', 'zoomin', 'zoomout', 'togglefullscreen']
  a = await launch({ packagedMenu: true, permissions: false })
  await expect(a.page.locator('.desk')).toBeVisible()
  expect(await view()).toEqual(normal)
  await a.close()
  a = await launch()
  await expectConnected(a.page)
  expect(await view()).toEqual(['reload', 'forcereload', 'toggledevtools', ...normal])
})

test('a window stays on the app’s own page', async () => {
  a = await launch({ permissions: false })
  const { page } = a
  await expect(page.locator('.desk')).toBeVisible()
  const own = page.url()
  // What the main process answered to each move the page asked for.
  await a.app.evaluate(({ BrowserWindow }) => {
    const moves: [string, boolean][] = ((globalThis as any).__moves = [])
    BrowserWindow.getAllWindows()[0].webContents.on('will-navigate', (e, url) => moves.push([url, e.defaultPrevented]))
  })
  const lastMove = () => a.app.evaluate(() => ((globalThis as any).__moves as [string, boolean][]).at(-1))
  const other = join(a.home, 'other.html')
  writeFileSync(other, '<title>Elsewhere</title>')
  for (const to of [pathToFileURL(other).href, 'http://127.0.0.1:9/']) {
    await page.evaluate((to) => void (location.href = to), to)
    await expect.poll(lastMove).toEqual([to, true])
  }
  expect(page.url()).toBe(own)
  expect(await page.evaluate(() => [document.title, typeof window.tasty])).toEqual([expect.stringContaining('Tasty Desk'), 'object'])

  await page.evaluate(() => location.reload())
  await expect.poll(lastMove).toEqual([own, false])
  await expect(page.locator('.desk')).toBeVisible()
})

test('locked windows ignore menu shortcuts and incoming panel commands until Space unlocks', async () => {
  a = await launch()
  await expectConnected(a.page)
  const shortcut = (key: string) => a.app.evaluate(({ Menu }, key) => {
    const item = Menu.getApplicationMenu()!.items.flatMap((m) => m.submenu?.items ?? []).find((i) => i.accelerator === 'CmdOrCtrl+' + key)!
    if (item.enabled) item.click()
  }, key)
  const [other] = await Promise.all([a.app.waitForEvent('window'), shortcut('N')])
  await expectConnected(other)
  const pages = [a.page, other]
  const tabs = () => Promise.all(pages.map((page) => page.locator('.dv-tab').count()))
  const before = await tabs()
  await shortcut('Shift+L')
  for (const page of pages) {
    await expect(page.locator('.lock-screen')).toBeVisible()
    await page.keyboard.press('Escape')
    await page.keyboard.press('ControlOrMeta+Enter')
    await (await a.app.browserWindow(page)).evaluate((w, channel) => w.webContents.send(channel, { component: 'chart' }), EVT.addPanel)
  }
  await shortcut('5')
  await shortcut('N')
  for (const page of pages) await expect(page.locator('.lock-screen')).toBeVisible()
  await other.keyboard.press('Space')
  for (const page of pages) await expect(page.locator('.lock-screen')).toHaveCount(0)
  expect(await tabs()).toEqual(before)
  expect(a.app.windows()).toHaveLength(2)
  await shortcut('5')
  await expect.poll(async () => (await tabs()).reduce((sum, n) => sum + n)).toBe(before[0] + before[1] + 1)
})
