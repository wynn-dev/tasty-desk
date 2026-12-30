import { expect, test, type Page } from '@playwright/test'
import { ERR, SYNC_LIMITS, type RpcError, type TastyDeskClient } from '@tasty-desk/protocol'
import { nameOfSymbol } from '@tasty-desk/core/symbols'
import { dropProxy } from './dropProxy'
import { startSimServer, type SimServer } from '../scripts/sim-server.mjs'
import { expectConnected, launch, pairPhone, panel, pickSymbol, type Launched } from './app'

// The everyday handling of a watchlist: finding what was added, sorting, an order of one's own,
// a new name, and taking a change back.

let a: Launched | undefined
let server: SimServer | undefined
let phone: TastyDeskClient | undefined
test.afterEach(async () => {
  await a?.close()
  phone?.close()
  await server?.stop()
  a = server = phone = undefined
})

type Any = any // eslint-disable-line @typescript-eslint/no-explicit-any
const items = (...syms: string[]) => syms.map((s) => ({ symbol: s, instrumentType: 'Equity' as const, streamerSymbol: s }))
const list = (name: string, ...syms: string[]) => ({ name, items: items(...syms) })
const FIVE = ['SPY', 'QQQ', 'IWM', 'AAPL', 'MSFT']
const many = (n: number) => Array.from({ length: n }, (_, i) => `S${String(i).padStart(3, '0')}`)

const wl = (page: Page) => panel(page, 'watchlist')
const canvas = (page: Page) => wl(page).locator('canvas.grid-canvas')
const box = (page: Page) => wl(page).locator('.grid-scroll')
const pill = (page: Page) => wl(page).locator('.wl-pill')
/** The symbols as they are drawn, top to bottom. */
const shown = (page: Page) => canvas(page).evaluate((el: Any) => Array.from({ length: el.__grid.rowCount() }, (_, i) => el.__grid.getRow(i).symbol) as string[])
const at = (page: Page, value: string[] | string) => expect.poll(async () => (await shown(page)).join(' ')).toBe(Array.isArray(value) ? value.join(' ') : value)
const onServer = async () => (await phone!.call('watchlists.get')).lists.map((l) => `${l.name}: ${l.items.map((i) => i.symbol).join(' ')}`)
const fromPhone = async (change: (lists: Any[]) => Any[]) => {
  const { lists, rev } = await phone!.call('watchlists.get')
  await phone!.call('watchlists.set', { lists: change(lists), baseRev: rev })
}
const scrolled = (page: Page) => box(page).evaluate((el) => el.scrollTop)
const picked = (page: Page) => panel(page, 'chart').locator('.symbol-input input').first().inputValue()

/** Where a row (or its remove button) or a heading is on the screen. */
const spot = async (page: Page, what: { row?: number; x?: number; remove?: boolean; head?: string }) => {
  const b = (await canvas(page).boundingBox())!
  const m = await canvas(page).evaluate((el: Any) => {
    const css = getComputedStyle(el)
    return { row: parseFloat(css.getPropertyValue('--grid-row')), head: parseFloat(css.getPropertyValue('--grid-head')), top: el.closest('.grid-scroll').scrollTop, cols: el.__grid.columns() }
  })
  const col = m.cols.find((c: Any) => c.id === (what.remove ? 'act' : (what.head ?? 'sym')))
  return { x: b.x + (what.x ?? col.x + col.w / 2), y: b.y + (what.head ? m.head / 2 : m.head + (what.row! + 0.5) * m.row - m.top) }
}
const click = async (page: Page, what: Parameters<typeof spot>[1]) => {
  const p = await spot(page, what)
  await page.mouse.click(p.x, p.y)
}
const drag = async (page: Page, from: number, to: number, drop = true) => {
  const p = await spot(page, { row: from })
  const q = await spot(page, { row: to })
  await page.mouse.move(p.x, p.y)
  await page.mouse.down()
  await page.mouse.move(p.x, p.y + (q.y - p.y) / 2, { steps: 3 })
  // past the middle of the row whose place it takes
  await page.mouse.move(q.x, q.y + Math.sign(q.y - p.y) * 5, { steps: 3 })
  if (drop) await page.mouse.up()
}
/** The Edit menu's item, as its key does on a Mac. */
const edit = (what: 'Undo' | 'Redo') =>
  a!.app.evaluate(({ Menu, BrowserWindow }, what) => {
    const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0]!
    const all = Menu.getApplicationMenu()!.items.flatMap((i) => i.submenu?.items ?? [])
    all.find((i) => i.label === what || i.role === what.toLowerCase())!.click(undefined as never, win, win.webContents)
  }, what)

async function open(...lists: ReturnType<typeof list>[]) {
  a = await launch({ server })
  phone = await pairPhone(a.server)
  await expectConnected(a.page)
  await expect.poll(onServer).toHaveLength(1)
  await fromPhone(() => lists)
  await at(a.page, lists[0]!.items.map((i) => i.symbol))
  return a.page
}

test('a symbol added to a long list is shown where it is, also when it was there already', async () => {
  const page = await open(list('Main', 'NVDA', ...many(80)))
  const inView = async (symbol: string) => {
    const p = await spot(page, { row: (await shown(page)).indexOf(symbol) })
    const b = (await canvas(page).boundingBox())!
    return p.y > b.y + 20 && p.y < b.y + b.height
  }
  /** How much of the accent colour the row's left edge has. */
  const marked = async (symbol: string) => {
    const p = await spot(page, { row: (await shown(page)).indexOf(symbol) })
    const b = (await canvas(page).boundingBox())!
    return canvas(page).evaluate((el: Any, y) => {
      const d = el.getContext('2d').getImageData(1, Math.round(y * devicePixelRatio), 1, 1).data
      const far = el.getContext('2d').getImageData(el.width - 40, Math.round(y * devicePixelRatio), 1, 1).data
      return Math.abs(d[0] - far[0]) + Math.abs(d[1] - far[1]) + Math.abs(d[2] - far[2]) > 60
    }, p.y - b.y)
  }
  await pickSymbol(wl(page), 'GLD')
  await expect.poll(() => inView('GLD')).toBe(true)
  expect(await marked('GLD')).toBe(true)
  // the box is empty for the next one
  await expect(wl(page).getByPlaceholder('Add symbol')).toHaveValue('')
  await expect(wl(page).getByPlaceholder('Add symbol')).toBeFocused()
  await expect.poll(() => marked('GLD')).toBe(false)

  await pickSymbol(wl(page), 'NVDA')
  await expect.poll(() => inView('NVDA')).toBe(true)
  expect(await marked('NVDA')).toBe(true)
  expect((await shown(page)).filter((s) => s === 'NVDA')).toHaveLength(1)
})

test('a click on a heading sorts, each list keeps its own sort, and rows never move under the pointer', async () => {
  const page = await open(list('Main', ...FIVE), list('Tech', 'NVDA', 'AMD', 'TSLA'))
  const last = () => canvas(page).evaluate((el: Any) => Array.from({ length: el.__grid.rowCount() }, (_, i) => Number(el.__grid.getRow(i).last.replace(/,/g, ''))))
  await expect.poll(async () => (await last()).every((n) => n > 0)).toBe(true)
  const button = (name: string) => wl(page).getByRole('button', { name })

  await click(page, { head: 'sym' })
  await at(page, 'AAPL IWM MSFT QQQ SPY')
  await click(page, { head: 'last' })
  await expect(button('Sort by Last price, largest first')).toHaveAttribute('aria-pressed', 'true')
  const prices = await last()
  expect(prices).toEqual([...prices].sort((x, y) => y - x))
  // the pointer is still in the list: its rows stay, whatever the prices do
  const now = await shown(page)
  await click(page, { head: 'pct' })
  const held = await shown(page)
  for (let i = 0; i < 10; i++) {
    await page.waitForTimeout(400)
    expect(await shown(page)).toEqual(held)
  }
  // gone, and nothing in it focused by the clicks on its headings: it sorts again by itself
  await page.mouse.move(5, 5)
  await click(page, { head: 'last' })
  await click(page, { head: 'last' })
  await expect(button('Sort by Last price, smallest first')).toBeVisible()
  await at(page, [...now].reverse())

  // the other list is in its own order, and this one is as it was
  const pick = wl(page).locator('select[aria-label="Watchlist"]')
  await pick.selectOption('Tech')
  await at(page, 'NVDA AMD TSLA')
  await button('Sort by Symbol').press('Enter')
  await at(page, 'AMD NVDA TSLA')
  await pick.selectOption('Main')
  await at(page, [...now].reverse())

  // renamed on the phone and after a restart too
  await fromPhone(([m, t]) => [{ ...m, name: 'Core' }, t])
  await expect(pick).toHaveValue('Core')
  await at(page, [...now].reverse())
  await page.waitForTimeout(800)
  const { home, server: running } = a!
  await a!.close({ keepHome: true, keepServer: true })
  server = running
  a = await launch({ home, server })
  await expectConnected(a.page)
  await at(a.page, [...now].reverse())

  // the third click is the own order again
  await click(a.page, { head: 'last' })
  await at(a.page, FIVE)
  expect(await onServer()).toEqual([`Core: ${FIVE.join(' ')}`, 'Tech: NVDA AMD TSLA'])
})

test('a click does not stop the sorting; under the pointer the rows stay and the heading says that they are not in its order', async () => {
  server = await startSimServer({ env: { TASTY_MOCK_RATE: '20' } })
  const page = await open(list('Main', ...FIVE))
  // turned, the dearest is the cheapest
  await a!.app.evaluate(() => {
    const g = globalThis as Any
    const c = g.__tastyTest.client()
    const emit = c.emit.bind(c)
    c.emit = (name: string, b: Any) => {
      if (name === 'quotes' && g.__turn) {
        // [id, mask, a value for each of its first 21 bits]; bit 4 is the last price
        const values = (mask: number) => (mask & 0x1fffff).toString(2).replaceAll('0', '').length
        for (let i = 0; i < b.data.length; i += 2 + values(b.data[i + 1])) {
          const last = i + 2 + values(b.data[i + 1] & 15)
          if (b.data[i + 1] & 16) {
            b.data[last] = 2000 - b.data[last]
            g.__turned?.add(b.data[i])
          }
        }
        // kept back, to come all in one
        if (g.__kept) return void g.__kept.push(...b.data)
      }
      return emit(name, b)
    }
  })
  const turn = (on: boolean) => a!.app.evaluate((_e, on) => void ((globalThis as Any).__turn = on), on)
  await click(page, { head: 'last' })
  const first = await shown(page)
  await click(page, { row: 1 })
  await expect.poll(() => picked(page)).toBe(first[1])
  await expect(box(page)).toBeFocused()
  const heading = wl(page).getByRole('button', { name: 'Sort by Last price, largest first' })
  await expect(heading).not.toHaveAttribute('title')
  /** what is drawn of its heading */
  const drawn = async () => {
    const { x, w } = await canvas(page).evaluate((el: Any) => el.__grid.columns().find((c: Any) => c.id === 'last'))
    return canvas(page).evaluate((el: Any, [x, w]) => el.getContext('2d').getImageData(x * devicePixelRatio, 0, w * devicePixelRatio, 14 * devicePixelRatio).data.join(), [x, w])
  }
  const filled = await drawn()
  await turn(true)
  await expect(heading).toHaveAttribute('title', /^Not in this order right now/)
  await expect.poll(drawn).not.toBe(filled)
  expect(await shown(page)).toEqual(first)
  const hollow = await drawn()
  // the pointer goes, the keyboard rests there: sorted again, and the picked one is still the picked one
  await page.mouse.move(5, 5)
  await expect.poll(async () => (await shown(page)).join(' '), { timeout: 10_000 }).toBe([...first].reverse().join(' '))
  await expect(heading).not.toHaveAttribute('title')
  await expect.poll(drawn).not.toBe(hollow)
  await expect(box(page)).toBeFocused()
  await page.keyboard.press('ArrowDown')
  await expect.poll(() => picked(page)).toBe([...first].reverse()[4])

  // left again right after a sort, the keyboard elsewhere too: the heading says so until the rows have moved, and not a moment less
  await wl(page).getByPlaceholder('Add symbol').focus()
  // (smallest first, in no order, and largest first again)
  for (let n = 0; n < 3; n++) await click(page, { head: 'last' })
  await at(page, [...first].reverse())
  await page.mouse.move((await spot(page, { row: 1 })).x, (await spot(page, { row: 1 })).y)
  /** the rows in the frame in which the heading begins or ends to say so */
  const whenLate = async (late: boolean) =>
    (await heading.elementHandle())!.evaluate(
      (el, late) =>
        new Promise<string[]>((done) => {
          const grid = (document.querySelector('[data-panel="watchlist"] canvas.grid-canvas') as Any).__grid
          const look = () => (el.hasAttribute('title') === late ? done(Array.from({ length: grid.rowCount() }, (_, i) => grid.getRow(i).symbol)) : requestAnimationFrame(look))
          look()
        }),
      late
    )
  await turn(false)
  expect(await whenLate(true)).toEqual([...first].reverse())
  // every price is back where it was
  await page.waitForFunction((n) => {
    const grid = (document.querySelector('[data-panel="watchlist"] canvas.grid-canvas') as Any).__grid
    return Array.from({ length: n }, (_, i) => grid.getRow(i).last).every((last) => parseFloat(last.replace(',', '')) < 1000)
  }, FIVE.length)
  await page.mouse.move(5, 5)
  expect(await whenLate(false)).toEqual(first)

  // sorted, and left before the heading could say anything: the rows follow the prices at once, not only seconds after that sort
  await a!.app.evaluate(() => Object.assign(globalThis, { __kept: [], __turned: new Set() }))
  await turn(true)
  await expect.poll(() => a!.app.evaluate(() => (globalThis as Any).__turned.size), { timeout: 15_000 }).toBeGreaterThanOrEqual(FIVE.length)
  await page.waitForTimeout(2000)
  for (let n = 0; n < 3; n++) await click(page, { head: 'last' })
  await page.mouse.move((await spot(page, { row: 1 })).x, (await spot(page, { row: 1 })).y)
  const wrong = page.evaluate(
    (n) =>
      new Promise<number>((done) => {
        const grid = (document.querySelector('[data-panel="watchlist"] canvas.grid-canvas') as Any).__grid
        const heading = document.querySelector('[data-panel="watchlist"] [aria-label="Sort by Last price, largest first"]')!
        const end = performance.now() + 5000
        let since = 0
        let most = 0
        const look = () => {
          const now = performance.now()
          const last = Array.from({ length: n }, (_, i) => parseFloat(grid.getRow(i).last.replace(',', '')))
          if (heading.hasAttribute('title') || last.every((v, i) => !i || v <= last[i - 1])) since = 0
          else most = Math.max(most, now - (since ||= now))
          if (now < end) requestAnimationFrame(look)
          else done(most)
        }
        look()
      }),
    FIVE.length
  )
  // every price turns in one go, and the pointer is gone
  await a!.app.evaluate(() => {
    const g = globalThis as Any
    const data = g.__kept
    g.__kept = undefined
    // these are turned already
    g.__turn = false
    g.__tastyTest.client().emit('quotes', { data })
    g.__turn = true
  })
  await page.mouse.move(5, 5)
  // for the time to the next look at the prices, and no longer
  expect(await wrong).toBeLessThan(1000)
  await at(page, [...first].reverse())

  // the pointer rests on the heading it just clicked: its tooltip comes and goes with the hollow arrow
  for (let n = 0; n < 3; n++) await click(page, { head: 'last' })
  for (const late of [true, false, true, false]) {
    await turn(!late)
    await expect(canvas(page)).toHaveAttribute('title', late ? /^Not in this order right now/ : '', { timeout: 15_000 })
  }
})

test('a row dragged to another place stays there on every device, and a drag is never a click', async () => {
  const page = await open(list('Main', ...FIVE))
  await click(page, { row: 2 })
  await expect.poll(() => picked(page)).toBe('IWM')
  await drag(page, 0, 3)
  await at(page, 'QQQ IWM AAPL SPY MSFT')
  await expect.poll(onServer).toEqual(['Main: QQQ IWM AAPL SPY MSFT'])
  await drag(page, 4, 0)
  await at(page, 'MSFT QQQ IWM AAPL SPY')
  await expect.poll(onServer).toEqual(['Main: MSFT QQQ IWM AAPL SPY'])

  // back to where it came from, and let go with Escape: nothing moved, nothing picked
  await drag(page, 1, 3, false)
  const home = await spot(page, { row: 1 })
  await page.mouse.move(home.x, home.y, { steps: 3 })
  await page.mouse.up()
  await drag(page, 1, 3, false)
  await page.keyboard.press('Escape')
  await page.mouse.up()
  // onto the remove button of another row
  const x = await spot(page, { row: 0, remove: true })
  await page.mouse.move(home.x, home.y)
  await page.mouse.down()
  await page.mouse.move(x.x, home.y + 2, { steps: 2 })
  await page.mouse.up()
  await page.waitForTimeout(500)
  await at(page, 'MSFT QQQ IWM AAPL SPY')
  expect(await picked(page)).toBe('IWM')

  // The phone changes the list during a drag: the drag is off, and no symbol is lost.
  await drag(page, 0, 4, false)
  await fromPhone(([m]) => [{ ...m, items: items('QQQ', 'MSFT', 'IWM', 'AAPL', 'SPY', 'TLT') }])
  await at(page, 'QQQ MSFT IWM AAPL SPY TLT')
  await page.mouse.up()
  await page.waitForTimeout(300)
  await at(page, 'QQQ MSFT IWM AAPL SPY TLT')

  // sorted, a drag says why nothing moves, and the way back is one click
  await click(page, { head: 'sym' })
  await at(page, 'AAPL IWM MSFT QQQ SPY TLT')
  await drag(page, 0, 3)
  await expect(pill(page)).toContainText('Sorted by Symbol')
  await at(page, 'AAPL IWM MSFT QQQ SPY TLT')
  expect(await picked(page)).toBe('IWM')
  await pill(page).getByRole('button', { name: 'Own order' }).click()
  await at(page, 'QQQ MSFT IWM AAPL SPY TLT')
})

test('a long list scrolls along while a row is dragged to its end', async () => {
  const page = await open(list('Main', ...many(80)))
  await drag(page, 0, 3, false)
  const b = (await canvas(page).boundingBox())!
  await page.mouse.move(b.x + 40, b.y + b.height - 3, { steps: 2 })
  await expect.poll(() => box(page).evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThan(1)
  await page.mouse.up()
  await expect.poll(async () => (await shown(page)).at(-1)).toBe('S000')
  expect(await shown(page)).toHaveLength(80)
})

test('⌥↑ and ⌥↓ move the picked row; Undo takes it back in one step', async () => {
  const page = await open(list('Main', ...FIVE))
  await click(page, { row: 1 })
  await expect.poll(() => picked(page)).toBe('QQQ')
  await page.keyboard.press('Alt+ArrowDown')
  await at(page, 'SPY IWM QQQ AAPL MSFT')
  await page.keyboard.press('Alt+ArrowDown')
  await at(page, 'SPY IWM AAPL QQQ MSFT')
  await expect.poll(onServer).toEqual(['Main: SPY IWM AAPL QQQ MSFT'])
  // the keys without ⌥ go on from there
  await page.keyboard.press('ArrowDown')
  await expect.poll(() => picked(page)).toBe('MSFT')
  await page.keyboard.press('Alt+ArrowDown')
  await edit('Undo')
  await at(page, FIVE)
  await edit('Redo')
  await at(page, 'SPY IWM AAPL QQQ MSFT')
  await expect.poll(onServer).toEqual(['Main: SPY IWM AAPL QQQ MSFT'])
})

test('a removed symbol comes back in its place: with the button, with ⌘Z, and when it was the last one', async () => {
  const page = await open(list('Main', ...FIVE), list('One', 'NVDA'))
  await click(page, { row: 1, remove: true })
  await at(page, 'SPY IWM AAPL MSFT')
  await expect(pill(page)).toHaveText('QQQ removedUndo')
  await expect.poll(onServer).toEqual(['Main: SPY IWM AAPL MSFT', 'One: NVDA'])
  await pill(page).getByRole('button', { name: 'Undo' }).click()
  await at(page, FIVE)
  await expect(pill(page)).toBeEmpty()
  await page.waitForTimeout(450)

  // two in a row go back one by one; the list changed on the phone meanwhile
  await click(page, { row: 1, remove: true })
  await at(page, 'SPY IWM AAPL MSFT')
  // the pointer moves on to the next one
  await page.mouse.move(5, 5)
  await page.waitForTimeout(450)
  await click(page, { row: 1, remove: true })
  await at(page, 'SPY AAPL MSFT')
  await fromPhone(([m, o]) => [{ ...m, items: items('TLT', 'MSFT', 'SPY', 'AAPL') }, o])
  await at(page, 'TLT MSFT SPY AAPL')
  await edit('Undo')
  await at(page, 'TLT MSFT SPY IWM AAPL')
  await edit('Undo')
  await at(page, 'TLT MSFT SPY QQQ IWM AAPL')
  await edit('Undo')
  await edit('Redo')
  await at(page, 'TLT MSFT SPY IWM AAPL')
  await edit('Undo')
  await at(page, 'TLT MSFT SPY QQQ IWM AAPL')

  // a double click removes one
  const x = await spot(page, { row: 0, remove: true })
  await page.mouse.dblclick(x.x, x.y)
  await at(page, 'MSFT SPY QQQ IWM AAPL')
  await page.waitForTimeout(500)
  await at(page, 'MSFT SPY QQQ IWM AAPL')

  // the last one of a list
  await wl(page).locator('select[aria-label="Watchlist"]').selectOption('One')
  await at(page, 'NVDA')
  await click(page, { row: 0, remove: true })
  await expect(wl(page).locator('.empty')).toBeVisible()
  await expect(pill(page)).toHaveText('NVDA removedUndo')
  await edit('Undo')
  await at(page, 'NVDA')
  await expect.poll(onServer).toEqual(['Main: MSFT SPY QQQ IWM AAPL', 'One: NVDA'])

  // ⌘Z elsewhere is not for the watchlist
  await page.waitForTimeout(500)
  await click(page, { row: 0, remove: true })
  await expect(wl(page).locator('.empty')).toBeVisible()
  await panel(page, 'ticket').getByRole('button', { name: 'Sell', exact: true }).focus()
  await edit('Undo')
  await page.waitForTimeout(300)
  await expect(wl(page).locator('.empty')).toBeVisible()
  // and the line goes by itself
  await expect(pill(page)).toBeEmpty({ timeout: 8000 })
})

test('in a sorted list too, a removed row comes back where it stood', async () => {
  const page = await open(list('Main', ...FIVE))
  await click(page, { head: 'sym' })
  await at(page, 'AAPL IWM MSFT QQQ SPY')
  await click(page, { row: 1, remove: true })
  await at(page, 'AAPL MSFT QQQ SPY')
  await edit('Undo')
  await at(page, 'AAPL IWM MSFT QQQ SPY')
  await expect.poll(onServer).toEqual([`Main: ${FIVE.join(' ')}`])
})

test('the menu of a row knows how the list is sorted, and what it removes can be taken back, also from a list left meanwhile', async () => {
  const page = await open(list('Main', ...FIVE), list('Tech', 'NVDA', 'QQQ'))
  const menu = page.getByRole('menu')
  const title = menu.locator('.ctx-title b')
  const item = (name: string) => menu.locator('.ctx-item').filter({ has: page.getByText(name, { exact: true }) })
  /** and until a second click no longer goes to the menu that was there */
  const press = async (name: string) => {
    await item(name).click()
    await expect(page.locator('.menu-shade')).toHaveCount(0)
  }
  const copied = () => a!.app.evaluate(({ clipboard }) => clipboard.readText())
  await click(page, { head: 'sym' })
  const sorted = ['AAPL', 'IWM', 'MSFT', 'QQQ', 'SPY']
  await at(page, sorted)

  let p = await spot(page, { row: 1 })
  await page.mouse.click(p.x, p.y, { button: 'right' })
  await expect(title).toHaveText('IWM')
  await press('Copy table')
  await expect.poll(async () => (await copied()).trimEnd().split('\n').map((l) => l.split('\t')[0])).toEqual(['Symbol', ...sorted])

  await click(page, { row: 1 })
  await expect.poll(() => picked(page)).toBe('IWM')
  await page.keyboard.press('Shift+F10')
  await expect(title).toHaveText('IWM')
  // at its row, not where the list's own order has it
  const row = await spot(page, { row: 1 })
  expect(Math.abs((await menu.boundingBox())!.y - row.y)).toBeLessThan(12)
  await press('Remove from Main')
  await expect(pill(page)).toHaveText('IWM removedUndo')
  await edit('Undo')
  await at(page, sorted)
  expect(await onServer()).toEqual([`Main: ${FIVE.join(' ')}`, 'Tech: NVDA QQQ'])

  // Another list is shown while the menu is open.
  const lists = wl(page).locator('select[aria-label="Watchlist"]')
  p = await spot(page, { row: 3 })
  await page.mouse.click(p.x, p.y, { button: 'right' })
  await expect(title).toHaveText('QQQ')
  await lists.evaluate((el: HTMLSelectElement) => {
    el.selectedIndex = 1
    el.dispatchEvent(new Event('change', { bubbles: true }))
  })
  await at(page, 'NVDA QQQ')
  await press('Remove from Main')
  await expect.poll(onServer).toEqual(['Main: SPY IWM AAPL MSFT', 'Tech: NVDA QQQ'])
  await edit('Undo') // nothing of this list
  await expect(pill(page)).toBeHidden()
  await lists.selectOption('Main')
  await at(page, 'AAPL IWM MSFT SPY')
  await click(page, { row: 0 })
  await edit('Undo')
  await expect.poll(onServer).toEqual([`Main: ${FIVE.join(' ')}`, 'Tech: NVDA QQQ'])
})

test('two removals undone one right after the other both come back where they stood', async () => {
  const page = await open(list('Main', ...FIVE))
  await click(page, { head: 'sym' })
  await at(page, 'AAPL IWM MSFT QQQ SPY')
  await click(page, { row: 1, remove: true })
  await at(page, 'AAPL MSFT QQQ SPY')
  await page.mouse.move(5, 5)
  await page.waitForTimeout(450)
  await click(page, { row: 1, remove: true })
  await at(page, 'AAPL QQQ SPY')
  // The list takes 300 ms to come back, and is painted meanwhile.
  await a!.app.evaluate(({ BrowserWindow }) => {
    for (const { webContents } of BrowserWindow.getAllWindows()) {
      const send = webContents.send.bind(webContents)
      webContents.send = (channel, ...args) => (channel === 'wl:update' ? void setTimeout(send, 300, channel, structuredClone(args[0])) : send(channel, ...args))
    }
  })
  await edit('Undo')
  await at(page, 'AAPL MSFT QQQ SPY')
  // the first is still marked
  await edit('Undo')
  await at(page, 'AAPL IWM MSFT QQQ SPY')
})

test('"Own order" works in a list that is empty', async () => {
  const page = await open(list('Main', ...FIVE), list('One', 'NVDA'))
  const pick = wl(page).locator('select[aria-label="Watchlist"]')
  await click(page, { head: 'sym' })
  await at(page, 'AAPL IWM MSFT QQQ SPY')
  await pick.selectOption('One')
  await at(page, 'NVDA')
  await click(page, { head: 'sym' })
  await fromPhone(([m]) => [m, list('One')])
  await expect(wl(page).locator('.empty')).toBeVisible()
  await pick.selectOption('Main')
  await at(page, 'AAPL IWM MSFT QQQ SPY')
  await click(page, { row: 0 })
  await page.keyboard.press('Alt+ArrowDown')
  await expect(pill(page)).toContainText('Own order')
  await pick.selectOption('One')
  await pill(page).getByRole('button', { name: 'Own order' }).click()
  await expect(pill(page)).toBeEmpty()
  await fromPhone(([m]) => [m, list('One', 'TSLA', 'AMD')])
  await at(page, 'TSLA AMD')
})

test('a list renamed here has its new name in every window and on the phone, and keeps its symbols', async () => {
  const page = await open(list('Main', ...FIVE), list('Tech', 'NVDA', 'AMD'))
  const opened = a!.app.waitForEvent('window')
  await page.evaluate(() => window.tasty.popout({ component: 'watchlist', params: { link: 'none', list: 'Tech' } }, 200, 200))
  const two = await opened
  await at(two, 'NVDA AMD')

  const pick = wl(page).locator('select[aria-label="Watchlist"]')
  await pick.selectOption('Tech')
  await wl(page).getByTitle('Rename this list').click()
  const field = wl(page).getByLabel('List name')
  await expect(field).toHaveValue('Tech')
  // what is there is selected: typing replaces it
  await page.keyboard.type('main')
  await page.keyboard.press('Enter')
  await expect(wl(page).getByRole('alert')).toHaveText('You already have a list named “Main”.')
  await field.fill('Chips')
  await field.press('Enter')
  await expect(pick).toHaveValue('Chips')
  // the keyboard is back in the list
  await expect(box(page)).toBeFocused()
  await expect(wl(two).locator('select[aria-label="Watchlist"]')).toHaveValue('Chips')
  await expect(two.locator('.dv-tab')).toHaveText('Watchlist · Chips')
  await expect.poll(onServer).toEqual([`Main: ${FIVE.join(' ')}`, 'Chips: NVDA AMD'])
  await at(page, 'NVDA AMD')
  // Escape leaves it alone
  await wl(page).getByTitle('Rename this list').click()
  await page.keyboard.type('Nothing')
  await page.keyboard.press('Escape')
  await expect(pick).toHaveValue('Chips')

  // Both windows and the phone change the same list at once: every change holds.
  // Each window can get in once before the phone, which then reads the lists and adds to them again.
  const add = (tries = 3): Promise<void> =>
    fromPhone(([m, t]) => [{ ...m, items: [...m.items, ...items('TLT')] }, t]).catch((e: RpcError) => {
      if (e.code !== ERR.conflict || tries === 1) throw e
      return add(tries - 1)
    })
  await Promise.all([
    page.evaluate(() => window.tasty.editWatchlists({ op: 'move', list: 'Main', symbol: 'SPY', anchor: 'MSFT', after: true })),
    two.evaluate(() => window.tasty.editWatchlists({ op: 'remove', list: 'Main', symbol: 'IWM' })),
    add()
  ])
  await expect.poll(async () => (await onServer())[0]!.split(' ').sort().join(' ')).toBe('AAPL MSFT Main: QQQ SPY TLT')
})

test('each list keeps its place', async () => {
  const page = await open(list('Main', ...many(80)), list('Other', ...many(60).reverse()))
  const pick = wl(page).locator('select[aria-label="Watchlist"]')
  // Switch before the browser delivers the scroll event on the next frame.
  const switchAt = (top: number, list: string) =>
    pick.evaluate((el: HTMLSelectElement, { top, list }) => {
      el.closest('.wl')!.querySelector<HTMLElement>('.grid-scroll')!.scrollTop = top
      el.value = list
      el.dispatchEvent(new Event('change', { bubbles: true }))
    }, { top, list })
  await switchAt(400, 'Other')
  await expect.poll(() => scrolled(page)).toBe(0)
  await switchAt(220, 'Main')
  await expect.poll(() => scrolled(page)).toBe(400)
  // renamed, it is still the same list
  await fromPhone(([m, o]) => [{ ...m, name: 'Core' }, { ...o, name: 'Rest' }])
  await expect(pick).toHaveValue('Core')
  await expect.poll(() => scrolled(page)).toBe(400)
  await pick.selectOption('Rest')
  await expect.poll(() => scrolled(page)).toBe(220)
})

test('with a slow server, a symbol entered right after making a list is in that list', async () => {
  server = await startSimServer()
  phone = await pairPhone(server)
  const others = Array.from({ length: SYNC_LIMITS.lists - 3 }, (_, i) => list(`List ${i}`))
  await phone.call('watchlists.set', { lists: [list('Main', ...FIVE), ...others], baseRev: 0 })
  const proxy = await dropProxy(server)
  a = await launch({ server, env: proxy.env() })
  const { page } = a
  await expectConnected(page)
  await at(page, FIVE)
  const pick = wl(page).locator('select')
  const make = async (name: string) => {
    await pick.selectOption({ label: 'New list…' })
    await wl(page).getByLabel('New list name').fill(name)
    await wl(page).getByRole('button', { name: 'Create' }).click()
  }
  proxy.slow(1500)
  await make('Fresh')
  await pickSymbol(wl(page), 'TSLA')
  await expect.poll(onServer).toContain('Fresh: TSLA')
  // by keyboard alone: the field for a symbol is the next one
  await make('Second')
  await expect(wl(page).getByPlaceholder('Add symbol')).toBeFocused({ timeout: 1000 })
  await page.keyboard.type('NVDA')
  await page.keyboard.press('Enter')
  await expect.poll(onServer).toContain('Second: NVDA')
  expect((await onServer())[0]).toBe(`Main: ${FIVE.join(' ')}`)
  await expect(pick).toHaveValue('Second')
  await at(page, 'NVDA')
  // One more than the server takes: back to the list shown before, with the reason.
  await make('Too many')
  await expect(pick).toHaveValue('Too many', { timeout: 1000 })
  await expect(wl(page).getByRole('alert')).toContainText('Not saved')
  await expect(pick).toHaveValue('Second')
  await expect(wl(page).getByRole('status')).toHaveCount(0)
  await proxy.stop()
})

test('a connection lost with the answer: the symbol is not lost, and Undo works once it is back', async () => {
  server = await startSimServer()
  phone = await pairPhone(server)
  await phone.call('watchlists.set', { lists: [list('Main', ...FIVE)], baseRev: 0 })
  const proxy = await dropProxy(server)
  a = await launch({ server, env: proxy.env() })
  const { page } = a
  await expectConnected(page)
  await at(page, FIVE)
  await click(page, { row: 1, remove: true })
  await expect.poll(onServer).toEqual(['Main: SPY IWM AAPL MSFT'])
  proxy.cut()
  await expect(wl(page).getByTitle(/^Offline/).first()).toBeVisible()
  await edit('Undo')
  await expect(wl(page).getByRole('alert')).toContainText('Offline')
  await fromPhone(([m]) => [{ ...m, items: [...items('TLT'), ...m.items] }])
  proxy.restore()
  await at(page, 'TLT SPY IWM AAPL MSFT')
  await edit('Undo')
  await at(page, 'TLT SPY QQQ IWM AAPL MSFT')
  await expect.poll(onServer).toEqual(['Main: TLT SPY QQQ IWM AAPL MSFT'])
  await proxy.stop()
})

test('an option has its readable name in the list, in what is said and copied of it, and on the tabs that show it', async () => {
  const page = await open(list('Main', 'SPY', 'AAPL'))
  const option = await page.evaluate(async () => {
    const s = (await window.tasty.chain(await window.tasty.resolve('AAPL'))).expirations[2]!.strikes[10]!
    // what is drawn from here on
    const g = window as Any
    g.__drawn = []
    const real = CanvasRenderingContext2D.prototype.fillText
    CanvasRenderingContext2D.prototype.fillText = function (text: string, ...at: [number, number]) {
      g.__drawn.push(text)
      return real.call(this, text, ...at)
    }
    return { symbol: s.call, instrumentType: 'Equity Option' as const, streamerSymbol: s.callStreamer }
  })
  const name = nameOfSymbol(option.symbol)
  expect(name).toMatch(/^AAPL \d+\/\d+\/\d\d [\d.]+C$/)
  await fromPhone((lists) => [{ ...lists[0], items: [...lists[0].items, option] }])
  await at(page, ['SPY', 'AAPL', option.symbol])
  const drawn = () => page.evaluate(() => (window as Any).__drawn as string[])
  await expect.poll(drawn).toContain(name)
  expect((await drawn()).filter((t) => t.startsWith('AAPL ') && t !== name)).toEqual([])

  await click(page, { row: 2 })
  const tab = (title: string) => page.locator('.dv-tab', { hasText: title })
  await expect(tab(`Ticket · ${name}`)).toBeVisible()
  await expect(tab(name).filter({ hasNotText: 'Ticket' })).toHaveText(/^AAPL .*C · /)
  await page.locator('.dv-groupview').filter({ has: panel(page, 'chart') }).getByRole('button', { name: 'Add panel' }).click()
  await page.locator('.add-menu').getByText('Time & Sales', { exact: true }).click()
  await expect(tab(`T&S · ${name}`)).toBeVisible()

  // ⌘ is Meta here too
  await box(page).focus()
  await page.keyboard.press('Meta+c')
  await expect.poll(() => a!.app.evaluate(({ clipboard }) => clipboard.readText())).toContain(name)
  await click(page, { row: 2, remove: true })
  await expect(pill(page)).toContainText(`${name} removed`)
})
