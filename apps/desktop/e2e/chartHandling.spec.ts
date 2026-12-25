import { expect, test, type Locator, type Page } from '@playwright/test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { TastyDeskClient } from '@tasty-desk/protocol'
import { expectConnected, launch, pairPhone, panel, pickSymbol, placeOrder, type Launched } from './app'

// The everyday handling of charts: what belongs to the panel and what to the symbol, undo,
// the keyboard, and one crosshair for linked charts.

let a: Launched
let phone: TastyDeskClient | null = null
test.afterEach(async () => {
  phone?.close()
  phone = null
  await a?.close()
})

type Any = any // eslint-disable-line @typescript-eslint/no-explicit-any

/** Evaluate `fn` with the chart's engine, in the page (no closures). */
const engine = <T, A = undefined>(chart: Locator, fn: (e: Any, arg: A) => T, arg?: A): Promise<T> =>
  chart.locator('.chart-canvas').evaluate((el: Any, [fn, arg]: Any) => (0, eval)(`(${fn})`)(el.__engine, arg), [fn.toString(), arg] as Any) as Promise<T>

const charts = (page: Page) => page.locator('[data-panel="chart"]')
const drawings = (chart: Locator) => engine(chart, (e) => e.getDrawings().map((d: Any) => d.type).sort().join())
const setup = (chart: Locator) => engine(chart, (e) => [e.seriesType, e.priceMode, ...e.getIndicators().map((i: Any) => i.type)].join())
const ready = async (chart: Locator, symbol: string) => {
  await expect(chart.locator('.symbol-input input').first()).toHaveValue(symbol)
  await expect.poll(() => engine(chart, (e) => e.series.length), { timeout: 20_000 }).toBeGreaterThan(50)
  await expect.poll(() => engine(chart, (e) => (e.hitTest(0, 0), e.mainPane.height))).toBeGreaterThan(50)
}
async function openChart(page: Page, symbol: string) {
  const chart = panel(page, 'chart')
  await pickSymbol(chart, symbol)
  await expect(chart.locator('.overlay-note')).toHaveCount(0, { timeout: 20_000 })
  await ready(chart, symbol)
  return chart
}
const spot = async (chart: Locator, x: number, y: number) => {
  const b = (await chart.locator('.chart-canvas').boundingBox())!
  return [b.x + b.width * x, b.y + b.height * y] as const
}
/** The Edit menu's item, as its key does on a Mac. */
const edit = (what: 'Undo' | 'Redo') =>
  a.app.evaluate(({ Menu, BrowserWindow }, what) => {
    const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0]!
    const all = Menu.getApplicationMenu()!.items.flatMap((i) => i.submenu?.items ?? [])
    all.find((i) => i.label === what || i.role === what.toLowerCase())!.click(undefined as never, win, win.webContents)
  }, what)

const doc = (more: object) => ({ v: 1, seriesType: 'candles', showVolume: true, priceMode: 'normal', indicators: [], panes: [1], drawings: [], ...more })
const line = (id: string, price: number) => ({ id, type: 'hline', points: [{ time: 1_700_000_000, price }] })

/** Starts the app again on a desk of these charts, side by side, as an earlier version saved it. */
async function reopen(panels: Record<string, object>) {
  const { home, server } = a
  await a.close({ keepHome: true, keepServer: true })
  const file = join(home, 'state.json')
  const s = JSON.parse(readFileSync(file, 'utf8'))
  const ids = Object.keys(panels)
  for (const l of Object.values(s.layouts) as Any[])
    l.windows[0].layout = {
      grid: { root: { type: 'branch', data: ids.map((id) => ({ type: 'leaf', data: { views: [id], activeView: id, id: `g-${id}` }, size: 500 })), size: 600 }, width: 1000, height: 600, orientation: 'HORIZONTAL' },
      panels: Object.fromEntries(ids.map((id) => [id, { id, contentComponent: 'chart', title: id, params: { kind: 'chart', link: 'red', ...panels[id] } }])),
      activeGroup: `g-${ids[0]}`
    }
  writeFileSync(file, JSON.stringify(s))
  a = await launch({ home, server })
  await expectConnected(a.page)
  return a.page
}

test('Undo with the chart selected leaves the order ticket and the symbols alone', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  const chart = await openChart(page, 'AAPL')
  const ticket = panel(page, 'ticket')
  const qty = ticket.locator('label', { hasText: 'Quantity' }).locator('input')
  const price = ticket.getByLabel('Limit price')
  const type = async (field: Locator, text: string) => {
    await field.click()
    await field.press('ControlOrMeta+a')
    await page.keyboard.type(text)
  }
  await type(qty, '25')
  await type(price, '270')
  const same = async () => {
    await expect(qty).toHaveValue('25')
    await expect(price).toHaveValue('270')
    await expect(chart.locator('.symbol-input input').first()).toHaveValue('AAPL')
  }

  await page.mouse.click(...(await spot(chart, 0.3, 0.3)))
  for (let i = 0; i < 4; i++) await edit('Undo')
  await same()
  // nor from another field, a button, a tab or an empty selection
  await qty.focus()
  await edit('Undo')
  await same()
  await chart.getByRole('button', { name: 'Horizontal line' }).focus()
  await edit('Undo')
  await same()
  await page.locator('.dv-tab').first().click()
  await edit('Undo')
  await edit('Redo')
  await same()

  // in the field itself it takes back the typing, as ever
  await price.focus()
  await edit('Undo')
  await expect(price).not.toHaveValue('270')
  await expect(qty).toHaveValue('25')
  await edit('Redo')
  await same()
})

test('undo and redo take back drawings on the selected chart, never an order line', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  const chart = await openChart(page, 'AAPL')
  phone = await pairPhone(a.server)
  const stored = async () => ((await phone!.call('state.get', { keys: ['chart/AAPL'] })).entries[0]?.value as Any)?.drawings.map((d: Any) => d.type).sort().join()
  const px = await engine(chart, (e) => Math.round(Math.min(e.mainScale.fromY(e.mainPane.top + e.mainPane.height * 0.6), e.series.close[e.series.length - 1] * 0.995) * 100) / 100)
  await placeOrder(page, { orderType: 'Limit', timeInForce: 'Day', price: px, priceEffect: 'Debit', legs: [{ instrumentType: 'Equity', symbol: 'AAPL', quantity: 3, action: 'Buy to Open' }] })
  const orderAt = () => engine(chart, (e, p) => e.hitTest(100, e.mainScale.toY(p)).kind, px)
  await expect.poll(orderAt).toBe('order')

  await chart.getByRole('button', { name: 'Horizontal line' }).click()
  await page.mouse.click(...(await spot(chart, 0.4, 0.2)))
  await page.mouse.move(...(await spot(chart, 0.5, 0.3)))
  await page.keyboard.press('Alt+KeyV')
  await expect.poll(() => drawings(chart)).toBe('hline,vline')
  await edit('Undo')
  await expect.poll(() => drawings(chart)).toBe('hline')
  await edit('Redo')
  await expect.poll(() => drawings(chart)).toBe('hline,vline')
  await expect.poll(stored).toBe('hline,vline')

  // all removed at once come back at once, here and on the phone
  page.once('dialog', (d) => void d.accept())
  await chart.getByRole('button', { name: /Remove all/ }).click()
  await expect.poll(() => drawings(chart)).toBe('')
  await expect.poll(stored).toBe('')
  await edit('Undo')
  await expect.poll(() => drawings(chart)).toBe('hline,vline')
  await expect.poll(stored).toBe('hline,vline')

  // a note is one step, with its words
  await chart.getByRole('button', { name: 'Text note' }).click()
  await page.mouse.click(...(await spot(chart, 0.3, 0.2)))
  await page.keyboard.type('Watch')
  await page.keyboard.press('Enter')
  await expect(chart.locator('.tdc-chart')).toBeFocused()
  await expect.poll(() => drawings(chart)).toBe('hline,text,vline')
  await edit('Undo')
  await expect.poll(() => drawings(chart)).toBe('hline,vline')

  // another symbol has nothing to take back; the order was never part of it
  for (let i = 0; i < 6; i++) await edit('Undo')
  await expect.poll(() => drawings(chart)).toBe('')
  expect(await orderAt()).toBe('order')
  await expect(page.getByRole('alertdialog')).toHaveCount(0)
  await edit('Redo')
  await expect.poll(() => drawings(chart)).toBe('hline')
  await openChart(page, 'SPY')
  await page.mouse.click(...(await spot(chart, 0.3, 0.3)))
  await edit('Undo')
  await openChart(page, 'AAPL')
  await expect.poll(() => drawings(chart)).toBe('hline')
})

test('a desk from before keeps what each chart shows; then indicators stay with the chart and drawings with the symbol', async () => {
  a = await launch()
  await expectConnected(a.page)
  phone = await pairPhone(a.server)
  const spy = doc({ seriesType: 'heikin-ashi', priceMode: 'log', indicators: [{ id: 'i1', type: 'ema', params: { length: 34 } }], drawings: [line('s1', 500)] })
  const qqq = doc({ seriesType: 'line', indicators: [{ id: 'i2', type: 'rsi' }], panes: [3, 1], drawings: [line('q1', 400), line('q2', 401)] })
  for (const [key, value] of [['chart/SPY', spy], ['chart/QQQ', qqq]] as const) await phone.call('state.set', { key, value })
  const get = async (key: string) => (await phone!.call('state.get', { keys: [key] })).entries[0]?.value as Any

  const inst = (symbol: string) => ({ link: 'none', symbol, streamer: symbol, tick: 0.01 })
  let page = await reopen({ one: inst('SPY'), two: inst('SPY'), three: inst('QQQ') })
  const at = (i: number) => charts(page).nth(i)
  await ready(at(0), 'SPY')
  await ready(at(2), 'QQQ')
  await expect.poll(() => setup(at(0))).toBe('heikin-ashi,log,ema')
  await expect.poll(() => setup(at(1))).toBe('heikin-ashi,log,ema')
  await expect.poll(() => setup(at(2))).toBe('line,normal,rsi')
  expect(await engine(at(0), (e) => e.getIndicators()[0].params.length)).toBe(34)
  expect(await drawings(at(2))).toBe('hline,hline')

  // One of the two SPY charts changes: the other, and what an iPhone reads, stay.
  await at(0).getByRole('combobox', { name: 'Series type' }).selectOption('bars')
  expect(await setup(at(1))).toBe('heikin-ashi,log,ema')
  // A drawing is on both, at once.
  await engine(at(0), (e) => e.addDrawing({ id: 'new', type: 'vline', points: [{ time: e.series.time[10], price: 1 }] }))
  await expect.poll(() => drawings(at(1))).toBe('hline,vline')
  await expect.poll(async () => (await get('chart/SPY')).drawings.length).toBe(2)
  expect(await get('chart/SPY')).toMatchObject({ seriesType: 'heikin-ashi', priceMode: 'log', indicators: spy.indicators })

  // An iPhone writes the whole document: its drawing arrives, its indicators change no chart here.
  const cur = await get('chart/SPY')
  await phone.call('state.set', { key: 'chart/SPY', value: { ...cur, seriesType: 'area', indicators: [], drawings: [...cur.drawings, line('phone', 499)] } })
  for (const i of [0, 1]) await expect.poll(() => drawings(at(i))).toBe('hline,hline,vline')
  expect(await setup(at(0))).toBe('bars,log,ema')
  expect(await setup(at(1))).toBe('heikin-ashi,log,ema')

  // Another symbol: its drawings, this chart's indicators.
  await pickSymbol(at(1), 'QQQ')
  await expect.poll(() => drawings(at(1))).toBe('hline,hline')
  expect(await setup(at(1))).toBe('heikin-ashi,log,ema')
  expect(await get('chart/QQQ')).toEqual(qqq)

  // In a window of its own, and after a restart, it is the same chart.
  const opened = a.app.waitForEvent('window')
  await at(1).locator('xpath=ancestor::*[contains(@class,"dv-groupview")]').getByRole('button', { name: /new window/i }).click()
  const popped = panel(await opened, 'chart')
  await ready(popped, 'QQQ')
  await expect.poll(() => setup(popped)).toBe('heikin-ashi,log,ema')
  await expect.poll(() => drawings(popped)).toBe('hline,hline')
  await popped.getByRole('button', { name: 'Log' }).click()
  await engine(popped, (e) => e.removeDrawing('q1'))
  await expect.poll(() => drawings(at(1))).toBe('hline') // the other QQQ chart, in the first window
  expect(await setup(at(1))).toBe('line,normal,rsi')
  await page.waitForTimeout(1000) // the layout is saved shortly after

  const { home, server } = a
  await a.close({ keepHome: true, keepServer: true })
  a = await launch({ home, server })
  await expect.poll(async () => (await Promise.all(a.app.windows().map(async (w) => Promise.all((await charts(w).all()).map(setup))))).flat().sort(), { timeout: 30_000 }).toEqual([
    'bars,log,ema',
    'heikin-ashi,normal,ema',
    'line,normal,rsi'
  ])
})

test('a plain chart stays plain on a symbol that has indicators, and when an iPhone saves some', async () => {
  a = await launch()
  await expectConnected(a.page)
  phone = await pairPhone(a.server)
  const more = { seriesType: 'heikin-ashi', priceMode: 'log', indicators: [{ id: 'i1', type: 'ema' }] }
  await phone.call('state.set', { key: 'chart/SPY', value: doc({ ...more, drawings: [line('s1', 500)] }) })
  const inst = (symbol: string) => ({ link: 'none', symbol, streamer: symbol, tick: 0.01 })
  const page = await reopen({ one: inst('AAPL'), two: inst('QQQ') })
  const [one, two] = [charts(page).nth(0), charts(page).nth(1)]
  await ready(one, 'AAPL')
  await ready(two, 'QQQ')

  await pickSymbol(one, 'SPY')
  await expect.poll(() => drawings(one)).toBe('hline')
  expect(await setup(one)).toBe('candles,normal')

  await phone.call('state.set', { key: 'chart/QQQ', value: doc({ ...more, drawings: [line('q1', 400)] }) })
  await expect.poll(() => drawings(two)).toBe('hline')
  expect(await setup(two)).toBe('candles,normal')
})

test('an added chart starts with the indicators last used', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  const chart = await openChart(page, 'SPY')
  await chart.getByRole('button', { name: 'Indicators' }).click()
  await page.locator('.ind-menu').getByRole('button', { name: /Relative Strength Index/ }).click()
  await page.keyboard.press('Escape')
  await page.locator('.dv-actions button[title="Add panel"]').first().click()
  await page.locator('.add-menu').getByText('Chart', { exact: true }).click()
  await expect(charts(page)).toHaveCount(2)
  for (const c of await charts(page).all()) await expect.poll(() => setup(c)).toBe('candles,normal,rsi')
})

test('arrows scroll and zoom, End and the corner button go back to the latest bar', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  const chart = await openChart(page, 'SPY')
  const back = chart.getByRole('button', { name: 'Back to the latest bar' })
  const view = () => engine(chart, (e) => [e.timeScale.barSpacing, e.timeScale.rightIndex] as number[])
  await expect(back).toHaveCount(0)
  await page.mouse.click(...(await spot(chart, 0.3, 0.3)))
  const [size, right] = await view()
  await page.keyboard.press('ArrowUp')
  await expect.poll(async () => (await view())[0]).toBeGreaterThan(size!)
  await page.keyboard.press('ArrowDown')
  await expect.poll(async () => (await view())[0]).toBeCloseTo(size!, 3)
  for (let i = 0; i < 8; i++) await page.keyboard.press('ArrowLeft')
  await expect(back).toBeVisible()
  // it hides nothing of the chart: where the two axes meet
  const [b, c] = [(await back.boundingBox())!, (await chart.locator('.chart-canvas').boundingBox())!]
  const plot = await engine(chart, (e) => ({ w: e.plotWidth, h: e.panes.at(-1).top + e.panes.at(-1).height }))
  expect(b.x - c.x).toBeGreaterThanOrEqual(plot.w - 1)
  expect(b.y - c.y).toBeGreaterThanOrEqual(plot.h - 1)
  await page.keyboard.press('End')
  await expect(back).toHaveCount(0)
  await expect.poll(async () => (await view())[1]).toBeCloseTo(right!, 3)
  for (let i = 0; i < 8; i++) await page.keyboard.press('ArrowLeft')
  await back.click()
  await expect(back).toHaveCount(0)
  await expect(chart.locator('.tdc-chart')).toBeFocused()
})

test('charts with the same colour and symbol share the crosshair', async () => {
  a = await launch()
  await expectConnected(a.page)
  const own = { symbol: 'QQQ', streamer: 'QQQ', tick: 0.01 }
  const page = await reopen({ one: { period: '5m' }, two: { period: '1h' }, three: { link: 'none', ...own } })
  await pickSymbol(charts(page).nth(0), 'SPY')
  for (const [i, s] of ['SPY', 'SPY', 'QQQ'].entries()) await ready(charts(page).nth(i), s)
  const shared = (i: number) => engine(charts(page).nth(i), (e) => (e.shared ? { time: e.shared.time, price: e.shared.price } : null))
  await page.mouse.move(...(await spot(charts(page).nth(0), 0.5, 0.3)))
  await expect.poll(() => shared(1)).toMatchObject({ time: expect.any(Number), price: expect.any(Number) })
  expect(await shared(0)).toBeNull()
  expect(await shared(2)).toBeNull()
  await page.mouse.move(...(await spot(charts(page).nth(2), 0.5, 0.3)))
  await expect.poll(() => shared(1)).toBeNull()
  // no longer the same colour
  await charts(page).nth(1).getByRole('button', { name: /^Link group/ }).click()
  await charts(page).nth(1).getByRole('button', { name: 'white', exact: true }).click()
  await page.mouse.move(...(await spot(charts(page).nth(0), 0.6, 0.3)))
  await expect.poll(() => engine(charts(page).nth(0), (e) => e.crosshair.visible)).toBe(true)
  expect(await shared(1)).toBeNull()
})
