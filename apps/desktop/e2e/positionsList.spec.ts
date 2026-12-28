import { expect, test, type Page } from '@playwright/test'
import { rmSync, writeFileSync } from 'node:fs'
import { startSimServer, type SimServer } from '../scripts/sim-server.mjs'
import { EVT } from '../src/shared/ipc'
import { expectConnected, launch, panel, placeOrder, showTab, type LaunchOptions, type Launched } from './app'

// Finding one's way in many positions: sort, totals for each underlying, fold,
// find, and a list that stays put while prices change under it many times a
// second. Close keeps to the row it was pressed on.

let a: Launched
let server: SimServer | undefined
test.afterEach(async () => {
  await a?.close()
  await server?.stop()
  server = undefined
})

const ACCOUNT = '5WT00001'
type Positions = { symbol: string; key: string; underlying: string; quantity: number; averageOpenPrice?: number; [key: string]: any }[]

/** Every list of positions the app gets goes through `edit` first, and comes again 25 times a second. `n` counts them. */
async function churn(edit: (positions: Positions, n: number) => Positions) {
  await a.app.evaluate(
    async (_e, [account, src]) => {
      const g = globalThis as any
      g.__edit = new Function(`return (${src})`)()
      if (g.__churn) return
      const c = g.__tastyTest.client()
      const emit = c.emit.bind(c)
      let last = await c.call('account.snapshot', { accountNumber: account })
      let n = 0
      const send = () => emit('account', { ...last, positions: g.__edit(structuredClone(last.positions), n++) })
      c.emit = (name: string, data: any) => {
        if (name !== 'account' || data.accountNumber !== account) return emit(name, data)
        last = data
        send()
      }
      g.__churn = setInterval(send, 40)
    },
    [ACCOUNT, edit.toString()] as const
  )
}
/** every cost swings, so gains and losses change places all the time */
const swing = (positions: Positions, n: number) => positions.map((p, i) => ({ ...p, averageOpenPrice: p.averageOpenPrice! * (1 + 0.04 * Math.sin(n / 3 + i * 2)) }))

const list = () => panel(a.page, 'positions')
const box = () => list().locator('.positions-list')
const find = () => list().getByRole('textbox', { name: 'Find positions' })
/** the first cell of every line, a heading without its count */
const names = () => box().locator('tbody tr[data-key]').evaluateAll((rows) => rows.map((r) => (r.querySelector('.fold')?.childNodes[1] ?? (r as HTMLTableRowElement).cells[0]).textContent))
const heading = (name: string) => box().locator(`tr[data-key="group:${name}"]`)
const row = (name: string) => box().locator('tr[data-key]:not(.group-row)').filter({ has: a.page.locator('td.sym', { hasText: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`) }) })
const header = (name: string) => list().getByRole('columnheader', { name, exact: true })
const symbol = () => a.page.evaluate(async () => (await window.tasty.linkState()).red?.symbol)
const intents = () => a.page.evaluate(async () => (await window.tasty.intents()).length)
const away = () => a.page.mouse.move(5, 5)
const numbers = async (name: string) => (await heading(name).locator('td').allTextContents()).slice(1, -1)

const resize = async (width: number, height: number) => {
  await a.app.evaluate(({ BrowserWindow }, [width, height]) => BrowserWindow.getAllWindows()[0]!.setBounds({ x: 0, y: 0, width, height }), [width, height] as const)
  await expect.poll(() => a.page.evaluate(() => innerWidth)).toBe(width)
}

async function setLink(page: Page, kind: string, color: string) {
  await panel(page, kind).locator('.link-picker > button').click()
  await panel(page, kind).locator(`.link-menu .link-${color}`).click()
}

async function open(opts: LaunchOptions & { preload?: string; rate?: number; serverEnv?: Record<string, string> } = {}) {
  if (!opts.server) server = opts.server = await startSimServer({ preload: `../server/tests/${opts.preload ?? 'mixedPositions'}.ts`, env: { TASTY_MOCK_RATE: String(opts.rate ?? 10), ...opts.serverEnv } })
  a = await launch(opts)
  await expectConnected(a.page)
  // room for every column, also where the screen is small
  await resize(1500, 920)
  await showTab(a.page, 'Positions')
  await expect(box()).toBeVisible()
  return a.page
}
/** The ticket holds exactly the order that closes this one: all of it, the other way, and nothing else. */
async function expectStaged(page: Page, p: { name: string; quantity: number }) {
  const side = `${p.quantity > 0 ? 'SELL' : 'BUY'}${p.name.startsWith('/') ? '' : ' TO CLOSE'}`
  await expect(panel(page, 'ticket').getByText(`${side} ${Math.abs(p.quantity)} ${p.name} · `)).toBeVisible()
  await expect(panel(page, 'ticket').getByRole('textbox', { name: 'Quantity' })).toHaveValue(String(Math.abs(p.quantity)))
}
const inAccount = () => a.page.evaluate(async () => (await window.tasty.accountSnapshot()).positions.map((p) => ({ symbol: p.symbol, quantity: p.quantity })))

test('Positions: a header sorts underlyings by their total and the positions in each, and no row moves under the pointer or the keyboard however fast prices change', async () => {
  const page = await open({ rate: 50 })
  const own = await names()
  const underlyings = async () => (await names()).filter((n) => /^\/?[A-Z]+$/.test(n!)).filter((n, i, all) => n !== all[i - 1])
  expect(await underlyings()).toEqual(['/ES', 'AAPL', 'AMD', 'META', 'MSFT', 'NVDA', 'SPY', 'TSLA'])
  await expect(list().locator('.totals')).not.toHaveClass(/not-current/)

  const open_ = header('Open P/L')
  await open_.getByRole('button').click()
  await expect(open_).toHaveAttribute('aria-sort', 'descending')
  expect((await underlyings())[0]).toBe('TSLA')
  const amounts = (rows: string) => box().locator(rows).evaluateAll((trs) => trs.map((tr) => Number((tr as HTMLTableRowElement).cells[3].textContent!.replace(/[+,]/g, ''))))
  const falling = (xs: number[]) => xs.every((x, i) => !i || xs[i - 1] >= x)
  // of each underlying its line, or the only position it has: to the nearest few dollars, as the price goes on
  await away()
  await expect.poll(async () => falling(await amounts('tr.group-row, tbody tr[data-key]:not(.leg)'))).toBe(true)
  await open_.getByRole('button').click()
  await expect(open_).toHaveAttribute('aria-sort', 'ascending')
  expect((await underlyings()).at(-1)).toBe('TSLA')
  await open_.getByRole('button').click()
  await expect(open_).not.toHaveAttribute('aria-sort')
  expect(await names()).toEqual(own)
  await open_.getByRole('button').click()

  const close = row('MSFT').getByRole('button', { name: 'Close' })
  await close.hover()
  const held = await names()
  const at = await close.boundingBox()
  await churn(swing)
  for (let n = 0; n < 25; n++) {
    expect(await names()).toEqual(held)
    expect(await close.boundingBox()).toEqual(at)
    await page.waitForTimeout(60)
  }
  await page.mouse.click(at!.x + at!.width / 2, at!.y + at!.height / 2)
  await expectStaged(page, { name: 'MSFT', quantity: 40 })

  // a key in the list holds it too
  await away()
  await close.focus()
  await page.keyboard.press('Shift')
  const kept = await names()
  await page.waitForTimeout(2000)
  expect(await names()).toEqual(kept)
  await expect(close).toBeFocused()
  // and soon after it the list sorts by itself
  await expect.poll(names, { timeout: 10_000 }).not.toEqual(kept)
  expect(await intents()).toBe(0)
})

/** The arrow of the heading it is sorted by, as drawn, and what is said on it. */
const sign = (by: string) =>
  header(by).evaluate((th) => ({ arrow: th.querySelector('.sort-arrow path')!.getAttribute('fill') === 'none' ? 'hollow' : 'filled', says: th.querySelector('button')!.title, size: JSON.stringify([...th.querySelectorAll('button, svg')].map((el) => [el.getBoundingClientRect().width, el.getBoundingClientRect().height])), rows: JSON.stringify([...th.closest('table')!.querySelectorAll('tbody tr')].map((tr) => tr.getBoundingClientRect().y)) }))
const turn = (on: boolean) => a.app.evaluate((_e, on) => void ((globalThis as any).__turn = on), on)

test('Positions: a click does not stop the sorting; the mark and the keyboard stay with their position, and Close is for that one', async () => {
  const page = await open()
  await header('Avg').getByRole('button').click()
  const first = await names()
  // turned, the dearest is the cheapest
  await churn((positions) => ((globalThis as any).__turn ? positions.filter((p) => p.symbol !== 'META').map((p) => ({ ...p, averageOpenPrice: 9000 - p.averageOpenPrice! })) : positions))
  await row('MSFT').locator('td.sym').click()
  await away()
  await turn(true)
  await expect.poll(names, { timeout: 8000 }).not.toEqual(first)
  const turned = await names()
  expect(turned.indexOf('MSFT') < turned.indexOf('AMD')).not.toBe(first.indexOf('MSFT') < first.indexOf('AMD'))
  await expect(row('META')).toHaveCount(0)
  await expect(box().locator('tr.current')).toContainText('MSFT')
  await expect(box()).toBeFocused()
  // the next arrow starts from it, wherever it went
  const above = await box().locator('tbody tr[data-key]').nth(turned.indexOf('MSFT') - 1).getAttribute('data-key')
  await page.keyboard.press('ArrowUp')
  await expect(box().locator('tr.current')).toHaveAttribute('data-key', above!)

  // on its Close too: the row moves with the focus, and Enter closes that one
  const close = row('MSFT').getByRole('button', { name: 'Close' })
  await close.focus()
  await turn(false)
  await expect.poll(names, { timeout: 8000 }).toEqual(first)
  await expect(close).toBeFocused()
  await page.keyboard.press('Enter')
  await expectStaged(page, { name: 'MSFT', quantity: 40 })

  // the marked one is closed: the keyboard is in the list, and on none of its rows
  await row('META').locator('td.sym').click()
  await away()
  await row('META').getByRole('button', { name: 'Close' }).focus()
  await turn(true)
  await expect(row('META')).toHaveCount(0, { timeout: 8000 })
  await expect(box()).toBeFocused()
  await expect(box().locator('tr.current')).toHaveCount(0)
  await page.keyboard.press('Enter')
  await page.keyboard.press('Space')
  await page.waitForTimeout(300)
  await expect(panel(page, 'ticket').getByText(/TO CLOSE \d/)).toHaveCount(0)
  expect(await intents()).toBe(0)
})

test('Positions: under the pointer the rows stay, and the heading says that they are not in its order', async () => {
  await open()
  await header('Avg').getByRole('button').click()
  await churn((positions) => ((globalThis as any).__turn ? positions.map((p) => ({ ...p, averageOpenPrice: 1000 - p.averageOpenPrice! })) : positions))
  await row('MSFT').getByRole('button', { name: 'Close' }).hover()
  const first = await names()
  const was = await sign('Avg')
  expect(was).toMatchObject({ arrow: 'filled', says: '' })
  await turn(true)
  await expect.poll(async () => (await sign('Avg')).arrow).toBe('hollow')
  expect((await sign('Avg')).says).toMatch(/^Not in this order right now/)
  expect(await names()).toEqual(first)
  expect(await sign('Avg')).toMatchObject({ size: was.size, rows: was.rows })
  // in its order again, or left
  await turn(false)
  await expect.poll(() => sign('Avg')).toEqual(was)
  await turn(true)
  await expect.poll(async () => (await sign('Avg')).arrow).toBe('hollow')
  await away()
  await expect.poll(async () => (await sign('Avg')).arrow).toBe('filled')
  expect(await names()).not.toEqual(first)
  // what is folded away is in no order that shows
  await list().getByRole('button', { name: 'Fold all' }).click()
  await expect(row('AAPL')).toHaveCount(0)
})

test('Positions: the menu of a row holds the list also when the column it was opened on is hidden on another device', async () => {
  const page = await open()
  await header('Qty').getByRole('button').click()
  await churn((positions) => ((globalThis as any).__turn ? positions.map((p) => ({ ...p, quantity: -p.quantity })) : positions))
  await row('MSFT').locator('td').nth(3).click({ button: 'right' })
  await expect(page.getByRole('menu')).toBeVisible()
  await away()
  const was = await names()
  await (await a.app.browserWindow(page)).evaluate((w, { channel, data }) => w.webContents.send(channel, data), { channel: EVT.userState, data: { key: 'positions/columns', value: ['qty', 'mark'] } })
  await expect(header('Avg')).toHaveCount(0)
  await turn(true)
  await expect.poll(async () => (await sign('Qty')).arrow).toBe('hollow')
  await page.waitForTimeout(1500)
  expect(await names()).toEqual(was)
  await page.keyboard.press('Escape')
  await away()
  await expect.poll(names, { timeout: 8000 }).not.toEqual(was)
})

test('Positions: ↓ or Return goes from Find to the first position found, and ← on it folds its underlying', async () => {
  const page = await open()
  await find().fill('spy')
  await page.keyboard.press('ArrowDown')
  await expect(box()).toBeFocused()
  const current = box().locator('tr.current')
  await expect(current).toHaveAttribute('data-key', (await box().locator('tr[data-key]:not(.group-row)').first().getAttribute('data-key'))!)
  await expect.poll(symbol).toBe('SPY')
  await page.keyboard.press('Escape')
  await expect(find()).toHaveValue('')
  await page.keyboard.press('ArrowLeft')
  await expect(current).toHaveAttribute('data-key', 'group:SPY')
  await expect(heading('SPY').locator('.fold')).toHaveAttribute('aria-expanded', 'false')
  await page.keyboard.press('ArrowRight')
  await expect(heading('SPY').locator('.fold')).toHaveAttribute('aria-expanded', 'true')
  await find().fill('msft')
  await page.keyboard.press('Enter')
  await expect(current).toContainText('MSFT')
  expect(await intents()).toBe(0)
})

test('Positions: every Close stages the order of the row it was pressed on, while prices race and rows are sorted, folded and searched', async () => {
  test.setTimeout(180_000)
  const page = await open({ rate: 50 })
  await expect(list().locator('.totals')).not.toHaveClass(/not-current/)
  const rows = await box().locator('tbody tr[data-key]:not(.group-row)').evaluateAll((trs) => trs.map((tr) => ({ name: (tr as HTMLTableRowElement).cells[0].textContent!, quantity: Number((tr as HTMLTableRowElement).cells[1].textContent!.replace(/,/g, '')) })))
  expect(rows).toHaveLength(18)
  expect(rows.map((r) => r.quantity).sort()).toEqual((await inAccount()).map((p) => p.quantity).sort())
  await churn(swing)
  const pressed = async (p: (typeof rows)[number]) => {
    const close = row(p.name).getByRole('button', { name: 'Close' })
    await close.scrollIntoViewIfNeeded()
    await close.hover()
    // whatever comes under the pointer in a moment of its own accord is not what was aimed at
    const at = (await close.boundingBox())!
    await page.waitForTimeout(150)
    await page.mouse.click(at.x + at.width / 2, at.y + at.height / 2)
    await expectStaged(page, p)
    await away()
  }
  // by the keyboard: the columns widen and narrow with these prices
  const sortBy = async (name: string) => {
    await header(name).getByRole('button').press('Enter')
    await header(name).getByRole('button').blur()
  }
  await sortBy('Open P/L')
  await expect(header('Open P/L')).toHaveAttribute('aria-sort', 'descending')
  for (const p of rows) await pressed(p)
  // folded around it, and in what a search leaves
  await heading('AAPL').click()
  await heading('SPY').click()
  await sortBy('Day P/L')
  for (const p of rows.filter((r) => /^(\/ES|AMD|NVDA)/.test(r.name))) await pressed(p)
  await find().fill('spy')
  await expect(list().locator('.found')).toHaveText('4 of 18')
  for (const p of rows.filter((r) => /^SPY/.test(r.name))) await pressed(p)
  expect(await intents()).toBe(0)
})

test('Positions: whatever is closed and opened, no row moves until the list is left, and Close is for the row under the pointer', async () => {
  const page = await open()
  await expect(list().locator('.totals')).not.toHaveClass(/not-current/)
  const own = await names()
  const close = row('MSFT').getByRole('button', { name: 'Close' })
  await close.hover()
  const at = (await close.boundingBox())!
  // above it META goes, AMD gets a leg and so a line of its own; AAPL loses one leg and gets another
  await churn((positions) => {
    const g = globalThis as any
    const leg = positions.find((p) => p.symbol.startsWith('AAPL '))!
    const make = (root: string) => ({ ...leg, key: `new-${root}`, symbol: leg.symbol.replace('AAPL  ', root.padEnd(6)), underlying: root, streamerSymbol: undefined, quantity: 7 })
    return [make('AAPL'), make('AMD'), ...positions.filter((p) => p !== leg && p.symbol !== 'META' && p.underlying !== g.__gone)]
  })
  await expect(row('META')).toHaveClass(/dim/)
  await expect(list().getByText('18 positions', { exact: true })).toBeVisible()
  for (let n = 0; n < 10; n++) {
    expect((await names()).slice(0, own.length)).toEqual(own)
    expect(await close.boundingBox()).toEqual(at)
    await page.waitForTimeout(40)
  }
  expect(await names()).toHaveLength(own.length + 3)
  // what is gone says so and has nothing to press
  await expect(row('META')).toContainText('Closed')
  await expect(row('META').getByRole('button')).toHaveCount(0)
  await expect(box().locator('tr.dim')).toHaveCount(2)
  await page.mouse.click(at.x + at.width / 2, at.y + at.height / 2)
  await expectStaged(page, { name: 'MSFT', quantity: 40 })
  const staged = await panel(page, 'ticket').innerText()

  // the one under the pointer goes: a click does nothing
  const tsla = row('TSLA 01/22/27 450P').getByRole('button', { name: 'Close' })
  await tsla.hover()
  const last = (await tsla.boundingBox())!
  await page.mouse.down()
  await a.app.evaluate(() => void ((globalThis as any).__gone = 'TSLA'))
  await expect(row('TSLA 01/22/27 450P')).toHaveClass(/dim/)
  await page.mouse.up()
  await page.mouse.click(last.x + last.width / 2, last.y + last.height / 2)
  await page.waitForTimeout(400)
  expect(await panel(page, 'ticket').getByText(/ TSLA \d/).count()).toBe(0)
  expect(staged).toContain('MSFT')

  // left, the list is what is held, in its order
  await away()
  await expect(box().locator('tr.dim')).toHaveCount(0)
  await expect(row('META')).toHaveCount(0)
  await expect(heading('AMD')).toContainText('2')
  expect((await names()).indexOf('AMD')).toBeLessThan((await names()).indexOf('MSFT'))
  expect(await intents()).toBe(0)
})

test('Positions: a row that is no longer found while the list is in use stays the open position it is, until the list is left', async () => {
  const page = await open()
  await find().fill('a')
  const close = row('AAPL').getByRole('button', { name: 'Close' })
  await close.hover()
  const at = (await close.boundingBox())!
  // a buy of A fills: "a" now names exactly that one. Some AAPL is sold, and AMD is really closed.
  await churn((positions) => {
    const stock = positions.find((p) => p.symbol === 'AAPL')!
    const a = { ...stock, key: 'new-A', symbol: 'A', underlying: 'A', streamerSymbol: undefined, quantity: 7 }
    return [a, ...positions.filter((p) => p.symbol !== 'AMD').map((p) => (p === stock ? { ...p, quantity: 250 } : p))]
  })
  await expect(row('A')).toBeVisible()
  await expect(list().locator('.found')).toHaveText('1 of 18')
  await expect(row('AMD')).toContainText('Closed')
  await expect(row('AMD').getByRole('button')).toHaveCount(0)
  await expect(row('AAPL')).not.toHaveClass(/dim/)
  await expect(row('AAPL')).not.toContainText('Closed')
  await expect(row('AAPL').locator('td').nth(1)).toHaveText('250')
  await expect(box().locator('tr.dim')).toHaveCount(1)
  expect(await close.boundingBox()).toEqual(at)
  // Return in Find goes to the one it found, not to a row that only stays
  await find().press('Enter')
  await expect(box().locator('tr.current td.sym')).toHaveText(/^A$/)
  // looked up, or the ticket would go on to it after the Close
  await expect.poll(symbol).toBe('A')
  await page.mouse.click(at.x + at.width / 2, at.y + at.height / 2)
  await expectStaged(page, { name: 'AAPL', quantity: 250 })
  await away()
  await expect.poll(names).toEqual(['A'])
  expect(await intents()).toBe(0)
})

test('Positions: no notice, longer sum or wider number moves a row while the pointer is in the list', async () => {
  const page = await open()
  await resize(960, 640)
  await expect(list().locator('.totals')).not.toHaveClass(/not-current/)
  await page.evaluate(async () => window.tasty.setLink('red', await window.tasty.resolve('AMD')))
  // at the end of the list, where a list of another height would scroll by itself
  const scrolled = () => box().evaluate((el) => el.scrollTop)
  await box().hover()
  await page.mouse.wheel(0, 3000)
  await expect.poll(scrolled).toBeGreaterThan(20)
  await expect.poll(() => box().evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThan(1)

  // the narrowest without a scrollbar below the rows: any wider number needs one
  await list().locator('.panel').evaluate((el) => (el.style.width = '300px'))
  const fits = await box().evaluate((el: HTMLElement) => el.querySelector('table')!.offsetWidth + el.offsetWidth - el.clientWidth + 1)
  const room = () => box().evaluate((el) => el.clientHeight)

  for (const width of ['', '231px', '300px', '381px', '431px', '521px', `${fits}px`]) {
    await away()
    await list().locator('.panel').evaluate((el, width) => (el.style.width = width), width)
    await box().evaluate((el) => (el.scrollTop = el.scrollHeight))
    await page.waitForTimeout(150)
    const close = row('TSLA 01/22/27 450P').getByRole('button', { name: 'Close' })
    await close.hover()
    const at = await close.boundingBox()
    const heights = () => box().locator('tbody tr').evaluateAll((rows) => rows.map((r) => r.getBoundingClientRect().height))
    const were = await heights()
    const seen = await room()
    // gains a thousand times as large: every column and both sums get wider
    await a.app.evaluate(() => void ((globalThis as any).__big = true))
    await churn((positions) => ((globalThis as any).__big ? positions.map((p) => ({ ...p, averageOpenPrice: p.averageOpenPrice! + 123456 })) : positions))
    await expect(list().locator('.totals')).toContainText(/Open -\d+,\d{3},\d{3}|Open -\d{7,}|Open -\$\d+,\d{3},\d{3}/)
    expect((await close.boundingBox())!.y, `panel ${width}`).toBe(at!.y)
    expect(await heights(), `panel ${width}`).toEqual(were)
    expect(await room(), `panel ${width}`).toBe(seen)
    await a.app.evaluate(() => void ((globalThis as any).__big = false))
    await page.waitForTimeout(500)
    expect((await close.boundingBox())!.y, `panel ${width}, back`).toBe(at!.y)
  }

  // Close with no ticket to go to: what says so comes under the list, and goes without pulling it down
  await away()
  await list().locator('.panel').evaluate((el) => (el.style.width = ''))
  await setLink(page, 'positions', 'purple')
  await box().evaluate((el) => (el.scrollTop = el.scrollHeight))
  const close = row('TSLA 01/22/27 450P').getByRole('button', { name: 'Close' })
  await close.hover()
  const at = await close.boundingBox()
  await close.click()
  const notice = list().locator('.warn-box')
  await expect(notice).toContainText('No open ticket')
  expect(await close.boundingBox()).toEqual(at)
  await box().evaluate((el) => (el.scrollTop = el.scrollHeight))
  await close.hover()
  const end = await close.boundingBox()
  const height = () => box().evaluate((el) => el.clientHeight)
  const was = await height()
  await notice.getByRole('button', { name: 'Dismiss' }).dispatchEvent('click')
  await expect(notice).toHaveCount(0)
  await page.waitForTimeout(200)
  expect(await close.boundingBox()).toEqual(end)
  // its room is the list's again once the hand is gone
  await away()
  await expect.poll(height).toBeGreaterThan(was)
})

test('Positions: the line of an underlying adds up its positions, folds them, and says when a price is missing', async () => {
  const page = await open()
  await expect(list().locator('.totals')).not.toHaveClass(/not-current/)
  // one with a single position has no line of its own; columns that do not add up are empty
  await expect(box().locator('tr.group-row')).toHaveCount(5)
  const sums = await numbers('AAPL')
  expect([sums[0], sums[4], sums[5]]).toEqual(['', '', ''])
  const same = async (column: number) => {
    const { total, legs } = await box().evaluate((el, column) => {
      const rows = [...el.querySelectorAll<HTMLTableRowElement>('tbody tr[data-key]')]
      const i = rows.findIndex((r) => r.dataset.key === 'group:AAPL')
      const amount = (r: HTMLTableRowElement) => Number(r.cells[column].textContent!.replace(/[+,]/g, ''))
      return { total: amount(rows[i]), legs: rows.slice(i + 1, i + 4).map(amount) }
    }, column)
    return Math.abs(total - legs.reduce((a, b) => a + b, 0)) < 0.011
  }
  for (const name of ['Value', 'Day P/L']) {
    const column = await header(name).evaluate((th: HTMLTableCellElement) => th.cellIndex)
    await expect.poll(() => same(column), name).toBe(true)
  }

  // a fold hides the positions and none of the columns moves
  const lefts = () => list().locator('th').evaluateAll((ths) => ths.map((th) => Math.round(th.getBoundingClientRect().left)))
  const at = await lefts()
  await heading('AAPL').click()
  await expect(row('AAPL 01/15/27 290C')).toHaveCount(0)
  await expect(row('AMD')).toHaveCount(1)
  expect(await lefts()).toEqual(at)
  await list().getByRole('button', { name: 'Fold all' }).click()
  await expect(box().locator('tr[data-key]')).toHaveCount(5 + 4)
  await expect(list().getByText('18 positions', { exact: true })).toBeVisible()
  // the linked symbol shows on the line its positions are folded into
  await page.evaluate(async () => window.tasty.setLink('red', await window.tasty.resolve('NVDA')))
  await expect(heading('NVDA')).toHaveClass(/linked/)
  await list().getByRole('button', { name: 'Open all' }).click()
  await expect(box().locator('tr[data-key]')).toHaveCount(18 + 5)
  await expect(box().locator('tr.linked')).toHaveCount(3)
  // opening is looking at it; folding is not
  await heading('SPY').click()
  await expect(row('SPY 12/30/26 665P')).toHaveCount(0)
  expect(await symbol()).toBe('NVDA')
  await heading('SPY').click()
  await expect.poll(symbol).toBe('SPY')

  // a position without a known cost: the total of the others, and it does not look current
  const open_ = heading('AAPL').locator('td').nth(3)
  await expect(open_).not.toHaveClass(/not-current/)
  await churn((positions) => positions.map((p) => (p.symbol.startsWith('AAPL ') && p.quantity === -2 ? { ...p, averageOpenPrice: undefined } : p)))
  await expect(open_).toHaveClass(/not-current/)
  await expect(open_).toHaveAttribute('title', 'Not current: waiting for the price of AAPL 01/15/27 290C (average cost)')
  await expect(open_).toHaveText(/\d/)
  await expect(heading('NVDA').locator('td').nth(3)).not.toHaveClass(/not-current/)
})

test('Positions: a contract that cannot be looked up has no price and counts in no total, and gets its price once it can be', async () => {
  const failing = test.info().outputPath('failing')
  writeFileSync(failing, '')
  await open({ preload: 'failedLookups', serverEnv: { LOOKUPS_FAIL: failing } })
  await expect(row('AMD').locator('td').nth(6)).not.toHaveText('—')
  const futures = await inAccount().then((all) => all.map((p) => p.symbol).filter((s) => /^\.?\//.test(s)))
  expect(futures).toHaveLength(3)
  // Open P/L, Day P/L and Mark: the previous close must not pass for a price, nor its gain for one
  const figures = async (symbol: string) => {
    const all = await box().locator('tr[data-key]').filter({ has: a.page.locator(`td.sym[title="${symbol}"]`) }).locator('td').allTextContents()
    return [3, 4, 6].map((n) => all[n])
  }
  for (const symbol of futures) expect(await figures(symbol)).toEqual(['—', '—', '—'])
  const total = heading('/ES').locator('td').nth(3)
  await expect(total).toHaveText('—')
  await expect(total).toHaveAttribute('title', /^Not current: waiting for the price of \/ES/)
  await expect(list().locator('.totals')).toHaveAttribute('title', /^Not current: waiting for the price of \/ES/)

  rmSync(failing)
  await expect(list().locator('.totals')).not.toHaveClass(/not-current/, { timeout: 30_000 })
  for (const symbol of futures) expect(await figures(symbol)).not.toContain('—')
  await expect(total).toHaveText(/\d/)
  await expect(total).not.toHaveClass(/not-current/)
})

test('Positions: find says how many, says that it is on, and shows what a fold hides; Esc ends it', async () => {
  const page = await open()
  await list().getByRole('button', { name: 'Fold all' }).click()
  await box().focus()
  await page.keyboard.press('ControlOrMeta+f')
  await expect(find()).toBeFocused()
  await page.keyboard.type('aapl')
  await expect(list().locator('.found')).toHaveText('3 of 18')
  await expect(list().getByRole('note')).toContainText('Find is on: showing 3 of your 18 positions')
  expect(await names()).toEqual(['AAPL', 'AAPL', 'AAPL 01/15/27 290C', 'AAPL 01/22/27 295C'])
  // the account's sums and the underlying's stay whole
  const [, , , all] = await numbers('AAPL')
  await find().fill('aapl 290')
  expect(await names()).toEqual(['AAPL', 'AAPL 01/15/27 290C'])
  await expect(heading('AAPL')).toContainText('1 of 3')
  const [, , , one] = await numbers('AAPL')
  expect(Math.abs(Number(one.replace(/[+,]/g, '')) - Number(all.replace(/[+,]/g, '')))).toBeLessThan(400)
  await find().fill('zzz')
  await expect(list()).toContainText('No position matches “zzz”')
  await expect(list().getByRole('note')).toContainText('showing 0 of your 18 positions')
  await list().getByRole('button', { name: 'Show all' }).click()
  await expect(find()).toHaveValue('')
  await expect(box().locator('tr[data-key]')).toHaveCount(5 + 4)
  await find().fill('nvda')
  await page.keyboard.press('Enter')
  await page.keyboard.press('Escape')
  await expect(find()).toHaveValue('')
  await expect(list().getByRole('note')).toHaveCount(0)
  await expect(box().locator('tr[data-key]')).toHaveCount(5 + 4)
  expect(await intents()).toBe(0)
})

test('Positions: the arrow keys go through it with the linked panels, fold and open, and no key closes anything', async () => {
  const page = await open()
  await page.evaluate(async () => window.tasty.setLink('red', await window.tasty.resolve('AMD')))
  await expect(row('AMD')).toHaveClass(/linked/)
  await box().focus()
  await page.keyboard.press('ArrowDown')
  await expect.poll(symbol).toBe('AMZN')
  await page.keyboard.press('ArrowUp')
  await page.keyboard.press('ArrowUp')
  await expect.poll(symbol).toBe('AAPL')
  await expect(row('AAPL 01/22/27 295C')).toHaveClass(/current/)
  await expect(box().locator('tr.linked')).toHaveCount(4)
  for (let n = 0; n < 3; n++) await page.keyboard.press('ArrowUp')
  await expect(heading('AAPL')).toHaveClass(/current/)
  await page.keyboard.press('ArrowLeft')
  await expect(row('AAPL')).toHaveCount(0)
  await page.keyboard.press('ArrowRight')
  await expect(row('AAPL')).toHaveCount(1)
  // the ticket is linked, but what it holds is no order to close
  const was = await panel(page, 'ticket').innerText()
  for (const key of ['ArrowDown', 'Enter', 'Space', 'Delete', 'Backspace']) await page.keyboard.press(key)
  await page.waitForTimeout(400)
  expect(was).not.toMatch(/TO CLOSE \d/)
  expect(await panel(page, 'ticket').innerText()).not.toMatch(/TO CLOSE \d/)
  // to the last and the first, each in sight and clear of the headings
  for (const [key, name] of [['ArrowDown', 'TSLA 01/22/27 450P'], ['ArrowUp', '/ES']] as const) {
    for (let n = 0; n < 24; n++) await page.keyboard.press(key)
    const current = box().locator('tr.current')
    await expect(current).toContainText(name)
    await expect(current).toBeInViewport({ ratio: 0.9 })
    const [top, head] = [(await current.boundingBox())!.y, (await header('Qty').boundingBox())!]
    expect(top).toBeGreaterThanOrEqual(head.y + head.height - 1)
  }
  await expect.poll(symbol).toMatch(/^\/ES/)
  expect(await intents()).toBe(0)
})

test('Positions: a menu is about its own row while the list sorts, a folded underlying is copied as its one line, and every key is about the row with the focus', async () => {
  const page = await open({ rate: 50 })
  const menu = page.getByRole('menu')
  const title = menu.locator('.ctx-title b')
  const item = (name: string) => menu.getByRole('menuitem', { name })
  const copied = async () => (await a.app.evaluate(({ clipboard }) => clipboard.readText())).split('\n').map((l) => l.split('\t'))
  await header('Open P/L').getByRole('button').click()
  await churn(swing)
  const before = await intents()

  // the pointer is on the menu, not in the list: the rows still wait for it
  // The symbol stays pinned even when Playwright scrolls a wide row into view.
  await row('MSFT').locator('td.sym').click({ button: 'right' })
  await expect(title).toHaveText('MSFT')
  const was = await names()
  await away()
  await page.waitForTimeout(4500)
  expect(await names()).toEqual(was)
  await expect(title).toHaveText('MSFT')
  await item('Close position in ticket').click()
  await expectStaged(page, { name: 'MSFT', quantity: 40 })
  await away()
  await expect.poll(names, { timeout: 15_000 }).not.toEqual(was)

  // the marked row, a heading too, has its menu by keyboard and is what is copied
  await heading('AAPL').click()
  await expect(heading('AAPL').locator('.fold')).toHaveAttribute('aria-expanded', 'false')
  await box().focus()
  await page.keyboard.press('Meta+c')
  await expect.poll(async () => (await copied())[0][0]).toBe('AAPL 3')
  expect((await copied())[0]).toHaveLength((await header('Symbol').locator('xpath=../th').count()) - 1)
  await page.keyboard.press('Shift+F10')
  await expect(title).toHaveText('AAPL')
  await item('Copy table').click()
  await expect.poll(async () => (await copied())[0].slice(0, 3)).toEqual(['Symbol', 'Qty', 'Value'])
  // each position once: under a folded underlying in its line, and else by itself
  const first = (await copied()).slice(1).map((l) => l[0])
  expect(first.filter((n) => n.startsWith('AAPL'))).toEqual(['AAPL 3'])
  expect(first.filter((n) => n.startsWith('SPY'))).toHaveLength(4)
  expect(first).not.toContain('SPY 4')
  expect(first).toHaveLength((await inAccount()).length - 2)

  // on the Close of another row a key is about that one
  await row('META').getByRole('button', { name: 'Close' }).focus()
  await page.keyboard.press('Meta+c')
  await expect.poll(async () => (await copied())[0].slice(0, 2)).toEqual(['META', '25'])
  await page.keyboard.press('Shift+F10')
  await expect(title).toHaveText('META')
  await page.keyboard.press('Escape')

  // a header has its own menu, and still sorts
  await box().evaluate((el) => (el.ownerDocument.activeElement as HTMLElement).blur())
  await header('Open P/L').click({ button: 'right' })
  await item('Hide this column').click()
  await expect(header('Open P/L')).toHaveCount(0)
  expect(await intents()).toBe(before)
})

test('Positions and Orders: a later month of a future is what the linked chart and ticket show, not the front month', async () => {
  const page = await open()
  const front = await page.evaluate(async () => (await window.tasty.resolve('/ES')).symbol)
  const later = (await inAccount()).find((p) => p.symbol.startsWith('/ES') && p.symbol !== front)!.symbol
  const option = (await inAccount()).find((p) => p.symbol.startsWith('./ES'))!.symbol.replaceAll(front.slice(1), later.slice(1))
  const order = (instrumentType: string, symbol: string, price: number) => ({ orderType: 'Limit', timeInForce: 'Day', price, priceEffect: 'Debit', legs: [{ instrumentType, symbol, quantity: 1, action: instrumentType === 'Future' ? 'Buy' : 'Buy to Open' }] })
  const shows = async (s: string) => {
    for (const kind of ['chart', 'ticket']) await expect(panel(page, kind).locator('.symbol-input input').first(), kind).toHaveValue(s)
    expect(await symbol()).toBe(s)
  }
  const other = async () => {
    await page.evaluate(async () => window.tasty.setLink('red', await window.tasty.resolve('AMD')))
    await shows('AMD')
  }

  await row(later).locator('td.sym').click()
  await shows(later)
  // marked is what the panels show: the front month and its option are not
  await expect(box().locator('tr.linked:not(.group-row)')).toHaveText([new RegExp(`^${later}`)])
  await row(front).locator('td.sym').click()
  await shows(front)
  await expect(box().locator('tr.linked:not(.group-row)')).toHaveCount(2)
  // the option is on that month, and the arrow keys go by the contract too
  await other()
  await row(later).locator('td.sym').click()
  await page.keyboard.press('ArrowUp')
  await shows(front)
  await page.keyboard.press('ArrowDown')
  await shows(later)
  // without the front month, the heading shows the one held
  await churn((positions) => positions.filter((p) => p.underlying !== '/ES' || p.quantity !== 2))
  await away()
  await expect(row(front)).toHaveCount(0)
  await other()
  await heading('/ES').click()
  await heading('/ES').click()
  await shows(later)

  const ids = [await placeOrder(page, order('Future', later, 5000)), await placeOrder(page, order('Future Option', option, 1))].map((r) => r.intent.broker.orderId)
  await showTab(page, 'Orders')
  const orders = panel(page, 'orders')
  for (const id of ids) {
    await other()
    const link = orders.locator(`tr[data-key="${ACCOUNT}:${id}"] .link-symbol`)
    await expect(link).toHaveAttribute('title', `Show ${later} in linked panels`)
    await link.click()
    await shows(later)
    await expect(orders.locator('tr.linked')).toHaveCount(2)
  }
  await page.evaluate(async () => window.tasty.setLink('red', await window.tasty.resolve('/ES')))
  await shows(front)
  await expect(orders.locator('tr.linked')).toHaveCount(0)
})

test('Positions: narrow, Tab reaches the headers that are out of sight, brings each into view and sorts by it', async () => {
  const page = await open()
  await resize(960, 640)
  await expect(box().locator('th', { hasText: 'Δ' })).toHaveClass(/under/)
  await header('Symbol').getByRole('button').focus()
  const heads = await box().locator('th button').allTextContents()
  for (const name of heads.slice(1)) {
    await page.keyboard.press('Tab')
    const th = box().locator('th', { has: page.locator('button:focus') })
    await expect(th).toHaveText(name)
    await expect(th).not.toHaveClass(/under/)
  }
  await page.keyboard.press('Enter')
  await expect(box().locator('th[aria-sort]')).toHaveText(heads.at(-1)!)
  expect(await intents()).toBe(0)
})

test('Positions: in the smallest panel, each click over Close goes on, also past a number wider than the room', async () => {
  const page = await open()
  await churn((positions) => positions.map((p) => (p.symbol === 'AAPL' ? { ...p, quantity: 10_000, averageOpenPrice: 100 } : p)))
  await expect(row('AAPL').locator('td').nth(3)).toHaveText(/^\+1,\d{3},/)
  await list().locator('.panel').evaluate((el) => Object.assign(el.style, { width: '160px', height: '140px' }))
  const over = box().locator('th').last()
  const said = () => over.evaluate((th) => Number(th.dataset.more ?? 0))
  for (const look of ['graphite', 'workstation', 'terminal', 'daylight']) {
    await page.evaluate((l) => window.tasty.setLook(l as any), look)
    await expect(page.locator('html')).toHaveAttribute('data-look', look)
    await box().evaluate((el) => (el.scrollLeft = 0))
    await expect.poll(said, look).toBeGreaterThan(4)
    const shown = new Set<string>()
    for (let left = await said(); left; left = await said()) {
      await over.click()
      await expect.poll(said, look).toBeLessThan(left)
      for (const name of await box().locator('th:not(.under)').allTextContents()) shown.add(name)
    }
    for (const name of ['Day P/L', 'Avg', 'Mark', 'Δ']) expect([...shown], look).toContain(name)
  }

  // scrolled a little past its start, a quantity is whole or not there: without its sign, one sold short reads as held
  await churn((positions) => positions.map((p) => ({ ...p, quantity: p.symbol === 'AAPL' ? -1000 : -Math.abs(p.quantity) })))
  await expect(row('AAPL').locator('td').nth(1)).toHaveText(/^[-−]1,?000$/)
  for (const look of ['graphite', 'workstation', 'terminal', 'daylight']) {
    await page.evaluate((l) => window.tasty.setLook(l as any), look)
    await expect(page.locator('html')).toHaveAttribute('data-look', look)
    for (const width of [160, 180]) {
      await list().locator('.panel').evaluate((el, width) => (el.style.width = `${width}px`), width)
      await expect.poll(() => box().evaluate((el) => el.clientWidth)).toBeLessThanOrEqual(width)
      const seen = await box().evaluate(async (el) => {
        const frame = () => new Promise((ok) => requestAnimationFrame(ok))
        const [symbol, qty] = el.querySelectorAll('th')
        const out: { past: number; text: string; shown: boolean; inside: number }[] = []
        for (const past of [0, 1, 2, 3]) {
          await frame()
          const pinned = el.querySelector('table')!.hasAttribute('data-pinned')
          el.scrollLeft = qty.offsetLeft - (pinned ? symbol.offsetWidth : 0) + past
          await frame()
          await frame()
          const edge = pinned ? symbol.getBoundingClientRect().right : el.getBoundingClientRect().left
          for (const td of el.querySelectorAll('tbody tr[data-key] > td:nth-child(2)')) {
            if (!td.textContent) continue
            const words = document.createRange()
            words.selectNodeContents(td)
            out.push({ past, text: td.textContent, shown: getComputedStyle(td).visibility === 'visible', inside: words.getBoundingClientRect().left - edge })
          }
        }
        return out
      })
      const at = `${look}, ${width} px`
      expect(seen.filter((s) => s.past === 0 && s.shown && /^[-−]1,?000$/.test(s.text)).length, at).toBeGreaterThan(0)
      expect(new Set(seen.map((s) => s.past)).size, at).toBe(4)
      expect(seen.filter((s) => s.shown && s.inside < 0), at).toEqual([])
    }
  }
})

test('Positions: a long list keeps its place behind another tab and in a sort that moves its rows', async () => {
  const page = await open({ preload: 'manyPositions' })
  const top = () => box().evaluate((el) => el.scrollTop)
  await box().evaluate((el) => (el.scrollTop = 1500))
  await showTab(page, 'Orders')
  await expect(box()).toBeHidden()
  await showTab(page, 'Positions')
  await expect.poll(top).toBe(1500)
  // sorted: by itself it starts at the top, and stays where it is scrolled to while rows change places
  await header('Open P/L').getByRole('button').click()
  await expect.poll(top).toBe(0)
  await away()
  await churn(swing)
  await box().evaluate((el) => (el.scrollTop = 900))
  // the rows there are drawn: from here on only the sort changes them
  await page.waitForTimeout(500)
  const was = await names()
  await expect.poll(names, { timeout: 10_000 }).not.toEqual(was)
  await page.waitForTimeout(3000)
  expect(Math.abs((await top()) - 900)).toBeLessThan(40)
  // all of them are there
  await list().getByRole('button', { name: 'Fold all' }).click()
  await box().evaluate((el) => (el.scrollTop = 0))
  await expect(box().locator('tr.group-row').first()).toBeVisible()
  expect(await box().evaluate((el) => el.scrollHeight)).toBeLessThan(60 * 40)
})

test('Positions: the sort and what is folded are kept after a restart, and no search is', async () => {
  const page = await open()
  await header('Day P/L').getByRole('button').click()
  await header('Day P/L').getByRole('button').click()
  await heading('SPY').click()
  await find().fill('tsla')
  await expect(list().getByRole('note')).toBeVisible()
  await page.waitForTimeout(1000)
  const { home } = a
  const kept = server!
  await a.close({ keepHome: true, keepServer: true })
  await open({ server: kept, home })
  await expect(header('Day P/L')).toHaveAttribute('aria-sort', 'ascending')
  await expect(find()).toHaveValue('')
  await expect(list().getByRole('note')).toHaveCount(0)
  await expect(heading('SPY')).toBeVisible()
  await expect(row('SPY 12/30/26 665P')).toHaveCount(0)
  await expect(box().locator('tr[data-key]')).toHaveCount(18 + 5 - 4)
})
