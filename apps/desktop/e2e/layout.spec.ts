import { expect, test, type Locator, type Page } from '@playwright/test'
import { expectConnected, launch, panel, pickSymbol, type Launched } from './app'

// The desk stays readable, and every control reachable, at any supported window size.
let a: Launched
test.afterEach(async () => a?.close())

async function resize(w: number, h: number) {
  await a.app.evaluate(({ BrowserWindow }, s) => BrowserWindow.getAllWindows()[0]!.setContentSize(s[0]!, s[1]!), [w, h])
  await expect.poll(() => a.page.evaluate(() => [innerWidth, innerHeight])).toEqual([w, h])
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

// macOS usually has overlay scrollbars and Linux classic ones: force each.
for (const kind of ['classic', 'overlay'])
  test(`Watchlist and tape keep their numbers with ${kind} scrollbars`, async () => {
    a = await launch()
    const { page } = a
    await expectConnected(page)
    const w = kind === 'classic' ? 15 : 0
    await page.addStyleTag({ content: `.grid-scroll::-webkit-scrollbar{width:${w}px;height:${w}px}.grid-scroll::-webkit-scrollbar-thumb{background:#555}` })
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
  for (const [w, h] of [[1024, 680], [720, 520], [480, 380], [320, 200]] as const) {
    await resize(w, h)
    const bar = page.locator('.statusbar')
    for (const l of [bar.locator('.env'), bar.getByLabel('Account', { exact: true }), page.locator('.agents-btn'), page.getByRole('button', { name: 'Lock Tasty Desk' }), page.locator('.titlebar .acct')])
      expect(await reachable(l), `${await l.getAttribute('class')} at ${w}x${h}`).toBe(true)
    for (const dot of await bar.locator('.conn i').all()) expect(await reachable(dot), `connection dot at ${w}`).toBe(true)
    if (w >= 480) for (const b of await panel(page, 'chart').locator('.toolbar .seg').first().locator('button').all()) expect(await reachable(b), `${await b.textContent()} at ${w}`).toBe(true)
    // Each number in the top strip is whole or not there at all.
    const cut = await page.locator('.titlebar .kvs').evaluate((box) => {
      const b = box.getBoundingClientRect()
      return [...box.children].filter((k) => {
        const r = k.getBoundingClientRect()
        return r.top < b.bottom && (r.left < b.left - 0.5 || r.right > b.right + 0.5)
      }).length
    })
    expect(cut, `cut numbers at ${w}`).toBe(0)
    if (w >= 480) await expect(page.locator('.titlebar .kv').first()).toBeInViewport({ ratio: 1 })
  }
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

test('CHG and % never run together in a narrow Watchlist', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  const cols = () => page.locator('canvas[aria-label="Watchlist"]').evaluate((c: any) => c.__grid.columns() as { id: string; x: number; w: number }[])
  for (const [w, h] of [[1150, 348], [720, 520], [480, 380]] as const) {
    await resize(w, h)
    // The columns fill the grid once the dock has settled at its new width.
    let width = 0
    await expect
      .poll(async () => {
        width = await page.locator('canvas[aria-label="Watchlist"]').evaluate((c) => c.clientWidth)
        const last = (await cols()).at(-1)!
        return Math.abs(last.x + last.w - width) <= 1
      })
      .toBe(true)
    // "+0.90%" at 12px is about 47px: with its gutter a column needs 55 at the very least.
    for (const c of await cols()) if (c.id !== 'act' && c.id !== 'sym') expect(c.w, `${c.id} at ${width}px`).toBeGreaterThanOrEqual(c.id === 'pct' ? 55 : 44)
    expect((await cols()).map((c) => c.id)).toContain('last')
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
})

test('no blue in the link groups, and the hints can be read', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  const orders = panel(page, 'watchlist')
  await orders.locator('.link-picker > button').click()
  // The stored id is still "blue", so saved desks keep their groups.
  await orders.locator('.link-menu').getByRole('button', { name: 'white' }).click()
  const dot = orders.getByRole('button', { name: 'Link group white' })
  await expect(dot).toHaveClass(/link-blue/)
  const [r, g, b] = await dot.evaluate((el) => getComputedStyle(el).backgroundColor.match(/\d+/g)!.map(Number))
  expect(Math.max(r!, g!, b!) - Math.min(r!, g!, b!)).toBeLessThan(10)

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
