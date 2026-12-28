import { expect, test, type Page } from '@playwright/test'
import { expectConnected, launch, panel, pickSymbol, type Launched } from './app'

let a: Launched
test.afterEach(async () => {
  await a?.close()
})

const lookOf = (page: Page) => page.evaluate(() => document.documentElement.dataset.look)
/** The colour most of a canvas has. */
const ground = (page: Page, canvas: string) =>
  page.locator(canvas).first().evaluate((el) => {
    const c = el as HTMLCanvasElement
    const d = c.getContext('2d')!.getImageData(0, Math.floor(c.height / 2), c.width, Math.floor(c.height / 2)).data
    const n = new Map<string, number>()
    for (let i = 0; i < d.length; i += 4) n.set(`${d[i]},${d[i + 1]},${d[i + 2]}`, (n.get(`${d[i]},${d[i + 1]},${d[i + 2]}`) ?? 0) + 1)
    return [...n].sort((x, y) => y[1] - x[1])[0][0]
  })

test('a look applies to every window at once, leaves a half-filled ticket and the open dialog alone, and is there after a restart', async () => {
  a = await launch()
  let { page } = a
  await expectConnected(page)
  expect(await lookOf(page)).toBe('graphite')

  const ticket = panel(page, 'ticket')
  await pickSymbol(ticket, 'AAPL')
  await ticket.getByRole('button', { name: 'Sell', exact: true }).click()
  const qty = ticket.locator('label', { hasText: 'Quantity' }).locator('input')
  const price = ticket.locator('.price-row input')
  await qty.fill('37')
  await price.fill('123.45')

  const opened = a.app.waitForEvent('window')
  await page.evaluate(() => window.tasty.popout({ component: 'orders', params: { link: 'none' } }, 200, 200))
  const pop = await opened
  await expect(panel(pop, 'orders')).toBeAttached()

  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Settings' })
  const watchlist = 'canvas[aria-label="Watchlist"]'
  for (const [name, back, light] of [
    ['Workstation', '0,0,0', false],
    ['Daylight', '255,255,255', true],
    ['Terminal', '0,0,0', false]
  ] as const) {
    await dialog.getByRole('radio', { name }).check()
    for (const w of [page, pop]) await expect.poll(() => lookOf(w)).toBe(name.toLowerCase())
    // the canvases have the new colours without a tick or a resize
    await expect.poll(() => ground(page, watchlist)).toBe(back)
    if (process.platform === 'darwin') expect(await a.app.evaluate(({ nativeTheme }) => nativeTheme.themeSource)).toBe(light ? 'light' : 'dark')
    // each preview keeps its own look
    expect(await dialog.locator('.lp').evaluateAll((all) => new Set(all.map((el) => getComputedStyle(el).getPropertyValue('--sell') + getComputedStyle(el).fontFamily)).size)).toBe(4)
    await expect(dialog).toBeVisible()
    await expect(qty).toHaveValue('37')
    await expect(price).toHaveValue('123.45')
  }
  await dialog.getByRole('button', { name: 'Close' }).click()
  await expect(dialog).toHaveCount(0)
  await expect(ticket.getByRole('button', { name: 'Sell', exact: true })).toHaveClass(/\bon\b/)

  const { home, server } = a
  await a.close({ keepHome: true, keepServer: true })
  a = await launch({ home, server })
  // set by the preload, before anything is painted: also there while the desk still loads
  expect(await lookOf(a.page)).toBe('terminal')
  await expect.poll(() => a.app.windows().length).toBe(2)
  for (const w of a.app.windows()) {
    await expect.poll(() => lookOf(w)).toBe('terminal')
    await expect(w.locator('[data-panel]').first()).toBeAttached()
    if (await w.locator(watchlist).count()) page = w
  }
  await expect.poll(() => ground(page, watchlist)).toBe('0,0,0')
  await server.stop()
})

test('a click picks the row that is drawn there, in the look with the tightest rows', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  await page.evaluate(() => window.tasty.setLook('workstation'))
  await expect.poll(() => lookOf(page)).toBe('workstation')
  const canvas = page.locator('canvas[aria-label="Watchlist"]')
  const names = await canvas.evaluate((el: any) => [0, 1, 2, 3].map((r) => el.__grid.getRow(r)?.symbol as string))
  const [head, row] = await page.evaluate(() => ['--grid-head', '--grid-row'].map((t) => parseFloat(getComputedStyle(document.documentElement).getPropertyValue(t))))
  for (const i of [0, 3]) {
    await canvas.click({ position: { x: 30, y: head + row * i + row - 2 } })
    await expect(panel(page, 'chart').locator('.symbol-input input').first()).toHaveValue(names[i])
  }
})
