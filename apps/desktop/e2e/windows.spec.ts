import { expect, test, type Page } from '@playwright/test'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { EVT } from '../src/shared/ipc'
import { expectConnected, launch, panel, pickSymbol, type Launched, type TestHooks } from './app'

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

test('panels moved to new windows from the same place open a step beside each other, whole on the screen', async () => {
  a = await launch()
  await expectConnected(a.page)
  const s = await area()
  const all: { x: number; y: number; width: number; height: number }[] = []
  // also at the screen's far corner, where there is no room for a window
  for (const [x, y] of [[s.x + 200, s.y + 60], [s.x + s.width - 10, s.y + s.height - 10]] as const)
    for (const component of ['positions', 'orders', 'account']) {
      const [page] = await Promise.all([a.app.waitForEvent('window'), a.page.evaluate(([c, x, y]) => window.tasty.popout({ component: c as any, params: { link: 'none' } }, x, y), [component, x, y] as const)])
      const b = await bounds(page)
      for (const o of all) expect([Math.abs(b.x - o.x) >= 32 || Math.abs(b.y - o.y) >= 32, b, o]).toEqual([true, b, o])
      expect(b.x >= s.x && b.y >= s.y && b.x + b.width <= s.x + s.width && b.y + b.height <= s.y + s.height, JSON.stringify({ b, s })).toBe(true)
      all.push(b)
    }
  // the first one is under the pointer
  expect(all[0]).toMatchObject({ x: s.x + 160, y: s.y + 40 })
})

test('a panel moved to a new window at a full corner leaves the title bars of the others in sight', async () => {
  a = await launch()
  await expectConnected(a.page)
  const s = await area()
  await (await a.app.browserWindow(a.page)).evaluate((w, b) => (w.setMinimumSize(480, 380), w.setBounds(b)), { x: s.x, y: s.y, width: 730, height: 530 })
  await (await a.app.browserWindow(await popout('positions'))).evaluate((w, b) => w.setBounds(b), { x: s.x + s.width - 480, y: s.y + s.height - 380, width: 480, height: 380 })
  await expect.poll(async () => (await bounds(a.page)).width).toBe(730)
  const [page] = await Promise.all([a.app.waitForEvent('window'), a.page.evaluate(([x, y]) => window.tasty.popout({ component: 'orders', params: { link: 'none' } }, x, y), [s.x + s.width - 40, s.y + s.height - 34] as const)])
  expect((await bounds(page)).y).toBeGreaterThanOrEqual(s.y + 32)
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
    const item = Menu.getApplicationMenu()!.items.flatMap((m) => m.submenu?.items ?? []).find((i) => i.accelerator === ('CmdOrCtrl+' + key).replace('CmdOrCtrl+Shift+', 'Shift+CmdOrCtrl+'))!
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
    await (await a.app.browserWindow(page)).evaluate((w, channel) => w.webContents.send(channel, { do: 'put', panel: { seed: { component: 'chart' } } }), EVT.desk)
  }
  for (const key of ['5', 'N', 'W', 'J', '/', 'Shift+T']) await shortcut(key)
  for (const page of pages) await expect(page.locator('.lock-screen')).toBeVisible()
  await other.keyboard.press('Space')
  for (const page of pages) await expect(page.locator('.lock-screen')).toHaveCount(0)
  expect(await tabs()).toEqual(before)
  expect(a.app.windows()).toHaveLength(2)
  // the window in front has no such panel, but another has: that one is shown, and nothing is added
  await shortcut('5')
  await expect(a.page.locator('.dv-active-group .dv-active-tab')).toHaveText('Positions')
  expect(await tabs()).toEqual(before)
})

/**
 * Two 600px screens side by side, starting at the real one's origin. Every change comes as
 * several events, as it does when a laptop is docked.
 */
async function plugIn(...steps: (1 | 2)[]) {
  await a.app.evaluate(async ({ screen }, steps) => {
    const real = screen.getPrimaryDisplay()
    const part = (id: number, from: number, to: number) => {
      const at = (r: Electron.Rectangle) => ({ ...r, x: real.workArea.x + from, width: to - from })
      return { ...real, id, bounds: at(real.bounds), workArea: at(real.workArea) }
    }
    const both = [part(1, 0, 600), part(2, 600, 1200)] as const
    for (const n of steps) {
      screen.getAllDisplays = () => both.slice(0, n)
      // A displaced window is centred on the primary display, which must be the simulated laptop too.
      screen.getPrimaryDisplay = () => both[0]
      screen.getDisplayMatching = (b) => both[n === 2 && b.x + b.width / 2 >= both[1].workArea.x ? 1 : 0]
      for (const e of ['display-metrics-changed', n === 2 ? 'display-added' : 'display-removed']) (screen as any).emit(e, {}, both[1], [])
      await new Promise((r) => setTimeout(r, 50))
    }
  }, steps)
}

const layouts = (): { windows: { bounds: Electron.Rectangle; layout?: { panels: object } }[] }[] => {
  const file = join(a.home, 'state.json')
  return existsSync(file) ? Object.values(JSON.parse(readFileSync(file, 'utf8')).layouts) : []
}
/** What is saved for two screens: the only arrangement with the chain where only the second one shows it. */
const savedDocked = (chainAt: Electron.Rectangle) => layouts().find((l) => l.windows.some((w) => w.bounds.x === chainAt.x))?.windows.map((w) => Object.keys(w.layout?.panels ?? {}).length)
const tabs = (page: Page) => page.locator('.dv-tab').allTextContents()
const place = async (page: Page, b: Electron.Rectangle) => {
  await (await a.app.browserWindow(page)).evaluate((w, b) => w.setBounds(b), b)
  await expect.poll(() => bounds(page)).toEqual(b)
}

/** The desk on the first screen, the chain in a window on the second, saved like that; then the second is unplugged. */
async function undocked(auth?: 'wait') {
  a = await launch({ auth })
  if (auth) {
    await expect.poll(() => hooks((t) => !!t.settle)).toBe(true)
    await hooks((t) => t.settle!(true))
  }
  await expectConnected(a.page)
  await plugIn(2)
  const chain = await popout('chain')
  const { x, y } = await area()
  const at = { desk: { x, y, width: 720, height: 500 }, chain: { x: x + 540, y: y + 60, width: 480, height: 400 } }
  await place(a.page, at.desk)
  await place(chain, at.chain)
  const docked = await tabs(a.page)
  await expect.poll(() => savedDocked(at.chain), { message: 'saved for two screens' }).toEqual([6, 1])
  await plugIn(1)
  // the system has no such screen any more: the chain comes to the one left
  await expect.poll(async () => (await bounds(chain)).x).toBe(x + (600 - at.chain.width) / 2)
  await expect.poll(() => layouts().length, { message: 'saved for the laptop alone' }).toBe(3)
  return { chain, at, docked }
}
const hooks = <T>(fn: (t: TestHooks) => T) => a.app.evaluate((_e, src) => new Function('t', `return (${src})(t)`)((globalThis as any).__tastyTest), fn.toString()) as Promise<T>
const closeTab = (title: string) => a.page.locator('.dv-tab', { hasText: title }).locator('.dv-default-tab-action').click()
/** The app decides once the screens settled (1 s) and saves after that: long enough to see that it did nothing more. */
const settled = () => a.page.waitForTimeout(2500)

test('docking again puts every window back, and keeps what is saved for the two screens', async () => {
  const { chain, at, docked } = await undocked()
  await plugIn(2)
  await expect.poll(() => bounds(chain)).toEqual(at.chain)
  expect(await bounds(a.page)).toEqual(at.desk)
  await settled()
  expect(await tabs(a.page)).toEqual(docked)
  expect(savedDocked(at.chain)).toEqual([6, 1])
  expect(a.app.windows()).toHaveLength(2)
})

test('docking again brings back a tab closed on the laptop, and an order in the ticket stays as it was', async () => {
  const { at, docked } = await undocked()
  const ticket = panel(a.page, 'ticket')
  await pickSymbol(ticket, 'AAPL')
  const qty = ticket.locator('label', { hasText: 'Quantity' }).locator('input')
  await qty.fill('7')
  await ticket.locator('.price-row input').fill('123.45')
  // unlinked here, linked in the saved layout: linked again it would follow another symbol
  await ticket.locator('.link-picker > button').click()
  await ticket.locator('.link-menu .link-none').click()
  await a.page.evaluate(async () => window.tasty.setLink('red', await window.tasty.resolve('MSFT')))
  await ticket.getByRole('button', { name: /^Review/ }).click()
  const send = ticket.getByRole('button', { name: /^Send/ })
  await expect(send).toBeEnabled()
  const said = await send.textContent()
  await closeTab('Watchlist')
  await expect(panel(a.page, 'watchlist')).toHaveCount(0)
  await qty.focus()
  await plugIn(2)
  await expect(panel(a.page, 'watchlist')).toBeVisible()
  await settled()
  // the chart names its symbol, which is another one by now
  expect((await tabs(a.page)).map((t) => t.replace('MSFT', 'SPY').replace('AAPL', 'SPY'))).toEqual(docked)
  expect(savedDocked(at.chain)).toEqual([6, 1])
  await expect(send).toBeEnabled()
  expect(await send.textContent()).toBe(said)
  expect(said).toContain('AAPL')
  await expect(qty).toHaveValue('7')
  await expect(ticket.locator('.price-row input')).toHaveValue('123.45')
  await expect(qty).toBeFocused()
  expect((await a.page.evaluate(() => window.tasty.intents())).map((i) => i.outcome)).toEqual(['reviewed'])
})

test('docking again reopens a window closed on the laptop, once, also when the screens flicker', async () => {
  const { chain, at } = await undocked()
  await chain.close()
  await settled()
  await plugIn(2, 1, 2, 1, 2)
  await expect.poll(() => a.app.windows().length).toBe(2)
  const again = a.app.windows().find((w) => w !== a.page)!
  await expect(panel(again, 'chain')).toBeVisible()
  expect(await bounds(again)).toEqual(at.chain)
  // gone and back at once, as in sleep: nothing opens, closes or moves
  await plugIn(1, 2, 1, 2)
  await settled()
  expect(a.app.windows()).toHaveLength(2)
  expect(await bounds(again)).toEqual(at.chain)
  expect(await bounds(a.page)).toEqual(at.desk)
  expect(savedDocked(at.chain)).toEqual([6, 1])
})

test('a ticket opened on the laptop takes the place of the one closed there, with its order still on its way', async () => {
  const { docked } = await undocked('wait')
  await closeTab('Ticket')
  await (await a.app.browserWindow(a.page)).evaluate((w, channel) => w.webContents.send(channel, { do: 'put', panel: { seed: { component: 'ticket' } } }), EVT.desk)
  const ticket = panel(a.page, 'ticket')
  await pickSymbol(ticket, 'AAPL')
  await ticket.locator('label', { hasText: 'Quantity' }).locator('input').fill('3')
  await ticket.getByRole('button', { name: /^Review/ }).click()
  await ticket.getByRole('button', { name: /^Send/ }).click()
  await expect.poll(() => hooks((t) => !!t.settle)).toBe(true)
  await expect(ticket.getByRole('button', { name: 'Sending…' })).toBeVisible()
  await closeTab('Watchlist')
  await plugIn(2)
  await expect(panel(a.page, 'watchlist')).toBeVisible()
  await expect(ticket.getByRole('button', { name: 'Sending…' })).toBeVisible()
  expect(await tabs(a.page)).toHaveLength(docked.length)
  await hooks((t) => t.settle!(true))
  await expect(ticket.locator('.ok-box')).toContainText('Sent')
  expect((await a.page.evaluate(() => window.tasty.intents())).map((i) => i.outcome)).toEqual(['accepted'])
})

test('a window that docking reopens is locked while the app is, and asks for no unlock', async () => {
  const { chain, at } = await undocked()
  await chain.close()
  await settled()
  await hooks((t) => ((t.auth = 'wait'), t.lockNow()))
  await expect(a.page.locator('.lock-screen')).toBeVisible()
  const prompts = await hooks((t) => t.prompts.length)
  const [again] = await Promise.all([a.app.waitForEvent('window'), plugIn(2)])
  await expect(again.locator('.lock-screen')).toBeVisible()
  await settled()
  for (const page of [a.page, again]) await expect(page.locator('.lock-screen')).toBeVisible()
  expect(await hooks((t) => t.prompts.length)).toBe(prompts)
  expect(await bounds(again)).toEqual(at.chain)
})
