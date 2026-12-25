import { expect, test, type Page } from '@playwright/test'
import { expectConnected, launch, pairPhone, placeOrder, type Launched, type TestHooks } from './app'

// A list of cancels is sent as confirmed, and only while the app stays
// unlocked. Checked in the main process, against a simulator server.

let a: Launched
test.afterEach(async () => {
  await a?.close()
})

const ACCOUNT = '5WT00001'
const buy = (symbol: string) => ({ orderType: 'Limit', timeInForce: 'Day', price: 1, priceEffect: 'Debit', legs: [{ instrumentType: 'Equity', symbol, quantity: 1, action: 'Buy to Open' }] })

/** Places one order per symbol; their ids. */
async function place(page: Page, symbols: string[]) {
  const ids: string[] = []
  for (const s of symbols) ids.push((await placeOrder(page, buy(s))).intent.broker.orderId)
  return ids
}

const plan = (page: Page, ids: string[]) =>
  page.evaluate((targets) => (window as any).tasty.planCancels(targets), ids.map((orderId) => ({ accountNumber: ACCOUNT, orderId })))

/** What the server has, asked by another device: the cancels that were sent, and the orders still working. */
async function onServer() {
  const phone = await pairPhone(a.server)
  try {
    const intents = await phone.call('intents.list', { limit: 100 })
    const { orders } = await phone.call('account.snapshot', { accountNumber: ACCOUNT })
    return {
      sent: intents.filter((i) => i.operation === 'cancel' && i.dispatch).map((i) => i.targetOrderId!).sort(),
      working: orders.filter((o) => ['Received', 'Live'].includes(o.status ?? '')).map((o) => o.id).sort()
    }
  } finally {
    phone.close()
  }
}

test('confirming a cancel list that a newer one replaced says it is out of date, and sends neither', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  const [first, second] = await place(page, ['AAPL', 'MSFT'])
  const old = await plan(page, [first])
  const now = await plan(page, [second])
  const confirm = (id: string) => page.evaluate((id) => (window as any).tasty.cancelOrders(id).then(() => 'sent', (e: Error) => e.message), id)

  expect(await confirm(old.id)).toContain('This list of cancels is out of date. Nothing was sent')
  expect(await onServer()).toEqual({ sent: [], working: [first, second].sort() })

  // the newer list is still there to confirm, and cancels its own order only
  expect(await confirm(now.id)).toBe('sent')
  await expect.poll(onServer).toEqual({ sent: [second], working: [first] })
})

test('locking part-way through a list of six cancels leaves the ones not yet sent unsent', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  const ids = await place(page, ['AAPL', 'MSFT', 'NVDA', 'SPY', 'QQQ', 'TSLA'])
  const { id } = await plan(page, ids)
  // Four go out at a time. Lock on the first word of any of them, before the fifth has its turn.
  await a.app.evaluate(() => {
    const t = (globalThis as any).__tastyTest as TestHooks & { client(): { on(event: 'intent', f: (i: any) => void): () => void } }
    const off = t.client().on('intent', (i) => {
      if (i.operation !== 'cancel' || !i.dispatch) return
      off()
      t.lockNow()
    })
  })
  const items = await page.evaluate((id) => (window as any).tasty.cancelOrders(id), id)

  expect(items.map((x: any) => x.target.orderId)).toEqual(ids)
  expect(items.slice(0, 4).map((x: any) => x.error)).toEqual([undefined, undefined, undefined, undefined])
  for (const x of items.slice(4)) expect(x.error).toContain('Tasty Desk is locked')
  await expect.poll(onServer).toEqual({ sent: ids.slice(0, 4).sort(), working: ids.slice(4).sort() })
})
