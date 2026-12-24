import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { expect, test, type Page } from '@playwright/test'
import { startSimServer, type SimServer } from '../scripts/sim-server.mjs'
import { confirmCancel, doneResult, expectConnected, launch, openResults, pairPhone, panel, pickSymbol, placeOrder, results, showTab, type Launched, type TestHooks } from './app'

// What came of an order is said in one place of the app, by the account and
// order it was confirmed for, whatever the window shows by then.

let a: Launched
/** those a test started itself */
let servers: SimServer[] = []
test.afterEach(async () => {
  await a?.close()
  for (const s of servers) await s.stop()
  servers = []
})
const simServer = async (...faults: object[]) => {
  const s = await startSimServer({ env: { TDSRV_SIM_FAULTS: JSON.stringify(faults), TDSRV_SIM_RECONCILE: '600000,600000' } })
  servers.push(s)
  return s
}

const ACCOUNT = '5WT00001'
const hooks = <T>(fn: (t: TestHooks & { release?: () => void; client?: () => any }) => T) => a.app.evaluate((_e, src) => new Function('t', `return (${src})(t)`)((globalThis as any).__tastyTest), fn.toString()) as Promise<T>
const buy = (o: { price?: number; quantity?: number; symbol?: string } = {}) => ({
  orderType: 'Limit',
  timeInForce: 'Day',
  price: o.price ?? 1,
  priceEffect: 'Debit',
  legs: [{ instrumentType: 'Equity', symbol: o.symbol ?? 'AAPL', quantity: o.quantity ?? 1, action: 'Buy to Open' }]
})
const place = async (request: object) => (await placeOrder(a.page, request as any)).intent.broker.orderId as string
/** The lines that stay, in this window. */
const stays = results
const prompted = () => expect.poll(() => hooks((t) => !!t.settle)).toBe(true)
const outcomes = (operation: string) => a.page.evaluate(async (op) => (await window.tasty.intents()).filter((i) => i.operation === op).map((i) => i.outcome).sort(), operation)

async function workingOrders(page: Page) {
  await showTab(page, 'Orders')
  const orders = panel(page, 'orders')
  await orders.getByRole('button', { name: /^Working/ }).click()
  return orders
}

/** Another device changes an order to 1.50. */
async function changeElsewhere(phone: Awaited<ReturnType<typeof pairPhone>>, orderId: string) {
  const i = await phone.preview({ accountNumber: ACCOUNT, operation: 'replace', orderId, changes: { orderType: 'Limit', timeInForce: 'Day', price: 1.5, priceEffect: 'Debit' } })
  expect((await phone.submitIntent({ intentId: i.id, accountNumber: ACCOUNT })).outcome).toBe('accepted')
}

/** A price typed on the only working order's row, reviewed and ready to send. */
async function reviewChange(orders: Awaited<ReturnType<typeof workingOrders>>, price: string) {
  await orders.getByText('1.00 db').click()
  await orders.getByLabel('New limit price').fill(price)
  await orders.locator('.price-change').getByRole('button', { name: 'Review' }).click()
  await expect(orders.locator('.frozen-change')).toBeVisible()
}

test('a change refused after its row is gone says which change, on which account', async () => {
  a = await launch()
  const { page, server } = a
  await expectConnected(page)
  const phone = await pairPhone(server, 'read,preview,trade,modify')
  const id = await place(buy({ symbol: 'MSFT' }))
  const orders = await workingOrders(page)
  await reviewChange(orders, '1.75')
  await hooks((t) => void (t.auth = 'wait'))
  await orders.getByRole('button', { name: 'Send change' }).click()
  await prompted()
  await changeElsewhere(phone, id)
  await expect(orders).toContainText('1.50 db')
  await hooks((t) => t.settle!(true))
  await expect(stays(page)).toHaveCount(1)
  await expect(stays(page)).toContainText(new RegExp(`${ACCOUNT}.*#${id}.*MSFT.*1\\.75.*Refused: `))
  // whatever is looked at next
  await showTab(page, 'Positions')
  await page.locator('.acct-select').selectOption('5WT00002')
  await expect(stays(page)).toContainText(ACCOUNT)

  // quitting does not lose it, dismissing does
  const { home } = a
  const reopen = async () => {
    await a.close({ keepHome: true, keepServer: true })
    a = await launch({ server, home })
    await expectConnected(a.page)
    await expect.poll(() => outcomes('replace')).toEqual(['accepted', 'refused'])
  }
  await reopen()
  await expect(stays(a.page)).toHaveCount(1)
  await expect(stays(a.page)).toContainText(new RegExp(`${ACCOUNT}.*#${id}.*MSFT.*1\\.75.*Refused: `))
  await stays(a.page).getByRole('button', { name: 'Dismiss' }).click()
  await expect(stays(a.page)).toHaveCount(0)
  await reopen()
  await expect(stays(a.page)).toHaveCount(0)
  phone.close()
})

for (const [when, first] of [['as', false], ['before', true]] as const)
  test(`an order rejected later, ${when} New order is clicked, is said by the app`, async () => {
    a = await launch({ server: await simServer({ on: 'submit', kind: 'reject-later' }) })
    const { page } = a
    await expectConnected(page)
    const ticket = panel(page, 'ticket')
    await pickSymbol(ticket, 'MSFT')
    await ticket.locator('.price-row input').fill('1')
    await ticket.getByRole('button', { name: 'Review' }).click()
    await ticket.getByRole('button', { name: /^Send/ }).click()
    if (first) await expect(ticket.locator('.ticket-body')).toContainText('Simulated late rejection')
    await ticket.getByRole('button', { name: 'New order' }).click()
    await expect(stays(page)).toContainText(new RegExp(`${ACCOUNT}.*MSFT.*Rejected: `))
  })

test('dismissing an unknown close says that another one can then go out, and only then lets it', async () => {
  a = await launch({ server: await simServer({ on: 'submit', kind: 'fail-before' }) })
  const { page } = a
  await expectConnected(page)
  const close = () =>
    page.evaluate(
      (accountNumber) =>
        (window as any).tasty.preview({ accountNumber, clientRequestId: crypto.randomUUID(), closes: true, order: { orderType: 'Market', timeInForce: 'Day', legs: [{ instrumentType: 'Future', symbol: '/ES', quantity: 1, action: 'Sell' }] } }).then(
          (i: any) => ({ id: i.id, outcome: i.outcome, error: i.error }),
          (e: unknown) => ({ id: '', outcome: 'failed', error: String(e) })
        ),
      ACCOUNT
    )
  const first = await close()
  await page.evaluate(([intentId, accountNumber]) => (window as any).tasty.submitIntent({ intentId, accountNumber }), [first.id, ACCOUNT] as const)
  await expect(stays(page)).toContainText('Outcome unknown')
  await stays(page).getByRole('button', { name: 'Dismiss' }).click()
  const dialog = page.getByRole('alertdialog')
  await expect(dialog).toContainText('no longer holds back another order that closes the same position')
  await dialog.getByRole('button', { name: 'Keep' }).click()
  await expect(stays(page)).toHaveCount(1)
  expect((await close()).error).toContain('outcome is unknown')
  await stays(page).getByRole('button', { name: 'Dismiss' }).click()
  await dialog.getByRole('button', { name: 'I checked, dismiss' }).click()
  await expect(stays(page)).toHaveCount(0)
  expect((await close()).outcome).toBe('reviewed')
})

test('a failure is shown only on the desk of the server it was asked of, also when it comes after the switch', async () => {
  const [first, second] = [await simServer(), await simServer()]
  a = await launch({ server: first })
  const { page } = a
  await expectConnected(page)
  const pairWith = async (s: SimServer) => {
    await page.evaluate((link) => void window.tasty.pairServer({ link }).catch(() => {}), s.pair('all').link)
    await page.waitForEvent('load')
    await expectConnected(page)
  }
  /** The same order number on either server, and a change of it to 1.75. */
  const change = async (auth: 'allow' | 'deny') => {
    await hooks((t) => void (t.auth = 'allow'))
    const id = await place(buy({ symbol: 'MSFT' }))
    const orders = await workingOrders(page)
    await reviewChange(orders, '1.75')
    if (auth === 'deny') await hooks((t) => void (t.auth = 'deny'))
    await orders.getByRole('button', { name: 'Send change' }).click()
    return id
  }
  const id = await change('deny')
  await expect(stays(page)).toContainText(/Not sent/)
  // and one more, still asking when the server is switched
  await hooks((t) => void (t.auth = 'wait'))
  await page.evaluate(async (order) => {
    const t = (window as any).tasty
    const i = await t.preview({ accountNumber: '5WT00001', clientRequestId: crypto.randomUUID(), order })
    void t.submitIntent({ intentId: i.id, accountNumber: i.accountNumber }).catch(() => {})
  }, buy({ symbol: 'AAPL' }))
  await prompted()
  await pairWith(second)
  await hooks((t) => t.settle!(false))
  await expect(stays(page)).toHaveCount(0)
  expect(await change('allow')).toBe(id)
  await expect(doneResult(page)).toContainText(/1\.75.*Change sent/)
  await expect(stays(page)).toHaveCount(0)
  await pairWith(first)
  await openResults(page)
  await expect(stays(page)).toHaveCount(2)
  await expect(stays(page).filter({ hasText: `#${id}` })).toContainText(/MSFT.*1\.75.*Not sent/)
  await expect(stays(page).filter({ hasText: 'AAPL' })).toContainText('Not sent')
})

test('two windows change one order: the refused one is said in both', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  const next = a.app.waitForEvent('window')
  await page.evaluate(() => window.tasty.popout({ component: 'orders', params: { link: 'none' } }, 200, 200))
  const popout = await next
  const id = await place(buy({ symbol: 'MSFT' }))
  const [first, second] = [await workingOrders(page), panel(popout, 'orders')]
  await reviewChange(first, '1.50')
  await reviewChange(second, '1.75')
  await hooks((t) => void (t.auth = 'wait'))
  await first.getByRole('button', { name: 'Send change' }).click()
  await prompted()
  await second.getByRole('button', { name: 'Send change' }).click()
  await hooks((t) => t.settle!(true))
  await expect(second).toContainText('1.50 db')
  await prompted()
  await hooks((t) => t.settle!(true))
  await expect.poll(() => outcomes('replace')).toEqual(['accepted', 'refused'])
  // the popout is 720 wide: what happened is in its status bar too
  await expect(popout.locator('.results-bar .outcome')).toHaveText('Refused')
  await openResults(popout)
  for (const p of [page, popout]) {
    await expect(stays(p)).toHaveCount(1)
    await expect(stays(p)).toContainText(new RegExp(`${ACCOUNT}.*#${id}.*MSFT.*1\\.75.*Refused: `))
  }
})

test('Cancel all where one order went and a bracket changed: the dialog says both', async () => {
  a = await launch()
  const { page, server } = a
  await expectConnected(page)
  const phone = await pairPhone(server, 'read,preview,trade,modify')
  const i = await phone.preview({ accountNumber: ACCOUNT, bracket: { entry: buy({ symbol: 'MSFT' }) as any, takeProfit: 2, stopLoss: 0.5, exitTif: 'GTC' } })
  await phone.submitIntent({ intentId: i.id, accountNumber: ACCOUNT })
  const all = async () => (await phone.call('account.snapshot', { accountNumber: ACCOUNT })).orders
  await expect.poll(async () => (await all()).find((o) => o.price === 1)?.id).toBeTruthy()
  const entry = (await all()).find((o) => o.price === 1)!.id
  const single = await place({ orderType: 'Stop', timeInForce: 'GTC', stopTrigger: 5000, legs: [{ symbol: '/ES', instrumentType: 'Future', quantity: 1, action: 'Sell' }] })
  const orders = await workingOrders(page)
  await orders.getByRole('button', { name: 'Cancel all' }).click()
  const dialog = page.getByRole('alertdialog')
  await expect(dialog).toContainText('4 orders on')
  await hooks((t) => void (t.auth = 'wait'))
  await dialog.getByRole('button', { name: 'Cancel orders' }).click()
  await prompted()
  await changeElsewhere(phone, entry)
  await hooks((t) => t.settle!(true))
  await expect(dialog).toContainText(`Not cancelled yet: 3 orders on ${ACCOUNT}`)
  await expect(dialog.locator('.cancel-done')).toContainText(new RegExp(`#${single}.*· Cancelled$`))
  // "nothing was sent" is of the bracket, by name
  await expect(dialog.locator('.error-box')).toHaveText(/^Bracket #\d+: .*Nothing was sent/)
  await expect(dialog.locator('.error-box')).not.toContainText(`#${single}`)
  await dialog.getByRole('button', { name: 'Keep the rest' }).click()
  await expect(dialog).toHaveCount(0)
  expect((await all()).filter((o) => ['Live', 'Received', 'Contingent'].includes(o.status ?? ''))).toHaveLength(3)
  phone.close()
})

/** The next answer to an order this app sends waits for `release`. */
const holdReply = () =>
  hooks((t) => {
    const c = t.client!()
    const submit = c.submitIntent.bind(c)
    c.submitIntent = async (...args: any[]) => {
      const r = await submit(...args)
      await new Promise<void>((resolve) => (t.release = resolve))
      return r
    }
  })

for (const what of ['change', 'cancel'] as const)
  test(`a ${what} on the chart whose answer comes after the account was switched names its own`, async () => {
    a = await launch()
    const { page } = a
    await expectConnected(page)
    await page.evaluate(() => window.tasty.updateLock({ orderAuth: 'unlock' }))
    const chart = panel(page, 'chart')
    await pickSymbol(chart, 'AAPL')
    const canvas = chart.locator('.chart-canvas')
    const inChart = <T, A>(fn: (e: any, arg: A) => T, arg: A) => canvas.evaluate((el, [src, x]) => new Function('e', 'x', `return (${src})(e, x)`)((el as any).__engine, x), [fn.toString(), arg] as const) as Promise<T>
    await expect.poll(() => inChart((e) => (e.hitTest(0, 0), e.mainPane.height > 50 ? e.series.length : 0), null), { timeout: 20_000 }).toBeGreaterThan(50)
    const price = await inChart((e) => Math.round(e.series.close[e.series.length - 1] * 98) / 100, null)
    const id = await place(buy({ price }))
    const box = (await canvas.boundingBox())!
    const cross = () =>
      inChart((e, p) => {
        const y = e.mainScale.toY(p)
        for (let at = e.plotWidth - 4; at > e.plotWidth - 60; at--) if (e.hitTest(at, y).kind === 'order-cancel') return [at, y]
        return null
      }, price)
    await expect.poll(cross).toBeTruthy()
    const [x, y] = (await cross())!
    if (what === 'cancel') await page.mouse.click(box.x + x!, box.y + y!)
    else {
      await page.mouse.move(box.x + 100, box.y + y!)
      await page.mouse.down()
      await page.mouse.move(box.x + 100, box.y + y! + 40, { steps: 8 })
      await page.mouse.up()
    }
    const dialog = page.getByRole('alertdialog')
    await expect(dialog).toContainText(`#${id}`)
    await holdReply()
    const send = dialog.getByRole('button', { name: what === 'cancel' ? 'Cancel order' : /^Change to / })
    const asked = what === 'cancel' ? 'Buy to Open' : /Change to ([\d.]+)/.exec(await send.innerText())![1]!
    await send.click()
    await expect.poll(() => hooks((t) => !!t.release)).toBe(true)
    // another window of the app switches the account
    const wait = a.app.waitForEvent('window')
    await page.evaluate(() => window.tasty.newWindow())
    const other = await wait
    await expectConnected(other)
    await other.locator('.acct-select').selectOption('5WT00002')
    await expect(page.locator('.acct-select')).toHaveValue('5WT00002')
    await hooks((t) => t.release!())
    const line = doneResult(page)
    await expect(line).toContainText(ACCOUNT)
    await expect(line).toContainText(`#${id}`)
    await expect(line).toContainText('AAPL')
    await expect(line).toContainText(asked)
    await expect(line).toContainText(what === 'cancel' ? /Cancelled/ : /Change sent/)
    await expect(line).toHaveCount(0)
    await expect(stays(page)).toHaveCount(0)
  })

/** The server of lateFill.ts: `say` has its broker report something, `reopen` starts the app again on the same profile. */
async function withLateReports(run: (t: { links: { link: string; again: string }; say: (command: string) => Promise<string>; quit: () => Promise<unknown>; reopen: (env?: Record<string, string>, auth?: 'allow' | 'wait') => Promise<void> }) => Promise<void>) {
  const child = spawn('bun', ['../server/tests/lateFill.ts'], { stdio: ['pipe', 'pipe', 'inherit'] })
  const exited = once(child, 'exit')
  try {
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
    const read = async () => JSON.parse(String((await lines.next()).value))
    const links = await read()
    const server = { pair: () => links } as any
    a = await launch({ server })
    const { home } = a
    await expectConnected(a.page)
    await run({
      links,
      say: (command) => (child.stdin.write(`${command}\n`), read()),
      quit: () => a.close({ keepHome: true, keepServer: true }),
      reopen: async (env, auth = 'allow') => {
        a = await launch({ server, home, env, auth })
        if (auth === 'allow') await expectConnected(a.page)
      }
    })
  } finally {
    child.stdin.end()
    await exited
  }
}

/** Forgotten here, so the next start pairs as a new device. */
async function forget() {
  await a.page.evaluate(() => window.tasty.forgetServer()).catch(() => {})
  await a.page.waitForLoadState('load')
  await expect(a.page.locator('.statusbar')).toContainText('NOT PAIRED')
}

/** Nothing to report, also a moment later. */
async function quiet() {
  await a.page.waitForTimeout(500)
  await expect(a.page.locator('.results-bar > *')).toHaveCount(0)
}

/** Sent, seen as sent, and done with. */
async function sendAndLeave() {
  const ticket = panel(a.page, 'ticket')
  await pickSymbol(ticket, 'MSFT')
  await ticket.locator('.price-row input').fill('1')
  await ticket.getByRole('button', { name: 'Review' }).click()
  await ticket.getByRole('button', { name: /^Send/ }).click()
  await ticket.getByRole('button', { name: 'New order' }).click()
  await expect.poll(() => outcomes('place')).toEqual(['accepted'])
}

test('the ticket names a change that was rejected and the type an order was changed to, and is green only while it works or filled', async () => {
  await withLateReports(async ({ say }) => {
    const ticket = panel(a.page, 'ticket')
    const send = async () => {
      await ticket.locator('.price-row input').fill('1')
      await ticket.getByRole('button', { name: 'Review' }).click()
      await ticket.getByRole('button', { name: /^Send/ }).click()
      await expect(ticket.locator('.ok-box')).toHaveText(/^Sent #\d+ · Live$/)
    }
    await pickSymbol(ticket, 'MSFT')
    await send()
    await say('refuse')
    await expect(ticket.locator('.ok-box')).toHaveText(/^Sent #\d+ · Live · change #\d+ Rejected$/)
    await say('retype Stop')
    await expect(ticket.locator('.ok-box')).toHaveText(/^Changed to STP 295\.00 · Live · order #\d+, was #\d+$/)
    await say('retype Market')
    await expect(ticket.locator('.ok-box')).toHaveText(/^Changed to MKT · Live · order #\d+, was #\d+, #\d+$/)
    await say('refuse gone')
    await expect(ticket.locator('.warn-box')).toHaveText(/^Changed to MKT · Cancelled · order #\d+, was #\d+, #\d+ · change #\d+ Rejected$/)
    await expect(ticket.locator('.ok-box')).toHaveCount(0)

    await ticket.getByRole('button', { name: 'New order' }).click()
    await send()
    await say('refuse gone')
    await expect(ticket.locator('.warn-box')).toHaveText(/^Sent #\d+ · Cancelled · change #\d+ Rejected$/)

    // nobody tried to change this one
    await ticket.getByRole('button', { name: 'New order' }).click()
    await send()
    await say('elsewhere')
    await expect(ticket.locator('.warn-box')).toHaveText(/^Sent #\d+ · Cancelled$/)
    await expect(ticket.locator('.ok-box')).toHaveCount(0)

    // half of it filled before its cancel
    await ticket.getByRole('button', { name: 'New order' }).click()
    await ticket.locator('label', { hasText: 'Quantity' }).locator('input').fill('10')
    await send()
    await a.page.evaluate(async (orderId) => window.tasty.cancelOrders((await window.tasty.planCancels([{ accountNumber: '5WT00001', orderId }])).id), await listed(a.page, 'Limit'))
    await expect(ticket.locator('.warn-box')).toHaveText(/^Sent #\d+ · Cancelled, 5 of 10 filled$/)
    await expect(ticket.locator('.ok-box')).toHaveCount(0)

    // a second change gets no answer, and then the order itself is cancelled
    await ticket.getByRole('button', { name: 'New order' }).click()
    await send()
    await say('refuse')
    await expect(ticket.locator('.ok-box')).toHaveText(/^Sent #\d+ · Live · change #\d+ Rejected$/)
    await say('lose replace')
    await a.page.evaluate(async (orderId) => {
      const t = (window as any).tasty
      const i = await t.preview({ accountNumber: '5WT00001', operation: 'replace', orderId, clientRequestId: crypto.randomUUID(), changes: { orderType: 'Limit', timeInForce: 'Day', price: 1.5, priceEffect: 'Debit' } })
      await t.submitIntent({ intentId: i.id, accountNumber: i.accountNumber }).catch(() => {})
    }, await listed(a.page, 'Limit'))
    const waits = /^Change sent, result not known yet · order #\d+ · change #\d+ Rejected$/
    await expect(ticket.locator('.warn-box')).toHaveText(waits)
    await expect(ticket.locator('.ok-box')).toHaveCount(0)
    await say('elsewhere')
    await expect.poll(() => a.page.evaluate(async () => (await window.tasty.accountSnapshot()).orders.some((o) => o.status === 'Live'))).toBe(false)
    await expect(ticket.locator('.warn-box')).toHaveText(waits)
    await expect(ticket.locator('.ok-box')).toHaveCount(0)
  })
})

for (const [when, operation] of [
  ['while the app is closed', 'place'],
  ['after the app was opened again', 'place'],
  ['while the app is closed', 'replace'],
  ['after pairing again', 'place']
] as const)
  test(`a ${operation === 'place' ? 'sent order' : 'change'} rejected ${when} says so until dismissed`, async () => {
    await withLateReports(async ({ links, say, quit, reopen }) => {
      await sendAndLeave()
      if (operation === 'replace') {
        await reviewChange(await workingOrders(a.page), '1.75')
        await a.page.getByRole('button', { name: 'Send change' }).click()
        await expect.poll(() => outcomes('replace')).toEqual(['accepted'])
      }
      if (when === 'after pairing again') await forget()
      await quit()
      if (when === 'while the app is closed') expect(await say('reject')).toBe('Rejected')
      await reopen(when === 'after pairing again' ? { TASTY_DESK_PAIR: links.again } : undefined)
      if (when !== 'while the app is closed') {
        await expect.poll(() => outcomes(operation)).toEqual(['accepted'])
        await quiet()
        expect(await say('reject')).toBe('Rejected')
      }
      const said = new RegExp(`${ACCOUNT}.*MSFT.*${operation === 'place' ? '' : '1\\.75.*'}Rejected: Exchange closed`)
      await expect(stays(a.page)).toHaveCount(1)
      await expect(stays(a.page)).toContainText(said)
      // not seen yet: said again
      await quit()
      await reopen()
      await expect(stays(a.page)).toHaveCount(1)
      await expect(stays(a.page)).toContainText(said)
      await stays(a.page).getByRole('button', { name: 'Dismiss' }).click()
      await expect(stays(a.page)).toHaveCount(0)
      await quit()
      await reopen()
      await expect.poll(() => outcomes(operation)).toEqual(['rejected'])
      await quiet()
    })
  })

test('an unknown order that was dismissed and then rejected says so, also after a restart', async () => {
  await withLateReports(async ({ say, quit, reopen }) => {
    await say('lose')
    await a.page.evaluate(async (order) => {
      const t = (window as any).tasty
      const i = await t.preview({ accountNumber: '5WT00001', clientRequestId: crypto.randomUUID(), order })
      await t.submitIntent({ intentId: i.id, accountNumber: i.accountNumber }).catch(() => {})
    }, buy({ symbol: 'MSFT' }))
    await expect(stays(a.page)).toContainText('Outcome unknown')
    await stays(a.page).getByRole('button', { name: 'Dismiss' }).click()
    await a.page.getByRole('button', { name: 'I checked, dismiss' }).click()
    await expect(stays(a.page)).toHaveCount(0)
    await say('arrive')
    expect(await say('reject')).toBe('Rejected')
    const said = /MSFT.*Rejected: Exchange closed/
    await expect(stays(a.page)).toContainText(said)
    await quit()
    await reopen()
    await expect.poll(() => outcomes('place')).toEqual(['rejected'])
    await a.page.waitForTimeout(500)
    await expect(stays(a.page)).toContainText(said)
    await stays(a.page).getByRole('button', { name: 'Dismiss' }).click()
    await expect(stays(a.page)).toHaveCount(0)
    await quit()
    await reopen()
    await expect.poll(() => outcomes('place')).toEqual(['rejected'])
    await quiet()
  })
})

test('an order that filled while the app is closed says nothing, nor does one that still works', async () => {
  await withLateReports(async ({ say, quit, reopen }) => {
    const { home } = a
    const sent = (): { operation: string }[] => JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).sent ?? []
    await sendAndLeave()
    await quit()
    await reopen()
    await expect.poll(() => outcomes('place')).toEqual(['accepted'])
    await quiet()
    await quit()
    expect(await say('fill')).toBe('Filled')
    await reopen()
    await expect.poll(() => a.page.evaluate(async () => (await window.tasty.intents())[0]?.broker?.status)).toBe('Filled')
    await quiet()
    // nothing is left to follow
    await quit()
    expect(sent()).toEqual([])
    // nor of one that is cancelled
    await reopen()
    const id = await place(buy())
    await expect.poll(() => sent().length).toBe(1)
    await a.page.evaluate(async (t) => (window as any).tasty.cancelOrders((await (window as any).tasty.planCancels([t])).id), { accountNumber: ACCOUNT, orderId: id })
    await expect.poll(() => sent().map((x) => x.operation)).toEqual(['cancel'])
  })
})

for (const again of [false, true])
  test(`a dismissed fill shows again only when more filled, after ${again ? 'pairing again' : 'a restart'}`, async () => {
    await withLateReports(async ({ links, say, quit, reopen }) => {
      const id = await place(buy({ quantity: 10 }))
      const orders = await workingOrders(a.page)
      await orders.getByRole('button', { name: 'Cancel', exact: true }).click()
      await a.page.getByRole('button', { name: 'Cancel order', exact: true }).click()
      const dismiss = async (filled: number) => {
        await expect(stays(a.page)).toContainText(new RegExp(`${ACCOUNT}.*#${id}.*filled ${filled} of 10`))
        await stays(a.page).getByRole('button', { name: 'Dismiss' }).click()
        await expect(stays(a.page)).toHaveCount(0)
      }
      const filled = () => a.page.evaluate(async () => (await window.tasty.intents()).find((i) => i.operation === 'cancel')?.broker?.orders?.[0]?.filledQuantity)
      await dismiss(5)
      if (again) await forget()
      await quit()
      await reopen(again ? { TASTY_DESK_PAIR: links.again } : undefined)
      await expect.poll(filled).toBe(5)
      await a.page.waitForTimeout(500)
      await expect(stays(a.page)).toHaveCount(0)

      expect(await say('more')).toBe('4')
      await quit()
      await reopen()
      await dismiss(6)
      await quit()
      await reopen()
      await expect.poll(filled).toBe(6)
      await a.page.waitForTimeout(500)
      await expect(stays(a.page)).toHaveCount(0)
    })
  })

/** The other window of the app. */
async function secondWindow() {
  const [second] = await Promise.all([a.app.waitForEvent('window'), a.page.evaluate(() => window.tasty.newWindow())])
  await expectConnected(second)
  return second
}

/** A bracket for MSFT is sent from the ticket. */
async function sentBracket() {
  const ticket = panel(a.page, 'ticket')
  await pickSymbol(ticket, 'MSFT')
  await ticket.locator('.price-row input').fill('600')
  await ticket.getByRole('checkbox', { name: /Attach take-profit/ }).check()
  await ticket.locator('label', { hasText: 'Take profit' }).locator('input').fill('900')
  await ticket.locator('label', { hasText: 'Stop loss' }).locator('input').fill('300')
  await ticket.getByRole('button', { name: 'Review' }).click()
  await ticket.getByRole('button', { name: /^Send/ }).click()
  await expect(ticket.locator('.ok-box')).toContainText('Sent')
  return ticket
}
/** And its entry fills. */
async function filledBracket(say: (command: string) => Promise<string>) {
  const ticket = await sentBracket()
  expect(await say('fill')).toBe('Filled')
  await expect(ticket.locator('.ok-box')).toContainText('Filled')
  return ticket
}
const exitStates = () => a.page.evaluate(async () => (await window.tasty.intents()).find((i) => i.operation === 'bracket')?.broker?.orders.filter((o) => o.role === 'exit').map((o) => o.status))

for (const [name, type, reopened] of [
  ['stop loss', 'Stop', false],
  ['take profit', 'Limit', false],
  ['stop loss', 'Stop', true]
] as const)
  test(`a filled bracket whose ${name} is rejected${reopened ? ' while the app is closed' : ''} says so until dismissed`, async () => {
    await withLateReports(async ({ say, quit, reopen }) => {
      const ticket = await filledBracket(say)
      const said = new RegExp(`${ACCOUNT}.*MSFT.*No ${name} is working for bracket #\\d+ \\(MSFT, …0001\\)\\. Ended: #\\d+ Rejected: Exchange closed\\.`)
      const shows = async (page: Page) => {
        await expect(stays(page)).toHaveCount(1)
        await openResults(page)
        await expect(page.locator('.results-list .result-bad')).toContainText(said)
        await page.keyboard.press('Escape')
      }
      if (reopened) await quit()
      expect(await say(`reject ${type}`)).toBe('Rejected')
      if (!reopened) {
        // the entry keeps its own result, and the ticket shows only that one
        await shows(a.page)
        await expect(ticket.locator('.ok-box')).toContainText('Filled')
        await ticket.getByRole('button', { name: 'New order' }).click()
        await shows(a.page)
        await shows(await secondWindow())
        await quit()
      }
      await reopen()
      await shows(a.page)
      const second = await secondWindow()
      await stays(a.page).getByRole('button', { name: 'Dismiss' }).click()
      for (const page of [a.page, second]) await expect(stays(page)).toHaveCount(0)
      await quit()
      await reopen()
      await expect.poll(exitStates).toContain('Rejected')
      await quiet()
    })
  })

const lostExits = () => a.page.evaluate(async () => (await window.tasty.intents()).find((i) => i.operation === 'bracket')?.lostExits?.map((x) => x.exit).sort())
const both = ['stop loss', 'take profit']
/** and what it says became of the orders */
const saidEnded = () => a.page.evaluate(async () => (await window.tasty.intents()).find((i) => i.operation === 'bracket')?.lostExits?.[0]?.text.match(/Ended: (.*)\.$/)?.[1].replace(/#\d+ /g, ''))
/** The exits of the bracket are cancelled as a group, from `page`. */
const cancelGroup = (page: Page) =>
  page.evaluate(async () => {
    const complexOrderId = (await window.tasty.intents()).find((i) => i.operation === 'bracket')!.broker!.complexOrderId!
    await window.tasty.cancelOrders((await window.tasty.planCancels([{ accountNumber: '5WT00001', complexOrderId }])).id)
  })
/** The working order of that type in the account, once `page` lists it. */
async function listed(page: Page, type: string, price?: number) {
  const find = () => page.evaluate(async ([type, price]) => (await window.tasty.accountSnapshot()).orders.find((o) => o.orderType === type && o.status === 'Live' && (!price || o.price === price))?.id, [type, price] as const)
  await expect.poll(find).toBeTruthy()
  return (await find())!
}
/** The stop is changed to a limit of 905, from `page`. */
const toLimit = async (page = a.page) =>
  page.evaluate(async (orderId) => {
    const t = (window as any).tasty
    const i = await t.preview({ accountNumber: '5WT00001', operation: 'replace', orderId, clientRequestId: crypto.randomUUID(), changes: { orderType: 'Limit', timeInForce: 'GTC', price: 905, priceEffect: 'Credit' } })
    return (await t.submitIntent({ intentId: i.id, accountNumber: i.accountNumber })).outcome
  }, await listed(page, 'Stop'))
/** The bracket's own take profit of 900 is made a stop of 310 from this computer: its new number. */
const takeProfitToStop = async () => {
  const changed = await a.page.evaluate(async (orderId) => {
    const t = (window as any).tasty
    const i = await t.preview({ accountNumber: '5WT00001', operation: 'replace', orderId, clientRequestId: crypto.randomUUID(), changes: { orderType: 'Stop', timeInForce: 'GTC', stopTrigger: 310 } })
    return t.submitIntent({ intentId: i.id, accountNumber: i.accountNumber })
  }, await listed(a.page, 'Limit', 900))
  expect(changed.outcome).toBe('accepted')
  return changed.broker.orderId as string
}
/** The bracket's own take profit of 900 is cancelled from this computer. */
const cancelTakeProfit = async () =>
  a.page.evaluate(async (orderId) => window.tasty.cancelOrders((await window.tasty.planCancels([{ accountNumber: '5WT00001', orderId }])).id), await listed(a.page, 'Limit', 900))
const noStop = /No stop loss working · #\d+/

test('offline restart: an undismissed rejected stop is said without the server too, until dismissed', async () => {
  await withLateReports(async ({ say, quit }) => {
    await filledBracket(say)
    expect(await say('reject Stop')).toBe('Rejected')
    await expect(stays(a.page)).toContainText(noStop)
    await quit()
  })
  // its server is gone by now
  const { home, server } = a
  a = await launch({ home, server })
  await expect(stays(a.page)).toHaveCount(1)
  await expect(stays(a.page)).toContainText(noStop)
  await stays(a.page).getByRole('button', { name: 'Dismiss' }).click()
  await expect(stays(a.page)).toHaveCount(0)
  await a.close({ keepHome: true, keepServer: true })
  a = await launch({ home, server })
  await expect(a.page.locator('.statusbar')).toBeVisible()
  await a.page.waitForTimeout(500)
  await expect(stays(a.page)).toHaveCount(0)
})

test('entry changed while offline, new entry filled and exits rejected: both are said', async () => {
  await withLateReports(async ({ links, say, quit, reopen }) => {
    await sentBracket()
    const orderId = await a.page.evaluate(async () => (await window.tasty.intents()).find((i) => i.operation === 'bracket')!.broker!.orderId!)
    await quit()
    const other = await launch({ server: { pair: () => ({ link: links.again }) } as any })
    try {
      await expectConnected(other.page)
      const outcome = await other.page.evaluate(async (orderId) => {
        const i = await window.tasty.preview({ accountNumber: '5WT00001', operation: 'replace', orderId, clientRequestId: crypto.randomUUID(), changes: { orderType: 'Limit', timeInForce: 'Day', price: 550, priceEffect: 'Debit' } })
        return (await (window as any).tasty.submitIntent({ intentId: i.id, accountNumber: i.accountNumber })).outcome
      }, orderId)
      expect(outcome).toBe('accepted')
    } finally {
      await other.close({ keepServer: true })
    }
    expect(await say('fill')).toBe('Filled')
    expect(await say('reject Stop')).toBe('Rejected')
    expect(await say('reject Limit')).toBe('Rejected')
    await reopen()
    await expect.poll(lostExits).toEqual(both)
    expect(await saidEnded()).toBe('Rejected: Exchange closed, Rejected: Exchange closed')
  })
})

test('entry changed on another site while the app was closed for more than a day: the rejected stop is said', async () => {
  await withLateReports(async ({ say, quit, reopen }) => {
    await sentBracket()
    await quit()
    await say('moveEntry')
    expect(await say('fill')).toBe('Filled')
    expect(await say('reject Stop')).toBe('Rejected')
    await say('nextDay')
    await reopen()
    await expect.poll(lostExits).toEqual(['stop loss'])
    expect(await saidEnded()).toBe('Rejected: Exchange closed')
    await expect(stays(a.page)).toContainText(noStop)
    await stays(a.page).getByRole('button', { name: 'Dismiss' }).click()
    await expect(stays(a.page)).toHaveCount(0)
    await quit()
    await reopen()
    await expect.poll(exitStates).toContain('Rejected')
    await quiet()
  })
})

test('external stop cancellation followed by cancelling remaining order as a group: the stop is still said', async () => {
  await withLateReports(async ({ say }) => {
    await (await filledBracket(say)).getByRole('button', { name: 'New order' }).click()
    await say('plain')
    expect(await say('elsewhere Stop')).toBe('Cancelled')
    await expect(stays(a.page)).toContainText(noStop)
    await cancelGroup(a.page)
    await expect.poll(exitStates).toEqual(['Cancelled', 'Cancelled'])
    await expect.poll(() => outcomes('cancel')).toEqual(['accepted'])
    await a.page.waitForTimeout(500)
    expect(await lostExits()).toContain('stop loss')
  })
})

test('late fill after external bracket cancellation: the position has no exits', async () => {
  await withLateReports(async ({ say, quit, reopen }) => {
    await sentBracket()
    await say('elsewhere all')
    await expect.poll(exitStates).toEqual(['Cancelled', 'Cancelled'])
    // no position, nothing lost; also after a restart
    expect(await lostExits()).toBeUndefined()
    await quit()
    await reopen()
    await expect.poll(exitStates).toEqual(['Cancelled', 'Cancelled'])
    await quiet()
    await say('more')
    await expect.poll(lostExits).toEqual(both)
    expect(await saidEnded()).toBe('Cancelled, Cancelled')
  })
})

test('late cancel after restart: Cancelled is said', async () => {
  await withLateReports(async ({ say, quit, reopen }) => {
    const { intent } = await placeOrder(a.page, buy({ symbol: 'MSFT', price: 400 }))
    await say('plain')
    await say('lose cancel')
    await a.page.evaluate(async (orderId) => window.tasty.cancelOrders((await window.tasty.planCancels([{ accountNumber: '5WT00001', orderId }])).id), intent.broker!.orderId!)
    await expect(stays(a.page)).toContainText('Outcome unknown')
    await quit()
    await reopen()
    await expect(stays(a.page)).toContainText('Outcome unknown')
    const said = expect(doneResult(a.page)).toContainText(/MSFT.*Cancelled/)
    await say('arrive')
    await said
    await expect(a.page.locator('.results-bar > *')).toHaveCount(0)
  })
})

test('a later replacement is not a target of an earlier group cancel', async () => {
  await withLateReports(async ({ say, quit, reopen }) => {
    await (await filledBracket(say)).getByRole('button', { name: 'New order' }).click()
    await say('plain')
    await say('lose cancel')
    await cancelGroup(a.page)
    await expect(stays(a.page)).toContainText('Outcome unknown')
    await quit()
    await say('moveStop')
    expect(await say('elsewhere Stop')).toBe('Cancelled')
    expect(await say('elsewhere Limit')).toBe('Cancelled')
    await reopen()
    await expect.poll(exitStates).toEqual(['Cancelled', 'Cancelled', 'Cancelled'])
    await expect.poll(() => outcomes('cancel')).toEqual(['accepted'])
    await expect.poll(lostExits).toContain('stop loss')
    expect(await saidEnded()).toBe('Cancelled, Cancelled, Cancelled')
  })
})

test('a stop rejected after a group cancel that never arrived is said', async () => {
  await withLateReports(async ({ say, quit, reopen }) => {
    await (await filledBracket(say)).getByRole('button', { name: 'New order' }).click()
    await say('plain')
    await say('lose cancel')
    await cancelGroup(a.page)
    await expect(stays(a.page)).toContainText('Outcome unknown')
    expect(await say('reject Stop')).toBe('Rejected')
    await expect.poll(exitStates).toEqual(['Live', 'Rejected'])
    await expect.poll(lostExits).toEqual(['stop loss'])
    await quit()
    await reopen()
    await expect.poll(() => outcomes('cancel')).toEqual(['unknown'])
    await expect.poll(lostExits).toEqual(['stop loss'])
  })
})

test('a failed group cancel on another device cannot hide stop rejection', async () => {
  await withLateReports(async ({ links, say, quit, reopen }) => {
    await (await filledBracket(say)).getByRole('button', { name: 'New order' }).click()
    await say('plain')
    await quit()
    const other = await launch({ server: { pair: () => ({ link: links.again }) } as any })
    try {
      await expectConnected(other.page)
      await say('lose cancel')
      await cancelGroup(other.page)
      await expect(stays(other.page)).toContainText('Outcome unknown')
    } finally {
      await other.close({ keepServer: true })
    }
    expect(await say('reject Stop')).toBe('Rejected')
    await reopen()
    await expect.poll(exitStates).toEqual(['Live', 'Rejected'])
    await expect.poll(() => outcomes('cancel')).toEqual(['unknown'])
    await expect(stays(a.page)).toContainText(noStop)
    expect(await saidEnded()).toBe('Rejected: Exchange closed')
  })
})

test('a change from stop to limit then rejection must not mislabel order type', async () => {
  await withLateReports(async ({ say, quit, reopen }) => {
    await (await filledBracket(say)).getByRole('button', { name: 'New order' }).click()
    await say('plain')
    expect(await toLimit()).toBe('accepted')
    await quit()
    expect(await say('reject Limit')).toBe('Rejected')
    await reopen()
    // the new limit works: that is the take profit
    await expect.poll(lostExits).toEqual(['stop loss'])
    await expect.poll(saidEnded).toBe('Rejected: Exchange closed, Cancelled')
    await expect(stays(a.page)).toContainText(noStop)
  })
})

test('a stop that became a limit is not reported as a rejected stop', async () => {
  await withLateReports(async ({ say, quit, reopen }) => {
    await (await filledBracket(say)).getByRole('button', { name: 'New order' }).click()
    await say('plain')
    expect(await toLimit()).toBe('accepted')
    await cancelTakeProfit()
    await expect.poll(exitStates).toEqual(['Cancelled', 'Cancelled', 'Live'])
    await quit()
    expect(await say('reject Limit')).toBe('Rejected')
    await reopen()
    await expect.poll(exitStates).toEqual(['Cancelled', 'Cancelled', 'Rejected'])
    await expect.poll(lostExits).toEqual(both)
    expect(await saidEnded()).toBe('Cancelled, Cancelled, Rejected: Exchange closed')
  })
})

test('a stop that became a limit stays said when the take profit is cancelled, also after a restart', async () => {
  await withLateReports(async ({ say, quit, reopen }) => {
    await (await filledBracket(say)).getByRole('button', { name: 'New order' }).click()
    await say('plain')
    expect(await toLimit()).toBe('accepted')
    await expect.poll(lostExits).toEqual(['stop loss'])
    await cancelTakeProfit()
    await expect.poll(exitStates).toEqual(['Cancelled', 'Cancelled', 'Live'])
    await expect.poll(() => outcomes('cancel')).toEqual(['accepted'])
    await a.page.waitForTimeout(500)
    expect(await lostExits()).toEqual(['stop loss'])
    await expect(stays(a.page)).toContainText(noStop)
    await quit()
    await reopen()
    await expect.poll(exitStates).toEqual(['Cancelled', 'Cancelled', 'Live'])
    await a.page.waitForTimeout(500)
    expect(await lostExits()).toEqual(['stop loss'])
    await expect(stays(a.page)).toContainText(noStop)
  })
})

test('a stop changed to a limit on another device is said, though the take profit was cancelled from here', async () => {
  await withLateReports(async ({ links, say, quit, reopen }) => {
    await (await filledBracket(say)).getByRole('button', { name: 'New order' }).click()
    await say('plain')
    await cancelTakeProfit()
    await expect.poll(exitStates).toEqual(['Cancelled', 'Live'])
    await quit()
    const other = await launch({ server: { pair: () => ({ link: links.again }) } as any })
    try {
      await expectConnected(other.page)
      expect(await toLimit(other.page)).toBe('accepted')
    } finally {
      await other.close({ keepServer: true })
    }
    await reopen()
    await expect.poll(exitStates).toEqual(['Cancelled', 'Cancelled', 'Live'])
    await expect.poll(lostExits).toEqual(['stop loss'])
    await expect(stays(a.page)).toContainText(noStop)
    expect(await saidEnded()).toBe('Cancelled, Cancelled')
  })
})

test('a cancel of the first stop does not hide that a newer one was changed to a limit on another device', async () => {
  await withLateReports(async ({ links, say, quit, reopen }) => {
    await (await filledBracket(say)).getByRole('button', { name: 'New order' }).click()
    await say('plain')
    await a.page.evaluate(async (orderId) => window.tasty.cancelOrders((await window.tasty.planCancels([{ accountNumber: '5WT00001', orderId }])).id), await listed(a.page, 'Stop'))
    await expect.poll(exitStates).toEqual(['Live', 'Cancelled'])
    await expect.poll(() => outcomes('cancel')).toEqual(['accepted'])
    // the take profit becomes the new stop
    await takeProfitToStop()
    await listed(a.page, 'Stop')
    await expect.poll(lostExits).toEqual(['take profit'])
    await quit()
    const other = await launch({ server: { pair: () => ({ link: links.again }) } as any })
    try {
      await expectConnected(other.page)
      expect(await toLimit(other.page)).toBe('accepted')
    } finally {
      await other.close({ keepServer: true })
    }
    await reopen()
    await expect.poll(exitStates).toEqual(['Cancelled', 'Cancelled', 'Cancelled', 'Live'])
    await expect.poll(lostExits).toEqual(['stop loss'])
    await expect(stays(a.page)).toContainText(noStop)
  })
})

test('a cancel of the newer of two stops does not hide that the older one was changed to a limit on another device', async () => {
  await withLateReports(async ({ links, say, quit, reopen }) => {
    await (await filledBracket(say)).getByRole('button', { name: 'New order' }).click()
    await say('plain')
    // the take profit becomes a second stop
    const newer = await takeProfitToStop()
    const stops = () => a.page.evaluate(async () => (await window.tasty.accountSnapshot()).orders.filter((o) => o.orderType === 'Stop').map((o) => [o.stopTrigger, o.status]).sort())
    await expect.poll(stops).toEqual([[300, 'Live'], [310, 'Live']])
    await a.page.evaluate(async (orderId) => window.tasty.cancelOrders((await window.tasty.planCancels([{ accountNumber: '5WT00001', orderId }])).id), newer)
    await expect.poll(() => outcomes('cancel')).toEqual(['accepted'])
    await expect.poll(stops).toEqual([[300, 'Live'], [310, 'Cancelled']])
    await expect.poll(lostExits).toEqual(['take profit'])
    await quit()
    const other = await launch({ server: { pair: () => ({ link: links.again }) } as any })
    try {
      await expectConnected(other.page)
      expect(await toLimit(other.page)).toBe('accepted')
    } finally {
      await other.close({ keepServer: true })
    }
    await reopen()
    await expect.poll(exitStates).toEqual(['Cancelled', 'Cancelled', 'Cancelled', 'Live'])
    await expect.poll(lostExits).toEqual(['stop loss'])
    await expect(stays(a.page)).toContainText(noStop)
  })
})

test('a replaced stop rejected on the broker site over a day ago does not report only the old cancellation', async () => {
  await withLateReports(async ({ say, quit, reopen }) => {
    await (await filledBracket(say)).getByRole('button', { name: 'New order' }).click()
    await say('plain')
    await quit()
    await say('moveStop')
    expect(await say('reject Stop')).toBe('Rejected')
    await say('nextDay')
    await reopen()
    await expect.poll(exitStates).toEqual(['Live', 'Cancelled', 'Rejected'])
    await expect.poll(lostExits).toEqual(['stop loss'])
    expect(await saidEnded()).toBe('Cancelled, Rejected: Exchange closed')
    await expect(stays(a.page)).toContainText(noStop)
  })
})

test('a bracket whose exits were changed and cancelled from here lost none, also after a restart', async () => {
  await withLateReports(async ({ say, quit, reopen }) => {
    await (await filledBracket(say)).getByRole('button', { name: 'New order' }).click()
    await say('plain')
    // whatever is said meanwhile, for however short
    await a.page.evaluate(() => {
      const seen: string[] = ((window as any).problems = [])
      new MutationObserver(() => document.querySelectorAll('.results-bar .result-bad .verdict').forEach((x) => seen.push(x.textContent ?? ''))).observe(document.querySelector('.order-results')!, { subtree: true, childList: true, characterData: true })
    })
    const exits = () => a.page.evaluate(async () => (await window.tasty.accountSnapshot()).orders.filter((o) => ['Live', 'Contingent'].includes(o.status ?? '')).map((o) => ({ id: o.id, type: o.orderType })))
    await expect.poll(async () => (await exits()).length).toBe(2)
    const stop = (await exits()).find((o) => o.type === 'Stop')!.id
    await a.page.evaluate(async (orderId) => {
      const t = (window as any).tasty
      const i = await t.preview({ accountNumber: '5WT00001', operation: 'replace', orderId, clientRequestId: crypto.randomUUID(), changes: { orderType: 'Stop', timeInForce: 'GTC', stopTrigger: 310 } })
      await t.submitIntent({ intentId: i.id, accountNumber: i.accountNumber })
    }, stop)
    await expect.poll(async () => (await exits()).find((o) => o.type === 'Stop')?.id ?? stop).not.toBe(stop)
    const changed = (await exits()).find((o) => o.type === 'Stop')!.id
    await a.page.evaluate(async (orderId) => (window as any).tasty.cancelOrders((await (window as any).tasty.planCancels([{ accountNumber: '5WT00001', orderId }])).id), changed)
    await expect.poll(async () => (await exits()).map((o) => o.type)).toEqual(['Limit'])
    await a.page.waitForTimeout(500)
    expect(await a.page.evaluate(() => (window as any).problems)).toEqual([])
    await expect(stays(a.page)).toHaveCount(0)
    await quit()
    await reopen()
    await expect.poll(exitStates).toContain('Cancelled')
    await quiet()
    // what is left of it still counts
    expect(await say('reject Limit')).toBe('Rejected')
    await expect(stays(a.page)).toContainText(/No take profit working · #\d+/)
  })
})

/** An order from the ticket whose answer is lost. */
async function lostOrder(say: (command: string) => Promise<string>) {
  const ticket = panel(a.page, 'ticket')
  await say('lose')
  await pickSymbol(ticket, 'MSFT')
  await ticket.locator('.price-row input').fill('400')
  await ticket.getByRole('button', { name: 'Review' }).click()
  await ticket.getByRole('button', { name: /^Send/ }).click()
  await expect(ticket.locator('.outcome-unknown')).toBeVisible()
  return ticket
}

for (const [when, restart] of [
  ['long after the order was sent', false],
  ['after a restart', true]
] as const)
  test(`an unknown order accepted ${when} is shown as sent for a few seconds, in every window`, async () => {
    await withLateReports(async ({ say, quit, reopen }) => {
      await pickSymbol(await lostOrder(say), 'AMD')
      await expect(stays(a.page)).toContainText('Outcome unknown')
      if (restart) {
        await quit()
        await reopen()
      } else await a.page.waitForTimeout(5000)
      const second = await secondWindow()
      for (const page of [a.page, second]) await expect(stays(page)).toContainText('Outcome unknown')
      const shown = [a.page, second].map((page) => expect(doneResult(page)).toContainText(/MSFT.*Sent #\d+/))
      await say('arrive')
      await Promise.all(shown)
      // asked again, it is no news
      await a.page.evaluate(async () => {
        const t = (window as any).tasty
        await t.recheckIntent((await t.intents()).find((i: { operation: string }) => i.operation === 'place').id)
      })
      for (const page of [a.page, second]) await expect(page.locator('.results-bar > *')).toHaveCount(0)
      expect(await outcomes('place')).toEqual(['accepted'])
    })
  })

/** Lock after dispatch, before the real answer, without changing either. */
async function lockAfterSend() {
  await hooks((t) => {
    const c = t.client!()
    const submit = c.submitIntent.bind(c)
    c.submitIntent = (...args: unknown[]) => {
      const answer = submit(...args)
      // The cancels in a batch go out together, in this same turn.
      queueMicrotask(() => t.lockNow())
      return answer
    }
  })
}

async function sendBehindLock() {
  const ticket = panel(a.page, 'ticket')
  await pickSymbol(ticket, 'MSFT')
  await ticket.locator('.price-row input').fill('400')
  await ticket.getByRole('button', { name: 'Review' }).click()
  await lockAfterSend()
  await ticket.getByRole('button', { name: /^Send/ }).click()
  await expect(a.page.locator('.lock-screen')).toBeVisible()
  await expect.poll(() => outcomes('place')).toEqual(['accepted'])
  await expect(ticket.locator('.ok-box')).toContainText('Sent #1000000')
  return ticket
}

test('quit before unlocking after a successful send', async () => {
  await withLateReports(async ({ quit, reopen }) => {
    await sendBehindLock()
    await quit()
    await reopen()
    await expect.poll(() => outcomes('place')).toEqual(['accepted'])
    await expect(doneResult(a.page)).toContainText(/MSFT.*Sent #1000000/, { timeout: 2000 })
    await a.page.screenshot({ path: test.info().outputPath('sent-after-restart.png') })
    await expect((await workingOrders(a.page)).locator('tbody')).toContainText('400.00 db')
    await quit()
    await reopen()
    await expect.poll(() => outcomes('place')).toEqual(['accepted'])
    await quiet()
  })
})

test('a success behind the lock can still be read when the server is offline at restart', async () => {
  await withLateReports(async ({ quit }) => {
    await sendBehindLock()
    await quit()
  })
  a = await launch({ home: a.home, server: a.server })
  await expect(doneResult(a.page)).toContainText(/MSFT.*Sent #1000000/, { timeout: 3000 })
})

test('two cancels behind one lock survive two quits before unlocking, without the already seen sends', async () => {
  await withLateReports(async ({ say, quit, reopen }) => {
    await say('plain')
    const ids = [await place(buy()), await place(buy({ symbol: 'MSFT' }))]
    await openResults(a.page)
    await expect(doneResult(a.page)).toHaveCount(2)
    await lockAfterSend()
    await a.page.evaluate(async (orderIds) => {
      const plan = await window.tasty.planCancels(orderIds.map((orderId) => ({ accountNumber: '5WT00001', orderId })))
      await window.tasty.cancelOrders(plan.id)
    }, ids)
    await expect(a.page.locator('.lock-screen')).toBeVisible()
    await expect.poll(() => outcomes('cancel')).toEqual(['accepted', 'accepted'])
    await quit()
    await reopen(undefined, 'wait')
    await prompted()
    await expect.poll(() => outcomes('cancel')).toEqual(['accepted', 'accepted'])
    await a.page.waitForTimeout(4500) // Both original timers would have expired.
    await expect(a.page.locator('.lock-screen')).toBeVisible()
    await quit()
    await reopen()
    await openResults(a.page)
    await expect(doneResult(a.page)).toHaveCount(2)
    for (const id of ids) await expect(doneResult(a.page).filter({ hasText: `#${id}` })).toContainText('Cancelled')
  })
})

test('51 confirmed cancels through lock and restart', async () => {
  const server = await simServer()
  a = await launch({ server })
  const { home } = a
  await expectConnected(a.page)
  // Two devices keep each below the simulator's per-device order limit.
  const ids: string[] = []
  for (const count of [26, 25]) {
    const phone = await pairPhone(server, 'read,preview,trade,modify')
    try {
      for (let n = 0; n < count; n++) {
        const i = await phone.preview({ accountNumber: ACCOUNT, order: buy() as any, clientRequestId: crypto.randomUUID() })
        const sent = await phone.submitIntent({ intentId: i.id, accountNumber: ACCOUNT })
        expect(sent.outcome, sent.error).toBe('accepted')
        ids.push(sent.broker!.orderId!)
      }
    } finally {
      phone.close()
    }
  }
  await hooks((t) => {
    const c = t.client!()
    const submit = c.submitIntent.bind(c)
    let dispatched = 0
    c.submitIntent = (...args: unknown[]) => {
      const answer = submit(...args)
      if (++dispatched === 51) queueMicrotask(() => t.lockNow())
      return answer
    }
  })
  const orders = await workingOrders(a.page)
  await expect(orders.getByRole('button', { name: 'Working (51)' })).toBeVisible()
  await orders.getByRole('button', { name: 'Cancel all' }).click()
  await (await confirmCancel(a.page)).click()
  await expect(a.page.locator('.lock-screen')).toBeVisible()
  await expect.poll(() => a.page.evaluate(async () => (await window.tasty.init()).boot.results.filter((r) => r.unseen && r.intent?.broker?.cancelResult === 'cancelled').length)).toBe(51)
  await a.close({ keepHome: true, keepServer: true })
  a = await launch({ server, home })
  await expectConnected(a.page)
  await openResults(a.page)
  await expect(doneResult(a.page)).toHaveCount(51, { timeout: 2000 })
  const list = await a.page.locator('.results-list').innerText()
  for (const id of ids) expect(list).toContain(`#${id}`)
})

test('a change behind the lock shows its later fill when reopened', async () => {
  await withLateReports(async ({ say, quit, reopen }) => {
    await place(buy({ symbol: 'MSFT' }))
    const orders = await workingOrders(a.page)
    await reviewChange(orders, '1.75')
    await lockAfterSend()
    await orders.getByRole('button', { name: 'Send change' }).click()
    await expect(a.page.locator('.lock-screen')).toBeVisible()
    await expect.poll(() => outcomes('replace')).toEqual(['accepted'])
    await quit()
    await say('fill')
    await reopen()
    await expect(doneResult(a.page)).toContainText(/MSFT.*1\.75.*Change sent · Filled/)
  })
})

test('a rejection behind the lock replaces the unseen success and stays until dismissed', async () => {
  await withLateReports(async ({ say, quit, reopen }) => {
    await sendBehindLock()
    await say('reject')
    await expect.poll(() => outcomes('place')).toEqual(['rejected'])
    await quit()
    await reopen()
    await expect(stays(a.page)).toContainText(/MSFT.*Rejected: Exchange closed/)
    await expect(doneResult(a.page)).toHaveCount(0)
    await stays(a.page).getByRole('button', { name: 'Dismiss' }).click()
    await quiet()
  })
})

test('control for lock after send in two windows, same process and another account', async () => {
  await withLateReports(async ({ quit, reopen }) => {
    const other = await secondWindow()
    const ticket = await sendBehindLock()
    await other.keyboard.press('Space')
    await expect(a.page.locator('.lock-screen')).toHaveCount(0)
    await expect(ticket.locator('.ok-box')).toContainText('Sent #1000000')
    await expect(doneResult(other)).toContainText('Sent #1000000')
    await other.locator('.acct-select').selectOption('5WT00002')
    await expect(a.page.locator('.acct-select')).toHaveValue('5WT00002')
    await expect(ticket).not.toContainText('Sent #1000000')
    await expect(doneResult(a.page)).toContainText(ACCOUNT)
    await quit()
    await reopen()
    await quiet()
  })
})

for (const launchLocked of [false, true])
  test(`an order accepted behind the ${launchLocked ? 'launch' : 'manual'} lock gets its full time after unlock`, async () => {
    await withLateReports(async ({ say, quit, reopen }) => {
      const ticket = await lostOrder(say)
      await ticket.getByRole('button', { name: 'New order' }).click()
      await expect(stays(a.page)).toContainText('Outcome unknown')
      if (launchLocked) {
        await quit()
        await reopen(undefined, 'wait')
        await prompted()
      }
      const pages = launchLocked ? [a.page] : [a.page, await secondWindow()]
      if (!launchLocked) await hooks((t) => t.lockNow())
      for (const page of pages) await expect(page.locator('.lock-screen')).toBeVisible()
      await say('arrive')
      await expect.poll(() => outcomes('place')).toEqual(['accepted'])
      await a.page.waitForTimeout(4500)
      for (const page of pages) await expect(page.locator('.results-bar')).toBeHidden()
      await a.page.screenshot({ path: test.info().outputPath('accepted-while-locked.png') })
      if (launchLocked) await hooks((t) => t.settle!(true))
      else await a.page.getByRole('button', { name: /^Unlock with/ }).click()
      for (const page of pages) {
        await expect(page.locator('.lock-screen')).toHaveCount(0)
        await expect(doneResult(page)).toContainText(/MSFT.*Sent #\d+/, { timeout: 1000 })
      }
      await a.page.waitForTimeout(3000)
      for (const page of pages) await expect(doneResult(page)).toBeVisible()
      await a.page.screenshot({ path: test.info().outputPath('accepted-after-unlock.png') })
      // Hearing it again cannot extend that time.
      await a.page.evaluate(async () => window.tasty.recheckIntent((await window.tasty.intents())[0].id))
      for (const page of pages) await expect(doneResult(page)).toHaveCount(0, { timeout: 2500 })
    })
  })

test('locking halfway through a success gives it another four seconds, locking after it faded leaves it gone', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  await place(buy())
  await expect(doneResult(page)).toBeVisible()
  await page.waitForTimeout(2000)
  const lockAndUnlock = async () => {
    await hooks((t) => t.lockNow())
    await page.getByRole('button', { name: /^Unlock with/ }).click()
    await expect(page.locator('.lock-screen')).toHaveCount(0)
  }
  await lockAndUnlock()
  await page.waitForTimeout(3000)
  await expect(doneResult(page)).toBeVisible({ timeout: 1000 })
  await expect(doneResult(page)).toHaveCount(0, { timeout: 2500 })
  await lockAndUnlock()
  await quiet()
})

test('a limit order whose report lacks the price is no market order', async () => {
  await withLateReports(async ({ say }) => {
    await place(buy({ symbol: 'MSFT', price: 400 }))
    const row = (await workingOrders(a.page)).locator('tbody tr', { hasText: 'MSFT' })
    await expect(row).toContainText('400.00 db')
    await say('short')
    await expect(row).toContainText('limit unknown')
    await expect(row).not.toContainText('MKT')
    await expect(row.getByRole('button', { name: 'Cancel', exact: true })).toHaveAttribute('title', /MSFT, limit unknown$/)
  })
})

test('a part of a fractional order never reads as all of it', async () => {
  await withLateReports(async () => {
    await place(buy({ price: 300, quantity: 1.0000004 }))
    const orders = await workingOrders(a.page)
    await orders.getByRole('button', { name: 'Cancel', exact: true }).click()
    await a.page.getByRole('button', { name: 'Cancel order', exact: true }).click()
    await expect(stays(a.page)).toContainText('filled 1 of 1.0000004')
    await orders.getByRole('button', { name: 'All', exact: true }).click()
    await expect(orders.locator('tbody')).toContainText('Cancelled, 1 of 1.0000004 filled')
  })
})

test('a lock ends a quick send that is still being reviewed: only a press after the unlock sends', async () => {
  a = await launch()
  const { page } = a
  const ticket = panel(page, 'ticket')
  await expectConnected(page)
  await page.evaluate(async () => {
    await window.tasty.updateLock({ orderAuth: 'unlock' })
    await window.tasty.updateSettings({ confirmOrders: false })
  })
  await pickSymbol(ticket, 'MSFT')
  await ticket.locator('.price-row input').fill('400')
  // the review is answered only when the test says so
  await hooks((t) => {
    const c = t.client!()
    const call = c.call.bind(c)
    c.call = async (method: string, ...args: unknown[]) => {
      const answer = await call(method, ...args)
      if (method === 'orders.preview') await new Promise<void>((r) => (t.release = r))
      return answer
    }
  })
  const send = ticket.getByRole('button', { name: /^Send/ })
  await send.click()
  await expect.poll(() => hooks((t) => !!t.release)).toBe(true)
  await page.getByRole('button', { name: 'Lock Tasty Desk' }).click()
  await expect(page.locator('.lock-screen')).toBeVisible()
  await page.getByRole('button', { name: /^Unlock with/ }).click()
  await expect(page.locator('.lock-screen')).toHaveCount(0)
  const asked = await hooks((t) => t.prompts.length)
  await hooks((t) => {
    t.release!()
    t.release = undefined
  })
  await expect(ticket).toContainText('was locked')
  expect(await outcomes('place')).toEqual(['reviewed'])
  expect(await hooks((t) => t.prompts.length)).toBe(asked)
})
