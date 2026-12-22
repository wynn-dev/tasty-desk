import { expect, test, type Page } from '@playwright/test'
import { startSimServer, type SimServer } from '../scripts/sim-server.mjs'
import { expectConnected, launch, pairPhone, panel, pickSymbol, placeOrder, showTab, type Launched, type TestHooks } from './app'
import { dropProxy } from './dropProxy'

// A cancel ends exactly the orders its dialog and Touch ID listed, and what
// became of it is never lost. Against a simulator server.

let a: Launched
test.afterEach(async () => {
  await a?.close()
})

const ACCOUNT = '5WT00001'
const hooks = <T>(fn: (t: TestHooks) => T) => a.app.evaluate((_e, src) => new Function('t', `return (${src})(t)`)((globalThis as any).__tastyTest), fn.toString()) as Promise<T>
const buy = (o: { price?: number; quantity?: number; symbol?: string; timeInForce?: string } = {}) => ({
  orderType: 'Limit',
  timeInForce: o.timeInForce ?? 'Day',
  price: o.price ?? 1,
  priceEffect: 'Debit',
  legs: [{ instrumentType: 'Equity', symbol: o.symbol ?? 'AAPL', quantity: o.quantity ?? 1, action: 'Buy to Open' }]
})
type Phone = Awaited<ReturnType<typeof pairPhone>>
const trader = (server: SimServer) => pairPhone(server, 'read,preview,trade,modify')

/** What is working on the server, whatever this desktop shows. */
const working = async (phone: Phone) => (await phone.call('account.snapshot', { accountNumber: ACCOUNT })).orders.filter((o) => ['Live', 'Received', 'Contingent'].includes(o.status))

/** A bracket (entry, take profit, stop loss) placed on another device; its three orders by type. */
async function bracket(phone: Phone) {
  const i = await phone.call('orders.preview', { accountNumber: ACCOUNT, operation: 'bracket', bracket: { entry: buy({ symbol: 'MSFT' }) as any, takeProfit: 2, stopLoss: 0.5, exitTif: 'GTC' }, clientRequestId: crypto.randomUUID() })
  await phone.submitIntent({ intentId: i.id, accountNumber: ACCOUNT })
  await expect.poll(async () => (await working(phone)).length).toBe(3)
  const all = await working(phone)
  const stop = all.find((o) => o.orderType === 'Stop')!
  return { stop, entry: all.find((o) => o.price === 1)! }
}

async function workingOrders(page: Page) {
  await showTab(page, 'Orders')
  const orders = panel(page, 'orders')
  await orders.getByRole('button', { name: /^Working/ }).click()
  return orders
}

test('a bracket whose stop this app was not shown is cancelled only with the stop on the list and in Touch ID', async () => {
  a = await launch()
  const { page, server } = a
  await expectConnected(page)
  const phone = await trader(server)
  const { stop } = await bracket(phone)
  const orders = await workingOrders(page)
  await expect(orders.locator('tbody tr')).toHaveCount(3)
  await a.app.evaluate(async (_e, account) => {
    const c = (globalThis as any).__tastyTest.client()
    const s = await c.call('account.snapshot', { accountNumber: account })
    c.emit('account', { ...s, orders: s.orders.filter((o: any) => o.orderType !== 'Stop') })
  }, ACCOUNT)
  await expect(orders.locator('tbody tr')).toHaveCount(2)
  await orders.getByRole('button', { name: 'Cancel bracket' }).first().click()
  const dialog = page.getByRole('alertdialog')
  await expect(dialog).toContainText(`3 orders on ${ACCOUNT}`)
  await expect(dialog).toContainText(new RegExp(`#${stop.id} stop loss of OTOCO \\d+: Sell to Close 1 MSFT · Stop.*0\\.50.*GTC`))
  await dialog.getByRole('button', { name: 'Cancel orders' }).click()
  await expect.poll(async () => (await working(phone)).length).toBe(0)
  expect(await hooks((t) => t.prompts.at(-1))).toContain(`#${stop.id} stop loss`)
  phone.close()
})

test('a bracket that changes while Touch ID is asked is not cancelled: the dialog lists it as it is now', async () => {
  a = await launch()
  const { page, server } = a
  await expectConnected(page)
  const phone = await trader(server)
  const { entry } = await bracket(phone)
  const orders = await workingOrders(page)
  await orders.getByRole('button', { name: 'Cancel bracket' }).first().click()
  const dialog = page.getByRole('alertdialog')
  await hooks((t) => (t.auth = 'wait'))
  await dialog.getByRole('button', { name: 'Cancel orders' }).click()
  await expect.poll(() => hooks((t) => !!t.settle)).toBe(true)
  const i = await phone.call('orders.preview', { accountNumber: ACCOUNT, operation: 'replace', orderId: entry.id, changes: { orderType: 'Limit', timeInForce: 'Day', price: 1.5, priceEffect: 'Debit' }, clientRequestId: crypto.randomUUID() })
  expect((await phone.submitIntent({ intentId: i.id, accountNumber: ACCOUNT })).outcome).toBe('accepted')
  await hooks((t) => t.settle!(true))
  await expect(dialog).toContainText('Nothing was sent')
  // the changed entry is an order of its own now, and no part of the bracket
  await expect(dialog).toContainText(`2 orders on ${ACCOUNT}`)
  await expect(dialog).not.toContainText(`#${entry.id} entry`)
  expect(await working(phone)).toHaveLength(3)
  // what it lists now goes, after a new press and a new prompt
  await hooks((t) => (t.auth = 'allow'))
  await dialog.getByRole('button', { name: 'Cancel orders' }).click()
  await expect(dialog).toHaveCount(0)
  await expect.poll(async () => (await working(phone)).map((o) => o.price)).toEqual([1.5])
  const prompt = await hooks((t) => t.prompts.at(-1))
  expect(prompt).toContain(`2 orders on ${ACCOUNT}`)
  expect(prompt).not.toContain(`#${entry.id} entry`)
  phone.close()
})

test('two orders at one price on the chart: × and a drag ask which one, and only that one is touched', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  await page.evaluate(() => (window as any).tasty.updateLock({ orderAuth: 'unlock' }))
  const chart = panel(page, 'chart')
  await pickSymbol(chart, 'AAPL')
  const canvas = chart.locator('.chart-canvas')
  const inChart = <T, A>(fn: (e: any, arg: A) => T, arg: A) => canvas.evaluate((el, [src, x]) => new Function('e', 'x', `return (${src})(e, x)`)((el as any).__engine, x), [fn.toString(), arg] as const) as Promise<T>
  await expect.poll(() => inChart((e) => (e.hitTest(0, 0), e.mainPane.height > 50 ? e.series.length : 0), null), { timeout: 20_000 }).toBeGreaterThan(50)
  const price = await inChart((e) => Math.round(e.series.close[e.series.length - 1] * 98) / 100, null)
  const day = (await placeOrder(page, buy({ price }))).intent.broker.orderId as string
  const gtc = (await placeOrder(page, buy({ price, timeInForce: 'GTC' }))).intent.broker.orderId as string
  const orders = () => page.evaluate(async () => (await (window as any).tasty.accountSnapshot()).orders.filter((o: any) => o.status === 'Live').map((o: any) => [o.id, o.price]))
  /** the × that is painted, and what is under it */
  const x = () =>
    inChart((e, p) => {
      const y = e.mainScale.toY(p)
      for (let at = e.plotWidth - 4; at > e.plotWidth - 60; at--) if (e.hitTest(at, y).kind === 'order-cancel') return at
      return -1
    }, price)
  await expect.poll(x).toBeGreaterThan(0)
  const box = (await canvas.boundingBox())!
  const y = await inChart((e, p) => e.mainScale.toY(p), price)
  await page.mouse.click(box.x + (await x()), box.y + y)
  const which = page.getByRole('dialog', { name: 'Which order?' })
  await expect(which).toContainText(`#${day} Buy to Open 1 AAPL · Limit $${price.toFixed(2)} debit, Day`)
  await expect(which).toContainText(`#${gtc} Buy to Open 1 AAPL · Limit $${price.toFixed(2)} debit, GTC`)
  await which.getByRole('button', { name: `#${gtc}` }).click()
  const dialog = page.getByRole('alertdialog')
  await expect(dialog).toContainText(`#${gtc} Buy to Open 1 AAPL · Limit $${price.toFixed(2)} debit, GTC`)
  await expect(dialog).not.toContainText(`#${day}`)
  await dialog.getByRole('button', { name: 'Keep' }).click()
  expect(await orders()).toHaveLength(2)

  // the same for a price: the line is taken with both on it
  const drag = async () => {
    await page.mouse.move(box.x + 100, box.y + y)
    await page.mouse.down()
    await page.mouse.move(box.x + 100, box.y + y + 40, { steps: 8 })
    await page.mouse.up()
  }
  await drag()
  await which.getByRole('button', { name: 'Keep' }).click()
  await expect(which).toHaveCount(0)
  await drag()
  await which.getByRole('button', { name: `#${day}` }).click()
  await expect(dialog).toContainText(`#${day} Buy to Open 1 AAPL · Limit $${price.toFixed(2)} debit, Day`)
  await dialog.getByRole('button', { name: /^Change to / }).click()
  await expect(dialog).toHaveCount(0)
  await expect.poll(async () => (await orders()).filter(([, p]: any) => p === price)).toEqual([[gtc, price]])
  // one order is there now: no question
  await page.mouse.click(box.x + (await x()), box.y + y)
  await expect(dialog).toContainText(`#${gtc} `)
  await dialog.getByRole('button', { name: 'Cancel order' }).click()
  await expect.poll(async () => (await orders()).length).toBe(1)
  expect((await orders())[0][0]).not.toBe(gtc)
})

/** Pair this app; with another server the window loads again, which may end the call. */
async function pair(link: string) {
  await a.page.evaluate((l) => (window as any).tasty.pairServer({ link: l }), link).catch(() => {})
  await a.page.waitForLoadState('load')
  await expectConnected(a.page)
}

/** Ten AAPL whose cancel fills five first, and its answer never arrived. */
async function lostFill() {
  const server = await startSimServer({ env: { TDSRV_SIM_FAULTS: JSON.stringify([{ on: 'cancel', kind: 'fill-first' }]), TDSRV_SIM_RECONCILE: '600000,600000' } })
  const proxy = await dropProxy(server)
  a = await launch({ server, permissions: false, env: proxy.env() })
  const { page } = a
  await expectConnected(page)
  const id: string = (await placeOrder(page, buy({ quantity: 10 }))).intent.broker.orderId
  const orders = await workingOrders(page)
  await orders.getByRole('button', { name: 'Cancel all' }).click()
  const confirm = page.getByRole('alertdialog').getByRole('button', { name: /^Cancel orders?$/ })
  await expect(confirm).toBeEnabled()
  proxy.lose('answers')
  await confirm.click()
  await page.waitForTimeout(700)
  proxy.cut()
  await page.evaluate(() => void (window as any).tasty.reconnectServer())
  await expect(orders.locator('.inflight-row')).toContainText(`#${id}`)
  return {
    server,
    proxy,
    id,
    /** a new code for the same server, as this app would use it */
    pairAgain: async () => {
      proxy.restore()
      await pair(proxy.env().TASTY_DESK_PAIR)
    },
    stop: async () => {
      await a.close()
      await proxy.stop()
      await server.stop()
    }
  }
}

test('a fill whose answer was lost shows after pairing again, and after a restart, until dismissed', async () => {
  const { server, id, pairAgain, stop } = await lostFill()
  const before = (await a.page.evaluate(() => (window as any).tasty.server())).deviceId
  await pairAgain()
  expect((await a.page.evaluate(() => (window as any).tasty.server())).deviceId).not.toBe(before)
  const result = () => a.page.locator('.cancel-results .alarm')
  await expect(result()).toHaveCount(1)
  await expect(result()).toContainText(`#${id} filled 5 of 10`)
  await expect(a.page.locator('body')).not.toContainText(/no record|cancel it again/)
  const { home } = a
  const restart = async () => {
    await a.close({ keepHome: true, keepServer: true })
    a = await launch({ server, home })
    await expectConnected(a.page)
  }
  await restart()
  await expect(result()).toContainText(`#${id} filled 5 of 10`)
  await result().getByRole('button', { name: 'Dismiss' }).click()
  await expect(result()).toHaveCount(0)
  await restart()
  await a.page.waitForTimeout(500)
  await expect(result()).toHaveCount(0)
  await stop()
})

test('a fill whose answer was lost waits while the app is paired with another server, and shows when it is back', async () => {
  const { id, pairAgain, stop } = await lostFill()
  const other = await startSimServer()
  await pair(other.pair('all').link)
  await expect(a.page.locator('.cancel-results .alarm')).toHaveCount(0)
  await expect(a.page.locator('.inflight-row')).toHaveCount(0)
  await a.page.evaluate(() => (window as any).tasty.forgetServer()).catch(() => {})
  await a.page.waitForLoadState('load')
  await expect(a.page.locator('.statusbar')).toBeVisible()
  await pairAgain()
  await expect(a.page.locator('.cancel-results .alarm')).toContainText(`#${id} filled 5 of 10`)
  await other.stop()
  await stop()
})
