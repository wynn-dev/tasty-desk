import { expect, test, type Page } from '@playwright/test'
import { expectConnected, launch, panel, pickSymbol, placeOrder, type Launched, type LaunchOptions } from './app'
import { startSimServer, type SimServer } from '../scripts/sim-server.mjs'

// The everyday handling of the ticket: a new order starts with the size last
// sent of its kind, the arrow keys step every number, and a bracket says what
// it makes and loses. None of it may change an order that is being made.

let a: Launched
let server: SimServer | undefined
test.afterEach(async () => {
  await a?.close()
  await server?.stop()
  server = undefined
})

async function open(opts?: LaunchOptions): Promise<Page> {
  a = await launch(opts)
  await expectConnected(a.page)
  return a.page
}

const ticketOf = (page: Page) => {
  const ticket = panel(page, 'ticket')
  const label = (text: string) => ticket.locator('label', { hasText: text })
  return {
    ticket,
    qty: label('Quantity').locator('input'),
    size: label('Quantity').locator('span'),
    price: ticket.locator('.price-row input'),
    type: label('Order type').locator('select'),
    tif: label('Time in force').locator('select'),
    trigger: label('Stop trigger').locator('input'),
    bracket: ticket.getByRole('checkbox', { name: /take-profit/i }),
    tp: ticket.getByLabel('Take profit'),
    sl: ticket.getByLabel('Stop loss'),
    /** what the exits are worth, beside their boxes */
    worth: ticket.locator('.exits .exit-worth'),
    side: (name: 'Buy' | 'Sell') => ticket.getByRole('button', { name, exact: true }),
    review: ticket.getByRole('button', { name: 'Review' }),
    send: ticket.getByRole('button', { name: /^Send/ }),
    sent: ticket.getByRole('button', { name: 'New order' })
  }
}
type Ticket = ReturnType<typeof ticketOf>

/** A chain click: legs of one contract each, no size chosen. */
const clickCalls = (page: Page, legs: { strike: number; side: 'buy' | 'sell' }[], replace = true) =>
  page.evaluate(
    async ({ legs, replace }) => {
      const t = (window as any).tasty
      const chain = await t.chain(await t.resolve('SPY'))
      const exp = chain.expirations[1]
      const at = (l: { strike: number }) => exp.strikes[Math.floor(exp.strikes.length / 2) + l.strike]
      t.stage({
        color: 'red',
        replace,
        usualSize: true,
        legs: legs.map((l) => ({ instrument: { symbol: at(l).call, streamerSymbol: at(l).callStreamer, instrumentType: chain.instrumentType, underlying: 'SPY', tickSizes: exp.tickSizes ?? chain.tickSizes, multiplier: 100 }, side: l.side, ratio: 1 }))
      })
    },
    { legs, replace }
  )

const pick = async (t: Ticket, symbol: string) => {
  await pickSymbol(t.ticket, symbol)
  await expect(t.ticket.locator('.legs')).toContainText(symbol)
}
/** Review and send what the ticket holds, at a price that does not fill. */
async function send(t: Ticket, size: string, price: string) {
  await t.qty.fill(size)
  await t.price.fill(price)
  await t.review.click()
  await t.send.click()
  await expect(t.sent).toBeVisible()
}

test('a new order starts with the size last sent of its kind, Day, also after a restart', async () => {
  server = await startSimServer()
  let page = await open({ server })
  let t = ticketOf(page)
  await pick(t, 'MSFT')
  await expect(t.qty).toHaveValue('1')
  await expect(t.size).toHaveText('Quantity')
  await t.tif.selectOption('GTC')
  await send(t, '40', '2')

  // the size is there with the draft, said to be the last one, and in what Review says
  await pick(t, 'NVDA')
  await expect(t.qty).toHaveValue('40')
  await expect(t.size).toHaveText('Quantity as last sent')
  await expect(t.tif).toHaveValue('Day')
  await expect(t.review).toContainText('BUY 40 NVDA')
  // a typed size is the trader's: no longer a suggestion, and only a sent one is the next
  await t.qty.fill('7')
  await expect(t.size).toHaveText('Quantity')
  await t.review.click()
  await expect(t.send).toContainText('BUY 7 NVDA')
  await pick(t, 'QQQ')
  await expect(t.qty).toHaveValue('40')

  // an option is another kind, a spread is options
  await clickCalls(page, [{ strike: 0, side: 'buy' }])
  await expect(t.ticket.locator('.legs')).toContainText('SPY')
  await expect(t.qty).toHaveValue('1')
  await send(t, '3', '0.05')
  await clickCalls(page, [{ strike: 1, side: 'buy' }, { strike: 2, side: 'sell' }])
  await expect(t.qty).toHaveValue('3')
  await expect(t.review).toContainText('BUY 3 SPY')
  // every future has its own: ten /MES are one /ES, so /ES starts at one
  await pick(t, '/MES')
  await expect(t.qty).toHaveValue('1')
  await send(t, '10', '5000')
  await expect(t.ticket.locator('.ok-box')).toContainText('Sent')
  await pick(t, '/ES')
  await expect(t.qty).toHaveValue('1')
  await expect(t.size).toHaveText('Quantity')
  await expect(t.review).toContainText('BUY 1 /ES')
  await pick(t, '/MES')
  await expect(t.qty).toHaveValue('10')
  await expect(t.size).toHaveText('Quantity as last sent')

  await a.close({ keepHome: true, keepServer: true })
  page = await open({ server, home: a.home })
  t = ticketOf(page)
  await pick(t, 'IWM')
  await expect(t.qty).toHaveValue('40')
  await clickCalls(page, [{ strike: 0, side: 'buy' }])
  await expect(t.ticket.locator('.legs')).toContainText('SPY')
  await expect(t.qty).toHaveValue('3')
})

test('the usual size never comes from an order that closed, was refused, or may not have gone out', async () => {
  server = await startSimServer({ env: { TDSRV_SIM_FAULTS: JSON.stringify([{ on: 'submit', kind: 'fail-before' }]), TDSRV_SIM_RECONCILE: '600000,600000' } })
  const page = await open({ server })
  const t = ticketOf(page)
  // unknown
  await pick(t, 'MSFT')
  await send(t, '60', '2')
  await expect(t.ticket).toContainText('Outcome unknown')
  await pick(t, 'NVDA')
  await expect(t.qty).toHaveValue('1')
  // reviewed, and left at that
  await t.qty.fill('70')
  await t.price.fill('2')
  await t.review.click()
  await expect(t.send).toBeVisible()
  await pick(t, 'QQQ')
  await expect(t.qty).toHaveValue('1')
  // refused in review
  await t.qty.fill('80')
  await t.price.fill('2')
  await t.ticket.locator('label', { hasText: 'Action' }).locator('select').selectOption('Sell to Close')
  await t.review.click()
  await expect(t.ticket.locator('.review.bad')).toBeVisible()
  await pick(t, 'NVDA')
  await expect(t.qty).toHaveValue('1')
  // a close is as big as the position was
  await panel(page, 'positions').locator('tbody tr', { hasText: /^AAPL/ }).first().getByRole('button', { name: 'Close' }).click()
  await expect(t.qty).toHaveValue('100')
  await send(t, '100', '900')
  await expect(t.ticket.locator('.ok-box')).toContainText('Sent')
  await pick(t, 'MSFT')
  await expect(t.qty).toHaveValue('1')
  // and the first one that opens and is sent
  await pick(t, 'NVDA')
  await send(t, '20', '2')
  await expect(t.ticket.locator('.ok-box')).toContainText('Sent')
  await pick(t, 'QQQ')
  await expect(t.qty).toHaveValue('20')
})

test('an order being made keeps its size while another ticket sends one', async () => {
  const page = await open()
  const t = ticketOf(page)
  await pick(t, 'NVDA')
  await expect(t.qty).toHaveValue('1')
  const next = a.app.waitForEvent('window')
  await page.evaluate(() => window.tasty.popout({ component: 'ticket', params: { link: 'purple' } }, 200, 200))
  const other = ticketOf(await next)
  await pick(other, 'MSFT')
  await send(other, '50', '2')
  // not one that is filled in, not one that is reviewed
  await t.price.fill('2')
  await t.side('Sell').click()
  await t.side('Buy').click()
  await expect(t.qty).toHaveValue('1')
  await t.review.click()
  await expect(t.send).toContainText('BUY 1 NVDA')
  await pick(other, 'QQQ')
  await expect(other.qty).toHaveValue('50')
  await send(other, '60', '2')
  await expect(t.send).toContainText('BUY 1 NVDA')
  await expect(t.qty).toHaveValue('1')
  await pick(t, 'QQQ')
  await expect(t.qty).toHaveValue('60')
})

test('the usual size closes no more than is held, is not guessed for an unknown symbol, and passes to no other kind', async () => {
  const page = await open()
  const t = ticketOf(page)
  await pick(t, 'MSFT')
  await send(t, '250', '2')
  await pick(t, 'AAPL') // 100 held
  await expect(t.qty).toHaveValue('250')
  await t.side('Sell').click()
  await expect(t.review).toContainText('SELL TO CLOSE 100 AAPL')
  await expect(t.size).toHaveText('Quantity all you hold')
  await t.side('Buy').click()
  await expect(t.qty).toHaveValue('250')
  // typed: the side leaves it alone
  await t.qty.fill('30')
  await t.side('Sell').click()
  await expect(t.qty).toHaveValue('30')

  // shares are not contracts: an option added to 250 shares is no order for 250 of both
  await pick(t, 'NVDA')
  await expect(t.qty).toHaveValue('250')
  await clickCalls(page, [{ strike: 0, side: 'buy' }], false)
  await expect(t.ticket.locator('table.legs tbody tr')).toHaveCount(2)
  await expect(t.qty).toHaveValue('1')

  // until the lookup says what it is, there is no size, and one that is typed stays
  const mes = await page.evaluate(() => window.tasty.resolve('/MES'))
  await a.app.evaluate(({ ipcMain }, found) => {
    ipcMain.removeHandler('sym:resolve')
    ipcMain.handle('sym:resolve', () => new Promise((ok) => ((globalThis as any).__answer = () => ok(found))))
  }, mes)
  const answer = () => a.app.evaluate(() => (globalThis as any).__answer())
  for (const typed of ['', '4']) {
    await pickSymbol(t.ticket, '/MES')
    await expect(t.review).toContainText('Looking up /MES')
    await expect(t.qty).toHaveValue('')
    await expect(t.qty).not.toHaveAttribute('aria-invalid', 'true')
    if (typed) await t.qty.fill(typed)
    await answer()
    await expect(t.ticket.locator('.legs')).toContainText('Micro E-mini')
    await expect(t.qty).toHaveValue(typed || '1')
  }
})

/** AAPL sold elsewhere, and the account sure of what is left: the fill and the position are two reports, and the ticket drops a review for each of them. */
async function sellElsewhere(page: Page, quantity: number) {
  const { intent } = await placeOrder(page, { orderType: 'Market', timeInForce: 'Day', legs: [{ instrumentType: 'Equity', symbol: 'AAPL', quantity, action: 'Sell to Close' }] })
  await expect
    .poll(() =>
      page.evaluate(async (id) => {
        const { orders, positions } = await window.tasty.accountSnapshot()
        return orders.find((o) => o.id === id)?.status === 'Filled' && !positions.find((p) => p.symbol === 'AAPL')?.stale
      }, intent.broker?.orderId)
    )
    .toBe(true)
}

test('"all you hold" is true or not said, and a change of what is held is said before anything can be sent', async () => {
  const page = await open()
  const t = ticketOf(page)
  const notice = t.ticket.locator('.ticket-notice')
  const sells = (quantity: number) => sellElsewhere(page, quantity)
  const sent = () => page.evaluate(async () => (await window.tasty.intents()).filter((i) => i.dispatch !== undefined).length)
  await pick(t, 'MSFT')
  await send(t, '250', '2')
  await pick(t, 'AAPL') // 100 held
  await t.side('Sell').click()
  await expect(t.qty).toHaveValue('100')
  await expect(t.size).toHaveText('Quantity all you hold')
  await expect(notice).toHaveCount(0)

  // sold elsewhere: the size nobody typed follows, and says so
  await sells(40)
  await expect(t.qty).toHaveValue('60')
  await expect(t.size).toHaveText('Quantity all you hold')
  await expect(notice).toContainText('Your AAPL position changed: the quantity is now 60.')
  await expect(t.review).toContainText('SELL TO CLOSE 60 AAPL')

  // reviewed on 60, and then 50 are held: that review cannot be sent
  await t.price.fill('900')
  await t.review.click()
  await expect(t.send).toContainText('60 AAPL')
  await expect(notice).toHaveCount(0)
  await sells(10)
  await expect(notice).toContainText('Your AAPL position changed: check the quantity and review again.')
  await expect(t.send).toHaveCount(0)
  const before = await sent()
  await t.qty.focus()
  await page.keyboard.press('Meta+Enter')
  await page.waitForTimeout(400)
  expect(await sent()).toBe(before)
  // what was reviewed is the trader's by now: it stays, without the words
  await expect(t.qty).toHaveValue('60')
  await expect(t.size).toHaveText('Quantity')

  // so does a typed one, reviewed or not
  await t.qty.fill('30')
  await sells(5)
  await expect(panel(page, 'positions').locator('tbody tr', { hasText: /^AAPL/ }).first()).toContainText('45')
  await expect(t.qty).toHaveValue('30')
  await t.review.click()
  await expect(t.send).toContainText('30 AAPL')
  await sells(5)
  await expect(notice).toContainText('review again')
  await expect(t.qty).toHaveValue('30')
  // and the order can go once it is reviewed on what is held now
  await t.review.click()
  await t.send.click()
  await expect(t.sent).toBeVisible()
  await expect(notice).toHaveCount(0)
})

test('an edit of the ticket is not said to be a change of the position, and a notice names no quantity that is gone', async () => {
  const page = await open()
  const t = ticketOf(page)
  const notice = t.ticket.locator('.ticket-notice')
  const sells = (quantity: number) => sellElsewhere(page, quantity)
  const review = async () => {
    await t.price.fill('900')
    await t.review.click()
    await expect(t.send).toBeVisible()
  }
  /** the review is gone, and nothing is said of a position */
  const quietly = async () => {
    await expect(t.send).toHaveCount(0)
    await page.waitForTimeout(200)
    await expect(notice).toHaveCount(0)
  }
  await pick(t, 'MSFT')
  await send(t, '250', '2')

  // the size follows what is held; another side, or a typed size, is another quantity than the notice names
  await pick(t, 'AAPL') // 100 held
  await t.side('Sell').click()
  await sells(40)
  await expect(notice).toContainText('the quantity is now 60.')
  await t.side('Buy').click()
  await expect(t.qty).toHaveValue('250')
  await expect(notice).toHaveCount(0)
  await t.side('Sell').click()
  await sells(10)
  await expect(notice).toContainText('the quantity is now 50.')
  await t.qty.fill('31')
  await expect(notice).toHaveCount(0)

  // a review ends with an edit of side, action or symbol, while the same is held
  await review()
  await t.side('Buy').click()
  await quietly()
  await t.side('Sell').click()
  await review()
  await t.ticket.locator('label', { hasText: 'Action' }).locator('select').selectOption('Sell to Open')
  await quietly()
  await t.side('Sell').click()
  await review()
  await pick(t, 'MSFT')
  await quietly()

  // the side it has already changes nothing: a fill after that is still said
  await pick(t, 'AAPL')
  await t.side('Sell').click()
  await review()
  await t.side('Sell').click()
  await expect(t.send).toBeVisible()
  await sells(5)
  await expect(notice).toContainText('Your AAPL position changed: check the quantity and review again.')
  await expect(t.send).toHaveCount(0)
})

test('another account holds something else: the size follows it, and says so', async () => {
  const page = await open()
  const t = ticketOf(page)
  const notice = t.ticket.locator('.ticket-notice')
  await pick(t, 'NVDA')
  await send(t, '250', '2')
  await pick(t, 'AAPL') // 100 held here, none in the other account
  await t.side('Sell').click()
  await expect(t.size).toHaveText('Quantity all you hold')
  await page.locator('.acct-select').selectOption('5WT00002')
  await expect(t.qty).toHaveValue('250')
  await expect(t.size).toHaveText('Quantity as last sent')
  await expect(notice).toContainText('The account changed: the quantity is now 250.')
  await page.locator('.acct-select').selectOption('5WT00001')
  await expect(t.qty).toHaveValue('100')
  await expect(t.size).toHaveText('Quantity all you hold')
})

test('the arrow keys move every price by its tick and the quantity by one, with Shift by ten, while prices run', async () => {
  server = await startSimServer({ env: { TASTY_MOCK_RATE: '60' } })
  const page = await open({ server })
  const t = ticketOf(page)
  await pick(t, '/MES') // a quarter of a point
  await t.type.selectOption('Stop Limit')
  await t.bracket.check()
  for (const box of [t.price, t.trigger, t.tp, t.sl]) {
    await box.fill('6800')
    await box.press('ArrowUp')
    await expect(box).toHaveValue('6800.25')
    await box.press('Shift+ArrowUp')
    await expect(box).toHaveValue('6802.75')
    await box.press('Shift+ArrowDown')
    await box.press('ArrowDown')
    await expect(box).toHaveValue('6800.00')
    // the whole number is taken: typing replaces it
    await page.keyboard.type('6810')
    await expect(box).toHaveValue('6810')
    // never below zero, and what is no price stays
    await box.fill('1')
    await box.press('Shift+ArrowDown')
    await expect(box).toHaveValue('0.00')
    await box.fill('abc')
    await box.press('ArrowUp')
    await expect(box).toHaveValue('abc')
    await box.fill('6800')
    // the wheel is for scrolling
    await box.hover()
    await page.mouse.wheel(0, 120)
    await expect(box).toHaveValue('6800')
  }
  // an empty box starts from the entry price
  await t.price.fill('6900')
  await t.tp.fill('')
  await t.tp.press('Shift+ArrowUp')
  await expect(t.tp).toHaveValue('6902.50')

  await t.qty.fill('5')
  for (const [key, is] of [['ArrowUp', '6'], ['Shift+ArrowUp', '16'], ['ArrowDown', '15'], ['Shift+ArrowDown', '5'], ['Shift+ArrowDown', '1'], ['ArrowDown', '1']] as const) {
    await t.qty.press(key)
    await expect(t.qty).toHaveValue(is)
  }

  // the first step takes the price that is there, and from then on the market no longer moves it
  await t.type.selectOption('Limit')
  await t.price.fill('')
  await expect(t.price).toHaveAttribute('placeholder', /^6/)
  await t.price.press('ArrowUp')
  const from = Number(await t.price.inputValue())
  for (let i = 0; i < 20; i++) await t.price.press('ArrowUp')
  await page.waitForTimeout(500)
  expect(Number(await t.price.inputValue())).toBeCloseTo(from + 5, 6)
  // a step after the review is a new order: nothing reviewed is left to send
  await t.tp.fill(String(from + 100))
  await t.sl.fill(String(from - 100))
  await t.review.click()
  await expect(t.send).toBeVisible()
  await t.sl.press('ArrowDown')
  await expect(t.send).toHaveCount(0)
  await expect(t.review).toContainText(`SL ${(from - 100.25).toFixed(2)}`)
})

test('a bracket says what it makes and loses, beside each box and in the review, and nothing without an entry price', async () => {
  server = await startSimServer({ env: { TASTY_MOCK_RATE: '60' } })
  const page = await open({ server })
  const t = ticketOf(page)
  const facts = t.ticket.locator('dl.facts')
  await pick(t, 'NVDA')
  await t.bracket.check()
  await expect(t.worth).toHaveCount(0)
  await t.qty.fill('100')
  await t.price.fill('280')
  await t.tp.fill('300')
  await t.sl.fill('271')
  await expect(t.worth).toHaveText(['+$2,000 · 7.1%', 'about -$900 · 3.2%'])
  await t.review.click()
  await expect(t.send).toBeVisible()
  await expect(facts).toContainText('Take profit+$2,000 · 7.1%')
  await expect(facts).toContainText('Stop lossabout -$900 · 3.2%')
  // still the reviewed order's, and what the button says it sends is as before
  await expect(t.send).toContainText('BUY 100 NVDA · LMT 280.00 · DAY · TP 300.00 GTC / SL 271.00 GTC')
  await t.qty.press('ArrowUp')
  await expect(facts).not.toContainText('Take profit')
  await expect(t.worth.first()).toHaveText('+$2,020 · 7.1%')

  // without a limit it follows the mid that would be sent, however fast that is
  await t.qty.fill('100')
  await t.price.fill('')
  await expect
    .poll(() =>
      t.ticket.evaluate((el) => {
        const mid = Number(el.querySelector<HTMLInputElement>('.price-row input')!.placeholder)
        const said = Number(el.querySelector('.exit-worth')!.textContent!.split('·')[0]!.replace(/[^\d.-]/g, ''))
        return Math.abs(said - (300 - mid) * 100) < 0.005
      })
    )
    .toBe(true)
  // a stop entry goes by its trigger, and until there is one nothing is known
  await t.type.selectOption('Stop')
  await expect(t.worth).toHaveCount(0)
  await t.trigger.fill('250')
  await expect(t.worth).toHaveText(['about +$5,000 · 20.0%', 'about +$2,100 · 8.4%'])

  // sold options: 100 a contract, and lower is better
  await clickCalls(page, [{ strike: 0, side: 'sell' }])
  await expect(t.ticket.locator('.legs')).toContainText('SPY')
  await t.bracket.check()
  await t.qty.fill('2')
  await t.price.fill('4.50')
  await t.tp.fill('2.25')
  await t.sl.fill('9')
  await expect(t.worth).toHaveText(['+$450 · 50.0%', 'about -$900 · 100.0%'])
  // futures: $5 a point
  await pick(t, '/MES')
  await t.bracket.check()
  await t.qty.fill('3')
  await t.price.fill('6800')
  await t.tp.fill('6802.5')
  await t.sl.fill('6790')
  await expect(t.worth).toHaveText(['+$37.50 · 0.04%', 'about -$150 · 0.15%'])
})

test('take profit and stop loss are not offered on an order that closes, and never go along unseen', async () => {
  const page = await open()
  const t = ticketOf(page)
  await panel(page, 'positions').locator('tbody tr', { hasText: /^AAPL/ }).first().getByRole('button', { name: 'Close' }).click()
  await expect(t.review).toContainText('SELL TO CLOSE 100 AAPL')
  await expect(t.bracket).toBeDisabled()
  await expect(t.bracket).toHaveAccessibleName('Take-profit / stop-loss: opening only')
  // it keeps its row: Review and Send stay where they are when a close becomes an open, in a ticket of any width
  const heights = async () => {
    const at: number[] = []
    for (let width = 200; width <= 320; width += 4) {
      await t.ticket.locator('.ticket').evaluate((el, w) => ((el as HTMLElement).style.width = w + 'px'), width)
      at.push((await t.review.boundingBox())!.y)
    }
    expect(new Set(at).size).toBeGreaterThan(1)
    return at
  }
  const closing = await heights()
  await t.side('Buy').click()
  await expect(t.bracket).toBeEnabled()
  await expect(t.bracket).toHaveAccessibleName('Attach take-profit / stop-loss (OTOCO)')
  expect(await heights()).toEqual(closing)
  await t.ticket.locator('.ticket').evaluate((el) => ((el as HTMLElement).style.width = ''))
  // set for a buy, then turned into a close: gone from the order
  await t.bracket.check()
  await t.price.fill('200')
  await t.tp.fill('300')
  await expect(t.review).toContainText('TP 300.00')
  await t.side('Sell').click()
  await expect(t.bracket).toBeDisabled()
  await expect(t.bracket).not.toBeChecked()
  await expect(t.tp).toHaveCount(0)
  await expect(t.review).not.toContainText('TP')
  await t.price.fill('900')
  await t.review.click()
  await expect(t.ticket.locator('.review-frozen')).toContainText('Sell to Close 100 AAPL')
  await expect(t.ticket.locator('.review-frozen')).not.toContainText('300')
  // a future's bracket opens from flat only: one /ES is held
  await pick(t, '/ES')
  await expect(t.bracket).toBeDisabled()
  await expect(t.bracket).toHaveAccessibleName('Take-profit / stop-loss: from flat only')
})

test('each exit keeps its line and its box, with a worth or without, narrow and wide', async () => {
  const page = await open()
  const t = ticketOf(page)
  await pick(t, 'NVDA')
  await t.price.fill('280')
  await t.bracket.check()
  const boxes = () =>
    t.ticket.locator('.exits').evaluate((el) => {
      const [tp, sl] = [...el.querySelectorAll('label')].map((l) => [...l.children].map((c) => c.getBoundingClientRect()))
      return { names: [tp![0]!.x, sl![0]!.x], boxes: [tp![1]!.x, sl![1]!.x], widths: [tp![1]!.width, sl![1]!.width], nameWidth: tp![0]!.width, below: sl![1]!.top >= tp![1]!.bottom, sameLine: [tp!, sl!].every(([name, box]) => name!.top < box!.bottom && name!.bottom > box!.top && name!.right <= box!.left) }
    })
  for (const width of ['', '230px']) {
    await t.ticket.locator('.ticket').evaluate((el, w) => ((el as HTMLElement).style.width = w), width)
    await t.tp.fill('')
    await t.sl.fill('')
    const empty = await boxes()
    expect(empty).toMatchObject({ below: true, sameLine: true })
    for (const pair of [empty.names, empty.boxes, empty.widths]) expect(pair[0]).toBeCloseTo(pair[1]!, 0)
    // neither a worth beside only the stop, nor one beside both, moves a box sideways
    for (const [box, count] of [[t.sl, 1], [t.tp, 2]] as const) {
      await box.fill(count === 1 ? '271' : '300')
      await expect(t.worth).toHaveCount(count)
      const now = await boxes()
      expect(now).toMatchObject({ below: true, sameLine: true, names: empty.names, boxes: empty.boxes })
      // a ticket that has to scroll from here on gives both the same less
      expect(now.widths[0]).toBeCloseTo(now.widths[1]!, 0)
    }
  }
})

// The order's own fill changes the position, and with it whether a future could have a bracket.
for (const quick of [false, true]) {
  test(`a futures order that fills stays sent, with the exits it had or without${quick ? ', on quick send' : ''}`, async () => {
    const page = await open()
    await page.evaluate((q) => window.tasty.updateSettings({ confirmOrders: !q }), quick)
    const t = ticketOf(page)
    const position = t.ticket.locator('.quote-strip span', { hasText: /^Position$/ }).locator('xpath=..').locator('b')
    const go = async () => {
      if (!quick) await t.review.click()
      await t.send.click()
      await expect(t.ticket.locator('.ok-box')).toContainText('Filled')
    }
    const staysSent = async (held: string) => {
      await expect(position).toHaveText(held)
      await page.waitForTimeout(500)
      await expect(t.sent).toBeVisible()
      await expect(t.ticket.locator('.ok-box')).toContainText('Filled')
      await expect(t.review).toHaveCount(0)
      await expect(t.send).toHaveCount(0)
    }
    await pick(t, '/MES')
    await expect(t.price).toHaveAttribute('placeholder', /^[1-9]/)
    await t.bracket.check()
    await t.price.fill('6990')
    await t.tp.fill('7900')
    await t.sl.fill('6000')
    await go()
    await staysSent('+1')
    await expect(t.bracket).toBeChecked()

    // sold again from here: no exits, and none come back once it is flat
    await t.sent.click()
    await expect(t.bracket).toBeDisabled()
    await t.side('Sell').click()
    await t.price.fill('6500')
    await go()
    await staysSent('0')
    await expect(t.bracket).not.toBeChecked()
  })
}

for (const [symbol, price] of [['NVDA', '100'], ['/MES', '5000']] as const) {
  test(`exits can be ticked for the next order after a plain ${symbol} order was sent`, async () => {
    const page = await open()
    const t = ticketOf(page)
    await pick(t, symbol)
    await expect(t.price).toHaveAttribute('placeholder', /^[1-9]/)
    await send(t, '1', price)
    await t.bracket.click()
    await expect(t.bracket).toBeChecked()
    await expect(t.tp).toBeVisible()
    await expect(t.review).toContainText('TP')
    await expect(t.sent).toHaveCount(0)
  })
}

test('"was cleared" is there until the next order, and no longer', async () => {
  const page = await open()
  const t = ticketOf(page)
  const notice = t.ticket.locator('.ticket-notice')
  const close = () => panel(page, 'positions').locator('tbody tr', { hasText: /^AAPL/ }).first().getByRole('button', { name: 'Close' }).click()
  const link = (symbol: string) => page.evaluate(async (s) => { const t = window.tasty; t.setLink('red', await t.resolve(s)) }, symbol)
  await close()
  await expect(t.review).toContainText('SELL TO CLOSE 100 AAPL')
  await link('MSFT')
  await expect(notice).toContainText('the closing order for AAPL was cleared')
  await t.qty.fill('2')
  await expect(notice).toBeVisible()
  await send(t, '2', '2')
  await expect(notice).toHaveCount(0)
  // nor does it follow to yet another symbol
  await close()
  await expect(t.review).toContainText('SELL TO CLOSE 100 AAPL')
  await link('NVDA')
  await expect(notice).toBeVisible()
  await link('QQQ')
  await expect(t.ticket.locator('.legs')).toContainText('QQQ')
  await expect(notice).toHaveCount(0)
})
