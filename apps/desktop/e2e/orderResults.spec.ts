import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { expect, test, type Page } from '@playwright/test'
import { startSimServer, type SimServer } from '../scripts/sim-server.mjs'
import { doneResult, expectConnected, launch, openResults, pairPhone, panel, pickSymbol, placeOrder, results, showTab, type Launched, type TestHooks } from './app'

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
  expect((await all()).filter((o) => ['Live', 'Received', 'Contingent'].includes(o.status))).toHaveLength(3)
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
async function withLateReports(run: (t: { links: { link: string; again: string }; say: (command: string) => Promise<string>; quit: () => Promise<unknown>; reopen: (env?: Record<string, string>) => Promise<void> }) => Promise<void>) {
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
      reopen: async (env) => {
        a = await launch({ server, home, env })
        await expectConnected(a.page)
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
