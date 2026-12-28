import { expect, test, type Locator, type Page } from '@playwright/test'
import { QF_ASK, QF_BID } from '../src/shared/ipc'
import { occToStreamer } from '../src/shared/symbols'
import { clickOption, expectConnected, launch, pairPhone, panel, phoneCancels, pickSymbol, results, showTab, type Launched, type LaunchOptions } from './app'
import { dropProxy } from './dropProxy'
import { startSimServer } from '../scripts/sim-server.mjs'

// The ticket never keeps a price, size or side from something else
// (order-safety round 3, findings 9, 10 and 16), against a simulator server.

let a: Launched
test.afterEach(async () => {
  await a?.close()
})

/** Launch, connect, and close the Server dialog if it opened before the pairing link was used (slow machines). */
async function open(opts?: LaunchOptions): Promise<Page> {
  a = await launch(opts)
  const { page } = a
  await expectConnected(page)
  const dialog = page.locator('.modal.server-dialog')
  if (await dialog.count()) await dialog.getByRole('button', { name: /^(Close|Cancel)$/ }).click()
  return page
}

const ticketOf = (page: Page) => {
  const ticket = panel(page, 'ticket')
  return {
    ticket,
    qty: ticket.locator('label', { hasText: 'Quantity' }).locator('input'),
    price: ticket.locator('.price-row input'),
    type: ticket.locator('label', { hasText: 'Order type' }).locator('select'),
    tif: ticket.locator('label', { hasText: 'Time in force' }).locator('select'),
    stop: ticket.locator('label', { hasText: 'Stop trigger' }).locator('input'),
    review: ticket.getByRole('button', { name: 'Review' }),
    send: ticket.getByRole('button', { name: /^Send/ })
  }
}

/** Stage option legs (calls of the nearest expiration) the way the chain does. */
const stageCalls = (page: Page, legs: { strike: number; side: 'buy' | 'sell' }[], replace = true, price?: number) =>
  page.evaluate(
    async ({ legs, replace, price }) => {
      const t = (window as any).tasty
      const under = await t.resolve('SPY')
      const chain = await t.chain(under)
      const exp = chain.expirations[1]
      const mid = Math.floor(exp.strikes.length / 2)
      const out = legs.map((l: any) => {
        const s = exp.strikes[mid + l.strike]
        return {
          instrument: { symbol: s.call, streamerSymbol: s.callStreamer, instrumentType: chain.instrumentType, underlying: 'SPY', tickSizes: exp.tickSizes ?? chain.tickSizes, multiplier: 100 },
          side: l.side,
          ratio: 1
        }
      })
      t.stage({ color: 'red', replace, legs: out, price })
      return out.map((l: any) => l.instrument.symbol) as string[]
    },
    { legs, replace, price }
  )

test('9: a chain click on a quote from a lost connection stages no price', async () => {
  const server = await startSimServer()
  const proxy = await dropProxy(server)
  const page = await open({ server, permissions: false, env: proxy.env() })
  await page.locator('.dv-actions button[title="Add panel"]').first().click()
  await page.locator('.add-menu').getByText('Option Chain').click()
  const chain = panel(page, 'chain')
  await pickSymbol(chain, 'SPY')
  const t = ticketOf(page)
  // the strikes at the money are in view however small the window
  const first = await clickOption(page, chain, 'cAsk')
  await expect(t.ticket.locator('.legs')).toContainText(new RegExp(`SPY .* ${first.strike}C`))
  await expect(t.price).toHaveValue(/\d/)
  proxy.cut()
  await expect(page.locator('.statusbar .conn', { hasText: 'Server' })).not.toHaveClass(/conn-connected/, { timeout: 30_000 })
  const other = await clickOption(page, chain, 'cAsk', { rows: 1, unquoted: true })
  await expect(t.ticket.locator('.legs')).toContainText(new RegExp(`SPY .* ${other.strike}C`))
  await expect(t.price).toHaveValue('')
  await expect(t.price).toHaveAttribute('placeholder', '0.00')
  await expect(t.review).toBeDisabled()
  await expect(t.review).toContainText('Offline: not connected to the server')
  // a limit the user types stays
  await t.price.fill('1.25')
  await page.waitForTimeout(500)
  await expect(t.price).toHaveValue('1.25')
  await t.price.fill('')
  // back online there is still no price, until the first new quote (held here)
  await a.app.evaluate(({ BrowserWindow }) => {
    const wc = BrowserWindow.getAllWindows()[0].webContents
    const send = wc.send.bind(wc)
    const held: unknown[] = []
    wc.send = (channel, ...args) => (channel === 'md:quotes' ? void held.push(args[0]) : send(channel, ...args))
    ;(globalThis as any).__quotes = {
      held,
      release() {
        wc.send = send
        for (const q of held) send('md:quotes', q)
      }
    }
  })
  proxy.restore()
  await page.evaluate(() => void (window as any).tasty.reconnectServer())
  await expectConnected(page)
  await expect.poll(() => a.app.evaluate(() => (globalThis as any).__quotes.held.length)).toBeGreaterThan(0)
  await expect(t.review).toContainText('Waiting for a live bid and ask')
  await expect(t.review).toBeDisabled()
  await expect(t.price).toHaveValue('')
  await expect(t.price).toHaveAttribute('placeholder', '0.00')
  await a.app.evaluate(() => (globalThis as any).__quotes.release())
  await expect(t.price).not.toHaveAttribute('placeholder', '0.00')
  await expect(t.review).toBeEnabled()
  await a.close()
  await proxy.stop()
  await server.stop()
})

test('9: the Bid and Ask buttons put in the quoted price, without floating-point noise', async () => {
  const page = await open()
  const t = ticketOf(page)
  await stageCalls(page, [{ strike: 0, side: 'buy' }], true, 504.15000000000003)
  await expect(t.price).toHaveValue('504.15')
})

test('10: removing a leg folds its ratio into the quantity shown, reviewed and sent', async () => {
  const page = await open()
  const t = ticketOf(page)
  await stageCalls(page, [{ strike: 0, side: 'buy' }, { strike: 1, side: 'sell' }])
  const rows = t.ticket.locator('table.legs tbody tr')
  await expect(rows).toHaveCount(2)
  await rows.nth(1).locator('input').fill('3')
  await t.price.fill('0.55') // a net price of the spread
  await rows.nth(0).getByRole('button', { name: 'Remove leg' }).click()
  await expect(t.qty).toHaveValue('3')
  // the spread's net price is not this leg's price
  await expect(t.price).toHaveValue('')
  await t.price.fill('0.01')
  await expect(t.review).toContainText(/SELL 3 /)
  await t.review.click()
  await expect(t.send).toContainText(/SELL 3 /)
  await expect(t.ticket.locator('.review-frozen')).toContainText(/Sell to Open 3 /)
  // later edits start from what is shown
  await t.qty.fill('2')
  await t.review.click()
  await expect(t.ticket.locator('.review-frozen')).toContainText(/Sell to Open 2 /)
})

test('16: a staged close never turns into an order in another symbol', async () => {
  const page = await open()
  const t = ticketOf(page)
  const positions = panel(page, 'positions')
  await pickSymbol(t.ticket, 'AAPL')
  await expect(t.ticket.locator('.legs')).toContainText('AAPL')
  await positions.locator('tbody tr', { hasText: /^AAPL/ }).first().getByRole('button', { name: 'Close' }).click()
  await expect(t.qty).toHaveValue('100')
  await t.type.selectOption('Stop')
  await t.stop.fill('250')
  await t.tif.selectOption('GTC')
  await expect(t.review).toContainText('SELL TO CLOSE 100 AAPL')
  // the linked symbol changes
  await pickSymbol(panel(page, 'chart'), 'SPY')
  await expect(t.ticket.locator('.legs')).toContainText('SPY')
  await expect(t.qty).toHaveValue('1')
  await expect(t.type).toHaveValue('Limit')
  await expect(t.tif).toHaveValue('Day')
  await expect(t.review).toContainText('BUY TO CLOSE 1 SPY')
  await expect(t.ticket.locator('.ticket-notice')).toContainText('AAPL')
  // and the stop is gone, not hidden
  await t.type.selectOption('Stop')
  await expect(t.stop).toHaveValue('')
  // what would be sent is the new symbol's own order
  await t.type.selectOption('Limit')
  await t.price.fill('1')
  await t.review.click()
  await expect(t.ticket.locator('.review-frozen')).toContainText(/Buy to (Open|Close) 1 SPY/)
})

test('16: a stop, bracket or time in force set for one symbol is not on the next one staged or typed', async () => {
  const page = await open()
  const t = ticketOf(page)
  await pickSymbol(t.ticket, 'MSFT')
  await expect(t.ticket.locator('.legs')).toContainText('MSFT')
  await t.type.selectOption('Stop')
  await t.stop.fill('250')
  await t.tif.selectOption('GTC')
  await t.qty.fill('40')
  // Close on another symbol: its own size and side, and nothing of the MSFT draft
  await panel(page, 'positions').locator('tbody tr', { hasText: /^AAPL/ }).first().getByRole('button', { name: 'Close' }).click()
  await expect(t.review).toContainText('SELL TO CLOSE 100 AAPL')
  await expect(t.type).toHaveValue('Limit')
  await expect(t.tif).toHaveValue('Day')
  // a leg added to the close is its own order, not 100 contracts
  await stageCalls(page, [{ strike: 0, side: 'buy' }], false)
  await expect(t.review).toContainText('BUY 1 SPY')
  // typing a symbol starts over as well
  await t.qty.fill('7')
  await pickSymbol(t.ticket, 'NVDA')
  await expect(t.review).toContainText('BUY 1 NVDA')
})

/** Close AAPL at a limit and send it from the keyboard. */
async function sendClose(page: Page, limit: string) {
  const t = ticketOf(page)
  await panel(page, 'positions').locator('tbody tr', { hasText: /^AAPL/ }).first().getByRole('button', { name: 'Close' }).click()
  await expect(t.review).toContainText('SELL TO CLOSE 100 AAPL')
  await t.price.fill(limit)
  await t.price.press('Enter')
  await expect(t.ticket.locator('.review-frozen')).toContainText('Sell to Close 100 AAPL')
  await t.price.press('Control+Enter')
  await expect(t.ticket.getByRole('button', { name: 'New order' })).toBeVisible()
  return t
}
const sentOrders = (page: Page) =>
  page.evaluate(async () => (await (window as any).tasty.intents()).filter((i: any) => i.dispatch !== undefined).map((i: any) => i.summary[0]) as string[])

test('16: a filled close stays sent and never becomes an opening order', async () => {
  const page = await open()
  const before = (await sentOrders(page)).length
  const t = await sendClose(page, '1')
  // the pointer still rests where Close was: the row says so and has nothing left to press, and goes once the list is left
  const closed = panel(page, 'positions').locator('tbody tr', { hasText: /^AAPL/ })
  await expect(closed).toContainText('Closed', { timeout: 15_000 })
  await expect(closed.getByRole('button', { name: 'Close' })).toHaveCount(0)
  await page.mouse.move(5, 5)
  await expect(closed).toHaveCount(0)
  await page.waitForTimeout(500)
  await expect(t.ticket.getByRole('button', { name: 'New order' })).toContainText('SELL TO CLOSE 100 AAPL')
  await t.price.press('Enter')
  await page.waitForTimeout(500)
  await t.price.press('Control+Enter')
  await page.waitForTimeout(500)
  expect((await sentOrders(page)).length).toBe(before + 1)
  // the position is gone, and so is its closing order
  await t.ticket.getByRole('button', { name: 'New order' }).click()
  await expect(t.ticket.locator('.ticket-notice')).toContainText('The position changed')
  await expect(t.review).toHaveCount(0)
})

test('16: an option added after a close was sent does not take the position size', async () => {
  const page = await open()
  const t = await sendClose(page, '10000')
  await stageCalls(page, [{ strike: 0, side: 'buy' }], false)
  await expect(t.ticket.locator('.legs').first()).toContainText('SPY')
  // on the unfixed ticket the stock is still a leg here: take it off
  const remove = t.ticket.getByRole('button', { name: 'Remove leg' })
  if (await remove.count()) await remove.first().click()
  await expect(t.qty).toHaveValue('1')
  await t.price.fill('1')
  await t.review.click()
  await expect(t.ticket.locator('.review-frozen')).toContainText(/Buy to Open 1 SPY/)
})

test('a Shift-click after sending an option starts with the clicked leg alone', async () => {
  const page = await open()
  await page.locator('.dv-actions button[title="Add panel"]').first().click()
  await page.locator('.add-menu').getByText('Option Chain').click()
  const chain = panel(page, 'chain')
  await pickSymbol(chain, 'SPY')
  const t = ticketOf(page)
  const first = await clickOption(page, chain, 'cAsk')
  await expect(t.ticket.locator('.qs-name')).toContainText(`${first.strike}C`)
  await t.price.fill('0.01')
  await t.review.click()
  await t.send.click()
  await expect(t.ticket.locator('.ok-box')).toContainText('Sent')
  await page.keyboard.down('Shift')
  const next = await clickOption(page, chain, 'cBid', { rows: 2 })
  await page.keyboard.up('Shift')
  await expect(t.ticket.locator('.legs')).toContainText(`${next.strike}C`)
  await expect(t.ticket.locator('.legs')).not.toContainText(`${first.strike}C`)
  await expect(t.review).toContainText('SELL 1 SPY')
})

for (const shift of [true, false]) {
  test(`a ${shift ? 'Shift-click' : 'regular click'} matching the sent call at the same price starts the next spread`, async () => {
    const page = await open()
    await page.locator('.dv-actions button[title="Add panel"]').first().click()
    await page.locator('.add-menu').getByText('Option Chain').click()
    const chain = panel(page, 'chain')
    await pickSymbol(chain, 'SPY')
    const t = ticketOf(page)
    const first = await clickOption(page, chain, 'cAsk')
    await expect(t.ticket.locator('.qs-name')).toContainText(`${first.strike}C`)
    // Keep the midpoint and ask unchanged between the send and the next two clicks.
    await a.app.evaluate(({ BrowserWindow }) => {
      const wc = BrowserWindow.getAllWindows()[0].webContents
      const send = wc.send.bind(wc)
      wc.send = (channel, ...args) => {
        if (channel !== 'md:quotes') send(channel, ...args)
      }
    })
    if (shift) await t.price.fill('')
    else await t.ticket.getByRole('button', { name: 'Ask', exact: true }).click()
    await t.review.click()
    await t.send.click()
    await expect(t.ticket.locator('.ok-box')).toContainText('Sent')
    if (shift) await page.keyboard.down('Shift')
    expect((await clickOption(page, chain, 'cAsk')).symbol).toBe(first.symbol)
    if (shift) await expect(t.price).toHaveValue('')
    else await page.keyboard.down('Shift')
    const next = await clickOption(page, chain, 'cBid', { rows: 1 })
    await page.keyboard.up('Shift')
    await expect(t.review).toContainText(`${first.strike}/${next.strike}C VERTICAL`)
  })
}

for (const when of ['sending', 'unknown'] as const) {
  test(`an option added while a stock order is ${when} stands alone and leaves its result visible`, async () => {
    const server = await startSimServer({ env: { TDSRV_SIM_FAULTS: JSON.stringify([{ on: 'submit', kind: 'fail-before' }]), TDSRV_SIM_RECONCILE: '600000,600000' } })
    try {
      const page = await open({ server })
      const t = ticketOf(page)
      await pickSymbol(t.ticket, 'MSFT')
      await expect(t.ticket.locator('.legs')).toContainText('MSFT')
      await t.price.fill('1')
      await t.review.click()
      if (when === 'sending') await a.app.evaluate(() => void ((globalThis as any).__tastyTest.auth = 'wait'))
      await t.send.click()
      await expect(t.ticket).toContainText(when === 'sending' ? 'Sending…' : 'Outcome unknown')
      await stageCalls(page, [{ strike: 0, side: 'buy' }], false)
      await expect(t.ticket.locator('.legs')).toContainText('SPY')
      await expect(t.ticket.locator('.legs')).not.toContainText('MSFT')
      if (when === 'sending') {
        await expect.poll(() => a.app.evaluate(() => !!(globalThis as any).__tastyTest.settle)).toBe(true)
        await a.app.evaluate(() => (globalThis as any).__tastyTest.settle(true))
      }
      await expect(results(page)).toContainText(/MSFT.*Outcome unknown/)
      await expect(t.review).toContainText('BUY 1 SPY')
    } finally {
      await server.stop()
    }
  })
}

test('a leg still joins a draft after Touch ID refused a quick send', async () => {
  const page = await open()
  const t = ticketOf(page)
  await page.evaluate(() => window.tasty.updateSettings({ confirmOrders: false }))
  await stageCalls(page, [{ strike: 0, side: 'buy' }], true, 1)
  await expect(t.send).toContainText('BUY 1 SPY')
  await a.app.evaluate(() => void ((globalThis as any).__tastyTest.auth = 'deny'))
  await t.send.click()
  await expect(t.ticket.locator('.review.bad')).toContainText('Touch ID')
  await stageCalls(page, [{ strike: 1, side: 'sell' }], false)
  await expect(t.ticket.locator('table.legs tbody tr')).toHaveCount(2)
})

for (const debit of [true, false]) {
  test(`a sent spread keeps its ${debit ? 'debit' : 'credit'} when the market crosses zero`, async () => {
    const page = await open()
    const t = ticketOf(page)
    const calls = await stageCalls(page, [{ strike: 0, side: 'buy' }, { strike: 1, side: 'sell' }])
    await expect(t.ticket.locator('table.legs tbody tr')).toHaveCount(2)
    // Hold back streaming quotes and move just the bought call across the sold call.
    await a.app.evaluate(({ BrowserWindow }) => {
      const wc = BrowserWindow.getAllWindows()[0].webContents
      const send = wc.send.bind(wc)
      wc.send = (channel, ...args) => {
        if (channel !== 'md:quotes') send(channel, ...args)
      }
      ;(globalThis as any).__quote = send
    })
    const quote = (buy: number) => a.app.evaluate((_e, q) => (globalThis as any).__quote('md:quotes', q), {
      defs: calls.map((symbol, i) => [9000 + i, occToStreamer(symbol)]), ts: Date.now(),
      data: [9000, QF_BID | QF_ASK, buy, buy, 9001, QF_BID | QF_ASK, 1, 1]
    })
    await quote(debit ? 1.1 : 0.9)
    await expect(t.price).toHaveAttribute('placeholder', '0.10')
    const terms = debit ? '0.10 DB' : '0.10 CR'
    await expect(t.review).toContainText(terms)
    await t.review.click()
    await expect(t.send).toContainText(terms)
    await quote(debit ? 0.7 : 1.3)
    await expect(t.price).toHaveAttribute('placeholder', '0.30')
    await expect(t.send).toContainText(terms)
    await quote(debit ? 1.1 : 0.9)
    await expect(t.price).toHaveAttribute('placeholder', '0.10')
    await t.send.click()
    await expect(t.ticket.locator('.ok-box')).toContainText('Sent')
    await quote(debit ? 0.8 : 1.2)
    await expect(t.price).toHaveAttribute('placeholder', '0.20')
    await expect(t.ticket.locator('.ticket-actions')).toContainText('New order')
    await expect(t.ticket.locator('.ticket-actions')).toContainText(terms)
    await expect(t.ticket.locator('.ok-box')).toContainText('Sent')
  })
}

test('10: changing a leg ratio or side drops the net price and its debit or credit', async () => {
  const page = await open()
  const t = ticketOf(page)
  await stageCalls(page, [{ strike: 0, side: 'buy' }, { strike: 1, side: 'sell' }])
  const rows = t.ticket.locator('table.legs tbody tr')
  await expect(rows).toHaveCount(2)
  const mid = t.ticket.getByRole('button', { name: 'Mid', exact: true })
  await expect(t.price).not.toHaveAttribute('placeholder', '0.00')
  await mid.click()
  await expect(t.review).toContainText(' DB · ')
  // 1×20: a credit at any strikes and expiration the simulator's date gives
  await rows.nth(1).locator('input').fill('20')
  await expect(t.price).toHaveValue('')
  await expect(t.review).toContainText(' CR · ')
  await t.review.click()
  await expect(t.ticket.locator('.review-frozen')).toContainText(/Limit \$[\d.,]+ credit/)
  // the other side of the long leg: nothing left of the reviewed price
  await rows.nth(1).locator('select').selectOption('Buy to Open')
  await expect(t.price).toHaveValue('')
  await expect(t.review).toContainText(' DB · ')
})

/** The main process answers symbol lookups only when the test releases them, in the order the test wants. */
async function holdLookups(page: Page, symbols: string[]) {
  const found = await page.evaluate((list) => Promise.all(list.map((s) => (window as any).tasty.resolve(s))), symbols)
  await a.app.evaluate(({ ipcMain }, found) => {
    const held: Record<string, (() => void)[]> = ((globalThis as any).__held = {})
    ipcMain.removeHandler('sym:resolve')
    ipcMain.handle('sym:resolve', (_e, s: string) => new Promise((ok, no) => (held[s] ??= []).push(() => {
      const inst = found.find((i: any) => i.symbol === s)
      inst ? ok(inst) : no(new Error(`Unknown symbol ${s}`))
    })))
  }, found)
  return async (symbol: string) => {
    await expect.poll(() => a.app.evaluate((_e, s) => (globalThis as any).__held[s]?.length ?? 0, symbol)).toBeGreaterThan(0)
    await a.app.evaluate((_e, s) => (globalThis as any).__held[s].splice(0).forEach((f: () => void) => f()), symbol)
  }
}

test('16: Sell, size and price chosen during a symbol lookup are on the new symbol, and nothing older is', async () => {
  const page = await open()
  const t = ticketOf(page)
  const release = await holdLookups(page, ['NVDA'])
  // a closing order for AAPL: Sell 100, GTC
  await panel(page, 'positions').locator('tbody tr', { hasText: /^AAPL/ }).first().getByRole('button', { name: 'Close' }).click()
  await expect(t.review).toContainText('SELL TO CLOSE 100 AAPL')
  await t.tif.selectOption('GTC')
  await pickSymbol(t.ticket, 'NVDA')
  await t.ticket.locator('.side-toggle .sell').click()
  await release('NVDA')
  await expect(t.review).toContainText('SELL 1 NVDA · LMT')
  await expect(t.tif).toHaveValue('Day')

  await pickSymbol(t.ticket, 'NVDA')
  await t.ticket.locator('.side-toggle .sell').click()
  await t.qty.fill('7')
  await t.price.fill('1.25')
  // nothing can be reviewed before the symbol is known, not even with a price typed
  await expect(t.review).toBeDisabled()
  await expect(t.review).toContainText('Looking up NVDA')
  await t.price.press('Enter')
  await release('NVDA')
  await expect(t.review).toContainText('SELL 7 NVDA · LMT 1.25')
  await t.review.click()
  await expect(t.ticket.locator('.review-frozen')).toContainText(/Sell to (Open|Close) 7 NVDA/)
})

test('16: of two symbol lookups only the newest counts, also when the older one answers last', async () => {
  const page = await open()
  const t = ticketOf(page)
  await pickSymbol(t.ticket, 'AAPL')
  await expect(t.review).toContainText(/BUY 1 AAPL · LMT \d/)
  const release = await holdLookups(page, ['NVDA', 'SPY'])
  await pickSymbol(t.ticket, 'NVDA')
  await pickSymbol(t.ticket, 'SPY')
  await t.ticket.locator('.side-toggle .sell').click()
  await t.qty.fill('7')
  await t.price.fill('123.45')
  await release('SPY')
  await expect(t.review).toContainText('SELL 7 SPY · LMT 123.45')
  await release('NVDA')
  await page.waitForTimeout(500) // nothing may happen
  await expect(t.review).toContainText('SELL 7 SPY · LMT 123.45')
  await expect(t.ticket.locator('.symbol-input input')).toHaveValue('SPY')
  await t.review.click()
  await expect(t.ticket.locator('.review-frozen')).toContainText(/Sell to (Open|Close) 7 SPY/)

  // the older one answers first: still nothing of it
  await pickSymbol(t.ticket, 'NVDA')
  await pickSymbol(t.ticket, 'SPY')
  await release('NVDA')
  await page.waitForTimeout(500)
  await expect(t.review).toContainText('Looking up SPY')
  // an order staged meanwhile is newer than the lookup
  await panel(page, 'positions').locator('tbody tr', { hasText: /^AAPL/ }).first().getByRole('button', { name: 'Close' }).click()
  await release('SPY')
  await page.waitForTimeout(500)
  await expect(t.review).toContainText('SELL TO CLOSE 100 AAPL')
  await expect(t.ticket.locator('.symbol-input input')).toHaveValue('AAPL')
})

test('16: the price shown during a symbol lookup is the price reviewed; the old quote cannot fill it', async () => {
  const page = await open()
  const t = ticketOf(page)
  await pickSymbol(t.ticket, 'AAPL')
  await expect(t.review).toContainText(/BUY 1 AAPL · LMT \d/)
  const release = await holdLookups(page, ['NVDA'])
  await pickSymbol(t.ticket, 'NVDA')
  await t.price.fill('999.99')
  const bid = t.ticket.getByRole('button', { name: 'Bid', exact: true })
  await bid.click({ force: true })
  const shown = await t.price.inputValue()
  await release('NVDA')
  await expect(t.ticket.locator('.symbol-input .spinner')).toHaveCount(0)
  await expect(t.review).toContainText(`BUY 1 NVDA · LMT ${shown}`)

  await pickSymbol(t.ticket, 'NVDA')
  for (const name of ['Bid', 'Mid', 'Ask', 'Down one tick', 'Up one tick']) await expect(t.ticket.getByRole('button', { name, exact: true })).toBeDisabled()
  await expect(t.price).toHaveValue('')
  await release('NVDA')
  await expect(bid).toBeEnabled()
})

test('16: after a symbol lookup that fails, the ticket says so and nothing can be reviewed', async () => {
  const page = await open()
  const t = ticketOf(page)
  await pickSymbol(t.ticket, 'AAPL')
  await expect(t.review).toContainText(/BUY 1 AAPL · LMT \d/)
  const release = await holdLookups(page, ['NVDA'])
  await pickSymbol(t.ticket, 'QQQQQ')
  await t.price.fill('5')
  await release('QQQQQ')
  await expect(t.ticket.locator('.error-box')).toContainText('QQQQQ was not loaded: Unknown symbol QQQQQ')
  await expect(t.review).toBeDisabled()
  await pickSymbol(t.ticket, 'NVDA')
  await release('NVDA')
  await expect(t.ticket.locator('.error-box')).toHaveCount(0)
  await expect(t.review).toContainText('BUY 1 NVDA')
  await expect(t.review).toBeEnabled()
})

test('the button says all of what goes out, exits and expiry included, before and after the review and on Quick send', async () => {
  const page = await open()
  const t = ticketOf(page)
  await pickSymbol(t.ticket, 'AAPL')
  await t.type.selectOption('Stop Limit')
  await t.stop.fill('900')
  await t.price.fill('901.25')
  await t.tif.selectOption('GTD')
  await t.ticket.locator('label', { hasText: 'Good until' }).locator('input').fill('2099-12-31')
  const says = (exits: string) => `BUY 1 AAPL · STP LMT 900.00/901.25 · GTD 2099-12-31 · ${exits} · SIM · 5WT00001`
  await t.ticket.getByRole('checkbox', { name: /Attach take-profit/ }).check()
  await expect(t.review).toContainText(says('TP ? GTC / SL ? GTC'))
  await t.ticket.locator('label', { hasText: 'Take profit' }).locator('input').fill('950.5')
  await t.ticket.locator('label', { hasText: 'Stop loss' }).locator('input').fill('800')
  const words = says('TP 950.50 GTC / SL 800.00 GTC')
  await expect(t.review).toContainText(words)
  await t.review.click()
  await expect(t.send).toContainText(words)
  // whole, and in view without a scroll
  const seen = await t.send.evaluate((el) => {
    const [b, v] = [el.getBoundingClientRect(), el.closest('.ticket-body')!.getBoundingClientRect()]
    return { inView: b.top >= v.top && b.bottom <= v.bottom + 0.5, cut: [el, ...el.querySelectorAll('*')].some((x) => x.scrollWidth > x.clientWidth + 1 && x.clientWidth > 0) }
  })
  expect(seen).toEqual({ inView: true, cut: false })

  await page.evaluate(() => (window as any).tasty.updateSettings({ confirmOrders: false }))
  await t.ticket.getByRole('button', { name: 'Edit order' }).click()
  await expect(t.send).toContainText(words)
  await expect(t.review).toHaveCount(0)
})

test('a single option is named whole in the heading, tab, symbol box, review and result, at any ticket width', async () => {
  const page = await open()
  const t = ticketOf(page)
  const box = t.ticket.locator('.symbol-input input')
  const divider = async (by: number) => {
    const r = await page.locator('.dv-groupview', { has: page.locator('[data-panel="ticket"]') }).first().evaluate((g) => g.getBoundingClientRect().toJSON())
    await page.mouse.move(r.left, r.top + r.height / 2)
    await page.mouse.down()
    await page.mouse.move(r.left + by, r.top + r.height / 2, { steps: 6 })
    await page.mouse.up()
    return page.locator('.dv-groupview', { has: page.locator('[data-panel="ticket"]') }).first().evaluate((g) => Math.round(g.getBoundingClientRect().width))
  }
  const [code] = await stageCalls(page, [{ strike: 0, side: 'buy' }], true, 1.5)
  const [, yy, mm, dd, strike] = /^SPY +(\d\d)(\d\d)(\d\d)C(\d{8})$/.exec(code!)!
  const name = `SPY ${mm}/${dd}/${yy} ${Number(strike) / 1000}C`
  const heading = t.ticket.locator('.qs-name b')
  for (const by of [-250, 120, 120, 120, 500]) {
    const width = await divider(by)
    await expect(heading).toHaveText(name)
    await expect(box).toHaveValue(name)
    for (const l of [heading, box]) expect(await l.evaluate((el) => el.scrollWidth - el.clientWidth), `cut at ${width}`).toBeLessThanOrEqual(0)
  }
  await expect(page.locator('.dv-tab', { hasText: 'Ticket' })).toContainText(name)
  // Enter on the name keeps the option, not a search for its words
  await box.press('Enter')
  await expect(t.ticket.locator('.symbol-input .spinner')).toHaveCount(0)
  await expect(t.ticket.locator('.symbol-input .search-err')).toHaveCount(0)
  await expect(heading).toHaveText(name)
  await expect(box).toHaveValue(name)

  await t.price.fill('1.5')
  await expect(t.review).toContainText(`BUY 1 ${name} · LMT 1.50`)
  await t.review.click()
  await expect(t.ticket.locator('.review-frozen')).toContainText(`Buy to Open 1 ${name}`)
  await expect(t.ticket).not.toContainText(/\d{6}C\d{8}/)
  // shown with two decimals and by name, sent as the same number and contract
  await t.send.click()
  await expect(t.ticket.locator('.ok-box, .error-box')).toBeVisible()
  const sent = await page.evaluate(async () => {
    const i = (await (window as any).tasty.intents()).find((i: any) => i.dispatch !== undefined)
    return { price: i.request.price, symbols: i.request.legs.map((l: any) => l.symbol) }
  })
  expect(sent).toEqual({ price: '1.5', symbols: [code] })
})

test('a quote in 1/32 shows every decimal that a click on it fills in', async () => {
  const page = await open()
  const t = ticketOf(page)
  await pickSymbol(t.ticket, '/ZB')
  const cell = (name: string) => t.ticket.locator('.qs-cell', { hasText: name }).locator('b')
  await expect(cell('Bid')).toHaveText(/^\d+\.\d{2,}$/)
  let long = 0
  await expect(async () => {
    for (const side of ['Bid', 'Ask']) {
      // one read of both, so that no newer quote comes between them
      const [shown, filled] = await t.ticket.evaluate(async (el, side) => {
        const cell = [...el.querySelectorAll('.qs-cell')].find((c) => c.querySelector('span')!.textContent === side)!
        const before = cell.querySelector('b')!.textContent
        ;[...el.querySelectorAll('button')].find((b) => b.textContent === side)!.click()
        await new Promise((ok) => requestAnimationFrame(() => requestAnimationFrame(ok)))
        const after = cell.querySelector('b')!.textContent
        return before === after ? [after, el.querySelector<HTMLInputElement>('.price-row input')!.value] : []
      }, side)
      if (!shown) continue
      expect(filled).toBe(shown)
      if (/\.\d{3,}$/.test(shown)) long++
    }
    expect(long).toBeGreaterThan(2)
  }).toPass({ timeout: 20_000, intervals: [150] })
  for (const name of ['Bid', 'Ask', 'Last']) expect(await cell(name).evaluate((b) => b.scrollWidth - b.clientWidth)).toBeLessThanOrEqual(0)

  // in the smallest desk too, and with the ticket as narrow as it gets; the last price always has all five decimals
  await (await a.app.browserWindow(page)).evaluate((w) => w.setBounds({ x: 0, y: 0, width: 720, height: 480 }))
  const group = page.locator('.dv-groupview').filter({ has: page.locator('[data-panel="ticket"]') })
  const width = async () => (await group.boundingBox())!.width
  await expect.poll(width).toBeLessThan(200)
  const whole = () =>
    t.ticket.locator('.quote-strip').evaluate((strip) =>
      [...strip.querySelectorAll<HTMLElement>('.qs-cell b')].filter((b) => {
        b.style.letterSpacing = '0.02em' // letters are wider on macOS
        const cut = b.scrollWidth > b.clientWidth
        b.style.letterSpacing = ''
        return cut
      }).map((b) => `${b.textContent} ${b.clientWidth} of ${b.scrollWidth}`)
    )
  await expect(cell('Last')).toHaveText(/^\d+\.\d{5}$/)
  expect(await whole(), 'smallest desk').toEqual([])
  const box = (await group.boundingBox())!
  await page.mouse.move(box.x, box.y + 200)
  await page.mouse.down()
  await page.mouse.move(box.x + 100, box.y + 200, { steps: 5 })
  await page.mouse.up()
  await expect.poll(width).toBe(160)
  await expect(cell('Last')).toHaveText(/^\d+\.\d{5}$/)
  expect(await whole(), 'narrowest ticket').toEqual([])
})

test('the last price has the decimals of its quote, and no number runs into the next', async () => {
  const page = await open()
  const t = ticketOf(page)
  await stageCalls(page, [{ strike: 0, side: 'buy' }])
  const cell = (name: string) => t.ticket.locator('.qs-cell', { hasText: name }).locator('b')
  // the simulator's option trades have eight decimals; its quotes have two
  await expect(cell('Bid')).toHaveText(/^\d+\.\d\d$/)
  await expect(cell('Last')).toHaveText(/^\d+\.\d\d$/)
  for (let n = 0; n < 5; n++) {
    await page.waitForTimeout(150)
    expect(await cell('Last').textContent()).toMatch(/^\d+\.\d\d$/)
  }
  const last = await cell('Last').textContent()
  await expect(cell('Last')).toHaveAttribute('title', last!)

  const over = await t.ticket.locator('.quote-strip').evaluate((strip) => {
    const cells = [...strip.querySelectorAll('.qs-cell')]
    return cells.flatMap((c, n) => {
      const b = c.querySelector('b')!
      b.textContent = '123456789012.12345678'
      const next = cells[n + 1]
      const end = getComputedStyle(b).overflowX === 'visible' ? b.getBoundingClientRect().left + b.scrollWidth : b.getBoundingClientRect().right
      const edge = next && next.getBoundingClientRect().left > c.getBoundingClientRect().left ? next.getBoundingClientRect().left : strip.getBoundingClientRect().right
      return end > edge ? [`${c.textContent} ends ${end - edge} px too far`] : []
    })
  })
  expect(over).toEqual([])
})

test('a price the ticket fills in has the decimals of a quote', async () => {
  const page = await open()
  const t = ticketOf(page)
  await stageCalls(page, [{ strike: 0, side: 'buy' }], true, 498.1)
  await expect(t.price).toHaveValue('498.10')
  await expect(t.review).toContainText('LMT 498.10')
  await pickSymbol(t.ticket, 'AAPL')
  await expect(t.price).toHaveAttribute('placeholder', /^\d+\.\d{2}$/)
  // several quotes, so that one ending in 0 is among them
  for (let n = 0; n < 12; n++) {
    await t.ticket.getByRole('button', { name: ['Bid', 'Ask', 'Mid'][n % 3], exact: true }).click()
    await expect(t.price).toHaveValue(/^\d+\.\d{2}$/)
    await page.waitForTimeout(100)
  }
})

test('the result follows the order through every price change, wherever it was made, and says cancelled only once nothing works', async () => {
  test.slow()
  const page = await open()
  const t = ticketOf(page)
  const phone = await pairPhone(a.server, 'all')
  const accountNumber = '5WT00001'
  const ok = t.ticket.locator('.ok-box')
  /** The number of the order that works now, as the ticket says it. */
  const now = async () => /#(\d+)/.exec((await ok.textContent())!)![1]!
  const change = async (orderId: string, price: number) => {
    const i = await phone.call('orders.preview', { accountNumber, operation: 'replace', orderId, changes: { orderType: 'Limit', timeInForce: 'Day', price, priceEffect: 'Debit' }, clientRequestId: crypto.randomUUID() })
    expect((await phone.submitIntent({ intentId: i.id, accountNumber })).outcome).toBe('accepted')
  }
  try {
    for (const bracket of [false, true]) {
      if (!bracket) await pickSymbol(t.ticket, 'AAPL')
      await expect(t.ticket.locator('.legs')).toContainText('AAPL')
      await t.price.fill('1.01')
      if (bracket) {
        await t.ticket.getByLabel(/OTOCO/).check()
        await t.ticket.locator('label', { hasText: /take profit/i }).locator('input').fill('900')
        await t.ticket.locator('label', { hasText: /stop loss/i }).locator('input').fill('0.5')
      }
      await t.review.click()
      await t.send.click()
      await expect(ok).toHaveText(/^Sent #\d+ · Live$/)
      const first = await now()
      // from this app, in Orders
      await showTab(page, 'Orders')
      const orders = panel(page, 'orders')
      await orders.locator('tbody tr .clickable', { hasText: '1.01' }).first().click()
      await orders.locator('.inline-num').fill('1.02')
      await orders.locator('.inline-num').press('Enter')
      await orders.getByRole('button', { name: /^Send change/ }).click()
      await expect(ok).toHaveText(new RegExp(`^Changed to 1\\.02 · Live · order #\\d+, was #${first}$`))
      // and from another device
      const second = await now()
      await change(second, 1.03)
      await expect(ok).toHaveText(new RegExp(`^Changed to 1\\.03 · Live · order #\\d+, was #${second}, #${first}$`))
      await phoneCancels(phone, await now())
      await expect(t.ticket.locator('.warn-box')).toContainText('Changed to 1.03 · Cancelled')
      await t.ticket.getByRole('button', { name: 'New order' }).click()
    }
  } finally {
    phone.close()
  }
})

test('a bracket exit changed on another device after the entry filled is on the ticket, beside the result of the entry', async () => {
  const page = await open()
  const t = ticketOf(page)
  const phone = await pairPhone(a.server, 'all')
  const accountNumber = '5WT00001'
  const ok = t.ticket.locator('.ok-box')
  const live = (price: number) => page.evaluate(async (p) => (await window.tasty.accountSnapshot()).orders.find((o) => o.price === p && o.status === 'Live')?.id, price)
  try {
    await pickSymbol(t.ticket, 'MSFT')
    await t.price.fill('600')
    await t.ticket.getByLabel(/OTOCO/).check()
    await t.ticket.locator('label', { hasText: /take profit/i }).locator('input').fill('900')
    await t.ticket.locator('label', { hasText: /stop loss/i }).locator('input').fill('300')
    await t.review.click()
    await t.send.click()
    await expect(ok).toHaveText(/^Sent #\d+ · Filled$/)
    await expect.poll(() => live(900)).toBeTruthy()
    const orderId = (await live(900))!
    const i = await phone.call('orders.preview', { accountNumber, operation: 'replace', orderId, changes: { orderType: 'Limit', timeInForce: 'GTC', price: 905, priceEffect: 'Credit' }, clientRequestId: crypto.randomUUID() })
    expect((await phone.submitIntent({ intentId: i.id, accountNumber })).outcome).toBe('accepted')
    await expect(ok).toHaveText(new RegExp(`^Sent #\\d+ · FilledTake profit: Changed to 905\\.00 · Live · order #\\d+, was #${orderId}$`))
  } finally {
    phone.close()
  }
})

/** Click the middle of a box, as a hand does, and type. */
async function typeInto(page: Page, box: Locator, text: string) {
  await box.click()
  await page.keyboard.type(text)
}

/** Roll the wheel over a box that has the focus. */
async function wheelOver(page: Page, box: Locator) {
  await box.click()
  for (let n = 0; n < 6; n++) await page.mouse.wheel(0, 40)
  for (let n = 0; n < 30; n++) await page.mouse.wheel(0, 4)
  await page.waitForTimeout(300)
}

test('Quantity: a click and typing replace the number, the wheel scrolls the ticket, and what is no quantity is refused', async () => {
  const page = await open()
  const t = ticketOf(page)
  await a.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setSize(900, 600))
  await page.waitForFunction(() => window.innerHeight <= 600)
  await pickSymbol(t.ticket, 'AAPL')
  await expect(t.review).toContainText('AAPL')
  await t.price.fill('1')
  for (const n of ['1', '5', '12']) {
    await typeInto(page, t.qty, n)
    await expect(t.qty).toHaveValue(n)
    await expect(t.review).toContainText(new RegExp(`BUY TO CLOSE ${n} AAPL|BUY ${n} AAPL`))
    await t.price.click()
  }
  // clicked twice, or again while still in the box: the number is replaced too
  await t.qty.click()
  await t.qty.click()
  await page.keyboard.type('3')
  await expect(t.qty).toHaveValue('3')
  await typeInto(page, t.qty, '30')
  await expect(t.qty).toHaveValue('30')
  // the arrows still put a cursor in it
  await page.keyboard.press('ArrowLeft')
  await page.keyboard.type('5')
  await expect(t.qty).toHaveValue('350')
  await typeInto(page, t.qty, '30')

  // the wheel, on a reviewed order: the number, the review and the button stay, and the ticket scrolls
  await t.review.click()
  await expect(t.send).toContainText(/30 AAPL/)
  const body = t.ticket.locator('.ticket-body')
  await body.evaluate((el) => el.scrollTo(0, 0))
  await wheelOver(page, t.qty)
  await expect(t.qty).toHaveValue('30')
  await expect(t.send).toContainText(/30 AAPL/)
  expect(await body.evaluate((el) => el.scrollTop)).toBeGreaterThan(0)

  // up and down step it, and the next key replaces
  await t.qty.press('ArrowUp')
  await expect(t.qty).toHaveValue('31')
  await page.keyboard.type('4')
  await expect(t.qty).toHaveValue('4')
  await t.qty.press('ArrowDown')
  await expect(t.qty).toHaveValue('3')
  // also after a step that could not go lower
  await typeInto(page, t.qty, '1')
  await t.qty.press('ArrowDown')
  await expect(t.qty).toHaveValue('1')
  await page.keyboard.type('5')
  await expect(t.qty).toHaveValue('5')

  // empty stays empty, and nothing is guessed
  for (const [bad, why] of [['', 'Enter a quantity'], ['1e3', 'Enter a valid quantity'], ['-5', 'Enter a valid quantity'], ['0x10', 'Enter a valid quantity'], ['1,000', 'Enter a valid quantity'], ['0', 'Enter a valid quantity']] as const) {
    await t.qty.click()
    if (bad) await page.keyboard.type(bad)
    else await page.keyboard.press('Backspace')
    await expect(t.qty).toHaveValue(bad)
    await expect(t.review).toBeDisabled()
    await expect(t.review).toContainText(why)
    await page.keyboard.press('Enter')
    await t.price.click()
  }
  // a part of a share is a quantity, a part of a contract is not
  await typeInto(page, t.qty, '1.5')
  await expect(t.review).toContainText('1.5 AAPL')
  await expect(t.review).toBeEnabled()
  await stageCalls(page, [{ strike: 0, side: 'buy' }])
  await expect(t.review).toContainText('BUY 1 SPY')
  await typeInto(page, t.qty, '1.5')
  await expect(t.review).toBeDisabled()
  await expect(t.review).toContainText('Enter a whole quantity')
})

test('Leg ratio: a click and typing replace it, the wheel leaves it alone, and it can be empty', async () => {
  const page = await open()
  const t = ticketOf(page)
  await stageCalls(page, [{ strike: 0, side: 'buy' }, { strike: 1, side: 'sell' }])
  const ratio = t.ticket.locator('table.legs tbody tr').nth(1).locator('input')
  await typeInto(page, ratio, '2')
  await expect(ratio).toHaveValue('2')
  await ratio.press('Backspace')
  await expect(ratio).toHaveValue('')
  await expect(t.review).toBeDisabled()
  await expect(t.review).toContainText('Enter a whole ratio for each leg')
  await page.keyboard.type('2')
  await expect(ratio).toHaveValue('2')
  await wheelOver(page, ratio)
  await expect(ratio).toHaveValue('2')
  await t.price.fill('0.5')
  await t.review.click()
  await expect(t.ticket.locator('.review-frozen')).toContainText('Sell to Open 2 ')
  for (const bad of ['1e1', '-3', '1.5']) {
    await typeInto(page, ratio, bad)
    await expect(ratio).toHaveValue(bad)
    await expect(t.review).toBeDisabled()
    await t.price.click()
  }
})

test('a click on the words or the space around Price effect and Limit price changes neither', async () => {
  const page = await open()
  const t = ticketOf(page)
  await stageCalls(page, [{ strike: 0, side: 'sell' }, { strike: 1, side: 'buy' }])
  await t.ticket.getByRole('button', { name: 'Mid', exact: true }).click()
  await t.review.click()
  await expect(t.send).toContainText(' CR · ')
  const said = await t.send.textContent()
  const price = await t.price.inputValue()
  for (const name of ['Price effect', 'Limit price']) {
    const words = t.ticket.locator('.form-grid').getByText(name)
    await words.click()
    await words.click()
    // the space right of the words
    const row = (await words.locator('xpath=ancestor-or-self::*[parent::*[contains(@class,"form-grid")]]').boundingBox())!
    await page.mouse.click(row.x + row.width - 2, row.y + 4)
    await expect(t.price).toHaveValue(price)
    expect(await t.send.textContent()).toBe(said)
  }
  // a screen reader names both
  await expect(t.ticket.getByRole('textbox', { name: 'Limit price' })).toHaveValue(price)
  await expect(t.ticket.getByRole('group', { name: 'Price effect' }).getByRole('button')).toHaveText(['Debit', 'Credit'])
})

test('stop trigger, take profit and stop loss: a click and typing replace the price, and only a plain price is one', async () => {
  const page = await open()
  const t = ticketOf(page)
  await pickSymbol(t.ticket, 'MSFT')
  await expect(t.review).toContainText('MSFT')
  await t.type.selectOption('Stop Limit')
  await t.price.fill('900')
  await expect(t.review).toContainText('Enter a stop trigger')
  await t.stop.fill('890')
  await typeInto(page, t.stop, '895')
  await expect(t.stop).toHaveValue('895')
  await expect(t.review).toContainText('895')
  for (const bad of ['0', '8e2', '-1']) {
    await t.stop.fill(bad)
    await expect(t.review).toBeDisabled()
    await expect(t.review).toContainText('Enter a valid stop trigger')
  }
  await t.type.selectOption('Limit')
  await t.ticket.getByRole('checkbox', { name: /Attach take-profit/ }).check()
  for (const [name, bad] of [['Take profit', '1e3'], ['Stop loss', '0x10']] as const) {
    const box = t.ticket.getByLabel(name)
    await box.fill('950')
    await typeInto(page, box, '960')
    await expect(box).toHaveValue('960')
    await box.fill(bad)
    await expect(t.review).toBeDisabled()
    await expect(t.review).toContainText(`Enter a valid ${name.toLowerCase()}`)
    // a space is none
    await box.fill(' ')
    await expect(t.review).toBeEnabled()
  }
  // the date of a GTD order is no number box, and the wheel leaves it alone too
  await t.tif.selectOption('GTD')
  const date = t.ticket.locator('input[type="date"]')
  await date.fill('2027-03-15')
  await wheelOver(page, date)
  await expect(date).toHaveValue('2027-03-15')
})

test('settings and chart: a number is replaced by typing, left alone by the wheel, and only a plain number counts', async () => {
  const page = await open()
  const chart = panel(page, 'chart')
  await pickSymbol(chart, 'SPY')
  await chart.locator('.ind-btn').click()
  await chart.locator('.ind-filter').fill('SMA')
  await chart.locator('.ind-list button').first().click()
  const params = chart.locator('.ind-params')
  if (!(await params.count())) await chart.getByRole('button', { name: /^Edit / }).first().click()
  const length = params.locator('input.num').first()
  const was = await length.inputValue()
  await wheelOver(page, length)
  await expect(length).toHaveValue(was)
  await typeInto(page, length, '34')
  await expect(length).toHaveValue('34')
  await expect(chart.locator('.ind-head').first()).toContainText('34')
  await length.press('ArrowUp')
  await expect(chart.locator('.ind-head').first()).toContainText('35')
  await length.fill('1e2')
  await expect(chart.locator('.ind-head').first()).toContainText('35')
  await length.blur()
  await expect(length).toHaveValue('35')
  await chart.locator('.ind-btn').click()

  await page.locator('.agents-btn').click()
  const cap = page.locator('input[name="agent-max-notional"]')
  const before = await cap.inputValue()
  await typeInto(page, cap, '1e9')
  await cap.press('Enter')
  await expect(cap).toHaveValue(before)
  await typeInto(page, cap, '750')
  await cap.press('Enter')
  await expect(cap).toHaveValue('750')
  await expect.poll(() => page.evaluate(async () => (await (window as any).tasty.agentStatus()).settings.maxNotional)).toBe(750)
})
