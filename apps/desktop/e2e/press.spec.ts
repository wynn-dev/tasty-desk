import { expect, test, type Locator, type Page } from '@playwright/test'
import { expectConnected, launch, panel, pickSymbol, placeOrder, showTab, type Launched } from './app'

// Only a new, deliberate press on a button sends, changes or cancels an order:
// not the second click of a double click, not a held key, and not a press that
// began before the button was there. In a small window, where one button takes
// the place of another, and with Touch ID "once per unlock", so that no prompt
// stands between a stray press and the order.

let a: Launched
test.afterEach(async () => {
  await a?.close()
})

async function open({ quick = false } = {}): Promise<Page> {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  await page.evaluate(async (quick) => {
    const t = (window as any).tasty
    await t.updateLock({ orderAuth: 'unlock' })
    if (quick) await t.updateSettings({ confirmOrders: false })
  }, quick)
  // the one check of this unlock
  await place(page, 'NVDA', 2)
  await a.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setSize(900, 600))
  await page.waitForFunction(() => window.innerHeight <= 600)
  return page
}

const place = async (page: Page, symbol: string, price: number) => {
  const r = await placeOrder(page, { orderType: 'Limit', timeInForce: 'Day', price, priceEffect: 'Debit', legs: [{ instrumentType: 'Equity', symbol, quantity: 1, action: 'Buy to Open' }] })
  expect(r.ok).toBe(true)
  return r.intent.broker.orderId as string
}

/** What went out since the start: "place 1", "replace 3", "cancel #7" */
const sent = (page: Page) =>
  page.evaluate(async () =>
    (await (window as any).tasty.intents())
      .filter((i: any) => i.dispatch !== undefined && !/NVDA/.test(i.summary.join()))
      .map((i: any) => `${i.operation} ${i.operation === 'cancel' ? `#${i.targetOrderId}` : i.request.price}`)
      .reverse()
  )
/** Exactly these went out, and nothing more after a moment. */
async function onlySent(page: Page, what: string[]) {
  await expect.poll(() => sent(page)).toEqual(what)
  await page.waitForTimeout(400)
  expect(await sent(page)).toEqual(what)
}

/** A click on `first`, and the second one of the same double click once `then` is there, wherever that is. */
async function doubleClick(page: Page, first: Locator, then: () => Promise<unknown>) {
  await first.scrollIntoViewIfNeeded()
  const b = (await first.boundingBox())!
  const [x, y] = [b.x + b.width / 2, b.y + Math.min(14, b.height / 2)]
  await page.mouse.click(x, y)
  await then()
  await page.mouse.move(x, y)
  await page.mouse.down({ clickCount: 2 })
  await page.mouse.up({ clickCount: 2 })
  return [x, y] as const
}

/** Enter goes down on `button` and stays down while `then` comes. */
async function heldEnter(page: Page, button: Locator, then: () => Promise<unknown>, next?: Locator) {
  await button.focus()
  await page.keyboard.down('Enter')
  await then()
  // the focus may be on the new button by now
  await next?.focus()
  for (let n = 0; n < 8; n++) {
    await page.keyboard.down('Enter')
    await page.waitForTimeout(40)
  }
  await page.keyboard.up('Enter')
}

const over = (l: Locator, [x, y]: readonly [number, number]) => l.evaluate((el, [x, y]) => el.contains(document.elementFromPoint(x!, y!)), [x, y])

async function msftTicket(page: Page) {
  const ticket = panel(page, 'ticket')
  await pickSymbol(ticket, 'MSFT')
  await expect(ticket.locator('.legs, .side-toggle').first()).toBeVisible()
  await expect(ticket.locator('.ticket-actions')).toContainText('MSFT')
  await ticket.locator('.price-row input').fill('1')
  const bottom = () => ticket.locator('.ticket-body').evaluate((el) => el.scrollTo(0, el.scrollHeight))
  await bottom()
  return { ticket, bottom, send: ticket.getByRole('button', { name: /^Send/ }), review: ticket.getByRole('button', { name: /^Review/ }), again: ticket.getByRole('button', { name: 'New order' }), done: ticket.locator('.ok-box') }
}

test('ticket: a double click or a held Enter on Review never sends; Send sends once', async () => {
  const page = await open()
  const { ticket, bottom, review, send, done, again } = await msftTicket(page)
  const at = await doubleClick(page, review, () => expect(send).toBeVisible())
  // the case that sent: Send is where Review was
  expect(await over(send, at)).toBe(true)
  await onlySent(page, [])
  await ticket.getByRole('button', { name: 'Edit order' }).click()
  await heldEnter(page, review, () => expect(send).toBeVisible(), send)
  await onlySent(page, [])
  // meant: goes out, once
  await doubleClick(page, send, () => expect(done).toBeVisible())
  await onlySent(page, ['place 1'])
  await ticket.locator('.price-row input').fill('3')
  await bottom()
  await review.click()
  await heldEnter(page, send, () => expect(done).toBeVisible(), again)
  await onlySent(page, ['place 1', 'place 3'])
})

test('ticket: quick send goes out once per press, never from New order, a field, or a press that began before', async () => {
  const page = await open({ quick: true })
  const { ticket, bottom, send, done, again } = await msftTicket(page)
  await doubleClick(page, send, () => expect(done).toBeVisible())
  await onlySent(page, ['place 1'])
  // Send takes the place of New order
  await ticket.locator('.price-row input').fill('3')
  await bottom()
  await heldEnter(page, send, () => expect(done).toBeVisible(), again)
  await onlySent(page, ['place 1', 'place 3'])
  if (!(await again.count())) await send.waitFor()
  else {
    const at = await doubleClick(page, again, () => expect(send).toBeVisible())
    expect(await over(send, at)).toBe(true)
  }
  await onlySent(page, ['place 1', 'place 3'])
  // Send could not be pressed when this press began
  const price = ticket.locator('.price-row input')
  await price.fill('x')
  await bottom()
  await expect(send).toBeDisabled()
  const b = (await send.boundingBox())!
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2)
  await page.mouse.down()
  await price.evaluate((el: HTMLInputElement) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, '4')
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await expect(send).toBeEnabled()
  await page.mouse.up()
  await onlySent(page, ['place 1', 'place 3'])
  // Enter in a field reviews, also here
  await price.press('Enter')
  await expect(ticket.locator('.review-frozen')).toBeVisible()
  await onlySent(page, ['place 1', 'place 3'])
  await send.click()
  await onlySent(page, ['place 1', 'place 3', 'place 4'])
})

async function ordersWith(page: Page, prices: number[]) {
  const ids: string[] = []
  for (const p of prices) ids.push(await place(page, 'MSFT', p))
  await showTab(page, 'Orders')
  const orders = panel(page, 'orders')
  const row = (n: number) => orders.locator('tbody tr', { hasText: 'MSFT' }).nth(n)
  await expect(row(prices.length - 1)).toBeVisible()
  return { ids, orders, row, before: prices.map((p) => `place ${p}`) }
}

test('Orders: a price change goes out once per press, and never from Review', async () => {
  const page = await open()
  const { orders, row, before } = await ordersWith(page, [1])
  const change = orders.getByRole('button', { name: 'Send change' })
  const review = orders.locator('.price-change').getByRole('button', { name: 'Review' })
  const edit = async (from: string, to: string) => {
    await row(0).getByText(from).click()
    await orders.getByLabel('New limit price').fill(to)
  }
  await edit('1.00 db', '1.5')
  await doubleClick(page, review, () => expect(change).toBeVisible())
  await onlySent(page, before)
  await doubleClick(page, change, () => expect(row(0)).toContainText('1.50'))
  await onlySent(page, [...before, 'replace 1.5'])
  await edit('1.50', '1.75')
  await heldEnter(page, review, () => expect(change).toBeVisible(), change)
  await onlySent(page, [...before, 'replace 1.5'])
  await heldEnter(page, change, () => expect(row(0)).toContainText('1.75'))
  await onlySent(page, [...before, 'replace 1.5', 'replace 1.75'])
})

for (const press of ['double click', 'held Enter'] as const)
  test(`Orders: a ${press} on Cancel, Cancel all or its confirmation cancels only what was pressed`, async () => {
    const page = await open()
    const { orders, row, ids, before } = await ordersWith(page, [1, 3, 4])
    const twice = press === 'double click' ? doubleClick : heldEnter
    const cancel = (n: number) => row(n).getByRole('button', { name: 'Cancel', exact: true })
    const rows = orders.locator('tbody tr', { hasText: 'MSFT' })
    // the next order moves up under the pointer (and takes the focus here)
    await twice(page, cancel(0), () => expect(rows).toHaveCount(2), cancel(0))
    const one = [...before, `cancel #${ids[2]}`]
    await onlySent(page, one)
    const dialog = page.getByRole('alertdialog')
    const confirm = dialog.getByRole('button', { name: 'Cancel orders' })
    const all = orders.getByRole('button', { name: 'Cancel all' })
    await twice(page, all, () => expect(confirm).toBeEnabled(), confirm)
    await onlySent(page, one)
    // the second click of a double click next to the dialog closes it, as any click there
    if (!(await dialog.count())) await all.click()
    await twice(page, confirm, () => expect(dialog).toHaveCount(0), cancel(0).or(all).first())
    await expect(rows).toHaveCount(0)
    expect((await sent(page)).filter((s: string) => s.startsWith('cancel')).sort()).toEqual(ids.map((id) => `cancel #${id}`).sort())
  })
