import { expect, test } from '@playwright/test'
import { EVT } from '../src/shared/ipc'
import { startSimServer, type SimServer } from '../scripts/sim-server.mjs'
import { expectConnected, launch, pairPhone, panel, showTab, type Launched } from './app'

// 300 positions in 60 groups: QAA to QCH, each a stock and four calls.
let server: SimServer
let a: Launched
test.beforeEach(async () => {
  server = await startSimServer({ preload: '../server/tests/manyPositions.ts' })
  a = await launch({ server })
  await expectConnected(a.page)
  await showTab(a.page, 'Positions')
  await expect(panel(a.page, 'positions').getByText('300 positions', { exact: true })).toBeAttached()
})
test.afterEach(async () => {
  await a?.close()
  await server?.stop()
})

const list = () => panel(a.page, 'positions')
const box = () => list().locator('.scroll')
const focused = () => a.page.evaluate(() => document.activeElement?.closest('tr')?.querySelector('td')?.textContent)
const row = (symbol: string) => list().locator('tbody tr:not(.group-row)').filter({ has: a.page.locator('td.sym', { hasText: new RegExp(`^${symbol}$`) }) })
const scrollTo = (top: number) => box().evaluate((el, top) => new Promise<void>((ok) => ((el.scrollTop = top), requestAnimationFrame(() => requestAnimationFrame(() => ok())))), top)
/** another device trades: the account changes, not this window */
async function trader() {
  const phone = await pairPhone(server, 'all')
  const accountNumber = '5WT00001'
  const trade = async (symbol: string, action: 'Buy to Open' | 'Sell to Close', quantity: number) => {
    const i = await phone.preview({ accountNumber, order: { orderType: 'Market', timeInForce: 'Day', legs: [{ instrumentType: 'Equity', symbol, quantity, action }] } })
    expect((await phone.submitIntent({ accountNumber, intentId: i.id })).outcome).toBe('accepted')
  }
  return { trade, phone, accountNumber }
}

/** Scrolls all the way down: the quantities that came into view, the gaps in view, how many places the columns had, and the rows drawn. */
function walk() {
  return box().evaluate(async (el) => {
    const frame = () => new Promise((ok) => requestAnimationFrame(ok))
    const seen: number[] = []
    const lefts = new Set<string>()
    let gaps = 0
    for (let top = 0; ; top += 150) {
      el.scrollTop = top
      await frame()
      await frame()
      const view = el.getBoundingClientRect()
      for (const tr of el.querySelectorAll<HTMLTableRowElement>('tbody tr')) {
        const r = tr.getBoundingClientRect()
        if (r.bottom <= view.top || r.top >= view.top + el.clientHeight) continue
        if (tr.classList.contains('spacer-row')) gaps++
        else if (!tr.classList.contains('group-row')) {
          const n = Number(tr.cells[1].textContent)
          if (!seen.includes(n)) seen.push(n)
        }
      }
      lefts.add([...el.querySelectorAll('th')].slice(0, 3).map((th) => Math.round(th.getBoundingClientRect().left)).join())
      if (top >= el.scrollHeight - el.clientHeight) return { seen, gaps, lefts: lefts.size, rows: el.querySelectorAll('tbody tr').length }
    }
  })
}

test('a long list draws only what is in view, and every row is there, in order and right, when scrolled to', async () => {
  // every price is there and the columns fit them, at most 300 ms later: until then they widen, scrolled or not
  await expect(list().locator('.totals')).not.toHaveClass(/not-current/)
  await a.page.waitForTimeout(500)
  const drawn = () => list().locator('tbody tr').count()
  expect(await drawn()).toBeLessThan(60)
  const want = await a.page.evaluate(async () => {
    const held = (await window.tasty.accountSnapshot()).positions
    return [...held].sort((x, y) => x.underlying.localeCompare(y.underlying)).map((p) => p.quantity)
  })
  // narrow, the names take more lines: rows differ in height
  for (const width of ['', '230px']) {
    await list().evaluate((el, width) => (el.style.width = width), width)
    await scrollTo(0)
    const got = await walk()
    expect(got.seen, `panel ${width}`).toEqual(want)
    expect(got, `panel ${width}`).toMatchObject({ gaps: 0, lefts: 1 })
    expect(got.rows).toBeLessThan(60)
  }
  await list().evaluate((el) => (el.style.width = ''))
  await scrollTo(100000)
  // the last one: its Close stages the order for that position
  const last = list().locator('tbody tr').last()
  await expect(last.locator('td').nth(1)).toHaveText('299')
  await expect(last.locator('td').nth(5)).toHaveText(/\d/)
  await last.getByRole('button', { name: 'Close' }).click()
  const ticket = panel(a.page, 'ticket')
  await expect(ticket.locator('.legs')).toContainText('QCH')
  await expect(ticket.locator('label', { hasText: 'Quantity' }).locator('input')).toHaveValue('299')
})

test('a press on Close while the account changes acts on the row that was pressed, or on none', async () => {
  const { trade } = await trader()
  await scrollTo(2000)
  const mine = row('QAR')
  await mine.scrollIntoViewIfNeeded()
  const close = mine.getByRole('button', { name: 'Close' })
  const qty = panel(a.page, 'ticket').locator('label', { hasText: 'Quantity' }).locator('input')

  // a position comes that sorts far above, and one just above it changes, during the press
  await close.hover()
  const at = (await close.boundingBox())!
  await a.page.mouse.down()
  await trade('AAA', 'Buy to Open', 7)
  await trade('QAQ', 'Buy to Open', 5)
  await expect(row('QAQ').locator('td').nth(1)).toHaveText('1085')
  await expect(list().getByText('301 positions', { exact: true })).toBeAttached()
  expect(Math.abs((await close.boundingBox())!.y - at.y)).toBeLessThan(1)
  await a.page.mouse.up()
  await expect(qty).toHaveValue('1085')
  await expect(panel(a.page, 'ticket').locator('.legs')).toContainText('QAR')

  // the position itself changes during the press: nothing is staged for the size that was not pressed
  await panel(a.page, 'ticket').locator('.symbol-input input').first().focus()
  await close.hover()
  await a.page.mouse.down()
  await trade('QAR', 'Buy to Open', 3)
  await expect(mine.locator('td').nth(1)).toHaveText('1088')
  await a.page.mouse.up()
  await expect(a.page.locator('.press-again')).toBeVisible()
  // and the close staged before is dropped, as its position is not what it was
  await expect(qty).toHaveCount(0)
})

test('a press on Cancel while other orders change asks about the order that was pressed, or about none', async () => {
  const { page } = a
  const { trade, phone, accountNumber } = await trader()
  const order = async (symbol: string) => {
    const i = await phone.preview({ accountNumber, order: { orderType: 'Limit', timeInForce: 'Day', price: 1, priceEffect: 'Debit', legs: [{ instrumentType: 'Equity', symbol, quantity: 1, action: 'Buy to Open' }] } })
    const sent = await phone.submitIntent({ accountNumber, intentId: i.id })
    return sent.broker!.orderId!
  }
  const ids = [await order('QAA'), await order('QAB'), await order('QAC')]
  await showTab(page, 'Orders')
  const orders = panel(page, 'orders')
  const cancel = (id: string) => orders.locator('tbody tr', { hasText: `#${id}` }).getByRole('button', { name: 'Cancel', exact: true })
  const dialog = page.getByRole('alertdialog')

  // another order comes above it, fills and goes during the press
  await expect(cancel(ids[2])).toBeVisible()
  await cancel(ids[1]).hover()
  await page.mouse.down()
  await trade('QAA', 'Buy to Open', 1)
  await expect.poll(() => page.evaluate(async () => (await window.tasty.accountSnapshot()).orders.map((o) => o.status).sort())).toEqual(['Filled', 'Live', 'Live', 'Live'])
  await expect(orders.locator('tbody tr:not(.dim)')).toHaveCount(3)
  await page.mouse.up()
  await expect(dialog).toContainText('QAB')
  await expect(dialog).not.toContainText('QAC')
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)

  // a new one, first in the list, waits below while the pointer is here: the pressed row stays under it
  await cancel(ids[1]).hover()
  const at = (await cancel(ids[1]).boundingBox())!
  await page.mouse.down()
  const added = await order('QAD')
  await expect(cancel(added)).toBeVisible()
  await expect.poll(async () => (await cancel(ids[1]).boundingBox())!.y).toBe(at.y)
  await page.mouse.up()
  await expect(dialog).toContainText('QAB')
  await expect(dialog).not.toContainText('QAD')
})

test('scroll place and focus survive an update, and a scroll away from the focus; Tab goes on to the next row', async () => {
  const { trade } = await trader()
  await scrollTo(3000)
  const mine = row('QAZ')
  await mine.scrollIntoViewIfNeeded()
  await mine.getByRole('button', { name: 'Close' }).focus()
  const y = async () => (await mine.boundingBox())!.y
  const before = await y()
  // one comes at the top and another goes
  await trade('AAA', 'Buy to Open', 7)
  await trade('QAA', 'Sell to Close', 1000)
  await expect(list().getByText('300 positions', { exact: true })).toBeAttached()
  await expect(row('AAA')).toHaveCount(1)
  await expect.poll(async () => Math.abs((await y()) - before)).toBeLessThan(1)
  expect(await focused()).toBe('QAZ')

  await scrollTo(100000)
  expect(await focused()).toBe('QAZ')
  await trade('AAB', 'Buy to Open', 7)
  await expect(list().getByText('301 positions', { exact: true })).toBeAttached()
  expect(await focused()).toBe('QAZ')
  await a.page.keyboard.press('Tab')
  const next = await focused()
  expect(next).toMatch(/^QAZ .+/)
  await a.page.keyboard.press('Shift+Tab')
  expect(await focused()).toBe('QAZ')
  await expect(mine.getByRole('button', { name: 'Close' })).toBeInViewport()
  // from the panel's toolbar the list comes next, for the arrow keys, then the headers and the first row, wherever the list is.
  // Out of use for a moment, it is in order again.
  await scrollTo(3000)
  await list().getByRole('button', { name: 'Columns' }).focus()
  await expect(box().locator('tbody tr[data-key]').first()).toContainText('AAA')
  await a.page.keyboard.press('Tab')
  await expect(box()).toBeFocused()
  // past the headers, which sort
  await box().locator('th button').last().focus()
  await a.page.keyboard.press('Tab')
  expect(await focused()).toBe('AAA')
  for (let i = 0; i < 40; i++) await a.page.keyboard.press('Tab')
  const at = await box().evaluate((el) => {
    const all = [...el.querySelectorAll('tbody tr:not(.spacer-row, .group-row)')]
    return all.indexOf(document.activeElement!.closest('tr')!)
  })
  expect(at).toBeGreaterThan(0)
  await expect(list().locator('button:focus')).toBeInViewport()
})

test('Tab goes to the next position over a heading and over one that cannot be closed, also when scrolled away', async () => {
  const { page } = a
  const tab = async (key: 'Tab' | 'Shift+Tab') => {
    await scrollTo(100000)
    await page.keyboard.press(key)
    return focused()
  }
  await scrollTo(3000)
  await box().locator('th button').last().focus()
  await page.keyboard.press('Tab')
  expect(await focused()).toBe('QAA')

  // the last of a group, the heading of the next, and its first
  await scrollTo(3000)
  const names = await box().evaluate((el) => [...el.querySelectorAll<HTMLTableRowElement>('tbody tr')].map((tr) => [tr.className, tr.cells[0].textContent!]))
  const heading = names.findIndex(([c], i) => i > 12 && c === 'group-row')
  const [last, first] = [names[heading - 1][1], names[heading + 1][1]]
  await row(last).getByRole('button', { name: 'Close' }).focus()
  expect(await tab('Tab')).toBe(first)
  expect(await tab('Shift+Tab')).toBe(last)

  // that first one and the one after it get an unconfirmed count: their Close is off
  const snapshot = await page.evaluate(() => window.tasty.accountSnapshot())
  const [stock, call, next] = snapshot.positions.filter((p) => p.underlying === first)
  const positions = snapshot.positions.map((p) => (p === stock || p === call ? { ...p, stale: true } : p))
  const win = await a.app.browserWindow(page)
  await win.evaluate((w, { channel, data }) => w.webContents.send(channel, data), { channel: EVT.account, data: { ...snapshot, positions } })
  await row(last).scrollIntoViewIfNeeded()
  await expect(row(first).getByRole('button', { name: 'Close' })).toBeDisabled()
  await tab('Tab')
  await expect(list().locator('tr:has(button:focus) td').nth(1)).toHaveText(String(next.quantity))
  expect(await tab('Shift+Tab')).toBe(last)
})

test('by arrow keys the marked row is always in view below the headings, in every look and in each table', async () => {
  const { page } = a
  const { phone, accountNumber } = await trader()
  for (const symbol of ['QAA', 'QAB', 'QAC', 'QAD', 'QAE', 'QAF', 'QAG', 'QAH']) {
    const i = await phone.preview({ accountNumber, order: { orderType: 'Limit', timeInForce: 'Day', price: 1, priceEffect: 'Debit', legs: [{ instrumentType: 'Equity', symbol, quantity: 1, action: 'Buy to Open' }] } })
    await phone.submitIntent({ accountNumber, intentId: i.id })
  }
  /** how far the marked row is cut, at the top by the headings and at the bottom by the panel; in Positions and Orders the list keeps the focus */
  const cut = (kind: string) =>
    panel(page, kind).locator('.scroll').evaluate((el) => {
      const row = el.querySelector('tr.current') ?? document.activeElement!
      const r = row.getBoundingClientRect()
      const top = el.querySelector('th')?.getBoundingClientRect().bottom ?? el.getBoundingClientRect().top
      return { row: row.matches('tr'), above: Math.max(0, Math.floor(top - r.top + 0.01)), below: Math.max(0, Math.floor(r.bottom - el.getBoundingClientRect().top - el.clientHeight + 0.01)) }
    })
  for (const look of ['graphite', 'workstation', 'terminal', 'daylight'] as const) {
    await page.evaluate((l) => window.tasty.setLook(l), look)
    for (const [kind, tab, down, up] of [['positions', 'Positions', 30, 25], ['orders', 'Orders', 7, 6], ['account', 'Account', 7, 6]] as const) {
      await showTab(page, tab)
      const scroll = panel(page, kind).locator('.scroll')
      if (kind !== 'positions') await scroll.evaluate((el) => ((el.style.flex = 'none'), (el.style.height = '100px')))
      await scroll.evaluate((el) => (el.scrollTop = 0))
      await (kind === 'account' ? scroll.locator('tbody tr[tabindex]').first() : scroll).focus()
      for (const [key, times] of [['ArrowDown', down], ['ArrowUp', up]] as const) {
        for (let i = 0; i < times; i++) {
          await page.keyboard.press(key)
          expect(await cut(kind), `${look}, ${kind}, ${key} ${i + 1}`).toEqual({ row: true, above: 0, below: 0 })
        }
        if (key === 'ArrowDown') expect(await scroll.evaluate((el) => el.scrollTop), `${look}, ${kind}`).toBeGreaterThan(0)
      }
      // rows of whole pixels: with a part of one, a scroll now and then left the marked row cut by a pixel
      if (kind === 'positions') {
        const heights = await scroll.locator('tbody tr[data-key]').evaluateAll((all) => all.map((tr) => tr.getBoundingClientRect().height))
        expect(heights.length).toBeGreaterThan(0)
        expect(heights.filter((h) => h % 1), look).toEqual([])
      }
    }
  }
  await showTab(page, 'Positions')
  // what is seen marked is what is copied, and what the menu is about
  await box().focus()
  for (let i = 0; i < 20; i++) await page.keyboard.press('ArrowDown')
  for (let i = 0; i < 11; i++) await page.keyboard.press('ArrowUp')
  const name = await list().locator('tr.current td').first().textContent()
  await page.keyboard.press('Meta+c')
  await expect.poll(() => a.app.evaluate(({ clipboard }) => clipboard.readText())).toContain(`${name}\t`)
  await page.keyboard.press('Shift+F10')
  await expect(page.getByRole('menu').locator('.ctx-title b')).toHaveText(name!)
})
