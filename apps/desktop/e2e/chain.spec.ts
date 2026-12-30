import { expect, test, type Page } from '@playwright/test'
import { EVT } from '../src/shared/ipc'
import { partialVertical } from '../../../packages/core/tests/orderReports'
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
  // in the chart's group: beside a narrow watchlist the chain starts with fewer columns
  await page.locator('.dv-actions button[title="Add panel"]').nth(1).click()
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
    ctx.strokeRect = function (this: CanvasRenderingContext2D, ...box: [number, number, number, number]) {
      el.__labels.add('stroke')
      CanvasRenderingContext2D.prototype.strokeRect.apply(this, box)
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
  const { atm: held } = await read<{ atm: number }>(page, 'levels')
  /** Where every column is: a mark that comes or goes moves none of them. */
  const columns = async () => {
    const ids = await read<string[]>(page, 'columns')
    return Promise.all([...ids, 'strike'].map(async (id) => `${id} ${(await read<{ x: number }>(page, 'cellPoint', held, id)).x}`))
  }
  // every quote is in, so no column is still to grow
  await expect.poll(() => grid(page).evaluate((el: any) => [...Array(el.__grid.rowCount()).keys()].every((r) => /\d/.test(el.__grid.getRow(r).cAsk) && /\d/.test(el.__grid.getRow(r).pAsk)))).toBe(true)
  const steady = await columns()
  const call = (await read<{ call: string }>(page, 'getRow', (await read<{ atm: number }>(page, 'levels')).atm)).call
  const leg = (action: string, quantity: number) => [{ instrumentType: 'Equity Option', symbol: call, quantity, action }]
  await placeOrder(page, { orderType: 'Limit', timeInForce: 'Day', price: 90, priceEffect: 'Debit', legs: leg('Buy to Open', 12) })
  await expect.poll(labels).toContain('+12')
  await placeOrder(page, { orderType: 'Limit', timeInForce: 'Day', price: 0.01, priceEffect: 'Debit', legs: leg('Buy to Open', 10) })
  await placeOrder(page, { orderType: 'Limit', timeInForce: 'Day', price: 99, priceEffect: 'Credit', legs: leg('Sell to Close', 10) })
  await expect.poll(() => read<string>(page, 'describe', held)).toMatch(/Long 12 call(?=[^]*Buy 10 call)[^]*Sell 10 call/)
  await expect.poll(labels).toEqual(expect.arrayContaining(['+12', 'stroke']))
  expect(await columns()).toEqual(steady)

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
  // With room for them, the orders on the strike have their numbers too.
  const body = chain.locator('.panel').first()
  await body.evaluate((el) => (el.style.cssText = `position:fixed;left:0;top:0;z-index:1500;width:${innerWidth}px;height:400px`))
  await expect.poll(labels).toEqual(expect.arrayContaining(['B10', 'S10']))
  await body.evaluate(async (el) => {
    el.style.cssText = ''
    // the size is seen after the first frame, painted in the second
    for (let i = 0; i < 3; i++) await new Promise((done) => requestAnimationFrame(done))
  })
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
  // The panel is about as low as shows the strip of dates: choose there, on screen or not.
  await chain.locator('.exp-strip button').first().dispatchEvent('click')
  await expect.poll(() => read<{ sigmas: unknown[] }>(page, 'levels').then((l) => l?.sigmas?.length)).toBeGreaterThan(0)
  const names = await painted(page)
  await expect
    .poll(async () => {
      const { sigmas } = await read<{ sigmas: { sigma: number; at: number }[] }>(page, 'levels')
      const [first, last] = await read<[number, number]>(page, 'visibleRows')
      // two on spot's own line are named together: "±1 ±2σ"
      const on = (await names()).flatMap((name) => (/^[+−±]1 [+−±]2σ$/.test(name) ? [`${name.slice(0, 2)}σ`, name.slice(3)] : [name]))
      return sigmas.filter((s) => s.at > first && s.at <= last && !on.includes(`${s.sigma > 0 ? '+' : '−'}${Math.abs(s.sigma)}σ`) && !on.includes(`±${Math.abs(s.sigma)}σ`))
    }, { timeout: 15_000 })
    .toEqual([])
})

test('spot’s tag covers no strike and no other name, at any width of the panel', async () => {
  test.setTimeout(120_000)
  a = await launch()
  const { page } = a
  await expectConnected(page)
  await page.locator('.dv-actions button[title="Add panel"]').first().click()
  await page.locator('.add-menu').getByText('Option Chain').click()
  const chain = panel(page, 'chain')
  for (const symbol of ['AAPL', 'SPX', 'SPY']) {
    await pickSymbol(chain, symbol)
    await expect.poll(() => read<{ call: string } | null>(page, 'getRow', 0).then((r) => r?.call)).toMatch(symbol === 'SPX' ? /^SPXW? / : new RegExp(`^${symbol} `))
    // The first date's expected moves are on spot's own line, or close to it.
    await chain.locator('.exp-strip button').first().click()
    await expect.poll(() => read<{ sigmas: unknown[] }>(page, 'levels').then((l) => l?.sigmas?.length)).toBeGreaterThan(0)
    const look = () =>
      chain.locator('.panel').first().evaluate(async (panel: HTMLElement) => {
        const canvas = panel.querySelector('canvas.grid-canvas') as any
        const ctx = canvas.getContext('2d') as CanvasRenderingContext2D
        const { fillText, fillRect } = CanvasRenderingContext2D.prototype
        type Drawn = { is: string; bold: boolean; l: number; r: number; t: number; b: number }
        let drawn: Drawn[] = []
        const accent = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim()
        const probe = document.createElement('canvas').getContext('2d')!
        probe.fillStyle = accent
        const ox = () => ctx.getTransform().e / (window.devicePixelRatio || 1)
        ctx.fillRect = function (x, y, w, h) {
          const l = x + ox()
          const r = l + w
          // A repainted cell, header or body covers whatever was drawn there in an earlier frame.
          if (this.globalAlpha === 1 && w >= 10 && h >= 18) drawn = drawn.filter((d) => d.r <= l || d.l >= r || d.b <= y || d.t >= y + h)
          // the tag, not spot's line
          if (this.fillStyle === probe.fillStyle && h > 2) drawn.push({ is: 'tag', bold: false, l, r, t: y, b: y + h })
          fillRect.call(this, x, y, w, h)
        }
        ctx.fillText = function (s: string, x: number, y: number) {
          const w = this.measureText(s).width
          const l = (this.textAlign === 'center' ? x - w / 2 : this.textAlign === 'right' ? x - w : x) + ox()
          drawn.push({ is: s, bold: /600|700|bold/.test(this.font), l, r: l + w, t: y - 4, b: y + 4 })
          fillText.call(this, s, x, y)
        }
        const bad: string[] = []
        const seen = { tag: 0, head: 0 }
        for (let w = 200; w <= innerWidth; w += 12) {
          drawn = []
          panel.style.cssText = `position:fixed;left:0;top:0;z-index:1500;width:${w}px;height:460px`
          // the size is seen after the first frame, painted in the second
          for (let i = 0; i < 3; i++) await new Promise((done) => requestAnimationFrame(done))
          const { price } = canvas.__grid.levels()
          const tag = drawn.filter((d) => d.is === 'tag').at(-1)
          const named = drawn.filter((d) => /\d/.test(d.is) && Math.abs(Number(d.is.replace(/[^\d.]/g, '')) - price) < price * 0.001 && !d.bold)
          if (!named.length) bad.push(`${w}: spot is nowhere`)
          if (!tag) {
            seen.head++
            if (named.some((d) => d.t > 37)) bad.push(`${w}: spot has no ground`)
            continue
          }
          seen.tag++
          const mid = (tag.t + tag.b) / 2
          for (const d of drawn) {
            if (d.is === 'tag' || Math.abs((d.t + d.b) / 2 - mid) > 20 || named.includes(d)) continue
            if (d.l < tag.r && d.r > tag.l && (d.bold || (d.t < tag.b && d.b > tag.t))) bad.push(`${w}: ${d.is}`)
          }
        }
        delete (ctx as any).fillText
        delete (ctx as any).fillRect
        panel.style.cssText = ''
        return { bad, both: seen.tag > 0 }
      })
    await expect(async () => expect(await look(), symbol).toEqual({ bad: [], both: true })).toPass({ timeout: 40_000 })
  }
})

test('figures, dates and strategies fade only where more of them are hidden, and the mouse wheel moves them', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  await page.locator('.dv-actions button[title="Add panel"]').first().click()
  await page.locator('.add-menu').getByText('Option Chain').click()
  const chain = panel(page, 'chain')
  await pickSymbol(chain, 'AAPL')
  await chain.getByRole('button', { name: 'Strategy' }).click()
  await expect(chain.locator('.sb-legs tbody tr').first()).toBeVisible({ timeout: 20_000 })
  const size = async (w: number, h: number) => {
    await chain.locator('.panel').first().evaluate((el, [w, h]) => void (el.style.cssText = `position:fixed;left:0;top:0;z-index:1500;width:${w}px;height:${h}px`), [w, h])
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))))
  }
  const rows = { figures: chain.locator('.opt-header'), dates: chain.locator('.exp-strip'), strategies: chain.getByRole('tablist') }
  /** How wide each side fades, and how much is hidden there. */
  const sides = (row: (typeof rows)['dates']) =>
    row.evaluate((el) => {
      const css = getComputedStyle(el)
      return { fade: ['--cut-left', '--cut-right'].map((name) => Math.round(parseFloat(css.getPropertyValue(name)))), hidden: [Math.round(el.scrollLeft), Math.round(el.scrollWidth - el.clientWidth - el.scrollLeft)], masked: css.maskImage.includes('gradient') }
    })
  const fades = (hidden: number[]) => ({ fade: hidden.map((h) => (h <= 1 ? 0 : Math.min(24, h))), hidden, masked: hidden.some((h) => h > 1) })

  await size(290, 640)
  for (const [name, row] of Object.entries(rows)) {
    await expect(row, name).toBeVisible()
    const start = await sides(row)
    expect(start.hidden[1], name).toBeGreaterThan(40)
    expect(start, name).toEqual(fades(start.hidden))
    const hidden = start.hidden[0]! + start.hidden[1]!
    await row.hover()
    // to the end, a step from it, and back to the start
    for (const [turn, left] of [[5000, hidden], [-40, hidden - 40], [-5000, 0]] as const) {
      await page.mouse.wheel(0, turn)
      await expect.poll(() => sides(row), { message: `${name} after ${turn}` }).toEqual(fades([left, hidden - left]))
    }
  }
  // The strategy in use is in view, clear of the fade.
  const tabs = rows.strategies.getByRole('tab')
  await tabs.last().evaluate((el: HTMLElement) => el.click())
  await expect.poll(async () => (await sides(rows.strategies)).hidden[1]).toBe(0)
  await rows.figures.evaluate((el) => void (el.scrollLeft = 5000))

  // Wide enough for all of it: no fade, also when the end was in view. The figures wrap where they can.
  for (const [w, h] of [[1000, 640], [700, 640], [420, 640]] as const) {
    await size(w, h)
    await expect.poll(async () => (await sides(rows.figures)).masked, { message: `figures at ${w}` }).toBe(false)
    if (w === 1000) await expect.poll(() => sides(rows.strategies)).toEqual(fades([0, 0]))
  }
})

test('a partial SPY vertical with the buy missing marks both counts unconfirmed', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  await page.locator('.dv-actions button[title="Add panel"]').nth(1).click()
  await page.locator('.add-menu').getByText('Option Chain').click()
  await pickSymbol(panel(page, 'chain'), 'SPY')
  const rows = () => grid(page).evaluate((el: any) => {
    const g = el.__grid
    return Array.from({ length: g?.rowCount() ?? 0 }, (_, i) => g.getRow(i).strike as number)
  })
  await expect.poll(rows).toEqual(expect.arrayContaining([685, 690]))
  const strikes = await rows()
  const call = async (strike: number) => (await read<{ call: string }>(page, 'getRow', strikes.indexOf(strike))).call
  const snapshot = await page.evaluate(() => window.tasty.accountSnapshot())
  const win = await a.app.browserWindow(page)
  for (const missing of [true, false]) {
    const labels = await painted(page)
    const order = partialVertical(missing)
    order.accountNumber = snapshot.accountNumber!
    order.legs[0].symbol = await call(685)
    const buy = order.missingLegs?.[0] ?? order.legs[1]
    buy.symbol = await call(690)
    await win.evaluate((w, { channel, data }) => w.webContents.send(channel, data), { channel: EVT.account, data: { ...snapshot, orders: [order] } })
    await expect.poll(() => read<string>(page, 'describe', strikes.indexOf(690))).toContain(missing ? 'Live, unconfirmed' : '(Live)')
    await expect(grid(page)).toHaveAccessibleName(missing ? /unconfirmed/ : 'Option Chain')
    await expect.poll(labels).toEqual(expect.arrayContaining(missing ? ['S1?', 'B2?'] : ['S1', 'B1']))
    if (missing && process.env.TD_SHOTS) await page.screenshot({ path: process.env.TD_SHOTS + '/chain-unconfirmed.png' })
  }
})
