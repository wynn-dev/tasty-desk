import { expect, test, type Locator, type Page } from '@playwright/test'
import { shownVersion } from '@tasty-desk/core/cancels'
import { startSimServer } from '../scripts/sim-server.mjs'
import { confirmCancel, expectConnected, launch, pairPhone, panel, placeOrder, showTab, tryPlaceOrder, type Launched } from './app'

// Finding one's way in many orders: sort, find, the market beside each, and a
// list that stays put while orders change under it many times a second. The
// buttons that cancel keep to the orders they name.

let a: Launched
test.afterEach(async () => {
  await a?.close()
})

const ACCOUNT = '5WT00001'
type Orders = { id: string; [key: string]: any }[]

const buy = (symbol: string, price: number, quantity = 1) => ({ orderType: 'Limit', timeInForce: 'Day', price, priceEffect: 'Debit', legs: [{ instrumentType: 'Equity', symbol, quantity, action: 'Buy to Open' }] })
const market = (symbol: string, quantity: number, action = 'Buy to Open') => ({ orderType: 'Market', timeInForce: 'Day', legs: [{ instrumentType: 'Equity', symbol, quantity, action }] })

/** The order ids of what was placed, one of each. */
async function place(page: Page, orders: Record<string, unknown>[]) {
  const ids: string[] = []
  for (const o of orders) ids.push((await placeOrder(page, o)).intent.broker.orderId)
  return ids
}

/** Another device places an order. Its id. */
async function phonePlaces(order: Record<string, unknown>) {
  const phone = await pairPhone(a.server, 'read,preview,trade')
  try {
    const i = await phone.preview({ accountNumber: ACCOUNT, order: order as any, clientRequestId: crypto.randomUUID() })
    return (await phone.submitIntent({ intentId: i.id, accountNumber: ACCOUNT })).broker!.orderId!
  } finally {
    phone.close()
  }
}

/** Every order list the app gets goes through `edit` first, and comes again 25 times a second. `n` counts them. */
async function churn(edit: (orders: Orders, n: number) => Orders) {
  await a.app.evaluate(
    async (_e, [account, src]) => {
      const g = globalThis as any
      g.__edit = new Function(`return (${src})`)()
      if (g.__churn) return
      const c = g.__tastyTest.client()
      const emit = c.emit.bind(c)
      let last = await c.call('account.snapshot', { accountNumber: account })
      let n = 0
      const send = () => emit('account', { ...last, orders: g.__edit(structuredClone(last.orders), n++) })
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

const keys = (orders: Locator) => orders.locator('tr[data-key]').evaluateAll((rows) => rows.map((r) => (r as HTMLElement).dataset.key!.split(':')[1]))
const row = (orders: Locator, id: string) => orders.locator(`tr[data-key="${ACCOUNT}:${id}"]`)
const find = (orders: Locator) => orders.getByRole('textbox', { name: 'Find orders' })
/** what of this app went out: "cancel 1000003" */
const sent = (page: Page) => page.evaluate(async () => (await window.tasty.intents()).filter((i) => i.dispatch !== undefined && i.operation !== 'place').map((i) => `${i.operation} ${i.targetOrderId ?? i.targetComplexOrderId}`).sort())

async function open(opts: Parameters<typeof launch>[0] = {}) {
  a = await launch(opts)
  await expectConnected(a.page)
  await showTab(a.page, 'Orders')
  return { page: a.page, orders: panel(a.page, 'orders') }
}

test('Orders: a header sorts, and no row moves under the pointer or the keyboard however fast prices change', async () => {
  const { page, orders } = await open()
  const [aapl, msft, nvda, spy] = await place(page, [buy('AAPL', 10), buy('MSFT', 20), buy('NVDA', 30), buy('SPY', 40)])
  const newest = [spy, nvda, msft, aapl]
  await expect.poll(() => keys(orders)).toEqual(newest)
  const price = orders.locator('th.price')
  // a double click counts: each click is the next order
  await price.getByRole('button').dblclick()
  await expect(price).toHaveAttribute('aria-sort', 'ascending')
  expect(await keys(orders)).toEqual([aapl, msft, nvda, spy])
  await price.getByRole('button').click()
  await expect(price).not.toHaveAttribute('aria-sort')
  expect(await keys(orders)).toEqual(newest)
  await price.getByRole('button').click()
  await expect(price).toHaveAttribute('aria-sort', 'descending')

  const cancel = row(orders, msft).getByRole('button', { name: 'Cancel', exact: true })
  await cancel.hover()
  const at = await cancel.boundingBox()
  // the prices turn around and back, and the server lists the orders in another order each time
  await churn((orders, n) => orders.map((o) => ({ ...o, price: n % 2 ? o.price : 100 - o.price })).sort((a, b) => (n % 3 ? 1 : -1) * a.id.localeCompare(b.id)))
  for (let n = 0; n < 15; n++) {
    expect(await keys(orders)).toEqual(newest)
    expect(await cancel.boundingBox()).toEqual(at)
    await page.waitForTimeout(60)
  }
  // a new one waits below, where it moves no other
  const tsla = await phonePlaces(buy('TSLA', 35))
  await expect.poll(() => keys(orders)).toEqual([...newest, tsla])
  expect(await cancel.boundingBox()).toEqual(at)
  await page.mouse.click(at!.x + at!.width / 2, at!.y + at!.height / 2)
  const dialog = page.getByRole('alertdialog')
  await expect(dialog).toContainText(`#${msft}`)
  await expect(dialog).not.toContainText(new RegExp([aapl, nvda, spy, tsla].map((id) => `#${id}`).join('|')))
  await dialog.getByRole('button', { name: 'Keep' }).click()

  // a key in the list holds it too
  await page.mouse.move(5, 5)
  await cancel.focus()
  await page.keyboard.press('Shift')
  const held = await keys(orders)
  await churn((orders) => orders.map((o) => ({ ...o, price: 100 - o.price })))
  await page.waitForTimeout(1000)
  expect(await keys(orders)).toEqual(held)
  await expect(cancel).toBeFocused()
  // and soon after it the list sorts by itself
  await expect.poll(() => keys(orders)).toEqual([aapl, msft, nvda, tsla, spy])
  expect(await sent(page)).toEqual([])
})

/** Turned, every other order costs 100 less what it does: the dearest is the cheapest. */
const turning = (keep: string) => a.app.evaluate((_e, id) => void ((globalThis as any).__keep = id), keep).then(() => churn((orders) => orders.map((o) => ((globalThis as any).__turn && o.id !== (globalThis as any).__keep ? { ...o, price: 100 - o.price } : o))))
const turn = (on: boolean) => a.app.evaluate((_e, on) => void ((globalThis as any).__turn = on), on)
/** Whether the arrow of the sorted heading says that the rows are in its order. */
const sign = (orders: Locator) => orders.locator('th[aria-sort]').evaluate((th) => (th.querySelector('.sort-arrow path')!.getAttribute('fill') !== 'none' ? 'filled' : `hollow: ${th.querySelector('button')!.title}`))

test('Orders: a click does not stop the sorting; the mark and the keyboard stay with their order, and Cancel asks about that one', async () => {
  const { page, orders } = await open()
  const [aapl, msft, nvda, spy] = await place(page, [buy('AAPL', 10), buy('MSFT', 20), buy('NVDA', 30), buy('SPY', 40)])
  await expect.poll(() => keys(orders)).toHaveLength(4)
  // newest first, as it is by itself: a new one is the first soon after a click, wherever the keyboard rests
  await row(orders, nvda!).locator('td.status').click()
  await page.mouse.move(5, 5)
  const tsla = await phonePlaces(buy('TSLA', 45))
  await expect.poll(() => keys(orders), { timeout: 8000 }).toEqual([tsla, spy, nvda, msft, aapl])
  await expect(orders.locator('.orders-list')).toBeFocused()

  await orders.locator('th.price button').click()
  await turning(msft!)
  await row(orders, msft!).locator('td.status').click()
  // under the pointer nothing moves, and the heading says so
  const at = await row(orders, msft!).boundingBox()
  await turn(true)
  await expect.poll(() => sign(orders)).toMatch(/^hollow: Not in this order right now/)
  expect(await keys(orders)).toEqual([tsla, spy, nvda, msft, aapl])
  expect(await row(orders, msft!).boundingBox()).toEqual(at)
  await page.mouse.move(5, 5)
  await expect.poll(() => keys(orders), { timeout: 8000 }).toEqual([aapl, nvda, spy, tsla, msft])
  expect(await sign(orders)).toBe('filled')
  await expect(orders.locator('tr.current')).toContainText(`#${msft}`)

  const cancel = row(orders, msft!).getByRole('button', { name: 'Cancel', exact: true })
  await cancel.focus()
  await turn(false)
  await expect.poll(() => keys(orders), { timeout: 8000 }).toEqual([tsla, spy, nvda, msft, aapl])
  await expect(cancel).toBeFocused()
  await page.keyboard.press('Enter')
  const dialog = page.getByRole('alertdialog')
  await expect(dialog.locator('.cancel-list')).toContainText(`#${msft}`)
  await expect(dialog.locator('.cancel-list')).not.toContainText(new RegExp([aapl, nvda, spy, tsla].map((id) => `#${id}`).join('|')))
  // nothing moves behind the question, for as long as it is open
  const amd = await phonePlaces(buy('AMD', 60))
  await page.waitForTimeout(4500)
  expect(await keys(orders)).toEqual([tsla, spy, nvda, msft, aapl, amd])
  expect(await sign(orders)).toMatch(/^hollow/)
  await page.keyboard.press('Escape')
  await expect(cancel).toBeFocused()
  await expect.poll(() => keys(orders), { timeout: 8000 }).toEqual([amd, tsla, spy, nvda, msft, aapl])
  expect(await sent(page)).toEqual([])
})

test('Orders: a price is changed by keyboard alone: Escape discards its review, Send is for that order, and the arrows go on from it', async () => {
  const { page, orders } = await open()
  const [aapl, msft, nvda, spy] = await place(page, [buy('AAPL', 10), buy('MSFT', 20), buy('NVDA', 30), buy('SPY', 40)])
  await expect.poll(() => keys(orders)).toHaveLength(4)
  await orders.locator('th.price button').click()
  await turning(msft!)
  await page.mouse.move(5, 5)
  const list = orders.locator('.orders-list')
  const current = orders.locator('tr.current')
  const review = orders.locator('.frozen-change')
  const change = async () => {
    await page.keyboard.press('Shift+F10')
    await page.getByRole('menuitem', { name: 'Change the limit price…' }).click()
    await page.mouse.move(5, 5)
    await expect(orders.getByRole('textbox', { name: 'New limit price' })).toBeFocused()
    await page.keyboard.type('21')
    await page.keyboard.press('Enter')
    await expect(review).toContainText(`Change #${msft} to 21.00`)
    await expect(review).toBeFocused()
  }
  await row(orders, msft!).locator('td.status').click()
  await expect(current).toContainText(`#${msft}`)
  await change()
  // it holds the list for as long as it is open
  await turn(true)
  await expect.poll(() => sign(orders)).toMatch(/^hollow/)
  await page.waitForTimeout(4500)
  expect(await keys(orders)).toEqual([spy, nvda, msft, aapl])
  await page.keyboard.press('Escape')
  await expect(review).toHaveCount(0)
  await expect(list).toBeFocused()
  await expect(current).toContainText(`#${msft}`)
  await expect.poll(() => keys(orders), { timeout: 8000 }).toEqual([aapl, nvda, spy, msft])
  expect(await sent(page)).toEqual([])
  await page.keyboard.press('ArrowUp')
  await expect(current).toContainText(`#${spy}`)

  // from the button too
  await page.keyboard.press('ArrowDown')
  await change()
  await page.keyboard.press('Tab')
  await expect(orders.getByRole('button', { name: 'Send change' })).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(review).toHaveCount(0)
  await change()
  await orders.getByRole('button', { name: 'Discard' }).click()
  await page.mouse.move(5, 5)
  await expect(list).toBeFocused()
  await expect(current).toContainText(`#${msft}`)
  expect(await sent(page)).toEqual([])

  // sent while the others change places, it is that change and no other; the order in its place has the mark
  await change()
  await page.keyboard.press('Tab')
  await turn(false)
  await expect.poll(() => sign(orders)).toMatch(/^hollow/)
  await page.keyboard.press('Enter')
  await expect.poll(() => sent(page)).toEqual([`replace ${msft}`])
  await expect(row(orders, msft!)).toHaveCount(0)
  await expect.poll(async () => (await keys(orders)).length).toBe(4)
  const now = (await keys(orders)).find((id) => ![aapl, nvda, spy].includes(id))!
  await expect(current).toContainText(`#${now}`)
  await expect(list).toBeFocused()
  await expect.poll(() => keys(orders), { timeout: 8000 }).toEqual([spy, nvda, now, aapl])
  await page.keyboard.press('ArrowDown')
  await expect(current).toContainText(`#${aapl}`)
  expect(await sent(page)).toEqual([`replace ${msft}`])
})

test('Orders: the scrollbar of a list that gets longer moves no row under the pointer', async () => {
  const { page, orders } = await open()
  const [first] = await place(page, [buy('MSFT', 20)])
  const cancel = row(orders, first!).getByRole('button', { name: 'Cancel', exact: true })
  await cancel.hover()
  const list = orders.locator('.orders-list')
  const scrolls = () => list.evaluate((el) => el.scrollHeight > el.clientHeight)
  expect(await scrolls()).toBe(false)
  const at = await cancel.boundingBox()
  for (let n = 1; n <= 10; n++) {
    await phonePlaces(buy('TSLA', 30 + n))
    await expect(orders.locator('tr[data-key]')).toHaveCount(n + 1)
    expect(await cancel.boundingBox()).toEqual(at)
  }
  expect(await scrolls()).toBe(true)
})

test('Orders: an order that ends keeps its row until the list is left, and no other row moves', async () => {
  const { page, orders } = await open()
  const ids = await place(page, Array.from({ length: 16 }, (_, n) => buy(['AAPL', 'MSFT', 'NVDA', 'SPY'][n % 4]!, 10 + n)))
  const newest = [...ids].reverse()
  await expect.poll(() => keys(orders)).toEqual(newest)
  const list = orders.locator('.orders-list')
  const dialog = page.getByRole('alertdialog')
  const cancelOf = (id: string) => row(orders, id).getByRole('button', { name: 'Cancel', exact: true })
  // at the end of the list, where a shorter one would scroll back
  await list.hover()
  await page.mouse.wheel(0, 2000)
  await expect.poll(() => list.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThan(1)
  const [last, mine, above] = ids as [string, string, string]
  await cancelOf(mine).hover()
  const at = (await cancelOf(mine).boundingBox())!
  const [x, y] = [at.x + at.width / 2, at.y + at.height / 2]
  // the last one, the one above and the first, out of sight, are gone from every list; another is filled
  const filled = ids[3]!
  await a.app.evaluate((_e, ids) => void ((globalThis as any).__gone = ids), [last, above, newest[0], filled, ids[4]])
  await churn((orders) => {
    const gone = (globalThis as any).__gone
    return orders.filter((o) => gone.indexOf(o.id) < 0 || gone.indexOf(o.id) >= 3).map((o) => (gone[3] === o.id ? { ...o, status: 'Filled', cancellable: false } : gone[4] === o.id ? { ...o, status: 'Cancel Requested' } : o))
  })
  await expect(row(orders, above)).toHaveClass(/dim/)
  for (let n = 0; n < 10; n++) {
    expect(await keys(orders)).toEqual(newest)
    expect(await cancelOf(mine).boundingBox()).toEqual(at)
    await page.waitForTimeout(40)
  }
  await expect(orders.getByText('Working (12)')).toBeVisible()
  await expect(row(orders, above)).toContainText('No longer listed')
  await expect(row(orders, filled).locator('td.status')).toHaveText('Filled')
  for (const id of [last, above, filled]) {
    await expect(row(orders, id).getByRole('button')).toHaveCount(0)
    await expect(row(orders, id).locator('.clickable')).toHaveCount(0)
  }
  // a click is for the order it was aimed at, at once
  await page.mouse.click(x, y)
  await expect(dialog.locator('.cancel-list')).toContainText(`#${mine}`)
  await expect(dialog.locator('.cancel-list')).not.toContainText(`#${above}`)
  await dialog.getByRole('button', { name: 'Keep' }).click()
  // and if that order is the one that ends, it does nothing
  await cancelOf(mine).hover()
  const now = (await cancelOf(mine).boundingBox())!
  await a.app.evaluate((_e, id) => void (globalThis as any).__gone.push(id), mine)
  await churn((orders) => orders.filter((o) => (globalThis as any).__gone.indexOf(o.id) < 0))
  await expect(row(orders, mine)).toHaveClass(/dim/)
  await page.mouse.click(now.x + now.width / 2, now.y + now.height / 2)
  await page.waitForTimeout(300)
  await expect(dialog).toHaveCount(0)
  // once the hand is gone, so are they
  await page.mouse.move(5, 5)
  await expect.poll(() => keys(orders)).toEqual(newest.filter((id) => ![last, mine, above, newest[0], filled, ids[4]].includes(id)))
  expect(await sent(page)).toEqual([])
})

test('Orders: a notice comes and goes without moving a row', async () => {
  const server = await startSimServer({ env: { TDSRV_SIM_FAULTS: JSON.stringify([{ on: 'submit', kind: 'fail-before' }]), TDSRV_SIM_RECONCILE: '600000,600000' } })
  const { page, orders } = await open({ server })
  try {
    expect((await tryPlaceOrder(page, buy('AMD', 9))).outcome).toBe('unknown')
    const ids = await place(page, Array.from({ length: 16 }, (_, n) => buy(['AAPL', 'MSFT', 'NVDA', 'SPY'][n % 4]!, 10 + n)))
    const list = orders.locator('.orders-list')
    const cancelOf = (id: string) => row(orders, id).getByRole('button', { name: 'Cancel', exact: true })
    await expect(orders.locator('tr[data-key]')).toHaveCount(16)
    const first = ids[15]!
    const at = (await cancelOf(first).boundingBox())!
    const notice = orders.locator('.inflight-row')
    await expect(notice).toContainText('Outcome unknown')
    // gone while the list is scrolled to its end, with the pointer on the last order
    await list.hover()
    await page.mouse.wheel(0, 2000)
    await expect.poll(() => list.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThan(1)
    await cancelOf(ids[0]!).hover()
    const end = (await cancelOf(ids[0]!).boundingBox())!
    const height = await list.evaluate((el) => el.clientHeight)
    const unknown = (await page.evaluate(() => window.tasty.intents())).find((i) => i.outcome === 'unknown')!
    await page.evaluate(([id, seen]) => window.tasty.acknowledgeIntent(id, seen, 'unknown'), [unknown.id, shownVersion(unknown)] as const)
    await expect(notice).toHaveCount(0)
    await page.waitForTimeout(200)
    expect(await cancelOf(ids[0]!).boundingBox()).toEqual(end)
    // its room is the list's again once the hand is gone
    await page.mouse.move(5, 5)
    await expect.poll(() => list.evaluate((el) => el.clientHeight)).toBeGreaterThan(height)
    await list.evaluate((el) => (el.scrollTop = 0))
    await expect.poll(() => cancelOf(first).boundingBox()).toEqual(at)
  } finally {
    await a.close()
    await server.stop()
  }
})

test('Orders: what is found says how many, its cancel button covers those orders only, and the confirmation stays as it opened', async () => {
  const { page, orders } = await open()
  const [t1, aapl, t2, msft, t3] = await place(page, [buy('TSLA', 10), buy('AAPL', 11), buy('TSLA', 12), buy('MSFT', 13), buy('TSLA', 14)])
  await expect(orders.locator('tr[data-key]')).toHaveCount(5)
  await page.keyboard.press('ControlOrMeta+f')
  await expect(find(orders)).toBeFocused()
  await page.keyboard.type('tsla')
  await expect(orders.locator('.found')).toHaveText('3 of 5')
  expect(await keys(orders)).toEqual([t3, t2, t1])
  // no key cancels anything, in the box or in the list
  await page.keyboard.press('Enter')
  await orders.locator('.orders-list').focus()
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Enter')
  await page.keyboard.press('Space')
  await expect(page.getByRole('alertdialog')).toHaveCount(0)

  const button = orders.getByRole('button', { name: 'Cancel 3 TSLA orders' })
  await button.click()
  const dialog = page.getByRole('alertdialog')
  const send = await confirmCancel(page)
  const lines = await dialog.locator('.cancel-list').innerText()
  for (const id of [t1, t2, t3]) expect(lines).toContain(`#${id}`)
  for (const id of [aapl, msft]) expect(lines).not.toContain(`#${id}`)
  // underneath, orders change, one goes, another one of the symbol comes, and the panel is another one
  await churn((orders, n) => orders.filter((o) => o.legs[0].symbol !== 'AAPL').map((o) => ({ ...o, price: 10 + ((n + Number(o.id)) % 7) })))
  await phonePlaces(buy('TSLA', 15))
  await expect(orders.locator('.found')).toHaveText('4 of 5')
  await orders.locator('th.price button').dispatchEvent('click')
  await orders.getByRole('button', { name: 'All', exact: true }).dispatchEvent('click')
  await find(orders).evaluate((el: HTMLInputElement) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, 'msft')
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await expect(orders.getByRole('button', { name: 'Cancel 1 MSFT order' })).toHaveCount(1)
  expect(await dialog.locator('.cancel-list').innerText()).toBe(lines)
  await send.click()
  await expect(dialog).toHaveCount(0)
  expect(await sent(page)).toEqual([t1, t2, t3].map((id) => `cancel ${id}`).sort())
  const phone = await pairPhone(a.server)
  const left = (await phone.call('account.snapshot', { accountNumber: ACCOUNT })).orders.filter((o) => ['Received', 'Live'].includes(o.status!))
  expect(left.map((o) => o.underlying).sort()).toEqual(['AAPL', 'MSFT', 'TSLA'])
  phone.close()
})

test('Orders: an order that is no longer found while the list is in use can still be cancelled, until the list is left', async () => {
  const { page, orders } = await open()
  const [aapl, amd] = await place(page, [buy('AAPL', 10), buy('AMD', 11)])
  await find(orders).fill('a')
  await expect.poll(() => keys(orders)).toEqual([amd, aapl])
  const cancel = row(orders, aapl!).getByRole('button', { name: 'Cancel', exact: true })
  await cancel.hover()
  const at = (await cancel.boundingBox())!
  // "a" now names exactly this one, and AMD is gone from every list
  const agilent = await phonePlaces(buy('A', 12))
  await a.app.evaluate((_e, id) => void ((globalThis as any).__gone = id), amd)
  await churn((orders) => orders.filter((o) => o.id !== (globalThis as any).__gone))
  await expect.poll(() => keys(orders)).toEqual([amd, aapl, agilent])
  await expect(orders.locator('.found')).toHaveText('1 of 2')
  await expect(row(orders, amd!)).toHaveClass(/dim/)
  await expect(row(orders, amd!)).toContainText('No longer listed')
  await expect(row(orders, amd!).getByRole('button')).toHaveCount(0)
  await expect(row(orders, aapl!)).not.toHaveClass(/dim/)
  await page.mouse.click(at.x + at.width / 2, at.y + at.height / 2)
  const dialog = page.getByRole('alertdialog')
  await expect(dialog.locator('.cancel-list')).toContainText(`#${aapl}`)
  await dialog.getByRole('button', { name: 'Keep' }).click()
  await page.mouse.move(5, 5)
  await expect.poll(() => keys(orders)).toEqual([agilent])
  expect(await sent(page)).toEqual([])
})

test('Orders: a search that finds one order of a bracket cancels that one and not the bracket', async () => {
  const { page, orders } = await open()
  await page.evaluate(async (accountNumber) => {
    const i = await (window as any).tasty.preview({ accountNumber, clientRequestId: crypto.randomUUID(), bracket: { entry: { orderType: 'Limit', timeInForce: 'Day', price: 1, priceEffect: 'Debit', legs: [{ instrumentType: 'Equity', symbol: 'AAPL', quantity: 10, action: 'Buy to Open' }] }, takeProfit: 300, stopLoss: 0.5, exitTif: 'GTC' } })
    await (window as any).tasty.submitIntent({ intentId: i.id, accountNumber })
  }, ACCOUNT)
  await expect(orders.locator('tr[data-key]')).toHaveCount(3)
  const dialog = page.getByRole('alertdialog')
  await find(orders).fill('aapl')
  await orders.getByRole('button', { name: 'Cancel 3 AAPL orders' }).click()
  await expect(dialog).toContainText('3 orders on')
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  await find(orders).fill('day')
  const entry = (await keys(orders))[0]!
  await orders.getByRole('button', { name: 'Cancel 1 AAPL order' }).click()
  await confirmCancel(page)
  await expect(dialog.locator('.cancel-list')).toContainText(`#${entry}`)
  await expect(dialog.locator('.cancel-list')).not.toContainText(/take profit|stop loss/i)
})

test('Orders: no search and no sort hides an order on its way, of an unknown outcome or being changed', async () => {
  const server = await startSimServer({ env: { TDSRV_SIM_FAULTS: JSON.stringify([{ on: 'cancel', kind: 'fail-before' }]), TDSRV_SIM_RECONCILE: '600000,600000' } })
  const { page, orders } = await open({ server })
  try {
    const [tsla, unknown, routed, nameless, edited, plain] = await place(page, [buy('TSLA', 10), buy('AAPL', 11), buy('MSFT', 12), buy('NVDA', 13), buy('SPY', 14), buy('AMD', 15)])
    await row(orders, unknown).getByRole('button', { name: 'Cancel', exact: true }).click()
    await (await confirmCancel(page)).click()
    await expect(orders.locator('.inflight-row')).toContainText('Outcome unknown')
    const close = page.getByRole('alertdialog').getByRole('button', { name: /^(Keep|Close)/ })
    if (await close.count()) await close.first().click()
    await row(orders, edited).locator('.clickable').click()
    const box = orders.getByRole('textbox', { name: 'New limit price' })
    await box.fill('14.5')
    await churn((orders, n) => orders.map((o) => (o.underlying === 'MSFT' ? { ...o, status: ['Routed', 'In Flight', 'Cancel Requested', 'Replace Requested'][n % 4] } : o.underlying === 'NVDA' ? { ...o, status: undefined } : o)).sort((a, b) => (n % 2 ? 1 : -1) * a.id.localeCompare(b.id)))
    await find(orders).fill('tsla')
    const all = [tsla, unknown, routed, nameless, edited].sort()
    await expect.poll(async () => (await keys(orders)).sort()).toEqual(all)
    await expect(orders.locator('.found')).toHaveText('1 of 6 +4')
    // shown, but not what the button cancels
    await expect(orders.getByRole('button', { name: 'Cancel 1 TSLA order' })).toBeEnabled()
    for (const head of await orders.locator('th button').all()) {
      await head.click()
      expect((await keys(orders)).sort()).toEqual(all)
      await expect(orders.locator('.inflight-row')).toBeVisible()
    }
    await expect(box).toHaveValue('14.5')
    // even when nothing at all is found
    await find(orders).fill('zzz')
    await expect.poll(async () => (await keys(orders)).sort()).toEqual(all.filter((id) => id !== tsla))
    await expect(orders.getByRole('button', { name: 'Cancel 0 orders' })).toBeDisabled()
    await expect(row(orders, plain)).toHaveCount(0)
    await expect(box).toHaveValue('14.5')
  } finally {
    await a.close()
    await server.stop()
  }
})

test('Orders: a changed price, reviewed and not sent, stays in sight whichever orders are listed', async () => {
  const { page, orders } = await open()
  const [spy, amd] = await place(page, [buy('SPY', 14), buy('AMD', 15)])
  const filled = (await place(page, [market('MSFT', 1)]))[0]!
  const tab = (name: string) => orders.getByRole('button', { name: new RegExp(`^${name}( \\(|$)`) }).click()
  await row(orders, spy!).locator('.clickable').click()
  await orders.getByRole('textbox', { name: 'New limit price' }).fill('14.5')
  // not reviewed yet
  await tab('Filled')
  await expect(row(orders, filled)).toBeVisible()
  await expect(orders.getByRole('textbox', { name: 'New limit price' })).toHaveValue('14.5')
  await expect(row(orders, amd!)).toHaveCount(0)
  await tab('Working')
  await orders.getByRole('textbox', { name: 'New limit price' }).press('Enter')
  const review = orders.locator('.frozen-change')
  await expect(review).toContainText(`Change #${spy} to 14.50`)
  for (const name of ['Filled', 'All', 'Working', 'Filled']) {
    await tab(name)
    await expect(review).toContainText(`Change #${spy} to 14.50`)
    await expect(row(orders, spy!)).toBeVisible()
  }
  expect((await keys(orders)).sort()).toEqual([spy, filled].sort())
  // it counts among the filled ones no more than it did
  await expect(orders.locator('.averages')).toContainText('MSFT')
  await expect(orders.locator('.averages')).not.toContainText('SPY')
  await find(orders).fill('zzz')
  await expect(orders.locator('.found')).toContainText('0 of 1')
  await expect(review).toBeVisible()
  await find(orders).fill('')
  expect(await sent(page)).toEqual([])
  // given up, it goes from this list
  await orders.getByRole('button', { name: 'Discard' }).click()
  await page.keyboard.press('Escape')
  await page.mouse.move(5, 5)
  await panel(page, 'watchlist').locator('canvas').first().click({ position: { x: 5, y: 5 } })
  await page.mouse.move(5, 5)
  await expect(row(orders, spy!)).toHaveCount(0)
  await tab('Working')
  await expect(row(orders, spy!)).toContainText('14.00')
  expect(await sent(page)).toEqual([])
})

test('Orders: the mid beside each order, and a click on bid, mid or ask only fills the price box', async () => {
  const { page, orders } = await open()
  const [aapl] = await place(page, [buy('AAPL', 10)])
  const mid = row(orders, aapl).locator('td.mid')
  await expect(mid).toHaveText(/^\d+\.\d\d$/)
  const intents = () => page.evaluate(async () => (await window.tasty.intents()).length)
  const before = await intents()
  await row(orders, aapl).locator('.clickable').click()
  const box = orders.getByRole('textbox', { name: 'New limit price' })
  for (const name of ['Bid', 'Mid', 'Ask']) {
    await box.fill('')
    await orders.getByRole('button', { name: new RegExp(`^${name} \\d`) }).click()
    await expect(box).toHaveValue(/^\d+(\.\d+)?$/)
    await expect(box).toBeFocused()
    // by the market, not by the order
    expect(Number(await box.inputValue())).toBeGreaterThan(50)
  }
  await page.waitForTimeout(300)
  expect(await intents()).toBe(before)
  await expect(orders.locator('.frozen-change')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(box).toHaveCount(0)
  // a price in the thousands is written as the order's own beside it
  const es = await page.evaluate(async () => (await window.tasty.resolve('/ES')).symbol)
  const [future] = await place(page, [{ orderType: 'Limit', timeInForce: 'Day', price: 5000, priceEffect: 'Debit', legs: [{ instrumentType: 'Future', symbol: es, quantity: 1, action: 'Buy to Open' }] }])
  await expect(row(orders, future!).locator('.clickable')).toHaveText(/^5000\.00/)
  await expect(row(orders, future!).locator('td.mid')).toHaveText(/^\d{4}\.\d\d$/)
  // without current quotes there is no mid
  await a.app.evaluate(async () => {
    const c = (globalThis as any).__tastyTest.client()
    const emit = c.emit.bind(c)
    c.emit = (name: string, data: any) => emit(name, name === 'status' ? { ...data, marketData: 'reconnecting' } : data)
    c.emit('status', c.status)
  })
  await expect(mid).toHaveText('—')
})

test('Orders: the arrow keys step the price being changed by its tick, and send nothing', async () => {
  const { page, orders } = await open({ env: { TASTY_MOCK_RATE: '20' } })
  const future = { orderType: 'Limit', timeInForce: 'Day', price: 5000, priceEffect: 'Debit', legs: [{ instrumentType: 'Future', symbol: '/ESM7', quantity: 1, action: 'Buy to Open' }] }
  const stop = { orderType: 'Stop', timeInForce: 'Day', stopTrigger: 900, legs: [{ instrumentType: 'Equity', symbol: 'AAPL', quantity: 1, action: 'Buy to Open' }] }
  const [es, aapl] = await place(page, [future, stop])
  const intents = () => page.evaluate(async () => (await window.tasty.intents()).length)
  const before = await intents()
  const link = await panel(page, 'ticket').locator('.symbol-input input').inputValue()
  for (const [id, name, from, up, ten] of [
    [es, 'New limit price', '5000', '5000.25', '5002.75'],
    [aapl, 'New stop trigger', '900', '900.01', '900.11']
  ]) {
    await row(orders, id).locator('.clickable').click()
    const box = orders.getByRole('textbox', { name })
    await expect(box).toHaveValue(from)
    // the prices beside it are there once its tick is known
    await expect(orders.getByRole('button', { name: /^Mid \d/ })).toBeVisible()
    for (const [key, is] of [['ArrowUp', up], ['Shift+ArrowUp', ten], ['Shift+ArrowDown', up], ['ArrowDown', `${from}.00`]]) {
      await page.keyboard.press(key)
      await expect(box).toHaveValue(is)
    }
    // never below zero, what is no price stays, and an empty box starts from the order's own price
    await box.fill('0.0005')
    await page.keyboard.press('Shift+ArrowDown')
    await expect(box).toHaveValue('0.00')
    await box.fill('abc')
    await page.keyboard.press('ArrowUp')
    await expect(box).toHaveValue('abc')
    await box.fill('')
    await page.keyboard.press('ArrowUp')
    await expect(box).toHaveValue(up)
    await expect(box).toBeFocused()
    await page.waitForTimeout(300)
    expect(await intents()).toBe(before)
    await expect(orders.locator('.frozen-change')).toHaveCount(0)
    await expect(panel(page, 'ticket').locator('.symbol-input input')).toHaveValue(link)
    if (id === aapl) break
    await page.keyboard.press('Escape')
    await expect(row(orders, id).locator('.clickable')).toHaveText('5000.00 db')
  }
  // Enter reviews the price that was stepped to; nothing goes out before Send
  await page.keyboard.press('Enter')
  await expect(orders.locator('.frozen-change')).toContainText(`Change #${aapl} to 900.01`)
  await page.keyboard.press('ArrowUp')
  await expect(orders.locator('.frozen-change')).toContainText(`Change #${aapl} to 900.01`)
  expect(await sent(page)).toEqual([])
})

test('Orders: the first quotes beside the price box do not move Review from under the pointer', async () => {
  const { page, orders } = await open()
  // the order's own row asks for its quotes: none comes before the box is open, however long the click takes
  await a.app.evaluate(() => {
    const g = globalThis as any
    const c = g.__tastyTest.client()
    const emit = c.emit.bind(c)
    const held: any[] = []
    c.emit = (name: string, data: any) => (name === 'quotes' ? held.push(data) : emit(name, data))
    g.__quotesGo = () => {
      c.emit = emit
      for (const b of held) emit('quotes', b)
    }
  })
  const [id] = await place(page, [buy('AMD', 1)])
  // each place Review and Discard are painted at, from the moment the box opens
  await page.evaluate(() => {
    const seen = new Set<string>()
    ;(window as any).__seen = seen
    const look = () => {
      const buttons = [...document.querySelectorAll('.change-actions button')].map((b) => Math.round(b.getBoundingClientRect().x))
      if (buttons.length) seen.add(`${document.querySelector('.market-prices')!.textContent!.includes('—') ? 'no quote' : 'quotes'} ${buttons}`)
      requestAnimationFrame(look)
    }
    look()
  })
  await row(orders, id).getByText('1.00 db').click()
  const places = () => page.evaluate(() => [...((window as any).__seen as Set<string>)])
  await expect.poll(places).toHaveLength(1)
  await a.app.evaluate(() => (globalThis as any).__quotesGo())
  await expect(orders.locator('.market-prices')).toHaveText(/^Bid \d+\.\d\d ?Mid \d+\.\d+ ?Ask \d+\.\d\d$/)
  await expect.poll(async () => (await places()).map((s) => s.replace(/ [\d,]+$/, ''))).toEqual(['no quote', 'quotes'])
  const seen = await places()
  expect(new Set(seen.map((s) => s.split(' ').at(-1))).size).toBe(1)
})

test('Orders: the list keeps its place, and the arrow keys go through it with the linked panels', async () => {
  const { page, orders } = await open()
  await place(page, ['AAPL', 'MSFT', 'NVDA', 'SPY', 'AMD', 'META', 'AAPL', 'MSFT', 'NVDA', 'SPY', 'AMD', 'META'].map((s, n) => buy(s, 10 + n)))
  await expect(orders.locator('tr[data-key]')).toHaveCount(12)
  const list = orders.locator('.orders-list')
  const place1 = () => list.evaluate((el) => el.scrollTop)
  await list.evaluate((el) => (el.scrollTop = 20))
  await showTab(page, 'Positions')
  await expect(list).toBeHidden()
  await showTab(page, 'Orders')
  await expect.poll(place1).toBe(20)
  await orders.getByRole('button', { name: 'All', exact: true }).click()
  await orders.getByRole('button', { name: /^Working/ }).click()
  await expect.poll(place1).toBe(20)

  const symbol = () => page.evaluate(async () => (await window.tasty.linkState()).red?.symbol)
  await page.evaluate(async () => window.tasty.setLink('red', await window.tasty.resolve('NVDA')))
  await expect(orders.locator('tr.linked')).toHaveCount(2)
  await expect(orders.locator('tr.linked').first()).toContainText('NVDA')
  await list.focus()
  await page.keyboard.press('ArrowDown')
  await expect.poll(symbol).toBe('MSFT')
  await expect(orders.locator('tr.current')).toContainText('MSFT')
  await expect(orders.locator('tr.linked')).toHaveCount(2)
  await page.keyboard.press('ArrowUp')
  await page.keyboard.press('ArrowUp')
  await expect.poll(symbol).toBe('SPY')
  // the row is in sight, clear of the headings
  for (let n = 0; n < 12; n++) await page.keyboard.press(n < 6 ? 'ArrowDown' : 'ArrowUp')
  await expect(orders.locator('tr.current')).toBeInViewport({ ratio: 0.9 })

  // the menu key opens the menu of the marked row, wherever the pointer rests, and the arrows go on from there
  const current = orders.locator('tr.current')
  const marked = async () => (await current.locator('.sym').innerText()).trim()
  await orders.locator('tr[data-key]').nth(1).hover()
  await page.keyboard.press('Shift+F10')
  await expect(page.locator('.ctx-title b')).toHaveText(await marked())
  await page.keyboard.press('Escape')
  await expect(list).toBeFocused()
  // also in a list that is linked to nothing
  await page.mouse.move(2, 2)
  await orders.locator('.link-picker > .link-dot').click()
  await orders.locator('.link-menu .link-none').click()
  await list.focus()
  const before = await marked()
  await page.keyboard.press('ArrowDown')
  await expect.poll(marked).not.toBe(before)
  await page.keyboard.press('Shift+F10')
  await expect(page.locator('.ctx-title b')).toHaveText(await marked())
  await page.keyboard.press('Enter')
  await page.keyboard.press('Delete')
  await expect(page.getByRole('alertdialog')).toHaveCount(0)
  expect(await sent(page)).toEqual([])
})

test('Orders: order news shows its order, whatever is looked for and wherever the list was left', async () => {
  const { page, orders } = await open()
  const ids = await place(page, Array.from({ length: 30 }, (_, n) => buy(n % 3 ? 'AAPL' : 'TSLA', 10 + n)))
  const news = (...orderIds: string[]) => a.app.evaluate(({ BrowserWindow }, to) => BrowserWindow.getAllWindows()[0]!.webContents.send('win:showOrders', to), { accountNumber: ACCOUNT, orderIds })
  const list = orders.locator('.orders-list')
  // the list left at its end, behind another tab: its order is the first
  await list.evaluate((el) => (el.scrollTop = el.scrollHeight))
  await page.waitForTimeout(100)
  await showTab(page, 'Positions')
  await expect(list).toBeHidden()
  await news(ids[29]!)
  await expect(row(orders, ids[29]!)).toHaveClass(/lit/)
  await page.waitForTimeout(300)
  await expect(row(orders, ids[29]!)).toBeInViewport()
  // a search that does not find it
  await find(orders).fill('tsla')
  await expect(orders.locator('.found')).toHaveText('10 of 30')
  await news(ids[1]!)
  await expect(row(orders, ids[1]!)).toHaveClass(/lit/)
  await expect(row(orders, ids[1]!)).toBeInViewport()
  await expect(find(orders)).toHaveValue('')
})

test('Orders: All is newest first with the date of an earlier day, Filled has the average prices, and a sort is kept but no search', async () => {
  const { page, orders } = await open()
  await orders.getByRole('button', { name: 'All', exact: true }).click()
  const ids: string[] = []
  for (const o of [market('TSLA', 100), market('TSLA', 200), market('TSLA', 50, 'Sell to Close')]) {
    ids.push(...(await place(page, [o])))
    // the next is reviewed against the position this one makes
    await expect(row(orders, ids.at(-1)!)).toContainText('Filled')
  }
  ids.push(...(await place(page, [buy('AAPL', 10), buy('MSFT', 11)])))
  // reports come in any order
  await churn((orders, n) => orders.map((o) => (o.underlying === 'AAPL' ? { ...o, receivedAt: '2026-03-04T15:00:00Z' } : o)).sort((a, b) => ((n * 7 + Number(a.id)) % 5) - ((n * 7 + Number(b.id)) % 5)))
  await expect(row(orders, ids[3]).locator('td').first()).toHaveText('03/04/26')
  await expect(row(orders, ids[3]).locator('td').first()).toHaveAttribute('title', /03\/04\/26 10:00:00 ET/)
  await expect(row(orders, ids[4]).locator('td').first()).toHaveText(/^\d\d:\d\d:\d\d$/)
  for (let n = 0; n < 10; n++) {
    expect(await keys(orders)).toEqual([...ids].reverse())
    await page.waitForTimeout(40)
  }
  await orders.getByRole('button', { name: 'Filled' }).click()
  await expect(orders.locator('.averages')).toHaveText(/^TSLA Bought 300 at \d+\.\d+ · Sold 50 at \d+\.\d+$/)
  await find(orders).fill('sell')
  await expect(orders.locator('.averages')).toHaveText(/^TSLA Sold 50 at \d+\.\d+$/)
  // Esc clears the box, and once more leaves it
  await page.keyboard.press('Escape')
  await expect(find(orders)).toHaveValue('')
  await find(orders).fill('sell')
  await orders.locator('th', { hasText: 'Fill' }).getByRole('button').click()
  await expect(orders.locator('th.fill')).toHaveAttribute('aria-sort', 'descending')

  const { server, home } = a
  await page.waitForTimeout(1000)
  await a.close({ keepHome: true, keepServer: true })
  try {
    const again = await open({ server, home })
    await expect(again.orders.locator('th.fill')).toHaveAttribute('aria-sort', 'descending')
    await expect(find(again.orders)).toHaveValue('')
    await expect(again.orders.locator('tr[data-key]')).toHaveCount(3)
    await a.close()
  } finally {
    await server.stop()
  }
})

test('Orders: a changed price that was not sent goes with its account, and that is said', async () => {
  const { page, orders } = await open()
  const [spy, amd] = await place(page, [buy('SPY', 14), buy('AMD', 15)])
  const account = (acct: string) => page.locator('.acct-select').selectOption(acct)
  const price = orders.getByRole('textbox', { name: 'New limit price' })
  const said = orders.locator('.dropped-changes')
  // reviewed
  await row(orders, spy!).locator('.clickable').click()
  await price.fill('14.5')
  await price.press('Enter')
  await expect(orders.locator('.frozen-change')).toContainText(`Change #${spy} to 14.50`)
  await account('5WT00002')
  await expect(said).toHaveText(new RegExp(`^The account changed: the price change of #${spy} Buy to Open 1 SPY in ${ACCOUNT} was dropped, not sent\\.`))
  await expect(orders.locator('.frozen-change')).toHaveCount(0)
  // back there the order is as it was, and it is still said
  await account(ACCOUNT)
  await expect(row(orders, spy!)).toContainText('14.00')
  await expect(orders.locator('.frozen-change')).toHaveCount(0)
  await expect(said).toBeVisible()
  await said.getByRole('button', { name: 'Dismiss' }).click()
  await expect(said).toHaveCount(0)

  // one still being typed; the next change ends what was said
  await row(orders, amd!).locator('.clickable').click()
  await price.fill('15.5')
  await account('5WT00002')
  await expect(said).toContainText(`#${amd} Buy to Open 1 AMD`)
  await expect(said).not.toContainText('SPY')
  await account(ACCOUNT)
  await row(orders, amd!).locator('.clickable').click()
  await expect(said).toHaveCount(0)

  // given up, or none at all: nothing to say
  await price.press('Escape')
  await expect(price).toHaveCount(0)
  await account('5WT00002')
  await expect(orders).toContainText('No working orders')
  await expect(said).toHaveCount(0)
  await account(ACCOUNT)
  expect(await sent(page)).toEqual([])

  // on its way it was not dropped: what comes of it is said elsewhere
  await row(orders, amd!).locator('.clickable').click()
  await price.fill('15.25')
  await price.press('Enter')
  const send = orders.getByRole('button', { name: 'Send change' })
  await expect(send).toBeVisible()
  await a.app.evaluate(({ ipcMain }) => {
    const g = globalThis as any
    const real = (ipcMain as any)._invokeHandlers.get('order:submitIntent')
    ipcMain.removeHandler('order:submitIntent')
    ipcMain.handle('order:submitIntent', async (...args) => {
      await new Promise<void>((go) => (g.__go = go))
      return real(...args)
    })
  })
  await send.click()
  await expect.poll(() => a.app.evaluate(() => !!(globalThis as any).__go)).toBe(true)
  await account('5WT00002')
  await expect(orders).toContainText('No working orders')
  await a.app.evaluate(() => (globalThis as any).__go())
  await expect.poll(() => sent(page)).toEqual([`replace ${amd}`])
  await expect(said).toHaveCount(0)
})
