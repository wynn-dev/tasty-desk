import { expect, test, type Page } from '@playwright/test'
import { EVT } from '../src/shared/ipc'
import { clickOption, expectConnected, launch, panel, pickSymbol, placeOrder, type Launched } from './app'

let a: Launched
test.afterEach(async () => a?.close())

const chainOf = async (page: Page) => {
  await page.locator('.dv-actions button[title="Add panel"]').nth(1).click()
  await page.locator('.add-menu').getByText('Option Chain').click()
  return panel(page, 'chain')
}
const row = (page: Page, r = 0) => panel(page, 'chain').locator('canvas.grid-canvas').evaluate((el: any, r) => el.__grid?.getRow(r) as { call: string; put: string } | null, r)

test('the option chain keeps the expiration when the symbol changes, marks the dates held and working, and leaves the ticket alone', async () => {
  test.setTimeout(120_000)
  a = await launch()
  const { page } = a
  await expectConnected(page)
  const chain = await chainOf(page)
  await pickSymbol(chain, 'SPY')
  const on = chain.locator('.exp-strip button.on')
  const date = on.locator('.exp-date')
  const dates = chain.locator('.exp-strip button')
  const shows = (root: RegExp) => expect.poll(() => row(page).then((r) => r?.call)).toMatch(root)
  await shows(/^SPY /)

  // A monthly in the middle of the strip: SPY and QQQ list it, and SPX has two on that day.
  const monthly = chain.locator('.exp-strip button', { has: page.locator('.exp-kind.monthly') }).first()
  await monthly.click()
  const chosen = (await date.textContent())!
  await clickOption(page, chain, 'cAsk')
  const legs = panel(page, 'ticket').locator('.legs')
  await expect(legs).toContainText(/SPY [\d/]+ [\d.]+C/, { useInnerText: true })
  const leg = (await legs.innerText()).match(/SPY [\d/]+ [\d.]+C/)![0]
  // A linked ticket follows the symbol, as ever. This one is on its own from here.
  await chain.locator('.link-picker > .link-dot').click()
  await chain.locator('.link-menu .link-none').click()

  await pickSymbol(chain, 'QQQ')
  await shows(/^QQQ /)
  await expect(date).toHaveText(chosen)
  await pickSymbol(chain, 'SPX')
  await shows(/^SPX /)
  await expect(date).toHaveText(chosen)
  await expect(on.locator('.exp-kind')).toHaveText('M')
  await expect(chain.locator('.exp-missing')).toHaveCount(0)
  await expect(legs).toContainText(leg, { useInnerText: true })

  // A date the next symbol lacks: the nearest is shown and said, and the choice is still there on the way back.
  await pickSymbol(chain, 'SPY')
  await shows(/^SPY /)
  await expect(date).toHaveText(chosen)
  await dates.nth(3).click()
  const daily = (await date.textContent())!
  await pickSymbol(chain, 'AAPL')
  await shows(/^AAPL /)
  if ((await date.textContent()) !== daily) await expect(chain.locator('.exp-missing')).toHaveText(`${await date.textContent()} is the nearest: AAPL has no ${daily}`)
  await pickSymbol(chain, 'SPY')
  await shows(/^SPY /)
  await expect(date).toHaveText(daily)
  await expect(chain.locator('.exp-missing')).toHaveCount(0)

  // The date shown is in sight wherever the strip is scrolled to.
  await dates.last().scrollIntoViewIfNeeded()
  await expect(on).toBeInViewport({ ratio: 1 })

  // Held and working, each on its own date.
  await monthly.click()
  await expect.poll(() => row(page).then((r) => r?.call)).not.toBeNull()
  const held = (await row(page))!
  const order = (symbol: string, price: number) => ({ orderType: 'Limit', timeInForce: 'Day', price, priceEffect: 'Debit', legs: [{ instrumentType: 'Equity Option', symbol, quantity: 2, action: 'Buy to Open' }] })
  await placeOrder(page, order(held.call, 400))
  await expect(monthly.locator('.exp-marks .held.long')).toBeVisible()
  await expect(monthly).toHaveAttribute('title', /Position: 2 long/)
  await dates.nth(3).click()
  await expect.poll(() => row(page).then((r) => r?.put)).not.toBe(held.put)
  await placeOrder(page, order((await row(page))!.put, 0.01))
  await expect(dates.nth(3).locator('.exp-marks .working.buy')).toBeVisible()
  await expect(dates.nth(3)).toHaveAttribute('title', /1 working order$/)
  await expect(chain.locator('.exp-marks i')).toHaveCount(2)
})

test('time and sales stays still while older trades are read, counts the new ones, and lists only trades of the smallest size', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  await page.locator('.dv-actions button[title="Add panel"]').nth(1).click()
  await page.locator('.add-menu').getByText('Time & Sales').click()
  const tape = panel(page, 'timesales')
  await pickSymbol(tape, 'AAPL')
  const canvas = tape.locator('canvas')
  await expect(canvas).toBeVisible({ timeout: 20_000 })
  const win = await a.app.browserWindow(page)
  let time = Date.now()
  const trades = (n: number, size: number) =>
    win.evaluate((w, { channel, data }) => w.webContents.send(channel, data), {
      channel: EVT.timesales,
      data: { symbol: 'AAPL', items: Array.from({ length: n }, () => ({ time: (time += 1000), price: 100, size, bid: 0, ask: 0, side: 'BUY', exchange: 'Q' })) }
    })
  const top = () => canvas.evaluate((el: any) => el.__tape.top().time as number)
  /** What is painted, as one number per picture. */
  const picture = () => canvas.evaluate((el: HTMLCanvasElement) => new Promise<string>((done) => requestAnimationFrame(() => done(el.toDataURL()))))
  const newest = tape.locator('.tape-newest')

  await trades(200, 7)
  await expect(newest).toHaveCount(0)
  const list = tape.locator('.grid-scroll')
  await expect.poll(() => list.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeGreaterThan(600)
  await list.evaluate((el) => (el.scrollTop = 600))
  await expect(newest).toBeVisible()
  const [reading, seen] = [await top(), await picture()]
  for (let i = 0; i < 8; i++) await trades(50, 9)
  // the simulator's own trades come in as well
  await expect.poll(async () => Number((await newest.textContent())!.replace(/\D/g, ''))).toBeGreaterThanOrEqual(400)
  expect(await top()).toBe(reading)
  expect(await picture()).toBe(seen)

  await newest.click()
  await expect(newest).toHaveCount(0)
  await expect.poll(top).not.toBe(reading)
  expect(await list.evaluate((el) => el.scrollTop)).toBe(0)

  const sizes = () => canvas.evaluate((el: any) => el.__tape.rows().map((r: { size: number }) => r.size) as number[])
  await trades(2, 88_000)
  await tape.getByLabel('Min size').fill('80000')
  await expect.poll(sizes).toEqual([88_000, 88_000])
  await trades(400, 9)
  await trades(1, 90_000)
  await expect.poll(sizes).toEqual([90_000, 88_000, 88_000])

  await page.waitForTimeout(1000) // the desk is saved a moment later
  await page.reload()
  await expectConnected(page)
  await expect(tape.getByLabel('Min size')).toHaveValue('80000')
  await expect(tape).toContainText('No trade of 80,000 or more yet')
})
