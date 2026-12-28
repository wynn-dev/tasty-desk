import { expect, test, type Locator, type Page } from '@playwright/test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { LOOKS } from '../src/shared/looks'
import { EVT } from '../src/shared/ipc'
import { expectConnected, launch, panel, pickSymbol, placeOrder, type Launched } from './app'

// The desk stays readable, and every control reachable, at any size a window or a divider allows.
let a: Launched
test.afterEach(async () => a?.close())

/** Give the window an outer size, as dragging its edge does, and wait until the page and the panels fill it. */
async function resize(w: number, h: number, page = a.page) {
  const win = await a.app.browserWindow(page)
  // macOS caps the window height at the space between the menu bar and the Dock.
  if (process.platform === 'darwin') h = Math.min(h, await a.app.evaluate(({ screen }) => screen.getPrimaryDisplay().workArea.height))
  await win.evaluate((b, s) => b.setSize(s[0]!, s[1]!), [w, h])
  await expect
    .poll(async () => {
      const [size, content] = await win.evaluate((b) => [b.getSize(), b.getContentSize()])
      return { size, fills: String(content) === String(await page.evaluate(() => [innerWidth, innerHeight])) }
    })
    .toEqual({ size: [w, h], fills: true })
  // The dock lays out its panels in the frame after the one that sees the new size.
  await page.evaluate(async () => {
    for (let i = 0; i < 3; i++) await new Promise((r) => requestAnimationFrame(r))
  })
}

/** Drag the divider at one side of the group `kind` is in, by `by` px or until it stops. */
async function divider(page: Page, kind: string, side: 'left' | 'right' | 'top', by: number) {
  const r = await group(page, kind).evaluate((g) => g.getBoundingClientRect().toJSON())
  const x = side === 'left' ? r.left : side === 'right' ? r.right : r.left + r.width / 2
  const y = side === 'top' ? r.top : r.top + r.height / 2
  await page.mouse.move(x, y)
  await page.mouse.down()
  await page.mouse.move(side === 'top' ? x : x + by, side === 'top' ? y + by : y, { steps: 6 })
  await page.mouse.up()
}
const group = (page: Page, kind: string) => page.locator('.dv-groupview', { has: page.locator(`[data-panel="${kind}"]`) }).first()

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
    for (const [width, height] of [[1500, 920], [1024, 680], [1150, 480], [1300, 1000]] as const) {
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

test('zoom leaves room for the Mac window buttons and keeps native menus dark', async () => {
  a = await launch()
  const { app, page } = a
  await expectConnected(page)
  const mac = process.platform === 'darwin'
  if (mac) expect(await app.evaluate(({ nativeTheme }) => nativeTheme.themeSource)).toBe('dark')
  const win = await app.browserWindow(page)
  for (const step of [-2, 2, 0]) {
    await win.evaluate((w, level) => w.webContents.setZoomLevel(level), step / 2)
    const zoom = 1.2 ** (step / 2)
    await expect.poll(() => page.locator('.titlebar').evaluate(el => parseFloat(getComputedStyle(el).paddingLeft)))
      .toBeCloseTo(mac ? 80 / zoom : 80, 1)
  }
})

test('small windows keep the account, connection, Agents and Lock, and never cut a number', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  for (const [w, h] of [[1024, 680], [720, 520], [720, 480]] as const) {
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
const candles = (chart: Locator, room = 80) =>
  chart.locator('.chart-canvas').evaluate((c: any, room) => {
    const e = c.__engine
    const range = new Int32Array(2)
    const any = e.timeScale.visibleRange(range)
    const x = e.timeScale.x(e.series.length - 1)
    return { fits: Math.abs(e.width - c.clientWidth) <= 1, last: x > 0 && x < e.plotWidth, some: any && range[1]! - range[0]! >= 5, tall: e.mainPane.height > room }
  }, room)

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
  for (const [w, h] of [[720, 480], [900, 560]] as const) {
    await resize(w, h)
    await expect.poll(() => candles(chart), { message: `candles at ${w}x${h}` }).toEqual({ fits: true, last: true, some: true, tall: true })
    // A row's text is 12 px in the middle of its 21.
    await expect.poll(() => seen(positions.locator('tbody tr:not(.group-row)').first()), { message: `first position at ${w}` }).toBeGreaterThan(17)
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
const DESK = [720, 480]
const POPOUT = [480, 380]

/** Pop `component` out into its own window, at the smallest size that has. */
async function popout(component: string) {
  const opened = a.app.waitForEvent('window')
  await a.page.evaluate((c) => window.tasty.popout({ component: c as any, params: { link: 'none' } }, 200, 200), component)
  const page = await opened
  await expect(panel(page, component)).toBeAttached()
  await resize(POPOUT[0]!, POPOUT[1]!, page)
  return page
}

test('a desk stops at 720x480 and a popout at 480x380; a second panel makes a popout a desk', async () => {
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

test('173% text grows the desk and popout within their screen, and resetting leaves them there', async () => {
  a = await launch()
  await expectConnected(a.page)
  await resize(720, 480)
  const pop = await popout('watchlist')
  const win = await a.app.browserWindow(pop)
  const area = await a.app.evaluate(({ screen }) => screen.getPrimaryDisplay().workArea)
  await win.evaluate((w, d) => w.setPosition(d.x + d.width - 480, d.y + d.height - 380), area)
  const desk = [Math.min(area.width, 1245), Math.min(area.height, 830)]
  const single = [Math.min(area.width, 830), Math.min(area.height, 657)]
  const both = () => Promise.all([frame(a.page), frame(pop)])
  await expect.poll(both).toEqual([{ min: DESK, size: DESK, inside: true }, { min: POPOUT, size: POPOUT, inside: true }])
  try {
    await win.evaluate((w) => w.webContents.setZoomLevel(3))
    await expect.poll(both).toEqual([{ min: desk, size: desk, inside: true }, { min: single, size: single, inside: true }])
  } finally {
    await win.evaluate((w) => w.webContents.setZoomLevel(0))
  }
  await expect.poll(both).toEqual([{ min: DESK, size: desk, inside: true }, { min: POPOUT, size: single, inside: true }])
})

test('a popout closed at actual size reopens at the new minimum on a smaller screen', async () => {
  a = await launch()
  await expectConnected(a.page)
  const pop = await popout('watchlist')
  await pop.close()
  const win = await a.app.browserWindow(a.page)
  await a.app.evaluate(({ screen }) => {
    const display = screen.getPrimaryDisplay()
    const workArea = { ...display.workArea, width: 800, height: 600 }
    screen.getPrimaryDisplay = screen.getDisplayMatching = () => ({ ...display, workArea })
  })
  try {
    await win.evaluate((w) => w.webContents.setZoomLevel(3))
    const opened = a.app.waitForEvent('window')
    await a.app.evaluate(({ Menu }) => Menu.getApplicationMenu()!.getMenuItemById('reopen')!.click())
    const again = await opened
    await expect(panel(again, 'watchlist')).toBeVisible()
    await expect.poll(() => frame(again)).toEqual({ min: [800, 600], size: [800, 600], inside: true })
  } finally {
    await win.evaluate((w) => w.webContents.setZoomLevel(0))
  }
})

test('the smallest popout shows the whole net value in every look, or none when even that cannot fit', async () => {
  a = await launch()
  await expectConnected(a.page)
  const pop = await popout('watchlist')
  const win = await a.app.browserWindow(pop)
  const net = pop.locator('.titlebar .kv').first()
  await expect(net).toContainText('Net liq')
  await expect(net.locator('b')).toHaveText(/\$[\d,]+\.\d{2}/)
  try {
    for (const level of [0, 3]) {
      await win.evaluate((w, n) => w.webContents.setZoomLevel(n), level)
      await expect.poll(() => pop.evaluate(() => Math.round(window.tasty.zoom() * 100))).toBe(level ? 173 : 100)
      for (const { id } of LOOKS) {
        await pop.evaluate((id) => window.tasty.setLook(id), id)
        await expect(pop.locator('html')).toHaveAttribute('data-look', id)
        await expect(net).toBeInViewport({ ratio: 1 })
        // A very small display or a long account number can leave less than one figure's width.
        const figures = pop.locator('.titlebar .kvs')
        await figures.evaluate((el) => (el.style.maxWidth = '48px'))
        await expect(net.locator('b')).not.toBeInViewport()
        await figures.evaluate((el) => el.style.removeProperty('max-width'))
      }
    }
  } finally {
    await win.evaluate((w) => w.webContents.setZoomLevel(0))
  }
})

test('Settings clears the Mac window buttons and uses the space again in full screen', async () => {
  test.skip(process.platform !== 'darwin')
  a = await launch()
  await expectConnected(a.page)
  const pop = await popout('watchlist')
  await pop.locator('.settings-btn').click()
  const title = pop.locator('.settings h2')
  const close = title.getByRole('button', { name: 'Close' })
  const top = () => title.evaluate((el) => el.getBoundingClientRect().top * window.tasty.zoom())
  const win = await a.app.browserWindow(pop)
  try {
    for (const level of [0, -2, 3]) {
      await win.evaluate((w, n) => w.webContents.setZoomLevel(n), level)
      await expect.poll(() => pop.evaluate(() => window.tasty.zoom())).toBeCloseTo(1.2 ** level)
      await expect.poll(top).toBeGreaterThanOrEqual(26)
      await expect(close).toBeInViewport({ ratio: 1 })
    }
  } finally {
    await win.evaluate((w) => w.webContents.setZoomLevel(0))
  }
  await expect.poll(async () => (await frame(pop)).min).toEqual(POPOUT)
  await resize(480, 380, pop)
  await win.evaluate((w, channel) => w.webContents.send(channel, true), EVT.fullScreen)
  await expect.poll(top).toBeLessThan(12)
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

/** Keep what is written on each canvas, and where, for `reads`. */
const recordText = (page: Page) =>
  page.evaluate(() => {
    const ink = ((window as any).__ink = new WeakMap<HTMLCanvasElement, unknown[]>())
    const fill = CanvasRenderingContext2D.prototype.fillText
    CanvasRenderingContext2D.prototype.fillText = function (this: CanvasRenderingContext2D, text: string, x: number, y: number, ...max: number[]) {
      const c = this.canvas
      const m = this.getTransform()
      const px = c.width / c.clientWidth || 1
      const w = this.measureText(text).width
      const left = (m.e + m.a * (x - (this.textAlign === 'right' ? w : this.textAlign === 'center' ? w / 2 : 0))) / px
      const list = ink.get(c) ?? []
      list.push({ text, left, right: left + (w * m.a) / px, y: (m.f + m.d * y) / px, size: `${c.width}x${c.height}` })
      ink.set(c, list.slice(-3000))
      return fill.call(this, text, x, y, ...max)
    }
  })

/** Whether the panel shows a whole symbol or label, and a whole row or its picture: below the heading, above the scrollbar. */
const reads = (p: Locator, kind: string) =>
  p.evaluate((root, kind) => {
    const box = (root.querySelector(kind === 'account' ? '.scroll' : '.grid-scroll, .ticket-body, .scroll') ?? root.querySelector('.panel')!) as HTMLElement
    const b = box.getBoundingClientRect()
    const edge = { left: b.left + box.clientLeft, top: b.top + box.clientTop, right: b.left + box.clientLeft + box.clientWidth, bottom: b.top + box.clientTop + box.clientHeight }
    const whole = (r: { left: number; right: number; top: number; bottom: number }) => r.left >= edge.left - 1 && r.right <= edge.right + 1 && r.top >= edge.top - 1 && r.bottom <= edge.bottom + 1
    const text = (el: Element) => {
      const range = document.createRange()
      range.selectNodeContents(el)
      return range.getBoundingClientRect()
    }
    if (kind === 'chart') {
      const c = root.querySelector('.chart-canvas') as any
      const e = c?.__engine
      if (!e) return 'no chart'
      const range = new Int32Array(2)
      const bars = e.timeScale.visibleRange(range) ? range[1]! - range[0]! : 0
      const x = e.timeScale.x(e.series.length - 1)
      return bars >= 3 && x > 0 && x < e.plotWidth && e.mainPane.height > 30 && Math.abs(e.width - c.clientWidth) <= 1 ? 'reads' : `${bars} bars, the last at ${x} of ${e.plotWidth}, ${e.mainPane.height} high`
    }
    if (['positions', 'orders', 'account', 'ticket'].includes(kind)) {
      const head = root.querySelector('.scroll thead')
      if (head) edge.top = head.getBoundingClientRect().bottom
      const row = kind === 'ticket' ? root.querySelector('.qs-name') : root.querySelector('.scroll tbody tr:not(.group-row)')
      const label = row?.querySelector(kind === 'ticket' ? 'b' : kind === 'account' ? 'td' : '.sym')
      if (!row || !label) return 'no row'
      // an order's buttons lie over the rest of its row
      const buttons = kind === 'orders' ? row.querySelector('.actions')!.getBoundingClientRect().left : Infinity
      if (!whole(text(label)) || text(label).right > buttons) return `${label.textContent} is cut`
      const r = row.getBoundingClientRect()
      return whole({ ...text(label), left: edge.left, right: edge.right, top: r.top, bottom: r.bottom }) ? 'reads' : 'the first row is cut'
    }
    const c = root.querySelector(kind === 'surface' ? '.vs-main canvas' : 'canvas.grid-canvas') as HTMLCanvasElement | null
    if (!c) return 'no canvas'
    const at = c.getBoundingClientRect()
    const all = (((window as any).__ink.get(c) ?? []) as { text: string; left: number; right: number; y: number; size: string }[]).filter((t) => t.size === `${c.width}x${c.height}`)
    // 11 px either side of the middle is a row; a canvas may be wider than what is seen of it.
    const shown = (t: { left: number; right: number; y: number }, half: number) => whole({ left: at.left + t.left, right: at.left + t.right, top: at.top + t.y - half, bottom: at.top + t.y + half })
    if (kind === 'timesales') {
      // Prices come from a sheet of drawn digits, not as text: look at the first row itself.
      const px = c.width / c.clientWidth
      const d = c.getContext('2d')!.getImageData(0, Math.round(26 * px), c.width, Math.round(15 * px)).data
      const lit = (x: number) => { for (let i = x * 4; i < d.length; i += c.width * 4) if (Math.max(d[i]!, d[i + 1]!, d[i + 2]!) > 110) return true; return false }
      const columns = Array.from({ length: c.width }, (_, x) => lit(x))
      const n = columns.filter(Boolean).length
      return n > 30 && !columns[0] && !columns.at(-1) && whole({ left: at.left, right: at.right, top: at.top, bottom: at.top + 43 }) ? 'reads' : `${n} columns of pixels in ${JSON.stringify(edge)}`
    }
    const strike = all.find((t) => t.text === 'STRIKE')
    const middle = strike && (strike.left + strike.right) / 2
    const found = all.filter((t) =>
      kind === 'watchlist' ? t.text === 'SPY'
      : kind === 'surface' ? /\d%$|\dd$/.test(t.text)
      : middle !== undefined && Math.abs((t.left + t.right) / 2 - middle) < 1 && /^\d+(\.\d+)?$/.test(t.text) && t.y > 37
    )
    return found.some((t) => shown(t, kind === 'surface' ? 5 : 10)) ? 'reads' : `drawn: ${all.slice(-8).map((t) => `${t.text} at ${Math.round(t.left)}-${Math.round(t.right)},${Math.round(t.y)}`).join('; ')} in ${JSON.stringify(edge)}`
  }, kind)

const KINDS = [['watchlist', 'Watchlist'], ['chart', 'Chart'], ['ticket', 'Order Ticket'], ['positions', 'Positions'], ['orders', 'Orders'], ['account', 'Account'], ['chain', 'Option Chain'], ['timesales', 'Time & Sales'], ['surface', 'Vol Surface']] as const
const SYMBOL: Record<string, string> = { chart: 'AAPL', ticket: 'AAPL', chain: 'SPY', timesales: 'MSFT', surface: 'SPY' }

/** A resting order, so that Orders has a row. */
async function rest() {
  expect((await placeOrder(a.page, { orderType: 'Limit', timeInForce: 'Day', price: 100, priceEffect: 'Debit', legs: [{ instrumentType: 'Equity', symbol: 'AAPL', quantity: 1, action: 'Buy to Open' }] })).ok).toBe(true)
}

/** Every group is at least 160x120 and lies on the desk, which fills the window. */
const groupsHold = (page: Page) =>
  page.locator('.dv-groupview').evaluateAll((all) =>
    all.map((g) => g.getBoundingClientRect()).filter((r) => r.width < 159.5 || r.height < 119.5 || r.left < 0 || r.top < 0 || r.right > innerWidth + 0.5 || r.bottom > innerHeight + 0.5).map((r) => [r.x, r.y, r.width, r.height].join())
  )

test('at the smallest desk, with every divider at each of its stops, every panel shows a symbol and a whole row', async () => {
  test.slow()
  a = await launch()
  const { page } = a
  await expectConnected(page)
  await recordText(page)
  await rest()
  await resize(DESK[0]!, DESK[1]!)
  await pickSymbol(panel(page, 'chart'), 'AAPL')
  await pickSymbol(panel(page, 'ticket'), 'AAPL')
  const check = async (p: Locator, kind: string, where: string) => {
    expect(await groupsHold(page), where).toEqual([])
    await expect.poll(() => reads(p, kind), { message: `${kind} ${where}`, timeout: 30_000 }).toBe('reads')
  }
  // The desk as it comes: four panels, three dividers.
  for (const [kind, side, by] of [['watchlist', 'right', -700], ['watchlist', 'right', 700], ['watchlist', 'right', -700], ['ticket', 'left', 700], ['ticket', 'left', -700], ['positions', 'top', -500], ['positions', 'top', 500]] as const) {
    await divider(page, kind, side, by)
    for (const k of ['watchlist', 'chart', 'ticket', 'positions']) await check(panel(page, k), k, `with ${kind} ${side} at ${by}`)
  }
  // Positions is now in the smallest group there is. Each other panel takes its place, and that group its other shapes.
  const at = await page.evaluate(() => [...document.querySelectorAll('.dv-groupview')].indexOf(document.querySelector('[data-panel="positions"]')!.closest('.dv-groupview')!))
  const small = page.locator('.dv-groupview').nth(at)
  for (const [kind, title] of KINDS) {
    await small.getByRole('button', { name: 'Add panel' }).click()
    await small.locator('.add-menu').getByText(title, { exact: true }).click()
    const p = small.locator(`[data-panel="${kind}"]`)
    await expect(p).toBeVisible()
    if (kind === 'chart') {
      // A symbol of its own, not the one the linked chart above it shows.
      await p.locator('.link-picker > button').click()
      await p.locator('.link-menu .link-none').click()
    }
    if (SYMBOL[kind]) await pickSymbol(p, kind === 'chart' ? 'NVDA' : SYMBOL[kind]!)
    await expect.poll(() => small.evaluate((g) => [g.clientWidth, g.clientHeight])).toEqual([160, 120])
    await check(p, kind, 'at 160x120')
    for (const [side, by, where] of [['top', -500, 'narrow'], ['right', 700, 'large'], ['top', 500, 'short'], ['right', -700, 'back at 160x120']] as const) {
      const r = await small.evaluate((g) => g.getBoundingClientRect().toJSON())
      const [x, y] = side === 'top' ? [r.left + r.width / 2, r.top] : [r.right, r.top + r.height / 2]
      await page.mouse.move(x, y)
      await page.mouse.down()
      await page.mouse.move(side === 'top' ? x : x + by, side === 'top' ? y + by : y, { steps: 6 })
      await page.mouse.up()
      await check(p, kind, where)
    }
  }
})

test('every panel shows a symbol and a whole row in the smallest popout', async () => {
  a = await launch()
  await expectConnected(a.page)
  await rest()
  for (const [kind] of KINDS) {
    const page = await popout(kind)
    await recordText(page)
    // One frame at another size, so that what is drawn once is drawn again.
    await resize(POPOUT[0]! + 20, POPOUT[1]! + 20, page)
    await resize(POPOUT[0]!, POPOUT[1]!, page)
    const p = panel(page, kind)
    if (SYMBOL[kind]) await pickSymbol(p, SYMBOL[kind]!)
    await expect.poll(() => reads(p, kind), { message: kind, timeout: 30_000 }).toBe('reads')
    if (kind === 'surface') {
      await p.getByRole('button', { name: 'Smile', exact: true }).click()
      // A strike chosen by hand, so that the way back to the money shows.
      await p.locator('.vs-main canvas').focus()
      await page.keyboard.press('ArrowRight')
      const atm = p.locator('.vs-read').getByRole('button', { name: 'ATM' })
      await expect(atm).toBeVisible()
      await expect.poll(() => reachable(atm), { message: 'ATM' }).toBe(true)
    }
    await page.close()
  }
})

test('a saved desk with smaller groups than allowed comes back at the minimum, and scrolls to its last one', async () => {
  a = await launch()
  await expectConnected(a.page)
  const { home, server } = a
  const file = join(home, 'state.json')
  await expect.poll(() => { try { return Object.keys(JSON.parse(readFileSync(file, 'utf8')).layouts).length } catch { return 0 } }).toBe(1)
  await a.close({ keepHome: true, keepServer: true })
  try {
    const state = JSON.parse(readFileSync(file, 'utf8'))
    const win = (Object.values(state.layouts)[0] as any).windows[0]
    const from: any = Object.values(win.layout.panels)[0]
    const ids = ['watchlist', 'positions', 'orders', 'timesales', 'account']
    const data = ids.map((id) => ({ type: 'leaf', data: { views: [id], activeView: id, id: `g-${id}` }, size: 80 }))
    win.layout = {
      grid: { root: { type: 'branch', data, size: 350 }, width: 400, height: 350, orientation: 'HORIZONTAL' },
      panels: Object.fromEntries(ids.map((id) => [id, { ...from, id, contentComponent: id, title: id, params: { link: 'none' } }])),
      activeGroup: 'g-watchlist'
    }
    win.bounds = { x: 100, y: 100, width: 400, height: 300 }
    writeFileSync(file, JSON.stringify(state))
    a = await launch({ home, server })
    const { page } = a
    await expectConnected(page)
    expect((await frame(page)).size).toEqual(DESK)
    // Five groups of 160 px are wider than a desk of 720.
    const width = () => page.locator('.dv-groupview').evaluateAll((all) => all.map((g) => Math.round(g.getBoundingClientRect().width)))
    await expect.poll(width).toEqual([160, 160, 160, 160, 160])
    const amount = panel(page, 'account').locator('tbody td.num').first()
    await amount.scrollIntoViewIfNeeded()
    expect(await reachable(amount)).toBe(true)
  } finally {
    await a.close()
    await server.stop()
  }
})

/** The menu is whole, inside the window, and nothing lies over it. */
async function inside(menu: Locator, what: string) {
  await expect(menu, what).toBeVisible()
  const r = await menu.evaluate((el) => {
    const b = el.getBoundingClientRect()
    const at = (x: number, y: number) => el.contains(document.elementFromPoint(x, y))
    return { in: b.left >= 0 && b.top >= 0 && b.right <= innerWidth && b.bottom <= innerHeight, corners: [at(b.left + 4, b.top + 4), at(b.right - 4, b.top + 4), at(b.left + 4, b.bottom - 4), at(b.right - 4, b.bottom - 4)] }
  })
  expect(r, what).toEqual({ in: true, corners: [true, true, true, true] })
}

/** Open every menu there is in a group, one after the other. `p` is the chart in it. */
async function everyMenu(page: Page, g: Locator, where: string) {
  const chart = g.locator('[data-panel="chart"]')
  const more = chart.getByRole('button', { name: 'More tools' })
  expect(await more.count()).toBeGreaterThan(3)
  for (const b of await more.all()) {
    await b.scrollIntoViewIfNeeded()
    await b.click()
    await inside(chart.locator('.tool-flyout'), `tools ${await b.getAttribute('title')} ${where}`)
    await chart.locator('.tool-flyout button').last().click()
  }
  await chart.getByRole('button', { name: 'Pointer' }).click()
  await chart.getByRole('button', { name: 'Indicators' }).click()
  await inside(chart.locator('.ind-menu'), `indicators ${where}`)
  // Opening it used to scroll the chart sideways, under the watchlist.
  expect(await chart.locator('.chart-body').evaluate((el) => el.getBoundingClientRect().left - el.closest('.dv-groupview')!.getBoundingClientRect().left)).toBeGreaterThanOrEqual(0)
  await page.keyboard.press('Escape')
  await chart.locator('.link-picker > button').click()
  await inside(chart.locator('.link-menu'), `link colors ${where}`)
  await chart.locator('.link-menu .link-none').click()
  const input = chart.locator('.symbol-input input')
  await input.click()
  await input.fill('A')
  await inside(chart.locator('.search-hits'), `symbols ${where}`)
  await page.keyboard.press('Escape')
  await g.getByRole('button', { name: 'Add panel' }).click()
  await inside(g.locator('.add-menu'), `add panel ${where}`)
  await g.locator('.add-menu').getByText('Option Chain').click()
  const chain = g.locator('[data-panel="chain"]')
  // A popout grows into a desk a moment after its second panel, and a menu closes when the window changes size.
  await page.waitForFunction((w) => window.innerWidth >= w, DESK[0]!)
  await pickSymbol(chain, 'SPY')
  await chain.getByRole('button', { name: /Columns/ }).click()
  // This one hangs on the window, not in the panel.
  await inside(page.locator('.col-menu'), `columns ${where}`)
  await page.keyboard.press('Escape')
}

test('every menu opens inside the window, in the smallest desk and popout, at both sides', async () => {
  test.slow()
  a = await launch()
  const { page } = a
  await expectConnected(page)
  await resize(DESK[0]!, DESK[1]!)
  const groups = page.locator('.dv-groupview')
  // As narrow as they get: the group at the left edge, and the one at the right.
  await divider(page, 'watchlist', 'right', -700)
  await divider(page, 'ticket', 'left', 700)
  for (const [kind, where] of [['ticket', 'at the right edge'], ['watchlist', 'at the left edge']] as const) {
    const n = await page.evaluate((k) => [...document.querySelectorAll('.dv-groupview')].indexOf(document.querySelector(`[data-panel="${k}"]`)!.closest('.dv-groupview')!), kind)
    const g = groups.nth(n)
    expect(await g.evaluate((el) => el.getBoundingClientRect().width)).toBe(160)
    await g.getByRole('button', { name: 'Add panel' }).click()
    await inside(g.locator('.add-menu'), `add panel first ${where}`)
    await g.locator('.add-menu').getByText('Chart').click()
    await everyMenu(page, g, where)
  }
  const pop = await popout('chart')
  await everyMenu(pop, pop.locator('.dv-groupview').first(), 'in the smallest popout')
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
  await resize(1500, 920)
  // The width of the grid itself, beside a scroll bar that takes some of the panel's; last, a panel as narrow as it gets.
  for (const [width, columns] of [[430, 6], [330, 5], [260, 4], [225, 3], [160, 2], [0, 2]] as const) {
    await divider(page, 'watchlist', 'right', width - (await canvas.evaluate((c) => c.clientWidth)))
    // Each column stands apart, and none is wider than one number or symbol.
    await expect.poll(async () => { const g = await gaps(); return { columns: g.columns, one: g.widest < 60 } }, { message: `columns at ${width}` }).toEqual({ columns, one: true })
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
  // The whole form is there in the narrowest group too.
  await resize(720, 480)
  await divider(page, 'watchlist', 'right', -700)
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
  await expect.poll(() => page.evaluate(async () => (await window.tasty.init()).boot.watchlists.lists.find((l) => l.name === 'Energy')?.items.map((i) => i.symbol))).toEqual(['AAPL'])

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

  // the white group has no symbol yet
  await panel(page, 'chart').locator('.link-picker > button').click()
  await panel(page, 'chart').locator('.link-menu .link-blue').click()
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
  for (const [w, h] of [[1680, 1000], [1024, 680], [720, 520], [720, 480]] as const) {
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

/** The group `kind` is in, by its place, so it is still found once another panel is in front. */
const spot = async (page: Page, kind: string) => {
  const n = await group(page, kind).evaluate((g) => [...document.querySelectorAll('.dv-groupview')].indexOf(g))
  return page.locator('.dv-groupview').nth(n)
}

test('a chain in a low group says which expiration it shows, and changes it', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  await resize(DESK[0]!, DESK[1]!)
  const g = await spot(page, 'positions')
  await g.getByRole('button', { name: 'Add panel' }).click()
  await g.locator('.add-menu').getByText('Option Chain').click()
  const chain = panel(page, 'chain')
  const pick = chain.getByLabel('Expiration')
  const canvas = chain.locator('canvas.grid-canvas')
  const check = async (symbol: string, where: string) => {
    await pickSymbol(chain, symbol)
    await expect(canvas).toBeVisible()
    await expect(chain.locator('.exp-strip')).toBeHidden()
    // Only SPX settles in the morning: its dates have replaced the last symbol's.
    await expect.poll(async () => (await pick.locator('option', { hasText: ' AM' }).count()) > 0).toBe(symbol === 'SPX')
    // The latest one has the longest name there is: a year, and for SPX the morning settlement.
    const last = await pick.locator('option').last().getAttribute('value')
    for (const key of [await pick.locator('option').first().getAttribute('value'), last]) {
      await pick.selectOption(key)
      await expect(chain.locator('.exp-strip button.on')).toHaveCount(1)
      expect(await chain.locator('.exp-strip button').evaluateAll((all) => all.findIndex((b) => b.className === 'on'))).toBe(key === last ? (await pick.locator('option').count()) - 1 : 0)
      const at = await pick.evaluate((el: HTMLSelectElement) => {
        const [r, t] = [el.getBoundingClientRect(), el.closest('.toolbar')!.getBoundingClientRect()]
        const ctx = document.createElement('canvas').getContext('2d')!
        ctx.font = getComputedStyle(el).font
        return { inside: r.left >= t.left && r.right <= t.right && r.top >= t.top && r.bottom <= t.bottom, whole: ctx.measureText(el.selectedOptions[0]!.text).width <= el.clientWidth, dates: new Set([...el.options].map((o) => o.text)).size === el.options.length }
      })
      expect(at, `${symbol} ${where}`).toEqual({ inside: true, whole: true, dates: true })
    }
  }
  await check('SPY', 'as the desk opens')
  await divider(page, 'watchlist', 'right', 700)
  await divider(page, 'chain', 'top', 500)
  await expect.poll(() => g.evaluate((el) => [el.clientWidth, el.clientHeight])).toEqual([160, 120])
  await check('SPX', 'at 160x120')
  // With more height, the strip has the choice and the toolbar does not.
  await divider(page, 'chain', 'top', -500)
  await expect(chain.locator('.exp-strip')).toBeVisible()
  await expect(pick).toBeHidden()
  // It opens at the chosen date, the last one, and keeps it in view as it gets wider and narrower.
  const chosen = () =>
    chain.locator('.exp-strip button.on').evaluate((b) => {
      const [r, s] = [b.getBoundingClientRect(), b.parentElement!.getBoundingClientRect()]
      return { last: !b.nextElementSibling, inside: r.left >= s.left - 0.5 && r.right <= s.right + 0.5 }
    })
  await expect.poll(chosen).toEqual({ last: true, inside: true })
  for (const by of [-200, 200]) {
    await divider(page, 'watchlist', 'right', by)
    await expect.poll(chosen).toEqual({ last: true, inside: true })
  }
  // In a high, narrow group the facts above the strikes are there too, none running into the next.
  // Without the chart above, it is high enough on a small display as well.
  await resize(DESK[0]!, 900)
  await group(page, 'chart').locator('.dv-default-tab-action').click()
  await expect(panel(page, 'chart')).toHaveCount(0)
  await expect(chain.locator('.oh-cell').first()).toBeVisible()
  expect(await chain.locator('.chain-body').evaluate((el) => el.clientHeight)).toBeGreaterThan(360)
  const facts = await chain.locator('.oh-cell').evaluateAll((all) =>
    all.map((c) => {
      const range = document.createRange()
      const walk = document.createTreeWalker(c, NodeFilter.SHOW_TEXT)
      let right = 0
      while (walk.nextNode()) {
        range.selectNodeContents(walk.currentNode)
        right = Math.max(right, range.getBoundingClientRect().right)
      }
      return { text: c.textContent, whole: right <= c.getBoundingClientRect().right - parseFloat(getComputedStyle(c).paddingRight) + 0.5 }
    })
  )
  expect(facts.length).toBeGreaterThan(5)
  expect(facts.filter((f) => !f.whole)).toEqual([])
})

/**
 * Look at a chain at one width of its panel, in every height, scrolled up and down and sideways, and click in it.
 * Returns what is not as it should be: no row with a whole strike and a whole quote, a text painted over or into
 * another one, a quote that can't be scrolled to or has no strike beside it, a click that stages anything but the
 * strike and price of its row.
 */
const sweep = (box: Locator, width: number, heights: number[], step: number) =>
  box.evaluate(async (panel: HTMLElement, [width, heights, step]: [number, number[], number]) => {
    const el = panel.querySelector('canvas.grid-canvas') as any
    const view = el.closest('.grid-scroll') as HTMLElement
    const grid = el.__grid
    const frames = async (n: number) => { for (let i = 0; i < n; i++) await new Promise((r) => requestAnimationFrame(r)) }
    // without its quotes, which tick
    const legs = () => document.querySelector('[data-panel="ticket"] .legs')!.textContent!.split('Bid')[0]!
    const price = () => (document.querySelector('[data-panel="ticket"] .price-row input') as HTMLInputElement | null)?.value ?? ''

    // Every text on the canvas with the box of its ink: one digit at a time for prices, which come from a sheet of digits.
    type Ink = { text: string; x0: number; x1: number; y0: number; y1: number; bold: boolean; from: number; to: number; cut?: boolean }
    if (!el.__ink) {
      const ink: Ink[] = (el.__ink = [])
      const ctx = el.getContext('2d') as CanvasRenderingContext2D
      const { fillText, drawImage, fillRect } = CanvasRenderingContext2D.prototype
      const plain = () => { ctx.save(); ctx.font = `400 12px ${ctx.font.replace(/^.*?px /, '')}`; const w = [...'0123456789.,+-%KMB—'].map((c) => ctx.measureText(c).width); ctx.restore(); return w }
      const wide = plain()
      let size = ''
      /** A canvas starts empty at a new size. */
      const fresh = () => { if (size !== (size = `${el.width}x${el.height}`)) ink.length = 0 }
      /** where the grid's own left edge is, scrolled sideways */
      const left = () => { const m = ctx.getTransform(); return m.e / m.a }
      const put = (t: Omit<Ink, 'from' | 'to'>) => ink.push({ ...t, x0: t.x0 + left(), x1: t.x1 + left(), from: t.y0, to: t.y1 })
      ctx.fillText = function (this: CanvasRenderingContext2D, text: string, x: number, y: number) {
        const w = this.measureText(text).width
        const x0 = x - (this.textAlign === 'right' ? w : this.textAlign === 'center' ? w / 2 : 0)
        const half = parseFloat(/([\d.]+)px/.exec(this.font)![1]!) * 0.36
        put({ text, x0, x1: x0 + w, y0: y - half, y1: y + half, bold: /^(600|bold)/.test(this.font) })
        fillText.call(this, text, x, y)
      } as any
      ctx.drawImage = function (this: CanvasRenderingContext2D, ...a: any[]) {
        const i = Math.round(a[1] / a[3])
        put({ text: '0123456789.,+-%KMB—'[i]!, x0: a[5] + 2, x1: a[5] + 2 + wide[i]!, y0: a[6] + a[8] / 2 - 4.3, y1: a[6] + a[8] / 2 + 4.3, bold: false })
        ;(drawImage as any).apply(this, a)
      } as any
      // New ground: what was under it is gone, or a part of it.
      ctx.fillRect = function (this: CanvasRenderingContext2D, x: number, y: number, w: number, h: number) {
        fresh()
        const from = x + left()
        const solid = this.globalAlpha === 1 && String(this.fillStyle).startsWith('#')
        // Rows are kept off the heading.
        const [top, bottom] = [y > 0 ? Math.max(y, 37) : y, y + h]
        if (solid)
          for (let i = ink.length - 1; i >= 0; i--) {
            const o = ink[i]!
            const [dx, dy] = [Math.min(o.x1, from + w) - Math.max(o.x0, from), Math.min(o.y1, bottom) - Math.max(o.y0, top)]
            if (dx <= 1 || dy <= 0) continue
            // Two rows may cover it, one from above and one from below: what is left of it is between them.
            const across = dx >= o.x1 - o.x0 - 1
            if (across && top <= o.from) o.from = Math.max(o.from, bottom)
            if (across && bottom >= o.to) o.to = Math.min(o.to, top)
            if (o.to - o.from <= 1) ink.splice(i, 1)
            else if (h > 1 && dy > 0.5) o.cut = true
          }
        fillRect.call(this, x, y, w, h)
      } as any
    }
    const ink = el.__ink as Ink[]

    const wrong: string[] = []
    let at = ''
    /** Once a frame is painted, all text is whole and in view, and none lies in another one. */
    const clear = () => {
      const shown = ink.filter((o, i) => !(o.cut && ink.some((t, j) => j > i && t.text === o.text && Math.abs(t.x0 - o.x0) < 1 && Math.abs(t.y0 - o.y0) < 1)))
      shown.forEach((o, i) => {
        if (o.cut) wrong.push(`${at}: ${o.text} at ${Math.round(o.x0)},${Math.round(o.y0)} is half covered`)
        if (o.x0 < -0.6 || o.x1 > view.clientWidth + 0.6 || o.y1 > view.clientHeight + 0.5) wrong.push(`${at}: ${o.text} at ${Math.round(o.x0)},${Math.round(o.y0)} runs out of the grid`)
        for (const t of shown.slice(i + 1)) if (Math.min(o.x1, t.x1) - Math.max(o.x0, t.x0) > 1 && Math.min(o.y1, t.y1) - Math.max(o.y0, t.y0) > 0.5) wrong.push(`${at}: ${t.text} at ${Math.round(t.x0)},${Math.round(t.y0)} over ${o.text}`)
      })
    }
    const IDS = ['cBid', 'cAsk', 'pBid', 'pAsk']
    const point = (x: number, y: number) => { const b = el.getBoundingClientRect(); return { clientX: b.left + x, clientY: b.top + y, bubbles: true } }
    /** The quotes of the rows in view: where one can point at them, what is written there, and the strike beside it. */
    const cells = () => {
      const [first, last] = grid.visibleRows()
      const half = (grid.cellPoint(first, 'cAsk').x - grid.cellPoint(first, 'cBid').x) / 2
      const out: { r: number; id: string; x: number; y: number; text: string; live: string; strike: boolean }[] = []
      for (let r = first; r <= last; r++) {
        const row = grid.getRow(r)
        const name = Number(row.strike).toLocaleString('en-US')
        const { x: middle, y } = grid.cellPoint(r, 'strike')
        const strike = ink.find((o) => o.bold && o.text === name && Math.abs((o.y0 + o.y1) / 2 - y) < 4 && Math.abs((o.x0 + o.x1) / 2 - middle) < 2 && o.x0 >= 0 && o.x1 <= view.clientWidth)
        if (y < 48 || (r === first && y !== 48)) wrong.push(`${at}: row ${r} is at ${y}`)
        for (const id of IDS) {
          const { x } = grid.cellPoint(r, id)
          const text = ink.filter((o) => o.text.length === 1 && o.x0 > x - half - 2 && o.x1 < x + half + 2 && o.y0 > y - 9 && o.y1 < y + 10).sort((p, q) => p.x0 - q.x0)
          // in the middle of what is written, or of the part in view
          const [a, b] = text.length ? [text[0]!.x0, text.at(-1)!.x1] : [Math.max(x - half, 0), Math.min(x + half, view.clientWidth)]
          if (b - a > 4 && y < view.clientHeight - 2) out.push({ r, id, x: (a + b) / 2, y, text: text.map((o) => o.text).join(''), live: row[id], strike: !!strike })
        }
      }
      return out
    }
    /** What stands there now is right: a strike beside every quote, and an offer to trade it only where it is written. */
    const look = () => {
      clear()
      const all = cells()
      if (!all.some((c) => c.text && c.strike)) wrong.push(`${at}: no row with a whole strike and quote`)
      for (const c of all) {
        if (c.text && !c.strike) wrong.push(`${at}: ${c.id} ${c.text} has no strike beside it`)
        el.dispatchEvent(new MouseEvent('mousemove', point(c.x, c.y)))
        const offer = `${c.id.endsWith('Bid') ? 'Sell' : 'Buy'} ${c.id[0] === 'c' ? 'call' : 'put'} (shift: add leg)`
        if (c.text ? el.title !== offer : /shift/.test(el.title)) wrong.push(`${at}: ${c.id} "${c.text}" offers "${el.title}"`)
      }
      return all
    }
    /** What is written there now is what a click takes, and nothing happens where nothing is written. */
    const click = async (nth: number) => {
      for (let i = 0; i < 20; i++) {
        await frames(1)
        const now = cells().filter((c) => c.text && c.text === c.live)
        const c = now[nth % now.length]
        if (!c) continue
        const [strike, want] = [grid.getRow(c.r).strike, Number(c.text.replace(',', ''))]
        el.dispatchEvent(new MouseEvent('click', point(c.x, c.y)))
        const done = () => legs().includes(`${strike}${c.id[0]!.toUpperCase()}`) && Number(price()) === want
        for (let j = 0; j < 60 && !done(); j++) await frames(1)
        if (!done()) wrong.push(`${at}: ${c.id} ${c.text} at ${strike} staged ${legs()} for ${price()}`)
        break
      }
      const was = legs() + price()
      for (const c of cells()) if (!c.text) el.dispatchEvent(new MouseEvent('click', point(c.x, c.y)))
      await frames(3)
      if (legs() + price() !== was) wrong.push(`${at}: a click on a blank cell staged ${legs()}`)
    }

    for (const height of heights) {
      panel.style.cssText = `position:fixed;left:0;top:0;z-index:1500;width:${width}px;height:${height}px`
      await frames(3)
      const [open, most] = [view.scrollTop, view.scrollHeight - view.clientHeight]
      const size = `${width}x${height} (grid ${view.clientWidth}x${view.clientHeight})`
      for (const [where, top] of [['as it opens', open], ['10 px on', open + 10], ['half a row on', open + 11], ['at the top', 0], ['at the end', most]] as const) {
        at = `${size} ${where}`
        view.scrollTop = top
        await frames(2)
        if (!grid.roomy()) {
          wrong.push(`${at}: has no room`)
          break
        }
        // A spot tick can move the opening row just before this check. Compare it with its own paint.
        if (!grid.still()) await frames(1)
        look()
        await frames(1)
        clear()
        el.dispatchEvent(new MouseEvent('mouseleave'))
        await click(width + height + top)
      }
      // Sideways: each quote comes into view with its strike.
      const from = view.scrollLeft
      for (const top of [0, open]) {
        view.scrollTop = top
        const seen = new Set<string>()
        const end = view.scrollWidth - view.clientWidth
        for (let left = 0, i = 0; left < end + step; left += step, i++) {
          at = `${size} from ${top}, ${left} px sideways`
          view.scrollLeft = left
          await frames(2)
          for (const c of look()) if (c.text && c.strike) seen.add(c.id)
          if (i % 40 === 0) await click(i)
        }
        el.dispatchEvent(new MouseEvent('mouseleave'))
        if (seen.size < 4) wrong.push(`${size} from ${top}: only ${[...seen]} can be scrolled to`)
      }
      view.scrollLeft = from
      view.scrollTop = open
      await frames(1)
    }
    return wrong.slice(0, 40)
  }, [width, heights, step] as [number, number[], number])

/** What the tabs leave a panel of the lowest group there is. */
const LOWEST = 94

// At the money the first date's bids have two digits before the point, the last one's three, and deep in the money four.
for (const [which, widths, step] of [['first', [160], 1], ['last', [160], 1], ['first', [200, 240, 280, 320, 360, 400], 24], ['last', [200, 240, 280, 320, 360, 400], 24]] as const)
  test(`an SPX chain's ${which} date can be read and traded wherever it is scrolled to, at every height, ${widths.join(', ')} px wide`, async () => {
    test.slow()
    a = await launch()
    const { page } = a
    await expectConnected(page)
    await page.locator('.dv-actions button[title="Add panel"]').first().click()
    await page.locator('.add-menu').getByText('Option Chain').click()
    const chain = panel(page, 'chain')
    await pickSymbol(chain, 'SPX')
    const box = chain.locator('.panel').first()
    const canvas = chain.locator('canvas.grid-canvas')
    await expect(canvas).toBeVisible()
    await expect(chain.locator('.exp-strip button', { hasText: 'AM' }).first()).toBeAttached()
    const date = chain.locator('.exp-strip button')[which]()
    await date.click()
    await expect(date).toHaveClass('on')
    // Every strike has its quotes, so no width is still to come.
    await expect.poll(() => canvas.evaluate((el: any) => { const g = el.__grid; for (let r = 0; r < g.rowCount(); r++) if (!/\d/.test(g.getRow(r).cAsk + '') || !/\d/.test(g.getRow(r).pAsk + '')) return r; return 'all' })).toBe('all')
    // A panel in the lowest group, in the one of the smallest desk as it opens, and in two higher ones.
    for (const width of widths) expect(await sweep(box, width, [LOWEST, LOWEST + 13, 200, 330], step), `${width} wide`).toEqual([])
  })

test('a chain has room for a row at every size, and keeps its place sideways', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  await page.locator('.dv-actions button[title="Add panel"]').first().click()
  await page.locator('.add-menu').getByText('Option Chain').click()
  const chain = panel(page, 'chain')
  await pickSymbol(chain, 'SPX')
  await expect(chain.locator('.exp-strip button', { hasText: 'AM' }).first()).toBeAttached()
  await chain.locator('.exp-strip button').last().click()
  await expect(chain.locator('.exp-strip button').last()).toHaveClass('on')
  const box = chain.locator('.panel').first()
  const none = await box.evaluate(async (panel: HTMLElement, lowest) => {
    const out: string[] = []
    const view = panel.querySelector('.grid-scroll') as HTMLElement
    const grid = (panel.querySelector('canvas.grid-canvas') as any).__grid
    for (let w = 160; w <= 480; w += 40)
      for (let h = lowest; h < 420; h += 9) {
        panel.style.width = `${w}px`
        panel.style.height = `${h}px`
        for (let i = 0; i < 2; i++) await new Promise((r) => requestAnimationFrame(r))
        if (!grid.roomy()) out.push(`${w}x${h}: grid ${view.clientWidth}x${view.clientHeight}`)
      }
    return out
  }, LOWEST)
  expect(none).toEqual([])
  // The grid stays where it was scrolled to by hand, at 0 too, however its width changes.
  const kept = await box.evaluate(async (panel: HTMLElement) => {
    const view = panel.querySelector('.grid-scroll') as HTMLElement
    const frames = async () => { for (let i = 0; i < 3; i++) await new Promise((r) => requestAnimationFrame(r)) }
    const size = (w: number) => { panel.style.width = `${w}px`; return frames() }
    const kept: number[][] = []
    for (const left of [40, 0]) {
      await size(170)
      view.scrollLeft = left
      await frames()
      const at: number[] = []
      for (const w of [180, 430, 160]) { await size(w); at.push(view.scrollLeft) }
      kept.push(at)
    }
    return kept
  })
  expect(kept).toEqual([[40, 0, 40], [0, 0, 0]])
})

test('a chain in the lowest groups shows a row to trade, before and after a short turn of the wheel', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  await resize(DESK[0]!, DESK[1]!)
  const g = await spot(page, 'positions')
  await g.getByRole('button', { name: 'Add panel' }).click()
  await g.locator('.add-menu').getByText('Option Chain').click()
  const chain = panel(page, 'chain')
  const canvas = chain.locator('canvas.grid-canvas')
  const legs = panel(page, 'ticket').locator('.legs')
  const trade = async (where: string) => {
    const rows = () => canvas.evaluate((el: any) => { const g = el.__grid; const r = g.visibleRows()[0]; const id = ['cAsk', 'cBid'].find((i) => g.drawn(r, i)); return { roomy: g.roomy(), id, strike: g.getRow(r).strike, at: id && g.cellPoint(r, id) } })
    await expect.poll(async () => { const { roomy, id } = await rows(); return [roomy, id] }, where).toEqual([true, 'cAsk'])
    // The grid follows the money until the pointer is over it.
    await canvas.hover({ position: { x: 50, y: 45 } })
    const { at, strike } = await rows()
    await canvas.click({ position: at })
    await expect(legs, where).toContainText(`${strike}C`)
  }
  for (const symbol of ['SPX', 'SPY']) {
    await pickSymbol(chain, symbol)
    for (const where of ['on the desk as it opens', 'at 160x120']) {
      if (where !== 'on the desk as it opens') {
        await divider(page, 'watchlist', 'right', 700)
        await divider(page, 'chain', 'top', 500)
        await expect.poll(() => g.evaluate((el) => [el.clientWidth, el.clientHeight])).toEqual([160, 120])
      }
      await trade(`${symbol} ${where}`)
      for (const by of [10, 12]) {
        await canvas.hover({ position: { x: 50, y: 45 } })
        await page.mouse.wheel(0, by)
        await trade(`${symbol} ${where}, ${by} px on`)
      }
    }
  }
})

test('under a pointer that stays still, a chain highlights, names and stages one and the same quote as it moves', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  await resize(DESK[0]!, DESK[1]!)
  const g = await spot(page, 'positions')
  await g.getByRole('button', { name: 'Add panel' }).click()
  await g.locator('.add-menu').getByText('Option Chain').click()
  await divider(page, 'chain', 'top', -500)
  const chain = panel(page, 'chain')
  await pickSymbol(chain, 'SPX')
  const dates = chain.locator('.exp-strip button')
  await expect(dates.filter({ hasText: 'AM' }).first()).toBeAttached()
  await dates.last().click()
  await expect(dates.last()).toHaveClass('on')
  // The grid's own box: a toolbar that wraps at another width would move the grid under the pointer.
  const box = chain.locator('.chain-body')
  await box.evaluate((el: HTMLElement) => { el.style.width = '240px' })
  const canvas = chain.locator('canvas.grid-canvas')
  await canvas.evaluate((el) => (el.closest('.grid-scroll')!.scrollLeft = 0))
  // The font and the prices determine the column widths and where the grid snaps.
  await expect.poll(() => canvas.evaluate((el: any) => el.__grid.drawn(el.__grid.visibleRows()[0] + 1, 'cBid'))).toMatch(/\d/)
  // Leave 20 px of the put bid offscreen. Scrolling it into view moves the call
  // bid/ask boundary across the pointer. Widening by 20 px brings it back.
  const { at, width } = await canvas.evaluate((el: any) => {
    const g = el.__grid
    const row = g.visibleRows()[0] + 1
    const bid = g.cellPoint(row, 'cBid')
    const ask = g.cellPoint(row, 'cAsk')
    const width = (g.cellPoint(row, 'pBid').x + g.cellPoint(row, 'pAsk').x) / 2
    return { at: { x: (bid.x + ask.x) / 2 - 10, y: bid.y }, width }
  })
  // The width of the grid: a scroll bar that takes up space comes on top.
  const size = (w: number) =>
    box.evaluate((el: HTMLElement, w) => {
      const view = el.querySelector<HTMLElement>('.grid-scroll')!
      el.style.width = `${w + view.offsetWidth - view.clientWidth}px`
    }, w)
  await size(width - 20)
  await canvas.hover({ position: at })
  const ticket = panel(page, 'ticket')
  /** The outlined quote as painted, the tooltip, and what a click without another move stages. */
  const quote = async (where: string) => {
    const shown = await canvas.evaluate(async (el: any, at) => {
      for (let i = 0; i < 4; i++) await new Promise((r) => requestAnimationFrame(r))
      const css = getComputedStyle(document.documentElement)
      const rgb = (name: string) => css.getPropertyValue(name).trim().replace(/#(..)(..)(..)/, (_, ...c) => c.slice(0, 3).map((x: string) => parseInt(x, 16)).join())
      // every outline there is: its colour on the top line of a row
      const outlines: { row: number; color: string; x0: number; x1: number }[] = []
      const ctx = el.getContext('2d')
      const dpr = devicePixelRatio
      const [first, last] = el.__grid.visibleRows()
      for (let r = first; r <= last; r++) {
        const y = Math.floor((37 + (r - first) * 22 + 0.5) * dpr)
        if (y >= el.height) break
        const line = ctx.getImageData(0, y, el.width, 1).data
        for (const color of ['--up', '--down']) {
          const xs = [...Array(el.width).keys()].filter((x) => [line[4 * x], line[4 * x + 1], line[4 * x + 2]].join() === rgb(color))
          if (xs.length > 20) outlines.push({ row: r, color, x0: xs[0]! / dpr, x1: xs.at(-1)! / dpr })
        }
      }
      const [o] = outlines
      return {
        outlines: outlines.length,
        under: !!o && o.x0 <= at.x && o.x1 >= at.x && o.row === first + Math.floor((at.y - 37) / 22),
        side: o && (o.color === '--up' ? 'Buy' : 'Sell'),
        title: el.title,
        strike: o && el.__grid.getRow(o.row).strike
      }
    }, at)
    expect(shown, where).toMatchObject({ outlines: 1, under: true, title: `${shown.side} call (shift: add leg)` })
    await page.mouse.down()
    await page.mouse.up()
    await expect(ticket.locator('.legs'), where).toContainText(`${shown.strike}C`)
    await expect(ticket.locator('.side-toggle .on'), where).toHaveText(new RegExp(shown.side!, 'i'))
    return `${shown.side} ${shown.strike}`
  }
  const bid = await quote('at rest')
  expect(bid).toMatch(/^Sell/)
  await page.mouse.wheel(20, 0)
  const ask = await quote('a column on')
  expect(ask).toBe(bid.replace('Sell', 'Buy'))
  await page.mouse.wheel(0, 22)
  const next = await quote('a row on')
  expect(next).toMatch(/^Buy/)
  expect(next).not.toBe(ask)
  await size(width)
  expect(await quote('after a resize')).toBe(next.replace('Buy', 'Sell'))
})

test('a Smile in a low dock shows the state of the chosen quote and the way back to the money', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  await resize(DESK[0]!, DESK[1]!)
  const g = await spot(page, 'positions')
  await divider(page, 'positions', 'top', -500)
  await g.getByRole('button', { name: 'Add panel' }).click()
  await g.locator('.add-menu').getByText('Vol Surface').click()
  const surface = panel(page, 'surface')
  await pickSymbol(surface, 'SPY')
  await surface.getByRole('button', { name: 'Smile', exact: true }).click()
  const state = surface.locator('.vs-read .last b')
  const atm = surface.locator('.vs-read').getByRole('button', { name: 'ATM' })
  const choose = async () => {
    await surface.locator('.vs-main canvas').focus()
    await page.keyboard.press('ArrowRight')
  }
  await expect(state).toHaveText('Live quote', { timeout: 30_000 })
  // As high as it goes, as low, and as low and narrow.
  for (const move of [async () => {}, () => divider(page, 'surface', 'top', 500), () => divider(page, 'watchlist', 'right', 700)]) {
    await move()
    await choose()
    for (const l of [state, atm]) await expect.poll(() => reachable(l)).toBe(true)
    expect(await state.evaluate((el) => el.getBoundingClientRect().right <= el.closest('.panel')!.getBoundingClientRect().right)).toBe(true)
    await atm.click()
    await expect(atm).toBeHidden()
  }
})

test('Close stays whole and in view in Positions at any width, and no number beside it is cut to another', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  const positions = panel(page, 'positions')
  await expect(positions.locator('tbody tr', { hasText: 'NVDA' })).toBeVisible()
  const check = async (at: string) => {
    const rows = await positions.locator('.scroll').evaluate(async (s) => {
      const b = s.getBoundingClientRect()
      const right = b.left + s.clientWidth
      // a scroll bar that floats lies on the last 11 px
      const bottom = b.bottom - 12
      const painted = () => new Promise((ok) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(ok))))
      const shown = (tr: Element) => [...tr.children].slice(1, -1).filter((c) => getComputedStyle(c).visibility === 'visible')
      const cutIn = (tr: Element) => {
        const edge = tr.lastElementChild!.getBoundingClientRect().left
        return shown(tr).filter((c) => c.getBoundingClientRect().right > edge + 1).map((c) => c.textContent)
      }
      const seen = []
      // at every scroll sideways, not only where it starts
      for (let left = 0; ; left += 23) {
        s.scrollLeft = left
        await painted()
        for (const td of s.querySelectorAll<HTMLElement>('td.actions')) {
          const r = td.querySelector('button')!.getBoundingClientRect()
          const y = r.top + r.height / 2
          const tr = td.parentElement!
          const quantity = left > 0 || shown(tr).includes(tr.children[1]!)
          // a price that came after the last paint may have widened its column: what counts is what gets painted
          let cut = cutIn(tr)
          for (let i = 0; i < 2 && cut.length; i++) {
            await painted()
            cut = cutIn(tr)
          }
          seen.push({
            inView: r.left >= b.left && r.right <= right,
            onTop: y >= bottom || td.contains(document.elementFromPoint(r.left + r.width / 2, y)),
            cut,
            // the quantity has its place without a scroll
            quantity
          })
        }
        if (left >= s.scrollWidth - s.clientWidth) break
      }
      s.scrollLeft = 0
      return seen
    })
    expect(rows.length, at).toBeGreaterThan(2)
    for (const r of rows) expect(r, at).toEqual({ inView: true, onTop: true, cut: [], quantity: true })
  }
  for (const [w, h] of [[1500, 900], [1024, 700], [720, 480]] as const) {
    await resize(w, h)
    for (const by of [0, 60, 120, 60, 500, -30, -40, -900]) {
      if (by) await divider(page, 'positions', 'left', by)
      await check(`${w}x${h}, ${Math.round(await group(page, 'positions').evaluate((p) => p.getBoundingClientRect().width))} px`)
    }
  }
  // A Mac's text gives columns widths in fractions of a pixel, and so does a little space between letters here.
  const cut = await positions.locator('.scroll').evaluate(async (s) => {
    const heads = [...s.querySelector('thead tr')!.children]
    const wrong: string[] = []
    for (let space = 0; space < 0.3; space += 0.03) {
      for (const el of s.querySelectorAll<HTMLElement>('th, th button, td')) el.style.letterSpacing = `${space}px`
      await new Promise((ok) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(ok))))
      for (let left = 0; left <= s.scrollWidth - s.clientWidth; left++) {
        s.scrollLeft = left
        s.dispatchEvent(new Event('scroll'))
        const over = Math.max(...heads.slice(1, -1).filter((th) => !th.classList.contains('under')).map((th) => th.getBoundingClientRect().right)) - heads.at(-1)!.getBoundingClientRect().left
        if (over > 1.02) wrong.push(`${over.toFixed(2)} px at ${left}, letters ${space.toFixed(2)} px apart`)
      }
    }
    return wrong.slice(0, 5)
  })
  expect(cut).toEqual([])
})
