import { expect, test, type Page } from '@playwright/test'
import { expectConnected, launch, panel, pickSymbol, type Launched } from './app'

// The ticket never keeps a price, size or side from something else
// (order-safety round 3, findings 9, 10 and 16), against a simulator server.

let a: Launched
test.afterEach(async () => {
  await a?.close()
})

/** Launch, connect, and close the Server dialog if it opened before the pairing link was used (slow machines). */
async function open(): Promise<Page> {
  a = await launch()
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
  const page = await open()
  await page.locator('.dv-actions button[title="Add panel"]').first().click()
  await page.locator('.add-menu').getByText('Option Chain').click()
  const chain = panel(page, 'chain')
  await pickSymbol(chain, 'SPY')
  const canvas = chain.locator('canvas.grid-canvas')
  await expect.poll(() => canvas.evaluate((el: any) => el.__grid?.getRow(3)?.cAsk ?? '')).toMatch(/\d/)
  const box = (await canvas.boundingBox())!
  const pt = (await canvas.evaluate((el: any) => el.__grid?.cellPoint(3, 'cAsk'))) as { x: number; y: number }
  const t = ticketOf(page)
  await page.mouse.click(box.x + pt.x, box.y + pt.y)
  await expect(t.ticket.locator('.legs')).toContainText(/SPY .*C/)
  await expect(t.price).toHaveValue(/\d/)
  await a.server.stop()
  await expect(page.locator('.statusbar .conn', { hasText: 'Server' })).not.toHaveClass(/conn-connected/, { timeout: 30_000 })
  const other = (await canvas.evaluate((el: any) => el.__grid?.cellPoint(4, 'cAsk'))) as { x: number; y: number }
  await page.mouse.click(box.x + other.x, box.y + other.y)
  await expect(t.price).toHaveValue('')
  await expect(t.price).toHaveAttribute('placeholder', '0.00')
  await expect(t.review).toBeDisabled()
  await expect(t.review).toContainText(/Waiting/)
  // a limit the user types stays
  await t.price.fill('1.25')
  await page.waitForTimeout(500)
  await expect(t.price).toHaveValue('1.25')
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
  await expect(t.review).toContainText('SELL 100 AAPL')
  // the linked symbol changes
  await pickSymbol(panel(page, 'chart'), 'SPY')
  await expect(t.ticket.locator('.legs')).toContainText('SPY')
  await expect(t.qty).toHaveValue('1')
  await expect(t.type).toHaveValue('Limit')
  await expect(t.tif).toHaveValue('Day')
  await expect(t.review).toContainText('BUY 1 SPY')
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
  await expect(t.review).toContainText('SELL 100 AAPL')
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
