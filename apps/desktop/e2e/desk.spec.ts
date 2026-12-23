import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import { startSimServer, type SimServer } from '../scripts/sim-server.mjs'
import { doneResult, expectConnected, launch, openResults, panel, pickSymbol, placeOrder, results, showTab, tryPlaceOrder, type Launched, type TestHooks } from './app'

// The desk itself: how a new one opens, and that nothing which comes or goes moves it.

let a: Launched
let servers: SimServer[] = []
test.afterEach(async () => {
  await a?.close()
  for (const s of servers) await s.stop()
  servers = []
})
const simServer = async (...faults: object[]) => {
  const s = await startSimServer({ env: { TDSRV_SIM_FAULTS: JSON.stringify(faults), TDSRV_SIM_RECONCILE: '600000,600000' } })
  servers.push(s)
  return s
}

const limit = (symbol: string, price = 1) => ({ orderType: 'Limit', timeInForce: 'Day', price, priceEffect: 'Debit', legs: [{ instrumentType: 'Equity', symbol, quantity: 1, action: 'Buy to Open' }] })
const resize = async (width: number, height: number) => {
  await a.app.evaluate(({ BrowserWindow }, s) => BrowserWindow.getAllWindows()[0]!.setBounds({ x: 0, y: 0, width: s[0]!, height: s[1]! }), [width, height] as const)
  await expect.poll(() => a.page.evaluate(() => innerWidth)).toBeLessThanOrEqual(width)
}
/** Where everything on the desk is, to the pixel: its groups, what is in them, and the bar under it. */
const desk = (page: Page) =>
  page.evaluate(() =>
    [...document.querySelectorAll('.dv-groupview, [data-panel], .chart-body, .statusbar')].map((el) => {
      const r = el.getBoundingClientRect()
      return `${el.getAttribute('data-panel') ?? el.className.split(' ')[0]} ${r.x},${r.y} ${r.width}x${r.height}`
    })
  )
interface Node { type: string; size: number; data: Node[] }
/** The watchlist, the middle and the ticket in a saved layout. */
const columnsOf = (n: Node): Node[] => (n.data.length === 3 ? n.data : columnsOf(n.data.find((d) => d.type === 'branch')!))
const groupWidth = (page: Page, kind: string) => panel(page, kind).evaluate((el) => Math.round(el.closest('.dv-groupview')!.getBoundingClientRect().width))

/** The desk once it has settled in its window. */
const settled = async (page: Page) => {
  let last: string[] = []
  await expect.poll(async () => {
    const was = last
    last = await desk(page)
    return was.length > 0 && was.join() === last.join()
  }).toBe(true)
  return last
}

for (const [width, height] of [[720, 480], [1024, 680], [1500, 940]] as const) {
  test(`no result and no lost connection moves the desk by a pixel, in a window of ${width} by ${height}`, async () => {
    const server = await simServer({ on: 'submit', kind: 'fail-before' }, { on: 'submit', kind: 'reject-later' })
    a = await launch({ server })
    const { page } = a
    await expectConnected(page)
    await expect(panel(page, 'chart').locator('.symbol-input input')).not.toHaveValue('')
    await showTab(page, 'Positions')
    await resize(width, height)
    const before = await settled(page)
    expect(before.length).toBeGreaterThan(6)
    const small = width === 720
    const more = page.locator('.results-more')

    // unknown
    await tryPlaceOrder(page, limit('MSFT', 1.01) as any)
    if (small) await expect(more).toHaveText('1 result · Show')
    else await expect(results(page)).toContainText('Outcome unknown')
    expect(await desk(page), 'an unknown outcome').toEqual(before)
    // failed
    await tryPlaceOrder(page, limit('MSFT', 1.02) as any)
    await expect(more).toHaveText(small ? '2 results · Show' : '1 more')
    if (!small) await expect(results(page)).toContainText('Rejected: ')
    expect(await desk(page), 'a rejected order').toEqual(before)
    // done
    await placeOrder(page, limit('NVDA') as any)
    if (small) await expect(more).toHaveText('3 results · Show')
    else await expect(doneResult(page)).toContainText('Sent #')
    expect(await desk(page), 'a sent order').toEqual(before)
    // what worked goes by itself; the others stay
    await expect(more).toHaveText(small ? '2 results · Show' : '1 more', { timeout: 10_000 })
    await expect(doneResult(page)).toHaveCount(0)
    if (!small) await expect(results(page)).toContainText('Rejected: ')
    // the list opens over the desk, upward
    await openResults(page)
    await expect(results(page)).toHaveCount(2)
    expect(await desk(page), 'the open list').toEqual(before)
    const [list, bar] = [await page.locator('.results-list').boundingBox(), await page.locator('.statusbar').boundingBox()]
    expect(list!.y).toBeGreaterThan(0)
    expect(list!.y + list!.height).toBeLessThanOrEqual(bar!.y + 1)
    await page.keyboard.press('Escape')
    await expect(page.locator('.results-list')).toHaveCount(0)

    await server.stop()
    servers = []
    await expect(page.locator('.statusbar .env')).toHaveText('OFFLINE')
    const reconnect = page.locator('.statusbar').getByRole('button', { name: 'Reconnect' })
    await expect(reconnect).toBeVisible()
    // in the space right beside OFFLINE
    const [off, re] = [await page.locator('.statusbar .env').boundingBox(), await reconnect.boundingBox()]
    expect(re!.x - (off!.x + off!.width)).toBeLessThan(16)
    await expect(more).toHaveText(small ? '2 results · Show' : '1 more')
    expect(await desk(page), 'offline').toEqual(before)
    // it cannot be dismissed now: the list opens and says why, whole
    if (small) await openResults(page)
    await results(page).filter({ hasText: 'Rejected: ' }).getByRole('button', { name: 'Dismiss' }).click()
    const why = page.locator('.results-list .result', { hasText: 'Rejected: ' }).locator('.down')
    await expect(why).toHaveText(' · Dismiss failed: Not connected to the Tasty Desk server')
    await expect(why).toBeInViewport({ ratio: 1 })
    expect(await desk(page), 'a failed Dismiss').toEqual(before)
    await page.keyboard.press('Escape')
    if (!small) await expect(results(page)).toContainText('Rejected: ')
  })
}

/** Every width a window can have, near enough. */
const WIDTHS = Array.from({ length: 73 }, (_, n) => 480 + n * 20)
/** What is wrong with the status bar of the window that is `w` wide by now. Runs in that window. */
const barFaults = (w: number, count: number) => {
  const bar = document.querySelector('.statusbar')!
  const faults: string[] = []
  const box = (el: Element) => el.getBoundingClientRect()
  const inside = (el: Element, r = box(el)) => r.left >= 0 && r.right <= innerWidth && el.contains(document.elementFromPoint(r.left + 1, r.top + r.height / 2)) && el.contains(document.elementFromPoint(r.right - 1, r.top + r.height / 2))
  const cut = (el: Element | null) => !!el && el.scrollWidth > el.clientWidth

  const lock = bar.querySelector('.lock-btn')!
  if (!inside(lock) || box(lock).width !== 20 || innerWidth - box(lock).right !== 8) faults.push(`Lock at ${box(lock).left}-${box(lock).right}`)
  const acts = [...bar.querySelectorAll('.results-bar .ghost, .results-bar .act')]
  if (!count !== !acts.length) faults.push(`${acts.length} of Show and Dismiss`)
  for (const el of acts) if (!inside(el) || cut(el)) faults.push(`${el.textContent} at ${box(el).left}-${box(el).right}`)

  const all = [...bar.children].filter((c) => box(c).width > 0)
  all.forEach((c, n) => {
    const r = box(c)
    if (r.left < 0 || r.right > innerWidth) faults.push(`${c.className} is outside`)
    if (n && r.left < box(all[n - 1]!).right) faults.push(`${c.className} overlaps ${all[n - 1]!.className}`)
  })
  if (box(bar).height !== 22) faults.push('height')

  // the order in which they give way: the clock, then the account and the notes, then READ-ONLY, then the buttons
  const clock = bar.querySelector('.clock')!
  const clockShown = box(clock).width > 0 && box(clock.firstElementChild!).top < box(clock).bottom
  const second = [...bar.querySelectorAll('.note, .stale, .conn-label')].some(cut)
  const readOnly = cut(bar.querySelector('.badge.warn'))
  if (clockShown && cut(clock)) faults.push('half a clock')
  if (clockShown && (second || readOnly)) faults.push('something gave way before the clock')
  if (readOnly && box(bar.querySelector('.acct-select')!).width > 24) faults.push('READ-ONLY gave way before the account')
  if ([...bar.querySelectorAll('.env, .reconnect, .agents-btn')].some(cut)) faults.push('a button is cut')
  return faults.map((f) => `${w}: ${f}`)
}

const STATES = [0, 1, 3].flatMap((count) => [false, true].flatMap((agents) => [false, true].map((readOnly) => ({ count, agents, readOnly }))))
for (const { count, agents, readOnly } of STATES) {
  test(`at any width Lock, Show and Dismiss keep their place, and nothing in the status bar overlaps: results ${count}, Agents ${agents ? 'on' : 'off'}, read-only ${readOnly ? 'on' : 'off'}`, async () => {
    const server = await simServer(...Array.from({ length: count }, () => ({ on: 'submit', kind: 'fail-before' })))
    a = await launch({ server })
    const { page, app } = a
    await expectConnected(page)
    const [pop] = await Promise.all([app.waitForEvent('window'), page.getByRole('button', { name: 'Move to a new window' }).first().click()])
    await expectConnected(pop)
    for (let n = 1; n <= count; n++) await tryPlaceOrder(page, limit('MSFT', 1 + n / 100) as any)
    const bar = pop.locator('.statusbar')
    if (count) await expect(bar.locator('.results-more, .results-bar .ghost').first()).toBeVisible()
    await page.evaluate((enabled) => (window as any).tasty.updateAgent({ enabled }), agents)
    await expect(bar.locator('.agents-btn .badge.on')).toHaveCount(agents ? 1 : 0)
    await page.evaluate((r) => (window as any).tasty.updateSettings({ readOnly: r }), readOnly)
    await expect(bar.getByText('READ-ONLY')).toHaveCount(readOnly ? 1 : 0)
    const win = await app.browserWindow(pop)

    const sweep = async (state: string) => {
      const faults = await win.evaluate(
        async (w, { widths, check, count }) => {
          const found: string[] = []
          for (const width of widths) {
            w.setBounds({ x: 0, y: 0, width, height: 380 })
            found.push(
              ...(await w.webContents.executeJavaScript(`(async () => {
                const frame = () => new Promise((r) => requestAnimationFrame(r))
                for (let n = 0; innerWidth !== ${width}; n++) { if (n > 300) return ['the window is ' + innerWidth + ', not ${width}']; await frame() }
                await frame(); await frame()
                return (${check})(${width}, ${count})
              })()`))
            )
          }
          return found
        },
        { widths: WIDTHS, check: barFaults.toString(), count }
      )
      expect(faults, state).toEqual([])
    }
    await sweep('online')

    // refused says the most: OFFLINE, Reconnect and why
    server.cli(['devices', 'revoke', JSON.parse(server.cli(['devices', 'list', '--json']))[0].id, '--yes'])
    const reconnect = bar.getByRole('button', { name: 'Reconnect' })
    await expect(bar.getByText('The server refused this device')).toBeAttached()
    await expect(reconnect).toBeVisible()
    await sweep('refused')

    // "Connecting…" lasts a second and a half: here until all is measured
    await pop.evaluate(() => {
      const real = window.setTimeout
      window.setTimeout = ((f: () => void, ms?: number, ...rest: unknown[]) => (ms === 1500 ? (Object.assign(window, { tried: f }), 0) : real(f, ms, ...rest))) as typeof setTimeout
    })
    await reconnect.click()
    await expect(bar.getByRole('button', { name: 'Connecting…' })).toBeVisible()
    await expect(bar.getByText('The server refused this device')).toBeAttached()
    await sweep('reconnecting')

    await server.stop()
    servers = []
    await pop.evaluate(() => (window as any).tried())
    await reconnect.click()
    await expect(bar.getByText('The server refused this device')).toHaveCount(0)
    await pop.evaluate(() => (window as any).tried())
    await expect(reconnect).toBeVisible()
    await sweep('offline')
  })
}

test('an unknown bracket is told from a plain order in Orders and in the question, by its exits', async () => {
  a = await launch({ server: await simServer({ on: 'submit', kind: 'fail-before' }, { on: 'submit', kind: 'fail-before' }) })
  const { page } = a
  await expectConnected(page)
  await page.evaluate(async (entry) => {
    const t = (window as any).tasty
    const i = await t.preview({ accountNumber: '5WT00001', clientRequestId: crypto.randomUUID(), bracket: { entry, takeProfit: 500, stopLoss: 0.5, exitTif: 'GTC' } })
    return t.submitIntent({ intentId: i.id, accountNumber: '5WT00001' })
  }, limit('MSFT', 1.01))
  await tryPlaceOrder(page, limit('MSFT', 1.01) as any)
  await showTab(page, 'Orders')
  const notices = panel(page, 'orders').locator('.inflight-row')
  await expect(notices).toHaveCount(2)
  const bracket = 'Bracket: Buy to Open 1 MSFT, limit 1.01, exits (GTC): take profit 500.00, stop loss 0.50'
  const one = notices.filter({ has: page.getByText(bracket, { exact: true }) })
  await expect(one).toHaveCount(1)
  await expect(notices.filter({ has: page.getByText('Buy to Open 1 MSFT, limit 1.01', { exact: true }) })).toHaveCount(1)
  await one.getByRole('button', { name: 'Dismiss' }).click()
  await expect(page.getByRole('alertdialog')).toContainText(bracket)
})

test('dismissing an unknown order asks, and is the same in Orders and in the status bar', async () => {
  a = await launch({ server: await simServer({ on: 'submit', kind: 'fail-before' }, { on: 'submit', kind: 'fail-before' }) })
  const { page } = a
  await expectConnected(page)
  await tryPlaceOrder(page, limit('MSFT', 1.01) as any)
  await showTab(page, 'Orders')
  const orders = panel(page, 'orders')
  const notice = orders.locator('.inflight-row')
  await expect(notice).toHaveCount(1)
  await expect(notice.locator('.inflight-what > *')).toHaveText(['Outcome unknown', 'Buy to Open 1 MSFT, limit 1.01', /^checked \d\d:\d\d:\d\d$/, 'it will not be sent again'])
  await expect(notice.getByRole('button')).toHaveText(['Recheck', 'Dismiss'])
  await expect(results(page)).toContainText('Outcome unknown')

  const dialog = page.getByRole('alertdialog')
  for (const place of [notice, results(page)]) {
    await place.getByRole('button', { name: 'Dismiss' }).click()
    await expect(dialog).toContainText('Is it certain what became of this order?')
    await dialog.getByRole('button', { name: 'Keep' }).click()
    await expect(notice).toHaveCount(1)
    await expect(results(page)).toHaveCount(1)
  }
  await notice.getByRole('button', { name: 'Dismiss' }).click()
  await dialog.getByRole('button', { name: 'I checked, dismiss' }).click()
  await expect(notice).toHaveCount(0)
  await expect(results(page)).toHaveCount(0)
})

test('a cancelled Touch ID is said once', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  await placeOrder(page, limit('MSFT') as any)
  await showTab(page, 'Orders')
  const orders = panel(page, 'orders')
  await orders.getByText('1.00 db').click()
  await orders.getByLabel('New limit price').fill('1.5')
  await orders.locator('.price-change').getByRole('button', { name: 'Review' }).click()
  await a.app.evaluate(() => void (((globalThis as any).__tastyTest as TestHooks).auth = 'deny'))
  await orders.getByRole('button', { name: 'Send change' }).click()
  await expect(results(page).locator('.verdict')).toHaveText('Not sent: Touch ID was cancelled')
})

test('a changed price brings its review, with Send, into view in a low Orders panel', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  for (const s of ['AAPL', 'MSFT', 'NVDA', 'TSLA', 'AMZN', 'META', 'GOOGL', 'AMD']) await placeOrder(page, limit(s) as any)
  await resize(1024, 560)
  await showTab(page, 'Orders')
  const orders = panel(page, 'orders')
  const row = orders.locator('tbody tr', { hasText: '1.00 db' })
  await expect(row).toHaveCount(8)
  // the row at the lower edge of what the panel shows, where a review below it is out of sight
  const at = await row.evaluateAll((all) => {
    const foot = all[0]!.closest('.scroll, .panel-body, [data-panel]')!.getBoundingClientRect().bottom
    return Math.max(0, all.findLastIndex((r) => r.getBoundingClientRect().bottom <= foot))
  })
  await row.nth(at).getByText('1.00 db').click()
  await orders.getByLabel('New limit price').fill('1.5')
  await orders.getByLabel('New limit price').press('Enter')
  const send = orders.getByRole('button', { name: 'Send change' })
  await expect(send).toBeInViewport({ ratio: 1 })
  await expect(orders.locator('.frozen-change')).toBeInViewport({ ratio: 1 })
})

test('a new desk opens with the first watchlist symbol, room for it, and a bracket that shows what it does', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  const chart = panel(page, 'chart')
  const first = await page.evaluate(async () => (await window.tasty.init()).boot.watchlists.lists[0]!.items[0]!)
  await expect(chart.locator('.symbol-input input')).toHaveValue(first.symbol)
  await expect(panel(page, 'ticket').locator('.symbol-input input')).toHaveValue(first.symbol)
  const inner = await page.evaluate(() => innerWidth)
  expect(Math.abs((await groupWidth(page, 'watchlist')) - Math.min(380, inner * 0.28))).toBeLessThanOrEqual(2)
  expect(Math.abs((await groupWidth(page, 'ticket')) - Math.min(340, inner * 0.27))).toBeLessThanOrEqual(2)
  // the dock below is high enough for a chain's dates and a vol surface's curves, wherever the window is
  const [tall, dock] = await page.evaluate(() => [innerHeight, document.querySelector('.dv-groupview:has([data-panel="positions"])')!.getBoundingClientRect().height])
  if (tall! >= 675) expect(dock).toBeGreaterThanOrEqual(278)
  // the plot says the last price itself
  await expect(chart.locator('.quote-head')).toHaveCount(0)

  await page.evaluate(async () => {
    const i = await (window as any).tasty.preview({ accountNumber: '5WT00001', clientRequestId: crypto.randomUUID(), bracket: { entry: { orderType: 'Limit', timeInForce: 'Day', price: 1, priceEffect: 'Debit', legs: [{ instrumentType: 'Equity', symbol: 'AAPL', quantity: 10, action: 'Buy to Open' }] }, takeProfit: 300, stopLoss: 0.5, exitTif: 'GTC' } })
    await (window as any).tasty.submitIntent({ intentId: i.id, accountNumber: '5WT00001' })
  })
  await showTab(page, 'Orders')
  const orders = panel(page, 'orders')
  await expect(orders.getByRole('button', { name: /^Cancel/ }).first()).toBeVisible()
  /** What lies under a button or outside the window, of the headings and of every order's status. */
  const covered = () =>
    orders.evaluate((el) => {
      const rows = [...el.querySelectorAll('tbody tr')]
      const buttons = rows.flatMap((r) => [...r.querySelectorAll('td.actions button')]).map((b) => b.getBoundingClientRect())
      const hidden = (cell: Element) => {
        const text = document.createRange()
        text.selectNodeContents(cell)
        const r = text.getBoundingClientRect()
        return r.width === 0 || r.right > innerWidth || buttons.some((b) => b.left < r.right - 1 && b.right > r.left + 1)
      }
      return { rows: rows.length, hidden: [...el.querySelectorAll('thead th:is(:nth-child(6), .fill), tbody td:nth-child(6)')].filter(hidden).map((c) => c.textContent) }
    })
  // The middle as wide as on a new desk of 1500, also where the screen let the window open no wider than itself.
  await resize(inner < 1500 ? 1760 : 1500, 940)
  await expect.poll(covered).toEqual({ rows: 3, hidden: [] })
  // In columns at every width from there: where their edges fall between two pixels made no difference once they fit.
  const width = await page.evaluate(() => innerWidth)
  for (let w = width; w < width + 16; w++) {
    await resize(w, 940)
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))
    expect(await orders.locator('table').getAttribute('class'), `Orders in a window of ${w}`).toBe('grid orders')
  }
})

test('on a new desk the strategy builder shows all four legs of an iron condor', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  await page.locator('.dv-groupview').filter({ has: page.locator('[data-panel="chart"]') }).getByRole('button', { name: 'Add panel' }).click()
  await page.locator('.add-menu').getByText('Option Chain').click()
  const chain = panel(page, 'chain')
  await chain.getByRole('button', { name: /Strateg|Build/ }).first().click()
  await chain.getByRole('tab', { name: 'Iron condor' }).click()
  const legs = chain.locator('.sb-legs tbody tr')
  await expect(legs).toHaveCount(4)
  for (const leg of await legs.all()) await expect(leg).toBeInViewport({ ratio: 1 })
})

test('the chart toolbar has the same height with and without a symbol', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  const chart = panel(page, 'chart')
  await expect(chart.locator('.symbol-input input')).not.toHaveValue('')
  await chart.locator('.link-picker > button').click()
  await chart.locator('.link-menu .link-none').click()
  const height = () => chart.locator('.toolbar').first().evaluate((el) => el.getBoundingClientRect().height)
  await expect(chart).toContainText('Enter a symbol')
  const heights = new Set([await height()])
  for (const s of ['AAPL', 'SPY', '/ES']) {
    await pickSymbol(chart, s)
    heights.add(await height())
  }
  expect([...heights]).toHaveLength(1)
})

test('a saved desk comes back exactly as it was, and no symbol is picked for it', async () => {
  a = await launch()
  await expectConnected(a.page)
  const { home, server } = a
  servers.push(server)
  const file = join(home, 'state.json')
  await expect.poll(() => { try { return Object.keys(JSON.parse(readFileSync(file, 'utf8')).layouts).length } catch { return 0 } }).toBe(1)
  await a.close({ keepHome: true, keepServer: true })
  const state = JSON.parse(readFileSync(file, 'utf8'))
  const win = (Object.values(state.layouts)[0] as any).windows[0]
  // other widths than a new desk gets, and nothing picked yet
  const columns = columnsOf(win.layout.grid.root)
  const total = columns.reduce((n, c) => n + c.size, 0)
  ;[250, total - 750, 500].forEach((w, i) => (columns[i]!.size = w))
  writeFileSync(file, JSON.stringify(state))
  const cached = join(home, 'cache.json')
  const { link, ...cache } = JSON.parse(readFileSync(cached, 'utf8'))
  expect(link?.red).toBeTruthy()
  writeFileSync(cached, JSON.stringify(cache))
  a = await launch({ home, server })
  const { page } = a
  await expectConnected(page)
  const now = async () => [await groupWidth(page, 'watchlist'), await groupWidth(page, 'ticket')]
  await expect.poll(now).toEqual([250, 500])
  await page.waitForTimeout(1500)
  expect(await now()).toEqual([250, 500])
  await expect(panel(page, 'chart').locator('.symbol-input input')).toHaveValue('')
})

test('only the last panel of a window has no button that would leave it empty', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  const group = page.locator('.dv-groupview').filter({ has: panel(page, 'orders').or(page.locator('.dv-tab', { hasText: 'Orders' })) })
  const [pop] = await Promise.all([a.app.waitForEvent('window'), group.getByRole('button', { name: 'Move to a new window' }).click()])
  await expect(pop.locator('.dv-groupview')).toHaveCount(1)
  await expect(pop.getByRole('button', { name: 'Add panel' })).toBeVisible()
  await expect(pop.getByRole('button', { name: 'Move to a new window' })).toHaveCount(0)
  // with a second tab one of them can go, and the other stays
  await pop.getByRole('button', { name: 'Add panel' }).click()
  await pop.locator('.add-menu').getByText('Watchlist').click()
  await expect(pop.locator('.dv-tab')).toHaveCount(2)
  await Promise.all([a.app.waitForEvent('window'), pop.getByRole('button', { name: 'Move to a new window' }).click()])
  await expect(pop.locator('.dv-tab')).toHaveCount(1)
  await expect(pop.getByRole('button', { name: 'Move to a new window' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Move to a new window' }).first()).toBeVisible()
})

test('the second click of a double click never moves a panel out of the desk', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  const group = page.locator('.dv-groupview').filter({ has: panel(page, 'orders').or(page.locator('.dv-tab', { hasText: 'Orders' })) })
  const move = group.getByRole('button', { name: 'Move to a new window' })
  const b = (await move.boundingBox())!
  const [x, y] = [b.x + b.width / 2, b.y + b.height / 2]
  // the first click was on what lay over it: a dialog's button that closed the dialog
  await page.mouse.move(x, y)
  await page.mouse.down({ clickCount: 2 })
  await page.mouse.up({ clickCount: 2 })
  await page.waitForTimeout(500)
  expect(a.app.windows()).toHaveLength(1)
  await expect(group).toHaveCount(1)
  // a click of its own does
  await Promise.all([a.app.waitForEvent('window'), move.click()])
})
