import { expect, test, type Locator, type Page } from '@playwright/test'
import { clickOption, expectConnected, launch, panel, pickSymbol, placeOrder, showTab, type Launched } from './app'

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
  // not one that ended and only stays until the pointer leaves the list
  const row = (n: number) => orders.locator('tbody tr:not(.dim)', { hasText: 'MSFT' }).nth(n)
  await expect(row(prices.length - 1)).toBeVisible()
  return { ids, orders, row, before: prices.map((p) => `place ${p}`) }
}

test('Orders: a price change goes out once per press, and never from Review', async () => {
  const page = await open()
  const { orders, row, before } = await ordersWith(page, [1])
  const change = orders.getByRole('button', { name: 'Send change' })
  const review = orders.locator('.price-change').getByRole('button', { name: 'Review' })
  // The review already shows the proposed price. Wait for the editable price on the working order.
  const price = row(0).getByTitle('Click to change the limit price')
  const edit = async (to: string) => {
    await price.click()
    await orders.getByLabel('New limit price').fill(to)
  }
  await expect(price).toHaveText('1.00 db')
  await edit('1.5')
  await doubleClick(page, review, () => expect(change).toBeVisible())
  await onlySent(page, before)
  await doubleClick(page, change, () => expect(price).toHaveText('1.50 db'))
  await onlySent(page, [...before, 'replace 1.5'])
  await edit('1.75')
  await heldEnter(page, review, () => expect(change).toBeVisible(), change)
  await onlySent(page, [...before, 'replace 1.5'])
  await heldEnter(page, change, () => expect(price).toHaveText('1.75 db'))
  await onlySent(page, [...before, 'replace 1.5', 'replace 1.75'])
})

test('Orders: a second click landing on a cancel button behind a confirmation opens no new review', async () => {
  const page = await open()
  const { orders, row } = await ordersWith(page, [1])
  // The dialog can close while the account still shows working orders. Exercise both landing spots.
  for (const button of [orders.getByRole('button', { name: 'Cancel all' }), row(0).getByRole('button', { name: 'Cancel', exact: true })]) {
    await button.dispatchEvent('click', { detail: 2 })
    await expect(page.getByRole('alertdialog')).toHaveCount(0)
  }
})

for (const press of ['double click', 'held Enter'] as const)
  test(`Orders: a ${press} on Cancel, Cancel all or its confirmation cancels only what was pressed`, async () => {
    const page = await open()
    const { orders, row, ids, before } = await ordersWith(page, [1, 3, 4])
    const twice = press === 'double click' ? doubleClick : heldEnter
    const cancel = (n: number) => row(n).getByRole('button', { name: 'Cancel', exact: true })
    const rows = orders.locator('tbody tr:not(.dim)', { hasText: 'MSFT' })
    const dialog = page.getByRole('alertdialog')
    const single = dialog.getByRole('button', { name: 'Cancel order', exact: true })
    await twice(page, cancel(0), () => expect(single).toBeEnabled(), single)
    await onlySent(page, before)
    await expect(dialog).toHaveCount(1)
    // the next order moves up under the pointer (and takes the focus here)
    await twice(page, single, () => expect(rows).toHaveCount(2), cancel(0))
    const one = [...before, `cancel #${ids[2]}`]
    await onlySent(page, one)
    await expect(dialog).toHaveCount(0)
    // the second click may have opened the "Add panel" menu that was behind the dialog
    const menu = page.locator('.dv-actions', { has: page.locator('.add-menu') })
    if (await menu.count()) await menu.getByRole('button', { name: 'Add panel' }).click()
    const confirm = dialog.getByRole('button', { name: 'Cancel orders' })
    const all = orders.getByRole('button', { name: 'Cancel all' })
    await twice(page, all, () => expect(confirm).toBeEnabled(), confirm)
    await onlySent(page, one)
    await expect(dialog).toHaveCount(1)
    await twice(page, confirm, () => expect(dialog).toHaveCount(0), cancel(0).or(all).first())
    await expect(rows).toHaveCount(0)
    await expect(dialog).toHaveCount(0)
    expect((await sent(page)).filter((s: string) => s.startsWith('cancel')).sort()).toEqual(ids.map((id) => `cancel #${id}`).sort())
  })

test('watchlist: a slip across a row or a symbol moving under the pointer picks nothing', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  const canvas = panel(page, 'watchlist').locator('canvas.grid-canvas')
  const second = () => canvas.evaluate((el: any) => el.__grid?.getRow(1)?.symbol)
  await expect.poll(second).toBe('QQQ')
  const box = (await canvas.boundingBox())!
  const x = box.x + 20
  const border = box.y + 24 + 2 * 22 // QQQ / IWM
  const links = () => page.evaluate(() => window.tasty.linkState())
  const before = await links()
  await page.mouse.move(x, border - 1)
  await page.mouse.down()
  await page.mouse.move(x, border + 1)
  await page.mouse.up()
  expect.soft(await links()).toEqual(before)

  await page.mouse.move(x, border - 10)
  await page.mouse.down()
  await page.evaluate(() => window.tasty.editWatchlists({ op: 'remove', list: 'Main', symbol: 'SPY' }))
  await expect.poll(second).toBe('IWM')
  await page.mouse.up()
  expect.soft(await links()).toEqual(before)
  await page.mouse.click(x, border - 10)
  await expect(panel(page, 'ticket').locator('.legs')).toContainText('IWM')
})

async function openChain() {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  await page.locator('.dv-actions button[title="Add panel"]').first().click()
  await page.locator('.add-menu').getByText('Option Chain').click()
  const chain = panel(page, 'chain')
  await pickSymbol(chain, 'SPY')
  await page.evaluate(() => {
    const staged: string[] = []
    ;(window as any).staged = staged
    window.tasty.on('stage', (order) => staged.push(order.legs[0].instrument.symbol))
  })
  return { page, chain, staged: () => page.evaluate(() => (window as any).staged) }
}

test('chain: crossing a quote boundary or scrolling one row during a press never stages', async () => {
  const { page, chain, staged } = await openChain()
  await chain.getByRole('button', { name: '±40', exact: true }).click()
  const canvas = chain.locator('canvas.grid-canvas')
  const row = () => canvas.evaluate((el: any) => {
    const g = el.__grid
    const r = g?.levels().atm
    if (!/\d/.test(g?.drawn(r, 'cAsk')) || !/\d/.test(g.drawn(r + 1, 'cBid'))) return
    const { left, top } = el.getBoundingClientRect()
    const ask = g.cellPoint(r, 'cAsk')
    const bid = g.cellPoint(r + 1, 'cBid')
    return { x: left + ask.x, y: top + ask.y, bx: left + bid.x, by: top + bid.y, symbol: g.getRow(r).call }
  })
  await expect.poll(row).toBeTruthy()
  const { x, y, bx, by, symbol } = (await row())!
  for (const end of [y, by]) { // Other side of the same contract, then a different contract too.
    await page.mouse.move(x, y)
    await page.mouse.down()
    await page.mouse.move(bx, end)
    await page.mouse.up()
  }
  await page.mouse.move(x, y)
  await page.mouse.down()
  await canvas.evaluate((el) => el.closest('.grid-scroll')!.scrollBy(0, 22))
  await expect.poll(async () => (await row())?.y).toBe(y - 22)
  await page.mouse.up()
  expect.soft(await canvas.getAttribute('title')).toBe('')
  // The same canvas now shows another expiration under the stationary pointer.
  await page.mouse.down()
  await chain.locator('.exp-strip button.on + button').evaluate((el: HTMLButtonElement) => el.click())
  await expect.poll(async () => {
    const next = await row()
    return next && next.symbol !== symbol
  }).toBe(true)
  await page.mouse.up()
  const next = (await row())!
  await page.mouse.move(next.x, next.y)
  await page.mouse.down()
  await canvas.dispatchEvent('pointercancel')
  await page.mouse.up()
  await page.screenshot({ path: test.info().outputPath('chain-cancelled.png') })
  await page.mouse.click(next.x, next.y)
  await expect(panel(page, 'ticket').locator('.legs')).toContainText(/SPY .*C/)
  expect(await staged()).toEqual([next.symbol])
  await page.screenshot({ path: test.info().outputPath('chain-picked.png') })
})

/** Runs in the page, so that a press can come between two frames: `press` is one whole click, `cell` a call's ask, at the money or in a line of what is in view. */
const chainHands = () => {
  const el = document.querySelector('[data-panel="chain"] canvas.grid-canvas') as any
  const w = window as any
  w.hands = {
    frames: async (n: number) => {
      for (; n > 0; n--) await new Promise(requestAnimationFrame)
    },
    // a task of its own right after a frame, as a click is
    afterFrame: async () => {
      await w.hands.frames(1)
      await w.hands.task()
    },
    task: () =>
      new Promise((r) => {
        const c = new MessageChannel()
        c.port1.onmessage = r
        c.port2.postMessage(0)
      }),
    cell: (line?: number) => {
      const g = el.__grid
      const r = line === undefined ? g.levels().atm : g.visibleRows()[0] + line
      const { left, top } = el.getBoundingClientRect()
      const { x, y } = g.cellPoint(r, 'cAsk')
      return { x: left + x, y: top + y, symbol: g.getRow(r).call as string }
    },
    press: ({ x, y }: { x: number; y: number }) => {
      for (const type of ['pointerdown', 'pointerup']) document.elementFromPoint(x, y)!.dispatchEvent(new PointerEvent(type, { bubbles: true, clientX: x, clientY: y, button: 0, pointerId: 1, isPrimary: true }))
    },
    /** how much is written where the prices are */
    ink: () => {
      const d = el.getContext('2d').getImageData(0, 60, el.width / 3, 120).data as Uint8ClampedArray
      return d.filter((v, i) => i % 4 === 0 && v > 150).length
    }
  }
}
const drawnAtMoney = (chain: Locator) => expect.poll(() => chain.locator('canvas.grid-canvas').evaluate((el: any) => el.__grid?.still() && el.__grid.drawn(el.__grid.levels().atm, 'cAsk'))).toMatch(/\d/)

test('chain: a new size never blanks the prices, and a click right then stages the option under it', async () => {
  const { page, chain, staged } = await openChain()
  await drawnAtMoney(chain)
  await page.evaluate(chainHands)
  for (const grow of [7, 40, 0]) {
    const { ink, symbol } = await page.evaluate(async (grow) => {
      const { hands } = window as any
      ;(document.querySelector('[data-panel="chain"] .opt-header') as HTMLElement).style.marginBottom = `${grow}px`
      await hands.afterFrame()
      const at = hands.cell()
      hands.press(at)
      return { ink: hands.ink(), symbol: at.symbol }
    }, grow)
    expect.soft(ink, `${grow} px`).toBeGreaterThan(100)
    await expect.poll(async () => (await staged()).at(-1), `${grow} px`).toBe(symbol)
  }
  expect(await staged()).toHaveLength(3)
})

test('chain: scrolled to the bottom, a grid that grows shows and stages the option that stays there', async () => {
  const { page, chain, staged } = await openChain()
  await chain.getByRole('button', { name: '±40', exact: true }).click()
  await drawnAtMoney(chain)
  await page.evaluate(chainHands)
  const { before, first, later } = await page.evaluate(async () => {
    const { hands } = window as any
    const header = document.querySelector('[data-panel="chain"] .opt-header') as HTMLElement
    const scroller = document.querySelector('[data-panel="chain"] .grid-scroll') as HTMLElement
    header.style.marginBottom = '88px'
    await hands.frames(3)
    scroller.scrollTop = scroller.scrollHeight
    await hands.frames(3)
    const before = scroller.scrollTop
    // within a frame, as a window's new size is: the scroll event only comes with the next one
    header.style.marginBottom = '0px'
    await hands.task()
    const at = hands.cell(2)
    hands.press(at)
    const first = { top: scroller.scrollTop, symbol: at.symbol }
    await hands.frames(3)
    return { before, first, later: { top: scroller.scrollTop, symbol: hands.cell(2).symbol } }
  })
  // the browser moved the rows down: there is no more to scroll
  expect(first.top).toBeLessThan(before)
  expect(first).toEqual(later)
  await expect.poll(staged).toEqual([first.symbol])
})

test('chain: another tab and back keeps the chain at the money, or where the reader scrolled to', async () => {
  const { page, chain, staged } = await openChain()
  await chain.getByRole('button', { name: '±40', exact: true }).click()
  await drawnAtMoney(chain)
  const canvas = chain.locator('canvas.grid-canvas')
  const place = () =>
    canvas.evaluate((el: any) => {
      const box = el.closest('.grid-scroll') as HTMLElement
      return {
        row: el.__grid.visibleRows()[0] as number,
        money: el.__grid.levels().atm as number,
        top: box.scrollTop,
        room: box.scrollHeight - box.clientHeight - box.scrollTop
      }
    })
  await page.evaluate(() => ((document.querySelector('[data-panel="chain"]')!.closest('.dv-groupview') as HTMLElement).dataset.t = 'x'))
  const tabs = page.locator('.dv-groupview[data-t=x] .dv-tab')
  const awayAndBack = async () => {
    await tabs.filter({ hasNotText: /chain/i }).first().click()
    await expect(page.locator('[data-panel="chain"]')).toHaveCount(0)
    await tabs.filter({ hasText: /chain/i }).click()
    await drawnAtMoney(chain)
  }
  const before = await place()
  expect(before.row).toBeGreaterThan(0)
  await awayAndBack()
  const after = await place()
  // the price may have moved a row meanwhile: the money keeps its place
  expect(Math.abs(after.row - after.money - (before.row - before.money))).toBeLessThanOrEqual(1)

  // Stay inside the list's scroll range if spot moved a row while away.
  const step = after.room >= 22 ? Math.min(3, Math.floor(after.room / 22)) : -Math.min(3, Math.floor(after.top / 22))
  expect(step).not.toBe(0)
  await canvas.hover()
  await page.mouse.wheel(0, step * 22)
  await expect.poll(async () => (await place()).row).toBe(after.row + step)
  const scrolled = await place()
  await awayAndBack()
  expect(await place()).toMatchObject({ row: scrolled.row, top: scrolled.top })
  const { symbol } = await clickOption(page, chain, 'cAsk', { rows: 1 })
  await expect.poll(staged).toEqual([symbol])
})

test('chain: a press before moved rows are on the screen stages nothing, not the neighbour that comes there', async () => {
  const { page, chain, staged } = await openChain()
  await chain.getByRole('button', { name: '±40', exact: true }).click()
  await drawnAtMoney(chain)
  await page.evaluate(chainHands)
  for (const how of ['the header grows', 'back to the money', 'another expiration'] as const) {
    if (how === 'back to the money') {
      // Limit the grid itself. On a tall display the money can still be in sight below a 200px header.
      await chain.locator('.grid-scroll').evaluate((el) => (el.style.maxHeight = '180px'))
      await chain.locator('canvas.grid-canvas').hover()
      await page.mouse.wheel(0, -2000)
      await page.mouse.move(0, 0)
      await expect.poll(() => chain.locator('canvas.grid-canvas').evaluate((el: any) => {
        const [first, last] = el.__grid.visibleRows()
        return first === 0 && last < el.__grid.levels().atm
      })).toBe(true)
      await page.evaluate(() => (window as any).hands.frames(2))
    }
    const { was, now } = await page.evaluate(async (how) => {
      const { hands } = window as any
      const at = hands.cell(3)
      const el = document.querySelector('[data-panel="chain"] canvas.grid-canvas') as any
      if (how === 'the header grows') (document.querySelector('[data-panel="chain"] .opt-header') as HTMLElement).style.marginBottom = '40px'
      else if (how === 'another expiration') {
        const grid = el.__grid
        ;(document.querySelector('[data-panel="chain"] .exp-strip button.on + button') as HTMLElement).click()
        for (let i = 0; i < 1000 && el.__grid === grid; i++) await null
      } else {
        const { left, top } = el.getBoundingClientRect()
        hands.press({ x: left + el.__grid.cellPoint(0, 'strike').x, y: top + 8 })
      }
      const now = hands.cell(3)
      hands.press(at)
      await hands.frames(3)
      return { was: at, now }
    }, how)
    // what the press aimed at has another place, or is another option there
    expect([now.y, now.symbol], how).not.toEqual([was.y, was.symbol])
    await page.waitForTimeout(200)
    expect.soft(await staged(), how).toEqual([])
  }
  await drawnAtMoney(chain)
  const symbol = await page.evaluate(() => {
    const { hands } = window as any
    const at = hands.cell()
    hands.press(at)
    return at.symbol
  })
  await expect.poll(staged).toEqual([symbol])
})

test('strategy: changing the quantity under a held Stage button requires a new press', async () => {
  const { page, chain, staged } = await openChain()
  await chain.getByRole('button', { name: 'Strategy' }).click()
  const builder = chain.getByRole('region', { name: 'Strategy builder' })
  const stage = builder.getByRole('button', { name: /^Stage/ })
  await expect(stage).toBeEnabled()
  await stage.hover()
  await page.mouse.down()
  await builder.getByLabel('Quantity').fill('2')
  await page.mouse.up()
  await expect(page.locator('.press-again')).toBeVisible()
  await page.screenshot({ path: test.info().outputPath('strategy-press.png') })
  await stage.press('Enter')
  await expect(panel(page, 'ticket').locator('.legs')).toContainText('SPY')
  expect(await staged()).toHaveLength(1)
})

test('Positions: slipping off Close onto the row does not select its underlying', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  const row = panel(page, 'positions').locator('tbody tr', { hasText: 'AAPL' }).first()
  const close = row.getByRole('button', { name: 'Close' })
  await close.hover()
  await page.mouse.down()
  await row.locator('td').first().hover()
  await page.mouse.up()
  const symbol = panel(page, 'ticket').locator('.symbol-input input').first()
  await page.evaluate(() => window.tasty.resolve('AAPL'))
  await expect(symbol).toHaveValue('SPY') // what a new desk opens with
  await row.locator('td').first().click()
  await expect(symbol).toHaveValue('AAPL')
})

test('Orders: a held symbol cannot select in a different link group', async () => {
  a = await launch()
  const { page } = a
  await expectConnected(page)
  const { orders, row } = await ordersWith(page, [1])
  const symbol = row(0).locator('.link-symbol')
  const links = () => page.evaluate(() => window.tasty.linkState())
  const before = await links()
  await symbol.hover()
  await page.mouse.down()
  await orders.locator('.link-picker > button').press('Enter')
  await orders.locator('.link-menu button:not(.active):not(.link-none)').first().press('Enter')
  await page.mouse.up()
  await page.evaluate(() => window.tasty.resolve('MSFT'))
  expect(await links()).toEqual(before)
  await symbol.click()
  await expect.poll(links).not.toEqual(before)
})

test('ticket: up and down in the price box step it like the buttons beside it, and send nothing', async () => {
  const page = await open({ quick: true })
  const { ticket, send } = await msftTicket(page)
  const price = ticket.locator('.price-row input')
  await price.fill('498')
  await price.press('ArrowUp')
  await expect(price).toHaveValue('498.01')
  await ticket.getByRole('button', { name: 'Up one tick' }).click()
  await expect(price).toHaveValue('498.02')
  await price.press('ArrowDown')
  await price.press('ArrowDown')
  await expect(price).toHaveValue('498.00')
  await expect(send).toContainText('LMT 498.00')
  // never below zero, and text that is no price stays as typed
  await price.fill('0.0001')
  await price.press('ArrowDown')
  await price.press('ArrowDown')
  await expect(price).toHaveValue('0.00')
  await price.fill('abc')
  await price.press('ArrowUp')
  await expect(price).toHaveValue('abc')
  // elsewhere in the ticket the keys leave the price alone
  await price.fill('5')
  await ticket.locator('.symbol-input input').press('ArrowUp')
  await ticket.getByRole('button', { name: 'Down one tick' }).press('ArrowUp')
  await expect(price).toHaveValue('5')
  await onlySent(page, [])
})

test('watchlist: every press of up and down counts while the app is busy, and two windows end on the same symbol', async () => {
  const page = await open({ quick: true })
  const other = a.app.waitForEvent('window')
  await page.evaluate(() => window.tasty.popout({ component: 'watchlist', params: { link: 'red' } }, 200, 200))
  const two = await other
  const rows = (p: Page) => panel(p, 'watchlist').locator('canvas.grid-canvas')
  const symbol = (p: Page, row: number) => rows(p).evaluate((el: any, row) => el.__grid?.getRow(row)?.symbol as string | undefined, row)
  await expect.poll(() => symbol(page, 9)).toBeTruthy()
  await expect.poll(() => symbol(two, 9)).toBeTruthy()
  // The main process takes 300 ms to tell a window about a pick.
  await a.app.evaluate(({ BrowserWindow }) => {
    for (const { webContents } of BrowserWindow.getAllWindows()) {
      const send = webContents.send.bind(webContents)
      webContents.send = (channel, ...args) => (channel === 'link:update' ? void setTimeout(send, 300, channel, structuredClone(args[0])) : send(channel, ...args))
    }
  })
  const chart = panel(page, 'chart').locator('.symbol-input input')
  const linked = () => page.evaluate(async () => (await window.tasty.linkState()).red?.symbol)
  const box = (await rows(page).boundingBox())!
  await page.mouse.click(box.x + 20, box.y + 24 + 11)
  await page.keyboard.press('ArrowDown', { delay: 50 })
  for (let i = 0; i < 7; i++) {
    await page.waitForTimeout(50)
    await page.keyboard.press('ArrowDown')
  }
  await expect(chart).toHaveValue((await symbol(page, 8))!)
  await page.waitForTimeout(600) // every answer is in, and none took a pick back
  await expect(chart).toHaveValue((await symbol(page, 8))!)
  expect(await linked()).toBe(await symbol(page, 8))

  // Each window picks before it hears of the other's pick: the later one holds in both.
  const place = (await rows(two).boundingBox())!
  await two.mouse.click(place.x + 20, place.y + 24 + 11)
  await page.keyboard.press('ArrowUp')
  await page.waitForTimeout(600)
  const last = await linked()
  await expect(chart).toHaveValue(last!)
  await two.bringToFront()
  await two.keyboard.press('ArrowDown')
  const names = await rows(two).evaluate((el: any) => Array.from({ length: el.__grid.rowCount() }, (_, i) => el.__grid.getRow(i).symbol as string))
  await expect(chart).toHaveValue(names[names.indexOf(last!) + 1]!)
})

test('watchlist: up and down pick the next row for the linked panels, only while the list has the focus', async () => {
  const page = await open({ quick: true })
  await msftTicket(page)
  const watchlist = panel(page, 'watchlist')
  const [chart, ticket] = [panel(page, 'chart').locator('.symbol-input input'), panel(page, 'ticket').locator('.symbol-input input')]
  const shows = async (symbol: string) => {
    await expect(ticket).toHaveValue(symbol)
    await expect(chart).toHaveValue(symbol)
  }
  const box = (await watchlist.locator('canvas.grid-canvas').boundingBox())!
  await page.mouse.click(box.x + 20, box.y + 24 + 22 + 11) // SPY, QQQ, IWM, AAPL…
  await shows('QQQ')
  await page.keyboard.press('ArrowDown')
  await shows('IWM')
  await page.keyboard.press('ArrowDown')
  await shows('AAPL')
  for (const symbol of ['IWM', 'QQQ', 'SPY', 'SPY']) {
    await page.keyboard.press('ArrowUp')
    await shows(symbol)
  }
  // the picked row is always whole, below the heading
  const names: string[] = await watchlist.locator('canvas.grid-canvas').evaluate((el: any) => Array.from({ length: el.__grid.rowCount() }, (_, i) => el.__grid.getRow(i).symbol))
  for (const [i, symbol] of names.entries()) {
    if (i) await page.keyboard.press('ArrowDown')
    await shows(symbol)
    const at = await watchlist.locator('.grid-scroll').evaluate((s, i) => ({ top: i * 22 - s.scrollTop, bottom: 24 + (i + 1) * 22 - s.scrollTop - s.clientHeight }), i)
    expect(at.top, symbol).toBeGreaterThanOrEqual(0)
    expect(at.bottom, symbol).toBeLessThanOrEqual(0)
  }
  await page.keyboard.press('ArrowDown')
  await shows(names.at(-1)!)
  // typing elsewhere, also in the watchlist's own symbol box, picks no row
  for (const input of [watchlist.locator('.symbol-input input'), panel(page, 'ticket').getByRole('textbox', { name: 'Quantity' })]) {
    await input.press('ArrowUp')
    await shows(names.at(-1)!)
  }
  await onlySent(page, [])
})

test('after scrolling, the right edge of Send, Cancel and Close still takes the click', async () => {
  const page = await open()
  await (await a.app.browserWindow(page)).evaluate((w) => w.setSize(720, 480))
  await page.waitForFunction(() => innerWidth === 720)
  const clickEdge = async (button: Locator) => {
    await expect(button).toBeEnabled()
    const { x, y, overflow } = await button.evaluate((el) => {
      const box = el.closest('.scroll')!
      box.scrollTop = box.scrollTop ? 0 : box.scrollHeight
      el.scrollIntoView({ block: 'center' })
      const r = el.getBoundingClientRect()
      return { x: r.right - 3, y: r.top + r.height / 2, overflow: box.scrollHeight > box.clientHeight }
    })
    expect(overflow).toBe(true)
    // A locator click would retry until the Mac's overlay scrollbar faded.
    await page.mouse.click(x, y)
  }

  const { review, send, done, ticket } = await msftTicket(page)
  await review.click()
  await clickEdge(send)
  await expect(done).toBeVisible()
  const { orders, ids } = await ordersWith(page, [2, 3])
  const row = orders.locator('tbody tr', { hasText: `#${ids[0]}` })
  await clickEdge(row.getByRole('button', { name: 'Cancel', exact: true }))
  const dialog = page.getByRole('alertdialog')
  await expect(dialog).toContainText(`#${ids[0]}`)
  await dialog.getByRole('button', { name: 'Cancel order', exact: true }).click()
  await showTab(page, 'Positions')
  // A desk opened on a small display can give Positions enough height for all four rows.
  await panel(page, 'positions').locator('.positions-list').evaluate((el) => (el.style.maxHeight = '90px'))
  await clickEdge(panel(page, 'positions').locator('tbody tr', { hasText: 'AAPL' }).first().getByRole('button', { name: 'Close' }))
  await expect(ticket.locator('.ticket-actions')).toContainText('SELL TO CLOSE 100 AAPL')
  await onlySent(page, ['place 1', 'place 2', 'place 3', `cancel #${ids[0]}`])
})
