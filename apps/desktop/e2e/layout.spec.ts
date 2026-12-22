import { expect, test, type Locator, type Page } from '@playwright/test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expectConnected, launch, panel, pickSymbol, placeOrder, type Launched } from './app'

// The desk stays readable, and every control reachable, at any supported window size.
let a: Launched
test.afterEach(async () => a?.close())

async function resize(w: number, h: number, page = a.page) {
  await (await a.app.browserWindow(page)).evaluate((b, s) => b.setContentSize(s[0]!, s[1]!), [w, h])
  await expect.poll(() => page.evaluate(() => [innerWidth, innerHeight])).toEqual([w, h])
}

/** Sizes over eight frames, and how many pixels have something drawn on them. */
const sample = (canvas: Locator) =>
  canvas.evaluate(async (c: HTMLCanvasElement) => {
    const view = c.closest('.scroll')!
    const sizes = new Set<string>()
    for (let i = 0; i < 8; i++) {
      await new Promise((r) => requestAnimationFrame(r))
      sizes.add(`${view.clientWidth}x${view.clientHeight} ${c.style.width} ${c.style.height}`)
    }
    const d = c.getContext('2d')!.getImageData(0, 0, c.width, c.height).data
    let drawn = 0
    for (let i = 0; i < d.length; i += 4) if (d[i]! > 90 || d[i + 1]! > 90) drawn++
    return { sizes: [...sizes], fits: view.scrollWidth <= view.clientWidth, drawn }
  })

/** Wholly inside the window, and what a click there would hit. */
const reachable = (l: Locator) =>
  l.evaluate((el) => {
    const r = el.getBoundingClientRect()
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
    return r.width > 0 && r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight && !!hit && (el.contains(hit) || hit.contains(el))
  })

/** Grids get 15 px classic scrollbars, or ones that take no room; `scrollbar-width` would win over the pseudo-elements. */
async function scrollbars(page: Page, kind: string) {
  const w = kind === 'classic' ? 15 : 0
  await page.addStyleTag({ content: `.grid-scroll{scrollbar-width:auto!important;scrollbar-color:auto!important}.grid-scroll::-webkit-scrollbar{width:${w}px;height:${w}px}.grid-scroll::-webkit-scrollbar-thumb{background:#555}` })
  return w
}

// macOS usually has overlay scrollbars and Linux classic ones: force each.
for (const kind of ['classic', 'overlay'])
  test(`Watchlist and tape keep their numbers with ${kind} scrollbars`, async () => {
    a = await launch()
    const { page } = a
    await expectConnected(page)
    await scrollbars(page, kind)
    await page.locator('.dv-actions button[title="Add panel"]').nth(1).click()
    await page.locator('.add-menu').getByText('Time & Sales').click()
    await pickSymbol(panel(page, 'timesales'), 'MSFT')
    const tape = page.getByLabel('Time & Sales', { exact: true })
    await expect(tape).toBeVisible({ timeout: 30_000 })
    for (const [width, height] of [[1500, 920], [1024, 680], [1150, 348], [1300, 1000]] as const) {
      await resize(width, height)
      for (const canvas of [page.locator('canvas[aria-label="Watchlist"]'), tape])
        await expect
          .poll(async () => {
            const s = await sample(canvas)
            return { steady: s.sizes.length === 1, fits: s.fits, drawn: s.drawn > 100 }
          }, { message: `${await canvas.getAttribute('aria-label')} at ${width}x${height}` })
          .toEqual({ steady: true, fits: true, drawn: true })
    }
  })

test('small windows keep the account, connection, Agents and Lock, and never cut a number', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  for (const [w, h] of [[1024, 680], [720, 520], [480, 380]] as const) {
    await resize(w, h)
    const bar = page.locator('.statusbar')
    for (const l of [bar.locator('.env'), bar.locator('.acct-select'), page.locator('.agents-btn'), page.getByRole('button', { name: 'Lock Tasty Desk' }), page.locator('.titlebar .acct')])
      expect(await reachable(l), `${await l.getAttribute('class')} at ${w}x${h}`).toBe(true)
    for (const dot of await bar.locator('.conn i').all()) expect(await reachable(dot), `connection dot at ${w}`).toBe(true)
    for (const b of await panel(page, 'chart').locator('.toolbar .seg').first().locator('button').all()) {
      await b.scrollIntoViewIfNeeded()
      expect(await reachable(b), `${await b.textContent()} at ${w}`).toBe(true)
    }
    // Each number in the top strip is whole or not there at all.
    const cut = await page.locator('.titlebar .kv').evaluateAll((all) =>
      all.filter((k) => {
        const r = k.getBoundingClientRect()
        const b = k.parentElement!.getBoundingClientRect()
        return r.top < b.bottom && (r.left < b.left - 0.5 || r.right > b.right + 0.5)
      }).length
    )
    expect(cut, `cut numbers at ${w}`).toBe(0)
    await expect(page.locator('.titlebar .kv').first()).toBeInViewport({ ratio: 1 })
  }
})

/** Height of `l` that can be seen inside its panel. */
const seen = (l: Locator) =>
  l.evaluate((el) => {
    const r = el.getBoundingClientRect()
    const box = el.closest('.scroll') ?? el.closest('.panel')!
    const b = box.getBoundingClientRect()
    return Math.min(r.bottom, b.top + box.clientHeight) - Math.max(r.top, b.top)
  })

/** The latest bars as the chart places them, and the room its candles have. */
const candles = (chart: Locator) =>
  chart.locator('.chart-canvas').evaluate((c: any) => {
    const e = c.__engine
    const range = new Int32Array(2)
    const any = e.timeScale.visibleRange(range)
    const x = e.timeScale.x(e.series.length - 1)
    return { fits: Math.abs(e.width - c.clientWidth) <= 1, last: x > 0 && x < e.plotWidth, some: any && range[1]! - range[0]! >= 5, tall: e.mainPane.height > 80 }
  })

/** Every one of them can be scrolled to and clicked. */
async function allReachable(buttons: Locator, where: string) {
  for (const b of await buttons.all()) {
    await b.scrollIntoViewIfNeeded()
    expect(await reachable(b), `${(await b.textContent()) || (await b.getAttribute('aria-label'))} ${where}`).toBe(true)
  }
}

test('the chart and a position can be read in the smallest desk, and every toolbar button reached', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  const chart = panel(page, 'chart')
  const positions = panel(page, 'positions')
  await pickSymbol(chart, 'AAPL')
  await expect(positions.locator('tbody tr').first()).toBeAttached()
  await expect.poll(() => chart.locator('.chart-canvas').evaluate((c: any) => c.__engine.series.length)).toBeGreaterThan(50)
  for (const [w, h] of [[480, 380], [480, 460], [640, 480]] as const) {
    await resize(w, h)
    await expect.poll(() => candles(chart), { message: `candles at ${w}x${h}` }).toEqual({ fits: true, last: true, some: true, tall: true })
    // A row's text is 12 px in the middle of its 21.
    await expect.poll(() => seen(positions.locator('tbody tr:not(.group-row)').first()), { message: `first position at ${w}` }).toBeGreaterThan(17)
    // The quote beside the buttons is whole or not there.
    const quote = await chart.locator('.quote-head').evaluate((q) => {
      const bar = q.closest('.toolbar')!
      const r = q.getBoundingClientRect()
      const b = bar.getBoundingClientRect()
      return r.width === 0 || (r.left >= b.left && r.right <= b.left + bar.clientWidth)
    })
    expect(quote, `quote at ${w}x${h}`).toBe(true)
    await allReachable(chart.locator('.toolbar button, .draw-rail button.tool'), `at ${w}`)
    await chart.getByRole('button', { name: 'More tools' }).last().click()
    for (const t of await page.locator('.tool-flyout button').all()) expect(await reachable(t), `${await t.textContent()} at ${w}`).toBe(true)
    await page.locator('.tool-flyout button').first().click()
    await chart.getByRole('button', { name: 'Pointer' }).click()
    // The short toolbar does not cut the link colors either.
    await positions.locator('.link-picker > button').click()
    for (const c of await positions.locator('.link-menu button').all()) expect(await reachable(c), `link color at ${w}`).toBe(true)
    await positions.locator('.link-menu .link-red').click()
  }
})

/** The window's own size and minimum, and whether it is wholly on its display. */
const frame = async (page: Page) => {
  const win = await a.app.browserWindow(page)
  const f = await win.evaluate((w) => ({ min: w.getMinimumSize(), b: w.getBounds() }))
  const area = await a.app.evaluate(({ screen }) => screen.getPrimaryDisplay().workArea)
  const inside = f.b.x >= area.x && f.b.y >= area.y && f.b.x + f.b.width <= area.x + area.width && f.b.y + f.b.height <= area.y + area.height
  return { min: f.min, size: [f.b.width, f.b.height], inside }
}
const DESK = [480, 380]
const POPOUT = [360, 340]

/** Pop `component` out into its own window, at the smallest size that has. */
async function popout(component: string) {
  const opened = a.app.waitForEvent('window')
  await a.page.evaluate((c) => window.tasty.popout({ component: c as any, params: { link: 'none' } }, 200, 200), component)
  const page = await opened
  await expect(panel(page, component)).toBeAttached()
  await resize(POPOUT[0]!, POPOUT[1]!, page)
  return page
}

test('a desk stops at 480x380 and a popout at 360x340; a second panel makes a popout a desk', async () => {
  a = await launch()
  await expectConnected(a.page)
  expect((await frame(a.page)).min).toEqual(DESK)
  const pop = await popout('orders')
  await expect.poll(async () => (await frame(pop)).min).toEqual(POPOUT)
  // At its smallest, in the bottom right corner of the screen.
  const win = await a.app.browserWindow(pop)
  await win.evaluate((w, [width, height]) => {
    const { screen } = process.getBuiltinModule('node:module').createRequire(process.execPath)('electron')
    const d = screen.getPrimaryDisplay().workArea
    w.setBounds({ x: d.x + d.width - width!, y: d.y + d.height - height!, width: width!, height: height! })
  }, POPOUT)
  await expect.poll(() => frame(pop)).toEqual({ min: POPOUT, size: POPOUT, inside: true })
  await pop.getByRole('button', { name: 'Add panel' }).click()
  await pop.locator('.add-menu').getByText('Account').click()
  await expect.poll(() => frame(pop)).toEqual({ min: DESK, size: DESK, inside: true })
  // One panel again: it may be made smaller, and is left as it is.
  await pop.locator('.dv-tab', { hasText: 'Account' }).locator('.dv-default-tab-action').click()
  await expect.poll(() => frame(pop)).toEqual({ min: POPOUT, size: DESK, inside: true })
})

test('a desk saved smaller than its minimum opens at the minimum, on the screen', async () => {
  a = await launch()
  await expectConnected(a.page)
  await popout('orders')
  const { home, server } = a
  await a.close({ keepHome: true, keepServer: true })
  try {
    const file = join(home, 'state.json')
    const state = JSON.parse(readFileSync(file, 'utf8'))
    const profile: any = Object.values(state.layouts)[0]
    expect(profile.windows).toHaveLength(2)
    for (const w of profile.windows) w.bounds = { x: 1500, y: 900, width: 320, height: 200 }
    writeFileSync(file, JSON.stringify(state))
    a = await launch({ home, server })
    await expect.poll(() => a.app.windows().length).toBe(2)
    const sizes = async () => (await Promise.all(a.app.windows().map(frame))).sort((x, y) => x.min[0]! - y.min[0]!)
    await expect.poll(sizes).toEqual([{ min: POPOUT, size: POPOUT, inside: true }, { min: DESK, size: DESK, inside: true }])
  } finally {
    await a.close()
    await server.stop()
  }
})

test('every kind of panel works in the smallest popout', async () => {
  a = await launch()
  await expectConnected(a.page)

  let page = await popout('chart')
  const chart = panel(page, 'chart')
  await pickSymbol(chart, 'AAPL')
  await expect.poll(() => candles(chart), { message: 'candles' }).toEqual({ fits: true, last: true, some: true, tall: true })
  await allReachable(chart.locator('.toolbar button, .draw-rail button.tool'), 'in a popout')
  for (const l of [page.locator('.statusbar .acct-select'), page.locator('.agents-btn'), page.getByRole('button', { name: 'Lock Tasty Desk' })]) expect(await reachable(l)).toBe(true)
  await page.close()

  page = await popout('ticket')
  const ticket = panel(page, 'ticket')
  await pickSymbol(ticket, 'AAPL')
  const price = ticket.locator('.price-row input')
  await expect(price).toBeVisible()
  await allReachable(ticket.locator('.price-row button'), 'in a popout')
  await expect.poll(async () => { await ticket.getByRole('button', { name: 'Bid', exact: true }).click(); return Number(await price.inputValue()) }).toBeGreaterThan(0)
  // Far below the market, so it rests; a long price is whole too.
  await price.fill('123.45')
  expect(await price.evaluate((el: HTMLInputElement) => el.scrollWidth <= el.clientWidth)).toBe(true)
  const cut = await ticket.locator('.quote-strip > div').evaluateAll((all) => all.filter((el) => el.scrollWidth > el.clientWidth + 1).map((el) => el.textContent))
  expect(cut).toEqual([])
  await allReachable(ticket.getByRole('button', { name: 'Review' }), 'in a popout')
  await ticket.getByRole('button', { name: 'Review' }).click()
  const send = ticket.getByRole('button', { name: /^Send/ })
  await expect(send).toBeVisible()
  await allReachable(send, 'in a popout')
  await page.close()

  expect((await placeOrder(a.page, { orderType: 'Limit', timeInForce: 'Day', price: 100, priceEffect: 'Debit', legs: [{ instrumentType: 'Equity', symbol: 'AAPL', quantity: 1, action: 'Buy to Open' }] })).ok).toBe(true)
  page = await popout('orders')
  const row = panel(page, 'orders').locator('tbody tr', { hasText: 'AAPL' }).first()
  await expect.poll(() => seen(row)).toBeGreaterThan(17)
  await allReachable(row.getByRole('button', { name: 'Cancel' }), 'in a popout')
  await page.close()

  for (const [kind, label] of [['watchlist', 'Watchlist'], ['timesales', 'Time & Sales']] as const) {
    page = await popout(kind)
    if (kind === 'timesales') await pickSymbol(panel(page, kind), 'MSFT')
    const canvas = page.locator(`canvas[aria-label="${label}"]`)
    await expect(canvas).toBeVisible({ timeout: 30_000 })
    await expect.poll(async () => { const s = await sample(canvas); return { steady: s.sizes.length === 1, fits: s.fits, drawn: s.drawn > 100 } }, { message: label }).toEqual({ steady: true, fits: true, drawn: true })
    await page.close()
  }

  page = await popout('chain')
  await pickSymbol(panel(page, 'chain'), 'SPY')
  const grid = panel(page, 'chain').locator('canvas.grid-canvas')
  await expect(grid).toBeVisible()
  // Its two heading lines and at least three strikes, none cut at the side.
  await expect.poll(() => grid.evaluate((c) => { const v = c.closest('.scroll') ?? c.parentElement!; return v.clientHeight > 38 + 3 * 24 && v.scrollWidth <= v.clientWidth })).toBe(true)
  await page.close()
})

test('a list may be called what the New list… entry is called inside', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  const wl = panel(page, 'watchlist')
  const pick = wl.locator('select')
  await pick.selectOption({ label: 'New list…' })
  await wl.getByLabel('New list name').fill('__new')
  await wl.getByRole('button', { name: 'Create' }).click()
  await pickSymbol(wl, 'TSLA')
  await pick.selectOption('Main')
  // the list opens as a list
  await pick.selectOption({ index: 1 })
  await expect(wl.getByLabel('New list name')).toHaveCount(0)
  await expect(pick.locator('option:checked')).toHaveText('__new')
  await expect.poll(() => page.locator('canvas[aria-label="Watchlist"]').evaluate((c: any) => c.__grid.rowCount())).toBe(1)
  // and the entry still makes a new one
  await pick.selectOption({ label: 'New list…' })
  await expect(wl.getByLabel('New list name')).toBeFocused()
})

test('menus stay inside a small window', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  const chart = panel(page, 'chart')
  const inside = async (menu: Locator, what: string) => {
    await expect(menu).toBeVisible()
    const r = await menu.evaluate((el) => {
      const b = el.getBoundingClientRect()
      const at = (x: number, y: number) => el.contains(document.elementFromPoint(x, y))
      return { in: b.left >= 0 && b.top >= 0 && b.right <= innerWidth && b.bottom <= innerHeight, corners: [at(b.left + 4, b.top + 4), at(b.right - 4, b.top + 4), at(b.left + 4, b.bottom - 4), at(b.right - 4, b.bottom - 4)], room: b.height > 60 }
    })
    expect(r, what).toEqual({ in: true, corners: [true, true, true, true], room: true })
  }
  for (const [w, h] of [[1024, 680], [720, 520], [480, 380]] as const) {
    await resize(w, h)
    await chart.getByRole('button', { name: 'Indicators' }).click()
    await inside(page.locator('.ind-menu'), `indicators at ${w}`)
    // Opening it used to scroll the chart sideways, under the watchlist.
    expect(await chart.locator('.chart-body').evaluate((el) => el.getBoundingClientRect().left - el.closest('.dv-groupview')!.getBoundingClientRect().left)).toBeGreaterThanOrEqual(0)
    await page.keyboard.press('Escape')
    await page.getByRole('button', { name: 'Add panel' }).first().click()
    await inside(page.locator('.add-menu'), `add panel at ${w}`)
    await page.getByRole('button', { name: 'Add panel' }).first().click()
  }
})

test('numbers in the Watchlist never run together', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  const canvas = page.locator('canvas[aria-label="Watchlist"]')
  // What is drawn: a gap between two columns is a strip with no text in any row.
  const gaps = () =>
    canvas.evaluate((c: HTMLCanvasElement) => {
      const px = c.width / c.clientWidth
      const top = Math.round(26 * px)
      const d = c.getContext('2d')!.getImageData(0, top, c.width, c.height - top).data
      const lit = (x: number) => {
        for (let i = x * 4; i < d.length; i += c.width * 4) if (Math.max(d[i]!, d[i + 1]!, d[i + 2]!) > 100) return true
        return false
      }
      const runs: number[] = []
      let from = -1
      let to = -1
      for (let x = Math.round(3 * px); x < c.width; x++) {
        if (!lit(x)) continue
        if (from < 0) from = x
        else if (x - to > 7 * px) {
          runs.push((to - from) / px)
          from = x
        }
        to = x
      }
      runs.push((to - from) / px)
      return { columns: runs.length, widest: Math.max(...runs), width: c.clientWidth }
    })
  for (const [w, h, columns] of [[1500, 920, 6], [1150, 348, 5], [1024, 680, 4], [720, 520, 3], [480, 380, 2]] as const) {
    await resize(w, h)
    // Each column stands apart, and none is wider than one number or symbol.
    await expect.poll(async () => { const g = await gaps(); return { columns: g.columns, one: g.widest < 60 } }, { message: `columns at ${w}x${h}` }).toEqual({ columns, one: true })
  }
})

const names = (page: Page) => panel(page, 'watchlist').getByLabel('Watchlist', { exact: true }).first().locator('option').allTextContents()

test('New list… asks for a name; importing twice adds nothing twice', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  const wl = panel(page, 'watchlist')
  const pick = wl.locator('select')
  const name = wl.getByLabel('New list name')

  await pick.selectOption('__new')
  await expect(name).toBeFocused()
  // The whole form is there in a small window too.
  await resize(480, 380)
  for (const l of [name, wl.getByRole('button', { name: 'Create' }), wl.getByRole('button', { name: 'Cancel' })]) expect(await reachable(l)).toBe(true)
  await resize(1500, 920)
  await name.press('Escape')
  expect(await names(page)).toEqual(['Main', 'New list…'])

  await pick.selectOption('__new')
  await name.fill('main')
  await name.press('Enter')
  await expect(wl.getByRole('alert')).toContainText('already have a list named “Main”')
  await name.fill('Energy')
  await name.press('Enter')
  await expect(pick).toHaveValue('Energy')
  await expect(wl.getByRole('alert')).toHaveCount(0)
  // Naming a list needs no second try, and the new one takes symbols.
  await pickSymbol(wl, 'AAPL')
  await expect.poll(() => page.evaluate(async () => (await window.tasty.settings()).watchlists.find((l) => l.name === 'Energy')?.items.map((i) => i.symbol))).toEqual(['AAPL'])

  const imp = wl.getByRole('button', { name: 'Import' })
  await imp.click()
  await expect(wl.getByRole('status')).toHaveText('Imported 2 lists.')
  const once = await names(page)
  expect(once).toEqual(['Main', 'Energy', 'Tech', 'Futures', 'New list…'])
  for (let i = 0; i < 2; i++) {
    await imp.click()
    await expect(wl.getByRole('status')).toHaveText('Nothing new to import.')
  }
  expect(await names(page)).toEqual(once)

  // Lists an older import saved under one name: a symbol goes into the one shown.
  await page.evaluate(() => window.tasty.updateSettings({ watchlists: [1, 2].map(() => ({ name: 'Main', items: [] })) }))
  await pick.selectOption('Main (2)')
  await pickSymbol(wl, 'AAPL')
  await expect.poll(() => page.evaluate(async () => (await window.tasty.settings()).watchlists.map((l) => l.items.map((i) => i.symbol)))).toEqual([[], ['AAPL']])
})

test('no blue in the link groups, and the hints can be read', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  const wl = panel(page, 'watchlist')
  await wl.locator('.link-picker > button').click()
  // The stored id is still "blue", so saved desks keep their groups.
  await wl.locator('.link-menu .link-blue').click()
  const dot = wl.locator('.link-picker > button')
  await expect(dot).toHaveClass(/link-blue/)
  const [r, g, b] = await dot.evaluate((el) => getComputedStyle(el).backgroundColor.match(/\d+/g)!.map(Number))
  expect(Math.max(r!, g!, b!) - Math.min(r!, g!, b!)).toBeLessThan(10)
  await expect(dot).toHaveAccessibleName('Link group white')

  const contrast = await page.locator('.empty').first().evaluate((el) => {
    const lum = (css: string) => {
      const [r, g, b] = css.match(/[\d.]+/g)!.map((v) => Number(v) / 255).map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
      return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!
    }
    const x = lum(getComputedStyle(el).color) + 0.05
    const y = lum(getComputedStyle(el.closest('.panel')!).backgroundColor) + 0.05
    return Math.max(x, y) / Math.min(x, y)
  })
  expect(contrast).toBeGreaterThanOrEqual(4.5)
})

test('the tape runs on Eastern time, like the clock below it, wherever the computer is', async () => {
  a = await launch({ env: { TZ: 'Asia/Tokyo' } })
  const { page } = a
  await expectConnected(page)
  expect(await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone)).toBe('Asia/Tokyo')
  await page.evaluate(() => {
    const drawn: string[] = ((window as any).__drawn = [])
    const fill = CanvasRenderingContext2D.prototype.fillText
    CanvasRenderingContext2D.prototype.fillText = function (this: CanvasRenderingContext2D, text: string, ...at: [number, number]) {
      if (this.canvas.getAttribute('aria-label') === 'Time & Sales') drawn.push(text)
      return fill.call(this, text, ...at)
    }
  })
  await page.locator('.dv-actions button[title="Add panel"]').nth(1).click()
  await page.locator('.add-menu').getByText('Time & Sales').click()
  await pickSymbol(panel(page, 'timesales'), 'MSFT')
  const drawn = () => page.evaluate(() => [...new Set((window as any).__drawn as string[])])
  await expect.poll(async () => (await drawn()).some((t) => /^\d\d:\d\d:\d\d$/.test(t)), { timeout: 30_000 }).toBe(true)
  const texts = await drawn()
  expect(texts).toContain('TIME ET')
  const et = (ms: number) => new Date(ms).toLocaleTimeString('en-US', { timeZone: 'America/New_York', hour: '2-digit', hourCycle: 'h23' })
  const hours = [et(Date.now()), et(Date.now() - 60_000)]
  for (const t of texts.filter((x) => /^\d\d:\d\d:\d\d$/.test(x))) expect(hours).toContain(t.slice(0, 2))
})

test('a spread shows every leg whole, with its price and Remove, in any window', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  await page.evaluate(async () => {
    const t = (window as any).tasty
    const chain = await t.chain(await t.resolve('SPY'))
    const exp = chain.expirations[3]
    const mid = Math.floor(exp.strikes.length / 2)
    const legs = ['buy', 'sell'].map((side, i) => {
      const s = exp.strikes[mid + i]
      return { side, ratio: 1, instrument: { symbol: s.call, streamerSymbol: s.callStreamer, instrumentType: chain.instrumentType, underlying: 'SPY', tickSizes: chain.tickSizes, multiplier: 100 } }
    })
    t.stage({ color: 'red', replace: true, legs })
  })
  const rows = panel(page, 'ticket').locator('table.legs tbody tr')
  await expect(rows).toHaveCount(2)
  for (const [w, h] of [[1680, 1000], [1024, 680], [720, 520], [480, 380]] as const) {
    await resize(w, h)
    await expect
      .poll(() =>
        panel(page, 'ticket').locator('.ticket-body').evaluate((body) => {
          const b = body.getBoundingClientRect()
          const cells = [...body.querySelectorAll('table.legs tbody td')].map((c) => {
            const range = document.createRange()
            range.selectNodeContents(c)
            return { text: c.textContent, r: range.getBoundingClientRect() }
          })
          const cut = cells.filter(({ r }) => r.left < b.left || r.right > b.left + body.clientWidth).map((c) => c.text)
          const over = cells.filter((c, i) => cells.some((d, j) => j > i && c.r.right > d.r.left + 1 && d.r.right > c.r.left + 1 && c.r.bottom > d.r.top + 1 && d.r.bottom > c.r.top + 1)).map((c) => c.text)
          return { cells: cells.length, cut, over }
        }), { message: `${w}x${h}` })
      .toEqual({ cells: 12, cut: [], over: [] })
  }
})
