import { expect, test, type Page } from '@playwright/test'
import { startSimServer } from '../scripts/sim-server.mjs'
import { expectConnected, launch, panel, showTab, type Launched } from './app'
import { dropProxy } from './dropProxy'

// What Positions and the watchlist show is chosen with the same Columns button as in the option chain.
let a: Launched
test.afterEach(async () => a?.close())

const heads = (page: Page) => panel(page, 'positions').locator('th').allTextContents()
const cells = async (page: Page, symbol: string) => {
  const p = panel(page, 'positions')
  const [names, texts] = [await heads(page), await p.locator('tbody tr', { has: page.locator(`td.sym[title="${symbol}"]`) }).locator('td').allTextContents()]
  return Object.fromEntries(names.map((n, i) => [n, texts[i]]))
}
const openColumns = async (page: Page, kind: string) => {
  await panel(page, kind).getByRole('button', { name: 'Columns' }).click()
  return page.locator('.col-menu')
}
/** The watchlist's columns that are drawn, with their places. */
const drawn = (page: Page) => panel(page, 'watchlist').locator('canvas.grid-canvas').evaluate((el: any) => el.__grid.columns() as { id: string; x: number; w: number }[])
const ids = async (page: Page) => (await drawn(page)).map((c) => c.id)

/**
 * The same width on every screen: how wide a panel starts depends on it. Back once the panel is drawn at it: it is
 * measured with one frame and drawn with the next, and on a busy Mac a single frame can take more than 100 ms.
 */
const setWidth = (page: Page, kind: string, px: number) =>
  panel(page, kind).locator('.panel').evaluate(async (el, px) => {
    el.style.width = `${px}px`
    for (let frame = 0; frame < 3; frame++) await new Promise((ok) => requestAnimationFrame(ok))
  }, px)

/** Narrow the watchlist until `gone` has no room, and say what is still drawn. Where that is depends on the font: a Mac's is wider. */
async function narrowUntil(page: Page, gone: string) {
  for (let px = 500; px > 100; px -= 10) {
    await setWidth(page, 'watchlist', px)
    const left = await ids(page)
    if (!left.includes(gone)) return left
  }
}

const DEFAULTS = ['Symbol', 'Qty', 'Value', 'Open P/L', 'Day P/L', 'Avg', 'Mark', 'Δ', '']

test('a choice for Positions applies in every window at once and is there after a restart', async () => {
  a = await launch()
  let { page } = a
  await expectConnected(page)
  await showTab(page, 'Positions')
  const pop = (await Promise.all([a.app.waitForEvent('window'), page.evaluate(() => window.tasty.popout({ component: 'positions', params: { link: 'none' } }, 200, 200))]))[0]
  await expect(panel(pop, 'positions').locator('tbody tr').first()).toBeVisible()
  for (const w of [page, pop]) expect(await heads(w)).toEqual(DEFAULTS)

  const menu = await openColumns(page, 'positions')
  // always there: nothing to choose
  await expect(menu.getByText(/^(Symbol|Close)$/)).toHaveCount(0)
  await menu.getByLabel('Average price').uncheck()
  await expect(menu.getByLabel('Market value')).toBeChecked()
  for (const name of ['Days to expiration', 'Theta']) await menu.getByLabel(name).check()
  const chosen = ['Symbol', 'Qty', 'DTE', 'Value', 'Open P/L', 'Day P/L', 'Mark', 'Δ', 'Theta', '']
  for (const w of [page, pop]) await expect.poll(() => heads(w)).toEqual(chosen)
  await page.keyboard.press('Escape')

  // each number stands under its heading, and moves with the market
  const num = (s: string) => Number(s.replaceAll(',', ''))
  const spy = await cells(page, 'SPY')
  expect(spy).toMatchObject({ Qty: '-50', DTE: '—', Theta: '—' })
  expect(num(spy.Value)).toBeCloseTo(num(spy.Mark) * -50, 0)
  expect((await cells(page, '/ESH7')).Value).toBe('—')
  const put = panel(page, 'positions').locator('tbody tr', { hasText: 'NVDA' })
  await expect(put.locator('td').nth(2)).toHaveText(/^\d+$/)
  await expect(put.locator('td').nth(chosen.indexOf('Value'))).toHaveText(/^-[\d,]+\.\d\d$/)
  // a short option earns as the days go by
  await expect(put.locator('td').nth(8)).toHaveText(/^\d+\.\d\d$/)
  const value = panel(page, 'positions').locator('tbody tr', { hasText: 'SPY' }).locator('td').nth(chosen.indexOf('Value'))
  const seen = new Set<string>()
  await expect.poll(async () => seen.add((await value.textContent())!).size, { timeout: 15_000 }).toBeGreaterThan(2)

  // the price's own move since the market's previous close, also where the position has another
  await (await openColumns(page, 'positions')).getByLabel('Day change %').check()
  await expect
    .poll(async () => {
      const prev = await page.evaluate(async () => (await window.tasty.init()).boot.quotes.find(([s]) => s === 'SPY')?.[1].prevClose)
      const now = await cells(page, 'SPY')
      return Math.abs(Number(now['Chg %'].replace('%', '')) - (num(now.Mark) / prev! - 1) * 100)
    })
    .toBeLessThan(0.02)
  await menu.getByLabel('Day change %').uncheck()
  await menu.getByLabel('Market value').uncheck()
  await page.keyboard.press('Escape')

  await page.waitForTimeout(1000) // the write to the server is debounced
  const { home, server } = a
  await a.close({ keepHome: true, keepServer: true })
  a = await launch({ home, server })
  try {
    await expect.poll(() => a.app.windows().length).toBe(2)
    for (const w of a.app.windows()) {
      if (!(await panel(w, 'positions').count())) await showTab(w, 'Positions')
      await expect.poll(() => heads(w)).toEqual(chosen.filter((name) => name !== 'Value'))
      if (await w.locator('[data-panel="watchlist"]').count()) page = w
    }
    await (await openColumns(page, 'positions')).getByRole('button', { name: 'Reset' }).click()
    for (const w of a.app.windows()) await expect.poll(() => heads(w)).toEqual(DEFAULTS)
  } finally {
    await a.close()
    await server.stop()
  }
})

test('Reset without a connection is still there after a restart that finds the server again', async () => {
  const server = await startSimServer()
  const proxy = await dropProxy(server)
  try {
    a = await launch({ server, permissions: false, env: proxy.env() })
    let { page } = a
    await expectConnected(page)
    await showTab(page, 'Positions')
    await (await openColumns(page, 'positions')).getByLabel('Days to expiration').check()
    await page.keyboard.press('Escape')
    await setWidth(page, 'watchlist', 370)
    await (await openColumns(page, 'watchlist')).getByLabel('Bid', { exact: true }).uncheck()
    await page.keyboard.press('Escape')
    await page.waitForTimeout(1000)
    proxy.cut()
    await page.evaluate(() => void window.tasty.reconnectServer())
    await expect(page.locator('.statusbar .conn', { hasText: 'Server' })).not.toHaveClass(/conn-connected/)
    for (const kind of ['positions', 'watchlist']) {
      await (await openColumns(page, kind)).getByRole('button', { name: 'Reset' }).click()
      await page.keyboard.press('Escape')
    }
    await expect.poll(() => heads(page)).toEqual(DEFAULTS)
    await page.waitForTimeout(1000)
    const { home } = a
    await a.close({ keepHome: true })
    proxy.restore()
    a = await launch({ home, server })
    page = a.page
    await expectConnected(page)
    await showTab(page, 'Positions')
    await page.waitForTimeout(1500) // the server's saved state has arrived
    expect(await heads(page)).toEqual(DEFAULTS)
    await setWidth(page, 'watchlist', 370)
    await expect.poll(() => ids(page)).toContain('bid')
  } finally {
    await a?.close()
    await proxy.stop()
    await server.stop()
  }
})

test('with more columns than fit, the symbol and Close stay in view and only whole numbers show between them', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  await showTab(page, 'Positions')
  const pos = panel(page, 'positions')
  const menu = await openColumns(page, 'positions')
  // where all of them fit every heading shows, however often the panel is measured
  const hidden = () => pos.locator('th').evaluateAll((all) => all.filter((th) => th.classList.contains('under') || getComputedStyle(th).visibility !== 'visible').map((th) => th.textContent))
  for (const px of [780, 770, 760, 750]) {
    await setWidth(page, 'positions', px)
    expect(await hidden(), `${px} px`).toEqual([])
  }
  await expect(menu.getByText('no room')).toHaveCount(0)
  for (const box of await menu.getByRole('checkbox').all()) await box.check()
  await setWidth(page, 'positions', 420)
  await expect(menu.getByText('no room')).not.toHaveCount(0)
  await expect(menu).toContainText('Scroll sideways to see them all')
  await page.keyboard.press('Escape')

  for (const look of ['graphite', 'workstation']) {
    await page.evaluate((look) => (document.documentElement.dataset.look = look), look)
    const seen = await pos.locator('.scroll').evaluate(async (box) => {
      const frame = () => new Promise((ok) => requestAnimationFrame(ok))
      const shown = new Set<number>()
      const wrong: string[] = []
      for (let left = 0; ; left += 7) {
        box.scrollLeft = left
        await frame()
        await frame()
        const view = box.getBoundingClientRect()
        for (const tr of box.querySelectorAll<HTMLTableRowElement>('tbody tr:not(.group-row)')) {
          const at = [...tr.cells].map((td) => td.getBoundingClientRect())
          const last = at.length - 1
          // 3 px either way: less than the padding of a cell
          if (Math.abs(at[0].left - view.left) > 1.5 || Math.abs(at[last].right - view.left - box.clientWidth) > 1) wrong.push(`ends at ${left}`)
          for (let i = 1; i < last; i++) {
            const visible = getComputedStyle(tr.cells[i]).visibility === 'visible'
            const clear = at[i].left >= at[0].right - 3 && at[i].right <= at[last].left + 3
            if (visible && !clear) wrong.push(`${i} is cut at ${left}`)
            if (visible) shown.add(i)
            else if (at[i].left > at[0].right + 3 && at[i].right < at[last].left - 3) wrong.push(`${i} is missing at ${left}`)
          }
        }
        if (left >= box.scrollWidth - box.clientWidth) return { shown: shown.size, wrong: wrong.slice(0, 5) }
      }
    })
    expect(seen, look).toEqual({ shown: 14, wrong: [] })
  }
  await pos.locator('tbody tr', { hasText: 'SPY' }).getByRole('button', { name: 'Close' }).click()
  await expect(panel(page, 'ticket').locator('label', { hasText: 'Quantity' }).locator('input')).toHaveValue('50')
})

test('in the smallest window Positions shows Value and P/L, and says how many columns there still are to the side', async () => {
  a = await launch()
  await expectConnected(a.page)
  const [pop] = await Promise.all([a.app.waitForEvent('window'), a.page.evaluate(() => window.tasty.popout({ component: 'positions', params: { link: 'none' } }, 200, 200))])
  await (await a.app.browserWindow(pop)).evaluate((w) => w.setSize(480, 380))
  await pop.waitForFunction(() => innerWidth === 480)
  const pos = panel(pop, 'positions')
  await expect(pos.locator('tbody tr').first()).toBeVisible()
  const over = pos.locator('th').last()
  const said = () => over.evaluate((th) => Number(th.dataset.more ?? 0))
  const hidden = () => pos.locator('th.under').count()
  for (const look of ['graphite', 'workstation', 'terminal', 'daylight']) {
    await a.page.evaluate((l) => window.tasty.setLook(l as any), look)
    await expect(pop.locator('html')).toHaveAttribute('data-look', look)
    await pos.locator('.positions-list').evaluate((el) => (el.scrollLeft = 0))
    for (const head of ['Value', 'Open P/L', 'Day P/L']) await expect(pos.locator('th', { hasText: head }), look).not.toHaveClass(/under/)
    await expect.poll(async () => (await said()) - (await hidden()), look).toBe(0)
    // a Mac's font is narrow enough in Workstation for all of them to fit
    expect((await said()) > 0, look).toBe(await pos.locator('.positions-list').evaluate((el) => el.scrollWidth > el.clientWidth))
    // each click shows the next ones, until none is left
    for (let left = await said(); left; left = await said()) {
      await over.click()
      await expect.poll(said, look).toBeLessThan(left)
    }
    await expect(pos.locator('th', { hasText: 'Δ' })).not.toHaveClass(/under/)
    await expect(pos.locator('tbody').getByRole('button', { name: 'Close' }).first()).toBeInViewport({ ratio: 1 })
  }
})

test('zoomed out, a click on how many columns there still are always ends with none left and the last one in view', async () => {
  a = await launch()
  const { app, page } = a
  await expectConnected(page)
  await expect(panel(page, 'positions').locator('tbody tr').first()).toBeVisible()
  const win = await app.browserWindow(page)
  const zoomTo = async (level: number) => {
    await win.evaluate((w, level) => w.webContents.setZoomLevel(level), level)
    await expect.poll(() => win.evaluate((w) => w.webContents.getZoomLevel())).toBe(level)
  }
  try {
    for (const look of ['graphite', 'workstation', 'terminal', 'daylight'])
      for (const steps of [2, 5]) {
        await page.evaluate((l) => window.tasty.setLook(l as any), look)
        await expect(page.locator('html')).toHaveAttribute('data-look', look)
        await zoomTo(-steps / 2)
        const wrong = await panel(page, 'positions').locator('.positions-list').evaluate(async (box) => {
          const painted = () => new Promise((ok) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(ok))))
          const wrong: string[] = []
          for (let px = 160; px < 430; px += 12.3) {
            box.closest<HTMLElement>('.panel')!.style.width = `${px}px`
            box.scrollLeft = 0
            await painted()
            const heads = [...box.querySelectorAll<HTMLElement>('thead th')]
            const [last, close] = heads.slice(-2)
            for (let i = 0; i < heads.length && close.dataset.more; i++) {
              close.click()
              await painted()
            }
            const cell = box.querySelector('tbody tr:not(.group-row)')!.children[heads.length - 2]
            const over = last.getBoundingClientRect().right - close.getBoundingClientRect().left
            if (close.dataset.more || getComputedStyle(cell).visibility !== 'visible' || over > 2) wrong.push(`${px.toFixed(1)} px: +${close.dataset.more ?? 0}, ${over.toFixed(2)} px over`)
          }
          return wrong
        })
        expect(wrong, `${look}, ${steps} steps out`).toEqual([])
      }
  } finally {
    // Chromium keeps the zoom for the next app that starts
    await zoomTo(0)
  }
})

test("the watchlist shows the chosen columns, says which have no room, and a click still hits what is drawn", async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  const wl = panel(page, 'watchlist')
  const before = ['sym', 'last', 'chg', 'pct', 'bid', 'ask', 'act']
  const menu = await openColumns(page, 'watchlist')
  await setWidth(page, 'watchlist', 500)
  await expect.poll(() => ids(page)).toEqual(before)
  await expect(menu.getByText('no room')).toHaveCount(3)
  for (const name of ['Bid', 'Ask', 'Change']) await menu.getByLabel(name, { exact: true }).uncheck()
  await expect.poll(() => ids(page)).toEqual(['sym', 'last', 'pct', 'vol', 'high', 'low', 'act'])
  await expect(menu.getByText('no room')).toHaveCount(0)
  expect(await narrowUntil(page, 'high')).toEqual(['sym', 'last', 'pct', 'vol', 'act'])
  await expect(menu.getByText('no room')).toHaveCount(2)
  await expect(menu).toContainText('Widen the panel to see them all')
  await page.keyboard.press('Escape')

  // all of it in view: the panel itself is about this wide on the smallest screen
  await setWidth(page, 'watchlist', 270)
  const canvas = wl.locator('canvas.grid-canvas')
  const rows = () => canvas.evaluate((el: any) => el.__grid.rowCount() as number)
  const symbol = await canvas.evaluate((el: any) => el.__grid.getRow(2).symbol as string)
  const cols = await drawn(page)
  const [number, act] = cols.slice(-2)
  expect(act.id).toBe('act')
  const y = 24 + 2.5 * 22
  const n = await rows()
  await canvas.click({ position: { x: number.x + number.w - 2, y } })
  await expect(panel(page, 'ticket').locator('.symbol-input input')).toHaveValue(symbol)
  expect(await rows()).toBe(n)
  await canvas.click({ position: { x: act.x + 4, y } })
  await expect.poll(rows).toBe(n - 1)

  await page.waitForTimeout(1000)
  await page.reload()
  await expectConnected(page)
  await openColumns(page, 'watchlist')
  await setWidth(page, 'watchlist', 500)
  await expect.poll(() => ids(page)).toEqual(['sym', 'last', 'pct', 'vol', 'high', 'low', 'act'])
  await menu.getByRole('button', { name: 'Reset' }).click()
  await expect.poll(() => ids(page)).toEqual(before)
})

test('the watchlist header is one line in a new desk in every look, and every button has a name and can be reached at any width', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  const bar = panel(page, 'watchlist').locator('.toolbar')
  const buttons = ['Price alert', 'Columns', 'Import', 'Rename this list', 'Delete this list']
  for (const look of ['graphite', 'workstation', 'terminal', 'daylight'] as const) {
    await page.evaluate((l) => window.tasty.setLook(l), look)
    await expect(page.locator('html')).toHaveAttribute('data-look', look)
    // as wide as a new desk makes it (seedDefault in App.tsx)
    await setWidth(page, 'watchlist', 380)
    const middles = await bar.locator('select, input, button').evaluateAll((all) => all.map((el) => el.getBoundingClientRect()).map((r) => (r.top + r.bottom) / 2))
    expect(middles).toHaveLength(8)
    expect(Math.max(...middles) - Math.min(...middles), look).toBeLessThan(2)
    for (const px of [380, 180, 160]) {
      await setWidth(page, 'watchlist', px)
      // a click that would only be allowed on what is in sight and not covered
      for (const name of buttons) await bar.getByRole('button', { name, exact: true }).click({ trial: true })
    }
  }
  await bar.getByRole('button', { name: 'Columns', exact: true }).focus()
  await page.keyboard.press('Enter')
  await expect(page.locator('.col-menu')).toBeVisible()
})
