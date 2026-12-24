import { expect, test, type Locator, type Page } from '@playwright/test'
import type { TastyDeskClient, UserStateEntry } from '@tasty-desk/protocol'
import { expectConnected, launch, pairPhone, panel, pickSymbol, placeOrder, type Launched, type TestHooks } from './app'

// The chart panel on @tasty-desk/charts against a simulator server: drawings
// (tools, keyboard), live sync with another device through the server, scaling
// by the price axis, and dragging a working order's line to change its price.

let a: Launched
let phone: TastyDeskClient | null = null
test.afterEach(async () => {
  phone?.close()
  phone = null
  await a?.close()
})

type Engine = {
  series: { length: number; close: Float64Array; time: Float64Array }
  mainScale: { toY(p: number): number; fromY(y: number): number }
  mainPane: { top: number; height: number }
  plotWidth: number
  getDrawings(): { id: string; type: string; text?: string; points: { time: number; price: number }[] }[]
  getIndicators(): { type: string }[]
  hitTest(x: number, y: number): { kind: string; id?: string }
  formatPrice(p: number): string
}

/** Evaluate `fn` with the chart engine in the page: write it as `({ __engine: e }) => …` (no closures). */
function engine<T, A = undefined>(chart: Locator, fn: (el: { __engine: Engine }, arg: A) => T, arg?: A): Promise<T> {
  return chart.locator('.chart-canvas').evaluate(fn as never, arg) as Promise<T>
}

async function canvasBox(chart: Locator) {
  const b = await chart.locator('.chart-canvas').boundingBox()
  if (!b) throw new Error('chart not laid out')
  return b
}

async function openChart(page: Page, symbol: string) {
  const chart = panel(page, 'chart')
  await pickSymbol(chart, symbol)
  await expect(chart.locator('.overlay-note')).toHaveCount(0, { timeout: 20_000 })
  await expect.poll(() => engine(chart, ({ __engine: e }) => e.series.length), { timeout: 20_000 }).toBeGreaterThan(50)
  // painted at least once with these bars (scales are only valid after a frame)
  await expect.poll(() => engine(chart, ({ __engine: e }) => (e.hitTest(0, 0), e.mainPane.height))).toBeGreaterThan(50)
  return chart
}

test('placing a text note keeps the editor focused for typing', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  const chart = await openChart(page, 'SPY')
  const b = await canvasBox(chart)
  await chart.getByRole('button', { name: 'Text note' }).click()
  await page.mouse.click(b.x + b.width * 0.4, b.y + b.height * 0.3)
  await expect(chart.getByPlaceholder('Note')).toBeFocused()
  await page.keyboard.type('Watch support')
  await page.keyboard.press('Enter')
  await expect(chart.getByPlaceholder('Note')).toHaveCount(0)
  expect(await engine(chart, ({ __engine: e }) => e.getDrawings().map((d) => d.text))).toEqual(['Watch support'])
})

test('an invalid indicator length reverts to the applied value on blur', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  const chart = await openChart(page, 'SPY')
  await chart.getByRole('button', { name: 'Indicators' }).click()
  const menu = page.locator('.ind-menu')
  await menu.getByRole('button', { name: /Exponential Moving Average/ }).click()
  await menu.getByLabel('Source').selectOption('hlc3')
  const length = menu.getByLabel('Length')
  await length.fill('0')
  await length.blur()
  await expect(menu.locator('.ind-head')).toContainText('EMA 21 hlc3')
  await expect(length).toHaveValue('21')
  await length.fill('34')
  await length.blur()
  await expect(menu.locator('.ind-head')).toContainText('EMA 34 hlc3')
  await expect(length).toHaveValue('34')
})

test('dragging the price axis up stretches the chart about its middle, down squeezes it, as on TradingView', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  const chart = await openChart(page, 'SPY')
  const b = await canvasBox(chart)
  const pane = () => engine(chart, ({ __engine: e }) => ({ top: e.mainPane.top, height: e.mainPane.height, high: e.mainScale.fromY(e.mainPane.top), low: e.mainScale.fromY(e.mainPane.top + e.mainPane.height), axis: e.plotWidth }))
  const dragAxis = async (from: number, to: number) => {
    const p = await pane()
    const x = b.x + p.axis + 20
    await page.mouse.move(x, b.y + p.top + p.height * from)
    await page.mouse.down()
    await page.mouse.move(x, b.y + p.top + p.height * to, { steps: 8 })
    await page.mouse.up()
    // the scale is as it was dragged after the next frame
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))
    const q = await pane()
    expect((q.high + q.low) / 2).toBeCloseTo((p.high + p.low) / 2, 3)
    return (q.high - q.low) / (p.high - p.low)
  }
  // a first small drag ends auto-scale, which follows each tick and would move the middle by itself
  const s = await pane()
  await page.mouse.move(b.x + s.axis + 20, b.y + s.top + s.height * 0.5)
  await page.mouse.down()
  await page.mouse.move(b.x + s.axis + 20, b.y + s.top + s.height * 0.55, { steps: 4 })
  await page.mouse.up()
  // from 0.5 to 0.2 of the pane: (0.5 + 0.2) / (0.8 + 0.2) of the prices are left
  expect(await dragAxis(0.5, 0.2)).toBeCloseTo(0.7, 2)
  expect(await dragAxis(0.2, 0.5)).toBeCloseTo(1 / 0.7, 2)
})

test('draws with tools and shortcuts, and syncs drawings with another device', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  const chart = await openChart(page, 'SPY')
  phone = await pairPhone(a.server)
  const seen: UserStateEntry[] = []
  phone.on('userState', (e) => seen.push(e))
  const count = () => chart.locator('.chart-host').getAttribute('data-drawings').then(Number)
  const b = await canvasBox(chart)

  // Horizontal line: one click.
  await chart.getByRole('button', { name: 'Horizontal line' }).click()
  await page.mouse.click(b.x + b.width * 0.4, b.y + b.height * 0.3)
  await expect.poll(count).toBe(1)

  // Trend line: drag from one point to another.
  await chart.getByRole('button', { name: 'Trend line' }).click()
  await page.mouse.move(b.x + b.width * 0.3, b.y + b.height * 0.6)
  await page.mouse.down()
  await page.mouse.move(b.x + b.width * 0.55, b.y + b.height * 0.4, { steps: 6 })
  await page.mouse.up()
  await expect.poll(count).toBe(2)

  // Tools from a group's flyout: fib retracement, then Escape disarms a tool.
  await chart.getByRole('button', { name: 'More tools' }).nth(2).click()
  await page.getByRole('menuitem', { name: /Trend-based fib extension/ }).click()
  await expect(chart.getByRole('button', { name: 'Trend-based fib extension' })).toHaveAttribute('aria-pressed', 'true')
  await page.keyboard.press('Escape')
  await expect(chart.getByRole('button', { name: 'Pointer' })).toHaveClass(/on/)

  // Alt+H: a horizontal line at the crosshair, Alt+V a vertical one.
  await page.mouse.move(b.x + b.width * 0.5, b.y + b.height * 0.5)
  await page.keyboard.press('Alt+KeyH')
  await page.keyboard.press('Alt+KeyV')
  await expect.poll(count).toBe(4)

  // Select the first line by clicking it, delete it with the keyboard.
  const y = await engine(chart, ({ __engine: e }) => e.mainScale.toY(e.getDrawings()[0]!.points[0]!.price))
  await page.mouse.click(b.x + b.width * 0.2, b.y + y)
  await page.keyboard.press('Delete')
  await expect.poll(count).toBe(3)

  // The other device got every change through the server.
  await expect.poll(() => (seen.filter((e) => e.key === 'chart/SPY').at(-1)?.value as { drawings?: unknown[] } | undefined)?.drawings?.length, { timeout: 10_000 }).toBe(3)
  const stored = await phone.call('state.get', { keys: ['chart/SPY'] })
  expect((stored.entries[0]!.value as { drawings: { type: string }[] }).drawings.map((d) => d.type).sort()).toEqual(['hline', 'trend', 'vline'])

  // Indicators: add RSI from the picker; it follows the symbol too.
  await chart.getByRole('button', { name: 'Indicators' }).click()
  await page.locator('.ind-menu').getByRole('button', { name: /Relative Strength Index/ }).click()
  await page.keyboard.press('Escape')
  await expect.poll(() => engine(chart, ({ __engine: e }) => e.getIndicators().map((i) => i.type))).toEqual(['rsi'])
  await expect.poll(async () => ((await phone!.call('state.get', { keys: ['chart/SPY'] })).entries[0]!.value as { indicators: unknown[] }).indicators.length).toBe(1)

  // The phone draws: the desktop shows it live.
  const cur = (await phone.call('state.get', { keys: ['chart/SPY'] })).entries[0]!.value as { drawings: unknown[] }
  const t = await engine(chart, ({ __engine: e }) => e.series.time[e.series.length - 20]!)
  await phone.call('state.set', { key: 'chart/SPY', value: { ...cur, drawings: [...cur.drawings, { id: 'from-phone', type: 'hline', points: [{ time: t, price: 1 }] }] } })
  await expect.poll(count).toBe(4)
  expect(await engine(chart, ({ __engine: e }) => e.getDrawings().some((d) => d.id === 'from-phone'))).toBe(true)

  // Series type and scale persist per symbol.
  await chart.getByRole('combobox', { name: 'Series type' }).selectOption('heikin-ashi')
  await chart.getByRole('button', { name: 'Log' }).click()
  await expect.poll(async () => ((await phone!.call('state.get', { keys: ['chart/SPY'] })).entries[0]!.value as { seriesType: string; priceMode: string })).toMatchObject({ seriesType: 'heikin-ashi', priceMode: 'log' })

  // Another symbol starts clean; coming back restores SPY's chart.
  await pickSymbol(chart, 'QQQ')
  await expect.poll(count).toBe(0)
  await pickSymbol(chart, 'SPY')
  await expect.poll(count).toBe(4)
  expect(await engine(chart, ({ __engine: e }) => e.getIndicators().length)).toBe(1)

  // Monthly bars come from daily history.
  await chart.getByRole('button', { name: 'M', exact: true }).click()
  await expect.poll(() => engine(chart, ({ __engine: e }) => e.series.length), { timeout: 20_000 }).toBeGreaterThan(12)
})

test('bars missed in an outage and late corrections reach the open chart', async () => {
  a = await launch()
  const { page, app } = a
  await expectConnected(page)
  const chart = await openChart(page, 'SPY')
  await chart.getByRole('button', { name: '1H', exact: true }).click()
  const hourly = () => engine(chart, ({ __engine: e }) => e.series.length > 50 && e.series.time[9]! - e.series.time[8]! === 3600)
  await expect.poll(hourly, { timeout: 20_000 }).toBe(true)
  // The last bar moves with the simulator: compare the ones before it.
  const read = () =>
    engine(chart, ({ __engine: e }) => {
      const s = e.series as unknown as Record<'time' | 'open' | 'high' | 'low' | 'close' | 'volume', Float64Array>
      return Array.from(s.time.subarray(0, e.series.length), (time, i) => ({ time, open: s.open[i]!, high: s.high[i]!, low: s.low[i]!, close: s.close[i]!, volume: s.volume[i]! }))
    })
  const send = (candles: unknown[], snapshot = false) =>
    app.evaluate(({ BrowserWindow }, u) => BrowserWindow.getAllWindows()[0]!.webContents.send('md:candles', u), { key: 'SPY{=1h}', snapshot, candles })

  const all = await read()
  const n = all.length
  await send([...all.slice(0, n - 12), ...all.slice(n - 5)], true)
  await expect.poll(async () => (await read()).length).toBe(n - 7)
  // the history comes back newest first, in two messages
  await send(all.slice(n - 8, n - 5))
  await page.waitForTimeout(400)
  await send(all.slice(n - 12, n - 8))
  await expect.poll(async () => (await read()).slice(0, n - 1)).toEqual(all.slice(0, n - 1))

  // the final values of a bar that is not the newest
  const final = { ...all[n - 2]!, high: 999, close: 555, volume: 12_345 }
  await send([final])
  await expect.poll(async () => (await read())[n - 2]).toEqual(final)
  expect((await read()).length).toBeGreaterThanOrEqual(n)
})

test('drags a working order line to a new price (confirmed, with Touch ID) and cancels it from the chart', async () => {
  a = await launch()
  const { page, app } = a
  await expectConnected(page)
  const chart = await openChart(page, 'AAPL')

  // A resting buy limit inside the visible price range, below the market.
  const px = await engine(chart, ({ __engine: e }) => {
    const p = e.mainScale.fromY(e.mainPane.top + e.mainPane.height * 0.6)
    return Math.round(Math.min(p, e.series.close[e.series.length - 1]! * 0.995) * 100) / 100
  })
  const sent = await placeOrder(page, {
    orderType: 'Limit',
    timeInForce: 'Day',
    price: px,
    priceEffect: 'Debit',
    legs: [{ instrumentType: 'Equity', symbol: 'AAPL', quantity: 3, action: 'Buy to Open' }]
  })
  expect(sent.ok).toBe(true)
  const working = () =>
    page.evaluate(() =>
      (window as any).tasty.accountSnapshot().then((s: any) => s.orders.filter((o: any) => o.status === 'Live' && o.legs[0].symbol === 'AAPL' && o.legs[0].quantity === 3))
    )
  await expect.poll(async () => (await working()).length, { timeout: 10_000 }).toBe(1)

  // The order line is on the chart, at its price.
  const b = await canvasBox(chart)
  await expect.poll(() => engine(chart, ({ __engine: e }, price) => e.hitTest(100, e.mainScale.toY(price)).kind, px)).toBe('order')
  // Drags are a share of the pane, not fixed pixels: on a small screen (the CI
  // runner's is 1024 wide) the pane is only 175 px high, and a line dropped
  // below it is off the chart, where its × cannot be clicked.
  const dragDown = async (price: number) => {
    const [y, dy] = await engine(chart, ({ __engine: e }, p) => [e.mainScale.toY(p), e.mainPane.height * 0.15] as const, price)
    await page.mouse.move(b.x + 100, b.y + y)
    await page.mouse.down()
    await page.mouse.move(b.x + 100, b.y + y + dy, { steps: 8 })
    await page.mouse.up()
  }

  // Drag it down: a confirmation shows the server's review, with the old and new price.
  const before = (await app.evaluate(() => (globalThis as any).__tastyTest.prompts.length)) as number
  await dragDown(px)
  const dialog = page.getByRole('alertdialog', { name: 'Change order price?' })
  await expect(dialog).toBeVisible()
  await expect(dialog).toContainText('Buy to Open 3 AAPL')
  // the reviewed change itself: its exact price, account and environment (H13)
  await expect(dialog.locator('.frozen-change')).toContainText('account 5WT00001')
  await expect(dialog.locator('.frozen-change')).toContainText('SIMULATOR')
  await expect(dialog.locator('.frozen-change')).toContainText('Reviewed by the simulator')
  const first = Number((await dialog.getByRole('button', { name: /^Change to / }).textContent())!.replace('Change to ', ''))
  expect(first).toBeLessThan(px)

  // "Keep" puts the line back and sends nothing.
  await dialog.getByRole('button', { name: 'Keep' }).click()
  await expect(dialog).toHaveCount(0)
  expect((await working())[0].price).toBe(px)

  // A pending change is void when the order changes before it is confirmed (H13):
  // another device moves the order; the dialog goes away and nothing is sent.
  await dragDown(px)
  await expect(page.getByRole('alertdialog', { name: 'Change order price?' }).locator('.frozen-change')).toBeVisible()
  const moved = Math.round((px - 0.01) * 100) / 100
  const other = await page.evaluate(
    async ({ id, p }) => {
      const t = (window as any).tasty
      const i = await t.preview({ accountNumber: '5WT00001', operation: 'replace', orderId: id, changes: { orderType: 'Limit', timeInForce: 'Day', price: p, priceEffect: 'Debit' }, clientRequestId: crypto.randomUUID() })
      return (await t.submitIntent({ intentId: i.id, accountNumber: '5WT00001' })).outcome
    },
    { id: (await working())[0].id, p: moved }
  )
  expect(other).toBe('accepted')
  await expect(page.getByRole('alertdialog', { name: 'Change order price?' })).toHaveCount(0)
  await expect.poll(async () => (await working()).map((o: any) => o.price), { timeout: 10_000 }).toEqual([moved])

  // It says so over the chart, and an order line under those words can still be dragged.
  const said = chart.locator('.chart-notice')
  await expect(said).toContainText('was not sent')
  expect(
    await said.evaluate((el) => {
      const r = el.getBoundingClientRect()
      return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))
    })
  ).toBe(false)

  // Again, and confirm: the order is replaced at the new price after Touch ID.
  const before2 = (await app.evaluate(() => (globalThis as any).__tastyTest.prompts.length)) as number
  await dragDown(moved)
  await expect(page.getByRole('alertdialog').locator('.frozen-change')).toBeVisible()
  const change = page.getByRole('alertdialog').getByRole('button', { name: /^Change to / })
  const target = Number((await change.textContent())!.replace('Change to ', ''))
  expect(target).toBeLessThan(moved)
  await change.click()
  await expect.poll(async () => (await working()).map((o: any) => o.price), { timeout: 10_000 }).toEqual([target])
  const prompts = (await app.evaluate(() => (globalThis as any).__tastyTest.prompts)) as TestHooks['prompts']
  expect(prompts.length).toBe(before2 + 1)
  expect(before2).toBeGreaterThan(before)
  expect(prompts.at(-1)).toMatch(/^change an order: .*AAPL/)

  // Cancel from the line's ×, confirmed (once the chart shows the replacement).
  await expect(page.getByRole('alertdialog')).toHaveCount(0)
  const { id } = (await working())[0]
  const cancelButton = () =>
    engine(
      chart,
      ({ __engine: e }, o) => {
        const y = e.mainScale.toY(o.price)
        for (let x = e.plotWidth - 4; x > e.plotWidth - 60; x--) {
          const hit = e.hitTest(x, y)
          if (hit.kind === 'order-cancel' && (hit as { ids?: string[] }).ids?.join() === o.id) return { x, y }
        }
        return { x: -1, y }
      },
      { id, price: target }
    )
  await expect.poll(async () => (await cancelButton()).x).toBeGreaterThan(0)
  const cancelAt = await cancelButton()
  await page.mouse.click(b.x + cancelAt.x, b.y + cancelAt.y)
  await page.getByRole('alertdialog', { name: 'Cancel this order?' }).getByRole('button', { name: 'Cancel order' }).click()
  await expect.poll(async () => (await working()).length, { timeout: 10_000 }).toBe(0)
})
