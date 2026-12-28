import { expect, test, type Page } from '@playwright/test'
import { EVT } from '../src/shared/ipc'
import { expectConnected, launch, panel, pickSymbol, placeOrder, type Launched } from './app'

// Faults that only a sitting at a real Mac showed. What the system itself does there (a trackpad's swipe, the
// question whether the app may notify) no test can bring about: here is what the app has to do for it.

let a: Launched
test.afterEach(async () => {
  await a?.close()
})

async function open(group: number, ...panels: string[]) {
  a = await launch()
  await expectConnected(a.page)
  for (const name of panels) {
    await a.page.locator('.dv-actions button[title="Add panel"]').nth(group).click()
    await a.page.locator('.add-menu').getByText(name, { exact: true }).click()
  }
  return a.page
}
/** What a menu shortcut does, by the name of its item: keys pressed in a test never reach the menu. */
const menu = async (label: string) =>
  (await a.app.browserWindow(a.page)).evaluate((window, label) => {
    const { Menu } = process.getBuiltinModule('node:module').createRequire(process.cwd() + '/')('electron')
    Menu.getApplicationMenu().items.flatMap((m: any) => m.submenu?.items ?? []).find((i: any) => i.label === label).click({}, window, window.webContents)
  }, label)
const frame = (page: Page) => page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))))

async function tapeOf(page: Page) {
  const tape = panel(page, 'timesales')
  await pickSymbol(tape, 'AAPL')
  const canvas = tape.locator('canvas')
  await expect(canvas).toBeVisible({ timeout: 20_000 })
  await a.server.stop()
  const win = await a.app.browserWindow(page)
  let price = 1000
  return {
    list: tape.locator('.grid-scroll'),
    newest: tape.locator('.tape-newest'),
    /** the price in the first row, counted from the last trade: 0 is the newest one */
    top: () => canvas.evaluate((el: any, last) => last - el.__tape.top().price, price - 1),
    trades: async (n: number) => {
      const items = Array.from({ length: n }, () => ({ time: Date.now(), price: price++, size: 5, bid: 0, ask: 0, side: 'BUY', exchange: 'Q' }))
      await win.evaluate((w, { channel, data }) => w.webContents.send(channel, data), { channel: EVT.timesales, data: { symbol: 'AAPL', items } })
      await page.waitForTimeout(150)
    }
  }
}

test('Time & Sales runs on when a shortcut opens it after a plain key', async () => {
  const page = await open(0, 'Time & Sales')
  const { list, newest, top, trades } = await tapeOf(page)
  await trades(200)
  await page.locator('.dv-tab', { hasText: 'Watchlist' }).click()
  await expect(list).toBeHidden()
  await page.keyboard.press('ArrowDown')
  await menu('Time && Sales')
  await expect(list).toBeFocused()
  await frame(page)
  await trades(3)
  await expect(newest).toHaveCount(0)
  expect(await list.evaluate((el) => el.scrollTop)).toBe(0)
  expect(await top()).toBe(0)
})

test('Time & Sales keeps the place of a reader behind another tab, and its banner goes to the very newest trade', async () => {
  const page = await open(0, 'Time & Sales')
  const { list, newest, top, trades } = await tapeOf(page)
  await trades(200)
  await list.evaluate((el) => (el.scrollTop = 600))
  await expect(newest).toBeVisible()
  const read = await top()
  await page.locator('.dv-tab', { hasText: 'Watchlist' }).click()
  await trades(5)
  await page.locator('.dv-tab', { hasText: 'T&S' }).click()
  await expect(newest).toContainText('5 new trades')
  expect(await top()).toBe(read + 5)
  expect(await list.evaluate((el) => el.scrollTop)).toBe(600)

  // back at the top without a word from the browser, as it does with a list it lays out anew
  await list.evaluate((el) => {
    el.addEventListener('scroll', (e) => e.stopImmediatePropagation(), { capture: true, once: true })
    el.scrollTop = 0
  })
  await frame(page)
  await newest.click()
  await trades(1)
  await expect(newest).toHaveCount(0)
  expect(await top()).toBe(0)
})

test('the chosen expiration is pinned right at the edge, and the others fade beside it', async () => {
  const page = await open(0, 'Option Chain')
  const chain = panel(page, 'chain')
  await pickSymbol(chain, 'AAPL')
  const strip = chain.locator('.exp-strip')
  await expect(strip.locator('button.on')).toBeVisible({ timeout: 20_000 })
  await strip.locator('button').first().click()
  const at = (left: number) =>
    strip.evaluate(async (el, left) => {
      el.scrollLeft = left
      await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))
      const [box, on] = [el.getBoundingClientRect(), el.querySelector('.on')!]
      const px = (name: string) => Math.round(parseFloat(getComputedStyle(el).getPropertyValue(name)))
      return { from: Math.round(on.getBoundingClientRect().left - box.left), whole: px('--pin-left') === Math.round(on.getBoundingClientRect().width), fade: px('--cut-left') }
    }, left)
  for (const left of [6, 14, 40, 300]) expect(await at(left)).toEqual({ from: 0, whole: true, fade: Math.min(24, left) })
  expect(await at(0)).toMatchObject({ from: 0, fade: 0 })
})

test('nothing that scrolls is left out by the size of its panel in a way that ends a swipe in it', async () => {
  const page = await open(0, 'Option Chain')
  const chain = panel(page, 'chain')
  await pickSymbol(chain, 'AAPL')
  const strip = chain.locator('.exp-strip')
  await expect(strip.locator('button.on')).toBeVisible({ timeout: 20_000 })
  // On a Mac a swipe ends at the next live figure in the panel if a container query could take the scrolling box itself
  // out with display: none, whether it does or not. Only real trackpad events show that, so the rules are looked at.
  const risky = () => page.evaluate(() => {
    const found: string[] = []
    const look = (rules: CSSRuleList, sized: boolean) => {
      for (const rule of rules) {
        if (rule instanceof CSSStyleRule && sized && rule.style.display === 'none')
          for (const el of document.querySelectorAll(rule.selectorText)) if (/auto|scroll/.test(getComputedStyle(el).overflow)) found.push(rule.selectorText)
        if ('cssRules' in rule) look(rule.cssRules as CSSRuleList, sized || rule instanceof CSSContainerRule)
      }
    }
    for (const sheet of document.styleSheets) look(sheet.cssRules, false)
    return found
  })
  expect(await risky()).toEqual([])
  const short = (height: string) => strip.evaluate((el, height) => (el.closest<HTMLElement>('.panel')!.style.height = height), height)
  // in a low and narrow panel the figures above are one row that scrolls sideways too, and in the lowest they take no room
  const figures = chain.locator('.opt-header')
  await strip.evaluate((el) => (el.closest<HTMLElement>('.panel')!.style.width = '700px'))
  await short('340px')
  await expect(figures).toHaveCSS('overflow-x', 'auto')
  expect(await risky()).toEqual([])
  await short('180px')
  await expect(figures).toBeHidden()
  expect(await figures.evaluate((el) => el.getBoundingClientRect().height)).toBe(0)
  await strip.evaluate((el) => (el.closest<HTMLElement>('.panel')!.style.width = ''))
  // a panel too short for the strip has the choice in its toolbar instead, and the strip takes no room and no focus
  await short('220px')
  await expect(chain.locator('.exp-pick')).toBeVisible()
  await expect(strip.locator('button.on')).toBeHidden()
  expect(await strip.evaluate((el) => [el.getBoundingClientRect().height, (el.querySelector<HTMLElement>('.on')!.focus(), el.contains(document.activeElement))])).toEqual([0, false])
  await short('')
  await expect(strip.locator('button.on')).toBeVisible()
  await expect(chain.locator('.exp-pick')).toBeHidden()
})

test('Control held on the surface: the drag and the release are the menu’s, and turn nothing', async () => {
  const page = await open(0, 'Vol Surface')
  const surface = panel(page, 'surface')
  await page.evaluate(async () => {
    const aapl = await window.tasty.resolve('AAPL')
    for (const c of ['red', 'green', 'blue', 'yellow', 'purple'] as const) void window.tasty.setLink(c, aapl)
  })
  const canvas = surface.locator('.vs-main canvas')
  await expect(surface.locator('[data-testid="vol-readout"] [data-field="iv"]')).toContainText(/\d+\.\d/, { timeout: 30_000 })
  const pose = () => canvas.evaluate((c: any) => JSON.stringify(c.__stage.current.pose))
  const before = await pose()
  const box = (await canvas.boundingBox())!
  const from = { x: box.x + box.width / 2, y: box.y + box.height / 3 }
  await page.mouse.move(from.x, from.y)
  await page.keyboard.down('Control')
  await page.mouse.down()
  // what a Mac says right after such a press
  await canvas.evaluate((el, { x, y }) => el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: x, clientY: y, ctrlKey: true })), from)
  const copy = page.getByRole('menu').locator('.ctx-item', { hasText: 'Copy symbol' })
  await expect(copy).toBeVisible()
  await page.waitForTimeout(350) // a release right after the press leaves the menu open
  const to = (await copy.boundingBox())!
  await page.mouse.move(to.x + 20, to.y + to.height / 2, { steps: 8 })
  await page.mouse.up()
  await page.keyboard.up('Control')
  await expect(page.getByRole('menu')).toHaveCount(0)
  expect(await a.app.evaluate(({ clipboard }) => clipboard.readText())).toBe('AAPL')
  expect(await pose()).toBe(before)
})

test('every canvas is as sharp as the screen the window comes to', async () => {
  const page = await open(0, 'Option Chain', 'Time & Sales', 'Vol Surface')
  const shown = { watchlist: '.grid-canvas', chart: 'canvas', chain: '.grid-canvas, .quote-head', timesales: '.grid-canvas', surface: '.vs-main canvas' }
  const cdp = await page.context().newCDPSession(page)
  const size = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }))
  const usual = await page.evaluate(() => devicePixelRatio)
  const other = usual * 2
  const screen = async (deviceScaleFactor: number) => {
    // One such screen after another goes unnoticed by the page: only the first, and the way back, are as in life.
    if (deviceScaleFactor === usual) await cdp.send('Emulation.clearDeviceMetricsOverride')
    else await cdp.send('Emulation.setDeviceMetricsOverride', { ...size, deviceScaleFactor, mobile: false })
    await expect.poll(() => page.evaluate(() => devicePixelRatio)).toBe(deviceScaleFactor)
  }
  const density = (kind: keyof typeof shown) =>
    panel(page, kind).locator(shown[kind]).evaluateAll((all) => all.map((c) => Math.round(((c as HTMLCanvasElement).width / c.getBoundingClientRect().width) * 10) / 10))
  for (const [kind, name] of [['watchlist', 'Watchlist'], ['chart', 'Chart'], ['chain', 'Option Chain'], ['timesales', 'Time && Sales'], ['surface', 'Vol Surface']] as const) {
    await menu(name)
    if (kind === 'chain' || kind === 'timesales') await pickSymbol(panel(page, kind), 'AAPL')
    await expect(panel(page, kind).locator(shown[kind]).first()).toBeVisible({ timeout: 20_000 })
    for (const n of [other, usual]) {
      await screen(n)
      await expect.poll(async () => [...new Set(await density(kind))], { message: `${kind} at ${n}x` }).toEqual([n])
    }
  }
})

test('Select All marks nothing without a field, and all of the text inside one', async () => {
  const page = await open(0)
  const ticket = panel(page, 'ticket')
  await pickSymbol(ticket, 'AAPL')
  const qty = ticket.locator('[data-quantity]')
  await qty.fill('37')
  // what became of an order can be selected and copied: only with such text about is there a whole page to select
  await ticket.getByRole('button', { name: 'Review' }).click()
  await ticket.getByRole('button', { name: /^Send/ }).click()
  await ticket.getByText(/^(Sent|Filled)/).first().waitFor()
  const win = await a.app.browserWindow(page)
  const all = async () => {
    await win.evaluate((w) => w.webContents.selectAll())
    await page.waitForTimeout(200)
    // all of a page has no text of its own: what is in its fields is marked all the same
    return page.evaluate(() => (getSelection()!.type === 'Range' ? getSelection()!.toString() || 'the page' : ''))
  }
  await qty.blur()
  expect(await all()).toBe('')
  await panel(page, 'watchlist').locator('.grid-scroll').focus()
  expect(await all()).toBe('')
  await qty.focus()
  expect(await all()).toBe('37')
})

test('a right-click beside a dialog closes it and nothing more', async () => {
  const page = await open(0)
  const ticket = panel(page, 'ticket')
  await pickSymbol(ticket, 'AAPL')
  await ticket.locator('[data-quantity]').fill('37')
  const list = (await panel(page, 'watchlist').locator('.grid-canvas').boundingBox())!
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await expect(page.getByRole('dialog', { name: 'Settings' })).toBeVisible()
  await page.mouse.click(list.x + 60, list.y + 40, { button: 'right' })
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await page.waitForTimeout(200)
  await expect(page.getByRole('menu')).toHaveCount(0)
  await expect(ticket.locator('[data-quantity]')).toHaveValue('37')
  // and the next one is the list's own again
  await page.mouse.click(list.x + 60, list.y + 40, { button: 'right' })
  await expect(page.getByRole('menu')).toBeVisible()
})

test('a list that fits its panel does not scroll, at any zoom', async () => {
  const page = await open(0)
  const win = await a.app.browserWindow(page)
  const list = panel(page, 'watchlist').locator('.grid-scroll')
  const zoomTo = (zoom: number) => win.evaluate((w, zoom) => w.webContents.setZoomLevel(zoom), zoom)
  try {
    for (const zoom of [-1, -0.5, 0.5]) {
      await zoomTo(zoom)
      const scrolled = await list.evaluate(async (el) => {
        const at: string[] = []
        el.style.flex = 'none'
        for (let i = 0; i < 20; i++) {
          el.style.height = `${400 + i * 0.37}px`
          await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))
          el.scrollTop = 10
          if (el.scrollTop) at.push(el.style.height)
          el.scrollTop = 0
        }
        return at
      })
      expect(scrolled, `zoom ${zoom}`).toEqual([])
    }
  } finally {
    // Chromium keeps the zoom for the next app that starts
    await zoomTo(0)
  }
})

const asked = () => a.app.evaluate(() => (globalThis as any).__tastyTest.news.asked() as boolean)

test('a Mac is asked for its notifications with the first price alert that is set, not with one that is refused', async () => {
  const page = await open(0)
  const set = (price: number) => page.evaluate((price) => (window as any).tasty.addAlert({ symbol: 'MSFT', instrumentType: 'Equity', streamerSymbol: 'MSFT', price }).then(() => true, () => false), price)
  expect(await set(-1)).toBe(false)
  expect(await asked()).toBe(false)
  expect(await set(5000)).toBe(true)
  expect(await asked()).toBe(true)
})

test('a Mac is asked for its notifications with the first order that goes out, not before', async () => {
  const page = await open(0)
  expect(await asked()).toBe(false)
  await placeOrder(page, { orderType: 'Limit', timeInForce: 'Day', price: 1, priceEffect: 'Debit', legs: [{ instrumentType: 'Equity', symbol: 'AAPL', quantity: 1, action: 'Buy to Open' }] } as any)
  expect(await asked()).toBe(true)
})
