import { expect, test, type Page } from '@playwright/test'
import { expectConnected, launch, panel, pickSymbol, placeOrder, type Launched } from './app'

let a: Launched
test.afterEach(async () => a?.close())

const grid = (page: Page) => panel(page, 'chain').locator('canvas.grid-canvas')
const read = <T,>(page: Page, method: string, ...args: unknown[]) =>
  grid(page).evaluate((el: any, [m, xs]: [string, unknown[]]) => el.__grid?.[m](...xs), [method, args] as [string, unknown[]]) as Promise<T>

test('the option chain opens at the money, marks what is held and working, remembers its columns and never sends', async () => {
  test.setTimeout(120_000)
  a = await launch()
  const { page } = a
  await expectConnected(page)
  // A slow start shows the pairing dialog before the automatic pairing is done.
  const cancel = page.locator('.modal').getByRole('button', { name: 'Cancel' })
  if (await cancel.isVisible()) await cancel.click()
  await page.locator('.dv-actions button[title="Add panel"]').first().click()
  await page.locator('.add-menu').getByText('Option Chain').click()
  const chain = panel(page, 'chain')
  await pickSymbol(chain, 'AAPL')

  // At the money: spot sits between two strikes in view, one and two sigma around it.
  await expect.poll(() => read<{ sigmas: unknown[] }>(page, 'levels').then((l) => l?.sigmas?.length)).toBe(4)
  const { price: spot, atm, sigmas } = await read<{ price: number; atm: number; sigmas: { sigma: number; price: number }[] }>(page, 'levels')
  const [first, last] = await read<[number, number]>(page, 'visibleRows')
  expect(atm).toBeGreaterThan(first)
  expect(atm).toBeLessThan(last)
  const strike = (r: number) => read<{ strike: number; call: string; put: string; cBid: string }>(page, 'getRow', r)
  expect(Math.abs((await strike(atm)).strike - spot)).toBeLessThanOrEqual(2.5)
  expect(sigmas.map((s) => s.sigma)).toEqual([-2, -1, 1, 2])

  // Expirations: kind, settlement, days left, volatility, the expected move twice.
  await expect(chain.locator('.exp-strip button').first()).toContainText(/(W|M|Q|EOM)PM\d+d\d+\.\d%±\d+\.\d+±\d+\.\d%/)
  await expect(chain.locator('.exp-strip .exp-event.earnings')).not.toHaveCount(0)

  // A filled order is a position on its strike, a resting one an order.
  const leg = (symbol: string, action: string, quantity: number) => ({ instrumentType: 'Equity Option', symbol, quantity, action })
  const near = await strike(atm + 1)
  await placeOrder(page, { orderType: 'Limit', timeInForce: 'Day', price: 90, priceEffect: 'Debit', legs: [leg(near.call, 'Buy to Open', 3)] })
  await placeOrder(page, { orderType: 'Limit', timeInForce: 'GTC', price: 0.01, priceEffect: 'Debit', legs: [leg(near.put, 'Buy to Open', 5)] })
  await expect.poll(() => read<string>(page, 'describe', atm + 1)).toMatch(/Long 3 call, opened at [\d.]+\nBuy 5 put, Limit 0\.01 GTC/)

  // A click on the ask fills the ticket, and nothing goes to the broker.
  const orders = () => page.evaluate(() => (window as any).tasty.accountSnapshot().then((s: any) => s.orders.length))
  const before = await orders()
  const box = (await grid(page).boundingBox())!
  const at = await read<{ x: number; y: number }>(page, 'cellPoint', atm, 'cAsk')
  await page.mouse.click(box.x + at.x, box.y + at.y)
  await expect(panel(page, 'ticket').locator('.legs')).toContainText(/AAPL .*C/)
  expect(await orders()).toBe(before)

  // Columns: what is chosen survives a reload of the window.
  const menu = page.locator('.col-menu')
  await chain.getByRole('button', { name: 'Columns' }).click()
  await menu.getByRole('button', { name: 'Reset' }).click()
  expect(await read<string[]>(page, 'columns')).toEqual(expect.arrayContaining(['cDelta', 'pDelta']))
  await menu.getByLabel('Delta').uncheck()
  await menu.getByLabel('Gamma').check()
  await page.keyboard.press('Escape')
  await expect(menu).toHaveCount(0)
  await expect.poll(() => read<string[]>(page, 'columns')).not.toContain('cDelta')
  await page.waitForTimeout(1000) // the write to the server is debounced
  await page.reload()
  await expectConnected(page)
  await expect(grid(page)).toBeVisible()
  await expect.poll(() => read<string[]>(page, 'columns').then((c) => c?.includes('cDelta'))).toBe(false)
  await chain.getByRole('button', { name: 'Columns' }).click()
  await expect(menu.getByLabel('Gamma')).toBeChecked()
  await expect(menu.getByLabel('Delta')).not.toBeChecked()
})

/** Everything the chain writes on its canvas from now on (prices come from an atlas and aren't in it). */
async function painted(page: Page): Promise<() => Promise<string[]>> {
  await grid(page).evaluate((el: any) => {
    const ctx = el.getContext('2d')
    const draw = CanvasRenderingContext2D.prototype.fillText
    el.__labels = new Set<string>()
    ctx.fillText = function (this: CanvasRenderingContext2D, label: string, x: number, y: number) {
      el.__labels.add(label)
      draw.call(this, label, x, y)
    }
  })
  return () => grid(page).evaluate((el: any) => [...el.__labels])
}

test('a strike shows a position and an order on the same contract, and every expected move in view', async () => {
  test.setTimeout(120_000)
  a = await launch()
  const { page } = a
  await expectConnected(page)
  const cancel = page.locator('.modal').getByRole('button', { name: 'Cancel' })
  if (await cancel.isVisible()) await cancel.click()
  // The bottom group: a short, narrow panel that clips what sticks out of it.
  await page.locator('.dv-groupview', { has: page.locator('.dv-tab', { hasText: 'Positions' }) }).locator('.dv-actions button[title="Add panel"]').click()
  await page.locator('.add-menu').getByText('Option Chain').click()
  const chain = panel(page, 'chain')
  await pickSymbol(chain, 'AAPL')
  await expect.poll(() => read<{ atm: number }>(page, 'levels').then((l) => l?.atm)).toBeGreaterThan(0)

  // Every choice in the column menu can be reached with the mouse.
  await chain.getByRole('button', { name: 'Columns' }).click()
  const reach = await page.locator('.col-menu').evaluate((menu) =>
    [...menu.querySelectorAll('input, button')].map((el) => {
      const b = el.getBoundingClientRect()
      return menu.contains(document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2))
    })
  )
  expect(reach.length).toBeGreaterThan(10)
  expect(reach).not.toContain(false)

  await page.keyboard.press('Escape')

  // As narrow as a chain gets used.
  const dragLeftEdge = async (by: number) => {
    const edge = (await grid(page).boundingBox())!
    await page.mouse.move(edge.x, edge.y + 40)
    await page.mouse.down()
    await page.mouse.move(edge.x + by, edge.y + 40, { steps: 5 })
    await page.mouse.up()
  }
  const scroller = chain.locator('.grid-scroll')
  await dragLeftEdge((await scroller.evaluate((el) => el.clientWidth)) - 310)
  await expect.poll(() => scroller.evaluate((el) => el.clientWidth)).toBeLessThan(330)

  // Twelve calls held, ten more bid for and ten offered: every mark is on the strike.
  const labels = await painted(page)
  const call = (await read<{ call: string }>(page, 'getRow', (await read<{ atm: number }>(page, 'levels')).atm)).call
  const leg = (action: string, quantity: number) => [{ instrumentType: 'Equity Option', symbol: call, quantity, action }]
  await placeOrder(page, { orderType: 'Limit', timeInForce: 'Day', price: 90, priceEffect: 'Debit', legs: leg('Buy to Open', 12) })
  await expect.poll(labels).toContain('+12')
  await placeOrder(page, { orderType: 'Limit', timeInForce: 'Day', price: 0.01, priceEffect: 'Debit', legs: leg('Buy to Open', 10) })
  await placeOrder(page, { orderType: 'Limit', timeInForce: 'Day', price: 99, priceEffect: 'Credit', legs: leg('Sell to Close', 10) })
  await expect.poll(labels).toEqual(expect.arrayContaining(['B10', 'S10']))

  // The marks take no room from the prices: every digit fits its column (6 px of
  // it padding), and the last column can be scrolled to.
  const prices = await grid(page).evaluate((el: any) => {
    const ctx = document.createElement('canvas').getContext('2d')!
    ctx.font = el.getContext('2d').font.replace(/^.*?([\d.]+px)/, '400 12px')
    const [first, last] = el.__grid.visibleRows()
    const x = (id: string) => el.__grid.cellPoint(first, id).x
    return ['c', 'p'].map((side) => {
      let text = 0
      for (let r = first; r <= last; r++) for (const id of ['Bid', 'Ask']) text = Math.max(text, ctx.measureText(el.__grid.getRow(r)[side + id]).width)
      return { side, needs: Math.ceil(text) + 6, has: x(side + 'Ask') - x(side + 'Bid') }
    })
  })
  for (const p of prices) expect(p.has, `${p.side} price column`).toBeGreaterThanOrEqual(p.needs)
  await scroller.evaluate((el) => (el.scrollLeft = el.scrollWidth))
  const view = (await scroller.boundingBox())!
  // The grid follows a frame after the scroll.
  await expect.poll(async () => (await grid(page).boundingBox())!.x + (await read<{ x: number }>(page, 'cellPoint', 0, 'pAsk')).x).toBeLessThan(view.x + view.width - 20)
  await scroller.evaluate((el) => (el.scrollLeft = 0))

  // Time value follows spot, also while the option's own quote stands still.
  // The column needs room: a small screen leaves this panel too narrow for it.
  await dragLeftEdge(-280)
  await chain.getByRole('button', { name: 'Columns' }).click()
  const checked = page.locator('.col-menu input:checked')
  while (await checked.count()) await checked.first().uncheck()
  await page.getByLabel('Extrinsic value').check()
  await page.keyboard.press('Escape')
  await expect.poll(() => read<string[]>(page, 'columns')).toContain('cExtrinsic')
  const stale = await grid(page).evaluate(
    (el: any) =>
      new Promise<number>((done) => {
        let frames = 0
        let bad = 0
        let last = ''
        const look = () => {
          const row = el.__grid.levels().atm - 1
          const now = `${row}|${el.__grid.getRow(row).cExtrinsic}`
          // unchanged for a whole frame, so the paint has had its turn
          if (now === last && `${row}|${el.__grid.drawn(row, 'cExtrinsic')}` !== now) bad++
          last = now
          if (++frames < 300) requestAnimationFrame(look)
          else done(bad)
        }
        requestAnimationFrame(look)
      })
  )
  expect(stale).toBe(0)

  // An expiration this near has its moves between the same strikes as spot.
  await pickSymbol(chain, 'SPY')
  await expect.poll(() => read<{ call: string } | null>(page, 'getRow', 0).then((r) => r?.call)).toMatch(/^SPY /)
  await chain.locator('.exp-strip button').first().click()
  await expect.poll(() => read<{ sigmas: unknown[] }>(page, 'levels').then((l) => l?.sigmas?.length)).toBeGreaterThan(0)
  const names = await painted(page)
  await expect
    .poll(async () => {
      const { sigmas } = await read<{ sigmas: { sigma: number; at: number }[] }>(page, 'levels')
      const [first, last] = await read<[number, number]>(page, 'visibleRows')
      const on = await names()
      return sigmas.filter((s) => s.at > first && s.at <= last && !on.includes(`${s.sigma > 0 ? '+' : '−'}${Math.abs(s.sigma)}σ`) && !on.includes(`±${Math.abs(s.sigma)}σ`))
    }, { timeout: 15_000 })
    .toEqual([])
})
