import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, type Locator, type Page } from '@playwright/test'
import { confirmCancel, expectConnected, launch, pairPhone, panel, phoneCancels, pickSymbol, placeOrder, showTab, tryPlaceOrder, type LaunchOptions, type Launched } from './app'
import { startSimServer } from '../scripts/sim-server.mjs'

// A button that sends takes its terms when it is pressed. If they are others at
// the release, nothing goes out and it asks for a new press. Here a phone on the
// same server changes them in between. And: what stands beside a button is one
// exact contract, within reach, with values that can be sent, and says truly
// whether it went out.

let a: Launched
test.afterEach(async () => {
  await a?.close()
  delete process.env.TDSRV_SIM_FAULTS
  delete process.env.TDSRV_SIM_RECONCILE
})

const ACCT = '5WT00001'
const order = (symbol: string, o: Record<string, unknown> = {}) => ({ orderType: 'Limit', timeInForce: 'Day', price: 1, priceEffect: 'Debit', legs: [{ instrumentType: 'Equity', symbol, quantity: 1, action: 'Buy to Open' }], ...o })

async function open({ quick = false, prompts = false, ...opts }: LaunchOptions & { quick?: boolean; prompts?: boolean } = {}): Promise<Page> {
  a = await launch(opts)
  const { page } = a
  await expectConnected(page)
  await page.evaluate(
    async ([quick, prompts]) => {
      const t = (window as any).tasty
      if (!prompts) await t.updateLock({ orderAuth: 'unlock' })
      if (quick) await t.updateSettings({ confirmOrders: false })
    },
    [quick, prompts]
  )
  // the one check of this unlock
  if (!prompts) await tryPlaceOrder(page, order('NVDA'))
  return page
}

/** Everything that went out from this server besides the first NVDA order, oldest first. */
const sent = (page: Page) =>
  page.evaluate(async () =>
    (await (window as any).tasty.intents())
      .filter((i: any) => i.dispatch !== undefined && i.dispatch !== 'refused' && !/NVDA/.test(i.summary.join()))
      .map((i: any) => `${i.operation} ${i.request?.legs?.map((l: any) => `${l.action} ${l.quantity} ${l.symbol}`).join() ?? i.targetComplexOrderId ?? i.targetOrderId}`)
      .reverse()
  )

async function phoneSends(o: Record<string, unknown>) {
  const p = await pairPhone(a.server, 'all')
  try {
    const i = await p.preview({ accountNumber: ACCT, order: o as any, clientRequestId: crypto.randomUUID() })
    expect((await p.submitIntent({ accountNumber: ACCT, intentId: i.id })).outcome).toBe('accepted')
  } finally {
    p.close()
  }
}
const phoneSellsAapl = (quantity: number) => phoneSends({ orderType: 'Market', timeInForce: 'Day', legs: [{ instrumentType: 'Equity', symbol: 'AAPL', quantity, action: 'Sell to Close' }] })

/** The mouse goes down on the button and up again where it went down, with `change` in between. */
async function pressed(page: Page, button: Locator, change: () => Promise<unknown>) {
  await button.scrollIntoViewIfNeeded()
  const b = (await button.boundingBox())!
  await page.mouse.move(b.x + b.width / 2, b.y + Math.min(12, b.height / 2))
  await page.mouse.down()
  await change()
  await page.mouse.up()
}

async function asksAgain(page: Page, before: string[]) {
  await expect(page.locator('.press-again')).toHaveText('It changed while you pressed. Nothing was sent. Check it and press again.')
  await page.waitForTimeout(400)
  expect(await sent(page)).toEqual(before)
}

async function sellAapl(page: Page) {
  const ticket = panel(page, 'ticket')
  await pickSymbol(ticket, 'AAPL')
  await ticket.locator('.legs').waitFor()
  await ticket.locator('.side-toggle .sell').click()
  await ticket.locator('.price-row input').fill('1')
  const send = ticket.getByRole('button', { name: /^Send/ })
  await expect(send).toContainText('SELL TO CLOSE 1 AAPL')
  return { ticket, send, opening: () => expect(send).toContainText('SELL 1 AAPL') }
}

test('quick send: a press on Sell to Close never opens a short, by mouse or Space; a new press sends what it says', async () => {
  const page = await open({ quick: true })
  const { ticket, send, opening } = await sellAapl(page)
  await pressed(page, send, async () => {
    await phoneSellsAapl(100)
    await opening()
  })
  const before = ['place Sell to Close 100 AAPL']
  await asksAgain(page, before)
  await page.screenshot({ path: test.info().outputPath('press-again.png') })
  await ticket.getByRole('textbox', { name: 'Quantity' }).fill('2')
  await expect(page.locator('.press-again')).toHaveCount(1)
  // Space presses on the way down and clicks on the way up
  await send.focus()
  await page.keyboard.down('Space')
  await expect(page.locator('.press-again')).toHaveCount(0)
  await phoneSends(order('AAPL', { legs: [{ instrumentType: 'Equity', symbol: 'AAPL', quantity: 5, action: 'Buy to Open' }], orderType: 'Market', price: undefined, priceEffect: undefined }))
  await expect(send).toContainText('SELL TO CLOSE 2 AAPL')
  await page.keyboard.up('Space')
  before.push('place Buy to Open 5 AAPL')
  await asksAgain(page, before)
  await send.click()
  await expect(ticket.locator('.ok-box')).toBeVisible()
  expect(await sent(page)).toEqual([...before, 'place Sell to Close 2 AAPL'])
})

test('quick send: Space held still, Enter and a click without a pointer (VoiceOver) send what the button says', async () => {
  const page = await open({ quick: true })
  const { ticket, send } = await sellAapl(page)
  const out: string[] = []
  let left = 100
  for (const [n, go] of [
    [2, () => send.press('Space', { delay: 60 })],
    [3, () => send.press('Enter')],
    [4, () => send.evaluate((b: HTMLButtonElement) => b.click())]
  ] as const) {
    await ticket.getByRole('textbox', { name: 'Quantity' }).fill(String(n))
    await expect(send).toContainText(`SELL TO CLOSE ${n} AAPL`)
    await go()
    await expect(ticket.locator('.ok-box')).toBeVisible()
    out.push(`place Sell to Close ${n} AAPL`)
    expect(await sent(page)).toEqual(out)
    // the next one is for the position this one leaves: a fill between its review and its send refuses it
    left -= n
    await expect.poll(() => page.evaluate(async () => (await (window as any).tasty.accountSnapshot()).positions.find((p: any) => p.symbol === 'AAPL').quantity)).toBe(left)
  }
})

test('quick send: an automatic price that moves during the press is not sent', async () => {
  const page = await open({ quick: true })
  const ticket = panel(page, 'ticket')
  await pickSymbol(ticket, 'MSFT')
  const send = ticket.getByRole('button', { name: /^Send/ })
  await expect(send).toContainText(/BUY 1 MSFT · LMT \d/)
  await expect(send).toBeEnabled()
  await pressed(page, send, async () => {
    const was = await send.textContent()
    await expect(send).not.toHaveText(was!, { timeout: 20_000 })
  })
  await asksAgain(page, [])
})

test('when what they stood for changed during the press, Cancel all and Cancel bracket list it as it is now, and Close asks again', async () => {
  const page = await open()
  const entry = order('MSFT')
  await page.evaluate(async (entry) => {
    const t = (window as any).tasty
    const i = await t.preview({ accountNumber: '5WT00001', operation: 'bracket', bracket: { entry, takeProfit: 2, stopLoss: 0.5, exitTif: 'GTC' }, clientRequestId: crypto.randomUUID() })
    await t.submitIntent({ intentId: i.id, accountNumber: i.accountNumber })
  }, entry)
  await showTab(page, 'Orders')
  const orders = panel(page, 'orders')
  const rows = orders.locator('tbody tr')
  await expect(rows.filter({ hasText: 'MSFT' })).toHaveCount(3)
  const dialog = page.getByRole('alertdialog')
  const count = await rows.count()
  await pressed(page, orders.getByRole('button', { name: 'Cancel all' }), async () => {
    await phoneSends(order('AMD'))
    await expect(rows).toHaveCount(count + 1)
  })
  const before = await sent(page)
  await expect(dialog.locator('.cancel-list')).toContainText('1 AMD')
  await dialog.getByRole('button', { name: 'Keep' }).click()
  await expect(dialog).toHaveCount(0)
  // the phone ends the exit below the one whose button is pressed, so the button stays where it is
  const row = rows.filter({ hasText: 'MSFT' }).first()
  const other = (await row.textContent())!.includes('Stop') ? 'Limit' : 'Stop'
  const exit = await page.evaluate(async (type) => (await (window as any).tasty.accountSnapshot()).orders.find((o: any) => o.legs[0].symbol === 'MSFT' && o.legs[0].action === 'Sell to Close' && o.orderType === type), other)
  await pressed(page, row.getByRole('button', { name: 'Cancel bracket' }), async () => {
    const p = await pairPhone(a.server, 'all')
    await phoneCancels(p, exit.id)
    p.close()
    await expect(rows.filter({ hasText: 'MSFT' }).and(orders.locator('tr:not(.dim)'))).toHaveCount(2)
  })
  await expect(dialog.locator('.cancel-list')).toContainText('1 MSFT')
  await expect(dialog.locator('.cancel-list')).not.toContainText(`#${exit.id}`)
  await dialog.getByRole('button', { name: 'Keep' }).click()
  // the phone's cancel, and nothing from here
  expect(await sent(page)).toEqual([...before, `cancel ${exit.id}`])

  await showTab(page, 'Positions')
  const aapl = panel(page, 'positions').locator('tbody tr', { hasText: /^AAPL/ }).first()
  await pressed(page, aapl.getByRole('button', { name: 'Close' }), async () => {
    await phoneSellsAapl(40)
    await expect(aapl).toContainText('60')
  })
  await expect(page.locator('.press-again')).toBeVisible()
  await expect(panel(page, 'ticket')).not.toContainText('SELL TO CLOSE')
  await aapl.getByRole('button', { name: 'Close' }).click()
  await expect(panel(page, 'ticket')).toContainText('SELL TO CLOSE 60 AAPL')
})

test('a list of cancels whose bracket changed is not sent: the dialog shows it as it is now, and asks again', async () => {
  const page = await open()
  const [entry, complex, stop] = await page.evaluate(async (entry) => {
    const t = (window as any).tasty
    const i = await t.preview({ accountNumber: '5WT00001', operation: 'bracket', bracket: { entry, takeProfit: 2, stopLoss: 0.5, exitTif: 'GTC' }, clientRequestId: crypto.randomUUID() })
    await t.submitIntent({ intentId: i.id, accountNumber: i.accountNumber })
    for (;;) {
      const mine = (await t.accountSnapshot()).orders.filter((o: any) => o.legs[0].symbol === 'MSFT')
      if (mine.length === 3) return [mine.find((o: any) => /Buy/.test(o.legs[0].action)).id, mine[0].complexOrderId, mine.find((o: any) => o.orderType === 'Stop').id]
      await new Promise((r) => setTimeout(r, 50))
    }
  }, order('MSFT'))
  await showTab(page, 'Orders')
  const orders = panel(page, 'orders')
  await orders.getByRole('button', { name: 'Cancel bracket' }).first().click()
  const dialog = page.getByRole('alertdialog')
  await expect(dialog.locator('.cancel-list')).toContainText(`#${stop}`)
  const p = await pairPhone(a.server, 'all')
  await phoneCancels(p, stop)
  p.close()
  await expect(orders.locator('tbody tr:not(.dim)', { hasText: 'MSFT' })).toHaveCount(2)
  const before = await sent(page)
  await dialog.getByRole('button', { name: 'Cancel orders' }).click()
  await expect(dialog.locator('.error-box')).toContainText('Changed since the review')
  await expect(dialog.locator('.error-box')).toContainText('Nothing was sent')
  await expect(dialog.locator('.cancel-list')).not.toContainText(`#${stop}`)
  await expect(dialog.locator('.cancel-list')).toContainText(`#${entry}`)
  expect(await sent(page)).toEqual(before)
  await dialog.getByRole('button', { name: 'Cancel orders' }).click()
  await expect(dialog).toHaveCount(0)
  await expect.poll(() => sent(page)).toEqual([...before, `cancel ${complex}`])
})

test('main sends an order, a change or a cancel only if it reads what the button said', async () => {
  const page = await open()
  const { intent } = await placeOrder(page, order('MSFT'))
  const before = await sent(page)
  const answers = await page.evaluate(
    async ([order, id]) => {
      const t = (window as any).tasty
      const accountNumber = '5WT00001'
      const no = (p: Promise<unknown>) => p.then(() => 'sent', (e: Error) => e.message)
      const place = await t.preview({ accountNumber, order, clientRequestId: crypto.randomUUID() })
      const change = await t.preview({ accountNumber, operation: 'replace', orderId: id, changes: { orderType: 'Limit', timeInForce: 'Day', price: 1.5, priceEffect: 'Debit' }, clientRequestId: crypto.randomUUID() })
      const { items } = await t.planCancels([{ accountNumber, orderId: id }])
      return [
        await no(t.submitIntent({ intentId: place.id, accountNumber }, 'SELL TO CLOSE 1 MSFT')),
        await no(t.submitIntent({ intentId: change.id, accountNumber }, 'CHANGE')),
        await no(t.submitIntent({ intentId: items[0].intent.id, accountNumber }, 'another order'))
      ]
    },
    [order('MSFT'), intent.broker.orderId] as const
  )
  for (const x of answers) expect(x).toContain('Nothing was sent')
  expect(await sent(page)).toEqual(before)
})

test('options that differ only in their year read differently wherever something can be done with them', async () => {
  const page = await open()
  const years = ['271215', '281215']
  const option = (yy: string, o = {}) => order('', { legs: [{ instrumentType: 'Equity Option', symbol: `SPY   ${yy}C00900000`, quantity: 1, action: 'Buy to Open' }], ...o })
  for (const y of years) await placeOrder(page, option(y, { price: 0.01 }))
  await showTab(page, 'Orders')
  const orders = panel(page, 'orders')
  const rows = orders.locator('tbody tr', { hasText: 'SPY' })
  await expect(rows).toHaveCount(2)
  for (const y of ['27', '28']) await expect(rows.filter({ hasText: `Buy to Open 1 SPY 12/15/${y} 900C` })).toHaveCount(1)
  await orders.getByRole('button', { name: 'Cancel all' }).click()
  for (const y of ['27', '28']) await expect(page.locator('.cancel-list')).toContainText(`SPY 12/15/${y} 900C`)
  await page.getByRole('button', { name: 'Keep' }).click()
  // no position or ticket leg without its year
  await showTab(page, 'Positions')
  const cells = panel(page, 'positions').locator('tbody td.sym')
  await expect(cells.filter({ hasText: / / }).first()).toBeVisible()
  const names = await cells.allTextContents()
  const opts = names.filter((n) => / /.test(n))
  expect(opts.length).toBeGreaterThan(0)
  for (const n of opts) expect(n).toMatch(/ \d\d\/\d\d\/\d\d /)
})

for (const unknown of [1, 3])
  test(`Orders at its lowest: with ${unknown} unknown outcome${unknown > 1 ? 's' : ''}, a row with its Cancel, Recheck and Dismiss can all be reached`, async () => {
    process.env.TDSRV_SIM_FAULTS = JSON.stringify(Array.from({ length: unknown }, () => ({ on: 'submit', kind: 'fail-before' })))
    process.env.TDSRV_SIM_RECONCILE = '600000,600000'
    a = await launch()
    const { page } = a
    await expectConnected(page)
    for (let n = 0; n < unknown; n++) expect((await tryPlaceOrder(page, order('MSFT'))).outcome).toBe('unknown')
    await placeOrder(page, order('AMD'))
    await placeOrder(page, order('AAPL'))
    await showTab(page, 'Orders')
    const orders = panel(page, 'orders')
    const notices = orders.locator('.inflight-row')
    await expect(notices).toHaveCount(unknown)
    // with the keyboard in the list it keeps the room of its notices, but no more than notices may take
    await orders.locator('.orders-list').focus()
    await a.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setSize(720, 480))
    await page.waitForFunction(() => window.innerWidth === 720)
    const group = page.locator('.dv-groupview', { has: page.locator('[data-panel="orders"]') })
    const noticeGutter = () => orders.locator('.notices').evaluate((el: HTMLElement) => el.offsetWidth - el.clientWidth)
    const reachable = async (where: string) => {
      const room = await orders.evaluate((p) => {
        const row = p.querySelector('.orders tbody tr')!.getBoundingClientRect().height
        return [p.querySelector('.scroll')!.clientHeight, row, p.querySelector('.notices')!.clientHeight]
      })
      expect(room[0], `${where}: ${room}`).toBeGreaterThanOrEqual(Math.min(room[1]!, 24))
      expect(room[2], where).toBeGreaterThanOrEqual(24)
      for (const row of await orders.locator('.orders tbody tr').all()) await row.getByRole('button', { name: 'Cancel', exact: true }).click({ trial: true, timeout: 3000 })
      for (const n of await notices.all()) for (const name of ['Recheck', 'Dismiss']) await n.getByRole('button', { name }).click({ trial: true, timeout: 3000 })
      await notices.first().evaluate((n) => n.closest('.notices')!.scrollTo(0, 0))
      await orders.locator('.scroll').evaluate((s) => s.scrollTo(0, 0))
      await page.screenshot({ path: test.info().outputPath(`${where}.png`) })
      // both buttons are on the one line that shows first
      for (const name of ['Recheck', 'Dismiss']) await expect(notices.first().getByRole('button', { name })).toBeInViewport({ ratio: 1 })
      // with the wheel, not only by script (one notice may show whole: a Mac's words take fewer lines)
      const n = (await orders.locator('.notices').boundingBox())!
      await page.mouse.move(n.x + 20, n.y + n.height / 2)
      await page.mouse.wheel(0, 2000)
      await expect.poll(() => orders.locator('.notices').evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThanOrEqual(1)
    }
    await reachable('720x480')
    // The scrollbar has its own track beside the notice buttons, even on a Mac.
    expect(await noticeGutter()).toBe(8)
    const g = (await group.boundingBox())!
    await page.mouse.move(g.x + g.width / 2, g.y)
    await page.mouse.down()
    await page.mouse.move(g.x + g.width / 2, g.y + 500, { steps: 6 })
    await page.mouse.up()
    await expect.poll(() => group.evaluate((el) => el.clientHeight)).toBe(120)
    await reachable('divider-stop')
    // narrower, where Dismiss goes under Recheck, a scroll bar says so and leads to it
    const drag = async (by: number) => {
      const r = (await group.boundingBox())!
      await page.mouse.move(r.x + r.width, r.y + r.height / 2)
      await page.mouse.down()
      await page.mouse.move(r.x + r.width + by, r.y + r.height / 2, { steps: 6 })
      await page.mouse.up()
    }
    for (const by of [-8, -10, -500]) {
      await drag(by)
      const seen = await orders.locator('.notices').evaluate((n) => {
        n.scrollTo(0, 0)
        const b = [...n.querySelectorAll('button')].find((b) => b.textContent === 'Dismiss')!.getBoundingClientRect()
        const box = n.getBoundingClientRect()
        return { whole: b.bottom <= box.top + n.clientHeight, bar: (n as HTMLElement).offsetWidth > n.clientWidth }
      })
      const width = await group.evaluate((el) => el.clientWidth)
      // (a Mac's scroll bars may lie over the panel and take no room)
      if (process.platform !== 'darwin') expect(seen.whole || seen.bar, `${width} wide: ${JSON.stringify(seen)}`).toBe(true)
      await notices.first().getByRole('button', { name: 'Dismiss' }).click({ trial: true, timeout: 3000 })
    }
    expect(await group.evaluate((el) => el.clientWidth)).toBe(160)
    expect(await noticeGutter()).toBe(0)
    await orders.locator('.notices').evaluate((n) => n.scrollTo(0, 0))
    await page.screenshot({ path: test.info().outputPath('160x120.png') })
    // and they work there
    await notices.first().getByRole('button', { name: 'Dismiss' }).click()
    await page.getByRole('button', { name: 'I checked, dismiss' }).click()
    await expect(notices).toHaveCount(unknown - 1)
  })

test('a row of Orders keeps its Cancel whole at the right edge at any width, and its quantity and price can be read', async () => {
  test.slow()
  const page = await open()
  await placeOrder(page, order('', { legs: [{ instrumentType: 'Equity Option', symbol: 'SPY   271215C00900000', quantity: 12, action: 'Buy to Open' }], price: 0.01 }))
  await page.evaluate(async (entry) => {
    const t = (window as any).tasty
    const accountNumber = '5WT00001'
    const i = await t.preview({ accountNumber, operation: 'bracket', bracket: { entry, takeProfit: 2, stopLoss: 0.5, exitTif: 'GTC' }, clientRequestId: crypto.randomUUID() })
    await t.submitIntent({ intentId: i.id, accountNumber })
  }, order('MSFT'))
  // two that differ only by their price, and a price as long as they get
  await placeOrder(page, order('AAPL', { price: 123.45 }))
  await placeOrder(page, order('AAPL', { price: 129.99 }))
  for (const stopTrigger of [12345.67, 12345.69]) await placeOrder(page, order('AAPL', { orderType: 'Stop Limit', stopTrigger, price: 12340.25 }))
  // and a quantity and a price with all their decimals
  await placeOrder(page, order('GOOGL', { legs: [{ instrumentType: 'Equity', symbol: 'GOOGL', quantity: 10.12345678, action: 'Buy to Open' }], price: 1 }))
  await placeOrder(page, order('AAPL', { price: 123.45678912 }))
  await showTab(page, 'Orders')
  const orders = panel(page, 'orders')
  await expect(orders.getByRole('button', { name: 'Cancel bracket' })).toHaveCount(3)
  const group = page.locator('.dv-groupview', { has: page.locator('[data-panel="orders"]') })
  const win = await a.app.browserWindow(page)
  for (const [window, height] of [[1500, 920], [1024, 677], [720, 480]] as const) {
    await win.evaluate((w, s) => w.setSize(s[0]!, s[1]!), [window, height])
    await page.waitForFunction((w) => innerWidth === w, window)
    // the dock lays out its panels in the frame after the one that sees the new size
    await page.evaluate(async () => {
      for (let i = 0; i < 3; i++) await new Promise((r) => requestAnimationFrame(r))
    })
    for (const width of window === 1500 ? [640, 600, 560, 520, 500, 460, 442, 441] : window === 1024 ? [438, 340, 303, 262, 240, 207, 160] : [200, 160]) {
      // by the divider at its left
      const g = (await group.boundingBox())!
      await page.mouse.move(g.x, g.y + g.height / 2)
      await page.mouse.down()
      await page.mouse.move(g.x + g.width - width, g.y + g.height / 2, { steps: 5 })
      await page.mouse.up()
      await expect.poll(() => group.evaluate((el, w) => Math.abs(el.clientWidth - w) <= 1, width), { message: `${width} wide` }).toBe(true)
      const wrong = await orders.locator('.scroll').evaluate((box) => {
        const out: string[] = []
        const b = box.getBoundingClientRect()
        const right = b.left + box.clientWidth
        for (const row of box.querySelectorAll('tbody tr')) {
          const name = row.querySelector('.sym')!.textContent
          box.scrollLeft = 0
          row.scrollIntoView({ block: 'end' })
          const buttons = [...row.querySelectorAll('.actions button')]
          for (const el of buttons) {
            // each corner and the middle of the button is the button's own
            el.scrollIntoView({ block: 'end', inline: 'nearest' })
            if (box.scrollLeft) out.push(`${name}: scrolled sideways for ${el.textContent}`)
            box.scrollLeft = 0
            const r = el.getBoundingClientRect()
            if (r.right > right || r.left < b.left) out.push(`${name}: ${el.textContent} ends ${r.right - right} past the edge`)
            for (const [x, y] of [[r.left + 3, r.top + 3], [r.right - 3, r.top + 3], [r.left + 3, r.bottom - 3], [r.right - 3, r.bottom - 3], [(r.left + r.right) / 2, (r.top + r.bottom) / 2]])
              if (!el.contains(document.elementFromPoint(x!, y!))) out.push(`${name}: ${el.textContent} is covered`)
            if (r.width < 40 || r.height < 16) out.push(`${name}: ${el.textContent} is ${r.width}x${r.height}`)
          }
          // the whole name and price show beside them, without a scroll: two orders can differ by a price's last digit
          for (const cell of [row.children[1]!, row.children[3]!]) {
            cell.scrollIntoView({ block: 'end', inline: 'nearest' })
            box.scrollLeft = 0
            const words = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT)
            let shown = ''
            while (words.nextNode()) {
              const node = words.currentNode as Text
              for (let i = 0; i < node.length; i++) {
                const c = document.createRange()
                c.setStart(node, i)
                c.setEnd(node, i + 1)
                const r = c.getBoundingClientRect()
                if (node.data[i] === ' ' || [r.left + 1, r.right - 1].every((x) => cell.contains(document.elementFromPoint(x, (r.top + r.bottom) / 2)))) shown += node.data[i]
              }
            }
            if (!shown || shown !== cell.textContent) out.push(`${cell.textContent} shows as ${shown}`)
          }
        }
        box.scrollLeft = 0
        box.scrollTop = 0
        return out
      })
      await page.screenshot({ path: test.info().outputPath(`${window}-${width}.png`) })
      expect.soft(wrong, `window ${window}, panel ${width}`).toEqual([])
    }
  }
  // what a Cancel is for can be read on the button too
  await expect(orders.locator('tbody tr', { hasText: 'SPY' }).getByRole('button', { name: 'Cancel', exact: true })).toHaveAttribute('title', 'Cancel Buy to Open 12 SPY 12/15/27 900C, 0.01 db')
  // and it cancels from there
  await orders.locator('tbody tr', { hasText: 'SPY' }).getByRole('button', { name: 'Cancel', exact: true }).click()
  await (await confirmCancel(page)).click()
  // the pointer rests over the list, which keeps the cancelled row until it leaves
  await page.mouse.move(0, 0)
  await expect(orders.locator('tbody tr', { hasText: 'SPY' })).toHaveCount(0)
})

test('a quantity or price too small to send cannot be reviewed or sent, and the ticket says why', async () => {
  const page = await open()
  const ticket = panel(page, 'ticket')
  await pickSymbol(ticket, 'MSFT')
  const [qty, price] = [ticket.getByRole('textbox', { name: 'Quantity' }), ticket.locator('.price-row input')]
  await price.fill('1')
  const action = ticket.locator('.ticket-actions button')
  for (const quick of [false, true]) {
    await page.evaluate((q) => (window as any).tasty.updateSettings({ confirmOrders: !q }), quick)
    await expect(action).toContainText(quick ? 'Send' : 'Review')
    await qty.fill('0.000000001')
    await expect(action).toBeDisabled()
    await expect(action).toContainText('Quantity for MSFT is too small: the smallest is 0.00000001')
    await qty.press('Enter')
    await qty.fill('1')
    await price.fill('0.000000001')
    await expect(action).toBeDisabled()
    await expect(action).toContainText('Limit price is too small')
    await price.press('Enter')
    await price.fill('1')
    await expect(action).toBeEnabled()
  }
  await page.waitForTimeout(300)
  await expect(ticket.locator('.review-frozen, .review')).toHaveCount(0)
  expect(await sent(page)).toEqual([])
})

test('New order says whether the order before it was sent: sent, not sent, or not known', async () => {
  // the first order of this server is lost, the second goes out
  process.env.TDSRV_SIM_FAULTS = JSON.stringify([{ on: 'submit', kind: 'fail-before' }])
  process.env.TDSRV_SIM_RECONCILE = '600000,600000'
  const page = await open({ quick: true, prompts: true })
  const ticket = panel(page, 'ticket')
  await pickSymbol(ticket, 'MSFT')
  await ticket.locator('.price-row input').fill('1')
  const send = ticket.getByRole('button', { name: /^Send/ })
  const again = ticket.getByRole('button', { name: 'New order' })
  const then = 'Start a new one (the fields stay as they are).'
  // refused by Touch ID: nothing left this Mac
  await a.app.evaluate(() => void ((globalThis as any).__tastyTest.auth = 'deny'))
  await send.click()
  await expect(ticket.locator('.review.bad')).toContainText('Touch ID')
  await expect(again).toHaveAttribute('title', `This order was not sent. ${then}`)
  await again.click()
  await a.app.evaluate(() => void ((globalThis as any).__tastyTest.auth = 'allow'))
  await send.click()
  await expect(ticket.locator('.outcome-unknown')).toBeVisible()
  await expect(again).toHaveAttribute('title', `It is not known whether this order was sent. ${then}`)
  await again.click()
  await send.click()
  await expect(ticket.locator('.ok-box')).toBeVisible()
  await expect(again).toHaveAttribute('title', `This order was sent. ${then}`)
})

test('with 300 working orders from this desktop, Review and Send, and quick send, still send', async () => {
  // Previewing and submitting 300 orders takes most of the run. Macs can take 114s overall, so allow twice that on slow runners.
  test.setTimeout(240_000)
  const server = await startSimServer()
  try {
    // only to fill the book quickly
    const file = join(server.configDir, 'config.json')
    const config = JSON.parse(readFileSync(file, 'utf8'))
    config.limits.orderActionsPerMinute = 1000
    writeFileSync(file, JSON.stringify(config))
    await server.restart()
    const page = await open({ server })
    await page.evaluate(
      async ([accountNumber, order]) => {
        const t = (window as any).tasty
        const one = async () => {
          const i = await t.preview({ accountNumber, order, clientRequestId: crypto.randomUUID() })
          const r = await t.submitIntent({ intentId: i.id, accountNumber })
          if (r.outcome !== 'accepted') throw new Error(r.error ?? r.outcome)
        }
        for (let n = 0; n < 300; n += 10) await Promise.all(Array.from({ length: 10 }, one))
      },
      [ACCT, order('NVDA', { timeInForce: 'GTC' })] as const
    )
    const working = () => page.evaluate(async () => (await (window as any).tasty.intents()).filter((i: any) => i.broker?.status === 'Live').length)
    await expect.poll(working).toBeGreaterThanOrEqual(300)
    const reviews = () => page.evaluate(async () => (await (window as any).tasty.intents()).filter((i: any) => i.outcome === 'reviewed').length)
    const ticket = panel(page, 'ticket')
    await pickSymbol(ticket, 'MSFT')
    const [qty, price] = [ticket.getByRole('textbox', { name: 'Quantity' }), ticket.locator('.price-row input')]
    const send = ticket.getByRole('button', { name: /^Send/ })
    const out: string[] = []
    const sends = async (n: number, quick: boolean, kept = 0) => {
      await qty.fill(String(n))
      await price.fill('1')
      if (!quick) {
        await ticket.getByRole('button', { name: /^Review/ }).click()
        await expect(send).toBeVisible()
        expect(await reviews()).toBe(kept)
      }
      await expect(send).toContainText(`BUY ${n} MSFT`)
      await send.click()
      await expect(ticket.locator('.ok-box')).toBeVisible()
      out.push(`place Buy to Open ${n} MSFT`)
      expect(await sent(page)).toEqual(out)
      await ticket.getByRole('button', { name: 'New order' }).click()
    }
    const quickSend = (on: boolean) => page.evaluate((on) => (window as any).tasty.updateSettings({ confirmOrders: !on }), on)
    await sends(1, false, 1)
    await quickSend(true)
    await sends(2, true)
    // This Mac's clock is an hour ahead: a review looks expired and is not kept, so main asks the server for it.
    await a.app.evaluate(() => {
      const now = Date.now
      Date.now = () => now() + 3_600_000
    })
    await sends(3, true)
    await quickSend(false)
    await sends(4, false)
  } finally {
    await a?.close()
    await server.stop()
  }
})

test('a review main cannot find is not sent, and it says so, not that it changed', async () => {
  const page = await open()
  const no = () => page.evaluate((accountNumber) => (window as any).tasty.submitIntent({ intentId: 'none', accountNumber }, 'anything').then(() => 'sent', (e: Error) => e.message), ACCT)
  expect(await no()).toContain('The server has no record of this review. Nothing was sent. Review it again.')
  await a.server.stop()
  expect(await no()).toContain('This review could not be checked with the server. Nothing was sent. Try again.')
  expect(await sent(page)).toEqual([])
})

test('after a right-click, or a press on a button that is off, the next click without a pointer (VoiceOver) counts', async () => {
  const page = await open()
  await showTab(page, 'Orders')
  const orders = panel(page, 'orders')
  const all = orders.getByRole('button', { name: 'Cancel all' })
  const dialog = page.getByRole('alertdialog')
  const ticket = panel(page, 'ticket')
  await pickSymbol(ticket, 'MSFT')
  await ticket.locator('.price-row input').fill('0.000000001')
  const off = ticket.locator('.ticket-actions button')
  await expect(off).toBeDisabled()
  for (const press of [() => orders.locator('tbody tr').first().click({ button: 'right' }), () => off.click({ force: true })]) {
    await press()
    await page.waitForTimeout(50)
    await all.evaluate((b: HTMLButtonElement) => b.click())
    await expect(dialog).toBeVisible({ timeout: 3000 })
    await page.getByRole('button', { name: 'Keep' }).click()
    await expect(dialog).toHaveCount(0)
  }
})
