import { expect, test } from 'one/test'
import { exists, fixture, layoutMode, refixture, shows, type, until } from './support/app'
import { confirm } from './support/press'
import { testServer } from './support/server'

type App = Awaited<ReturnType<typeof fixture>>

/** Buy 1 SPY for 1.00 with the ticket that is open: the simulated account is short SPY, so it closes. */
async function place(app: App) {
  await until(app, exists(app, 'ticket-limit'), 'an order to start with')
  await type(app, 'ticket-limit', '1')
  await app.getByTestId('ticket-review').tap()
  await until(app, exists(app, 'ticket-send'), 'reviewed order')
  await confirm(app, 'ticket-send')
}
/** The words of the one notice that is up: the order, then what became of it. */
const answer = (app: App) => app.getByTestId('answer-open').text()
async function closeAnswer(app: App) {
  await app.getByTestId('answer-close').tap()
  await until(app, async () => (await app.getByTestId('answer-close').count()) === 0, 'the notice closed')
}

// Place, change and cancel on the device: each is its own server intent, signed once and sent once.
test(
  'orders: change the price of a working order, then cancel it, each signed with the trade key',
  async () => {
    const s = await testServer()
    const app = await fixture({ reset: '1', canvas: '0', biometry: 'pass', lock: '0', tradekey: '1', pose: 'closed', tab: 'ticket', pair: s.pairLink() })
    await place(app)
    await until(app, async () => (await answer(app)).includes(`Sent, order ${s.intents()[0].orderId}`), 'sent')
    const told = await answer(app)
    expect(told.includes('BUY TO CLOSE 1 SPY, LMT 1.00, DAY, SIM') && told.includes('account …0001')).toBe(true)
    const placed = s.intents()[0]
    expect(placed.operation === 'place' && placed.dispatch === 'acknowledged').toBe(true)

    // the ticket closed by itself; a tap on the notice shows the order
    await until(app, async () => (await app.getByTestId('ticket-sheet').count()) === 0, 'the ticket closed')
    await app.clock.advance(1000)
    await app.getByTestId('answer-open').tap()
    // a tap opens the order in place, with everything that can be done to it
    await until(app, exists(app, `open-${placed.orderId}`), 'working order')
    if (!(await exists(app, `change-${placed.orderId}`)())) await app.getByTestId(`open-${placed.orderId}`).tap()
    await until(app, exists(app, `cancel-order-${placed.orderId}`), 'the order opened')
    await app.getByTestId(`change-${placed.orderId}`).tap()
    await until(app, exists(app, 'change-input'), 'change price sheet')
    // The order came without its tick: a step says how far it goes once the server
    // has said it. The order is at $1, where the tick changes: finer below, a cent above.
    const step = (id: string) => app.getByTestId(id).text()
    await until(app, async () => (await step('change-up')).includes('0.01'), 'tick')
    expect(await step('change-down')).toBe('Down one tick, 0.0001')
    await app.getByTestId('change-down').tap()
    await until(app, async () => (await step('change-up')) === 'Up one tick, 0.0001', '0.9999')
    // as many regions' number pads type it
    await type(app, 'change-input', '1,04')
    await until(app, async () => (await step('change-down')) === 'Down one tick, 0.01', '1.04')
    await app.getByTestId('change-up').tap()
    await app.getByTestId('change-review').tap()
    await until(app, exists(app, 'change-send'), 'reviewed change')
    const words = await app.getByTestId('change-send').text()
    console.log('change button:', JSON.stringify(words))
    expect(words.includes(`Change order #${placed.orderId} to Limit $1.05 debit, Day, SIM`)).toBe(true)
    await until(app, shows(app, 'Limit 1.00, good for the day'), 'the old terms, from the review')
    expect(await shows(app, 'Limit 1.05, good for the day')()).toBe(true)
    await confirm(app, 'change-send')
    await until(app, async () => s.intents()[0].operation === 'replace' && s.intents()[0].dispatch === 'acknowledged', 'change sent')
    const changed = s.intents()[0]
    // accepted: the sheet closes by itself
    await until(app, async () => (await app.getByTestId('change-price').count()) === 0, 'change sheet closed')

    // The closed order's row tells where it went, too.
    await until(app, exists(app, `done-${placed.orderId}`), 'the original order in history')
    const closed = await app.getByTestId(`done-row-${placed.orderId}`).text()
    console.log('closed order:', JSON.stringify(closed))
    expect(closed.includes('Was 1.00')).toBe(true)
    expect(closed.includes('Cancelled')).toBe(false)

    // the notice leads with the change, and nothing is left of the one that placed the order
    await until(app, async () => (await answer(app)).includes(`Working, order ${changed.orderId}, changed from ${placed.orderId}`), 'the notice of the change')
    const now = await answer(app)
    expect(now.includes('Take profit moved to 1.05') && now.includes('buy to close 1 SPY') && !now.includes('1.00')).toBe(true)
    // it went as asked, so it leaves by itself
    await until(app, async () => (await app.getByTestId('answer-close').count()) === 0, 'the notice left')

    const row = `order-${changed.orderId}`
    await until(app, exists(app, row), 'replacement order')
    const order = app.getByTestId(row)
    await app.swipe({ locator: order, x: 340, y: 20 }, { locator: order, x: 120, y: 20 })
    await until(app, shows(app, 'Cancel'), 'cancel action')
    // fully open: a tap while the row still slides only closes it
    await app.clock.advance(800)
    await app.getByText('Cancel').tap()
    // the server lists what it ends, and nothing is sent before that is on screen
    await until(app, exists(app, 'cancel-send'), 'reviewed cancel')
    await until(app, shows(app, `#${changed.orderId} Buy to Close 1 SPY, Limit $1.05 debit, Day, Live`), 'the order it ends')
    expect((await app.getByTestId('cancel-send').text()).includes(`Cancel order #${changed.orderId}, SIM`)).toBe(true)
    expect(s.audit(50).filter((a) => a.action === 'trade.confirmed').length).toBe(2)
    await confirm(app, 'cancel-send')
    await until(app, async () => s.intents()[0].operation === 'cancel' && s.intents()[0].dispatch === 'acknowledged', 'cancel sent')
    await until(app, async () => (await app.getByTestId(row).count()) === 0, 'order gone from the working list')
    await until(app, exists(app, `done-${changed.orderId}`), 'the replacement really was cancelled')
    await until(app, async () => (await answer(app)).includes('Take profit cancelled'), 'the notice of the cancel')
    expect((await answer(app)).includes(`Order ${changed.orderId}`)).toBe(true)
    await until(app, async () => (await app.getByTestId('answer-close').count()) === 0, 'the notice left')

    const rows = s.audit(50)
    const signed = rows.filter((a) => a.action === 'trade.confirmed').map((a) => a.detail.split(' ')[0])
    console.log('signed:', signed.join(', '))
    expect(signed.join()).toBe('orders.submit,orders.submit,orders.submit')
    expect(rows.filter((a) => a.action === 'orders.submit' || a.action === 'orders.cancel').every((a) => a.outcome === 'ok')).toBe(true)
  },
  { targets: ['ios'] }
)

// The sheets of a change and a cancel scroll as a whole. Where they no longer do, Send is out of reach, and an order cannot be cancelled.
test(
  'orders: on the folded Duo with the largest text a swipe reaches Send in the sheets of a change and a cancel',
  async () => {
    const s = await testServer()
    const app = await fixture({ reset: '1', canvas: '0', biometry: 'pass', lock: '0', tradekey: '1', pose: 'closed', tab: 'ticket', pair: s.pairLink() })
    const sent = (operation: string) => until(app, async () => s.intents()[0].operation === operation && s.intents()[0].dispatch === 'acknowledged', `${operation} sent`)
    const swipeUp = async (id: string) => {
      const sheet = app.getByTestId(id)
      await app.clock.advance(1000)
      await app.swipe({ locator: sheet, x: 60, y: 330 }, { locator: sheet, x: 60, y: 90 }, { durationMs: 200 })
      await app.swipe({ locator: sheet, x: 60, y: 330 }, { locator: sheet, x: 60, y: 90 }, { durationMs: 200 })
    }
    /** Open the order in the list, where what can be done to it stands. */
    const openOrder = async (id: string) => {
      await until(app, exists(app, `open-${id}`), 'the order')
      if (!(await exists(app, `change-${id}`)())) await app.getByTestId(`open-${id}`).tap()
      await until(app, exists(app, `change-${id}`), 'the order opened')
      await app.clock.advance(800)
    }
    await place(app)
    await sent('place')
    await until(app, async () => (await app.getByTestId('ticket-sheet').count()) === 0, 'the ticket closed')
    await app.clock.advance(1000)
    await app.getByTestId('answer-open').tap()
    const placed = String(s.intents()[0].orderId)
    await openOrder(placed)
    await app.getByTestId(`change-${placed}`).tap()
    await until(app, exists(app, 'change-input'), 'change price sheet')
    await type(app, 'change-input', '1.04')
    await app.getByTestId('change-review').tap()
    await until(app, exists(app, 'change-send'), 'reviewed change')
    await refixture(app, { text: '2' })
    await app.clock.advance(1000)
    expect(await exists(app, 'change-send')()).toBe(false)
    await swipeUp('change-price')
    await until(app, exists(app, 'change-send'), 'Send of the change, in view')
    await confirm(app, 'change-send')
    await sent('replace')
    await until(app, async () => (await app.getByTestId('change-price').count()) === 0, 'change sheet closed')

    await refixture(app, { text: '1' })
    const changed = String(s.intents()[0].orderId)
    await openOrder(changed)
    await app.getByTestId(`cancel-order-${changed}`).tap()
    await until(app, exists(app, 'cancel-send'), 'reviewed cancel')
    await refixture(app, { text: '2' })
    await swipeUp('cancel-review')
    await until(app, exists(app, 'cancel-send'), 'Send of the cancel, in view')
    await confirm(app, 'cancel-send')
    await sent('cancel')
  },
  { targets: ['ios'] }
)

// Folding swaps every screen: what the person confirms, and its answer, is not on one of them.
test(
  'orders: a fold takes neither the sheet of a cancel nor the answer to an order',
  async () => {
    const s = await testServer()
    const app = await fixture({ reset: '1', canvas: '0', biometry: 'pass', lock: '0', tradekey: '1', pose: 'closed', tab: 'ticket', side: 'orders', pair: s.pairLink() })
    await place(app)
    await until(app, exists(app, 'answer-close'), 'the answer')
    const { orderId } = s.intents()[0]
    await until(app, async () => (await answer(app)).includes(`Sent, order ${orderId}`), 'sent')
    const told = await answer(app)
    // unfolded, a notice stands over the chart, which only Options has at the left: elsewhere it is past this screen's edge
    await refixture(app, { tab: 'options' })
    expect(await layoutMode(app)).toBe('compact')
    expect(await answer(app)).toBe(told)
    await refixture(app, { pose: 'flat' })
    await until(app, async () => (await layoutMode(app)) === 'desk-3', 'unfolded')
    expect(await answer(app)).toBe(told)
    // it went as asked: a few seconds after it could be read it leaves by itself
    await until(app, async () => (await app.getByTestId('answer-close').count()) === 0, 'the notice left')
    await refixture(app, { pose: 'closed' })
    await until(app, async () => (await layoutMode(app)) === 'compact', 'folded')
    expect(await app.getByTestId('answer-close').count()).toBe(0)

    await refixture(app, { pose: 'closed', tab: 'orders' })
    await until(app, exists(app, `open-${orderId}`), 'working order')
    await app.getByTestId(`open-${orderId}`).tap()
    await until(app, exists(app, `cancel-order-${orderId}`), 'the order opened')
    // unfolded, Orders is up beside the chart, where the order can be anywhere in the list
    await refixture(app, { pose: 'flat', posein: '8000' })
    await app.getByTestId(`cancel-order-${orderId}`).tap()
    await until(app, exists(app, 'cancel-send'), 'reviewed cancel')
    expect(await layoutMode(app)).toBe('compact')
    await until(app, async () => (await layoutMode(app)) === 'desk-3', 'unfolded')
    await app.clock.advance(1000)
    expect(await exists(app, 'cancel-send')()).toBe(true)
    expect(s.intents()[0].operation).toBe('cancel')
    await confirm(app, 'cancel-send')
    await until(app, async () => s.intents()[0].operation === 'cancel' && s.intents()[0].dispatch === 'acknowledged', 'cancel sent')
    await until(app, async () => (await app.getByTestId('cancel-review').count()) === 0, 'the sheet closed by itself')
    expect(await exists(app, 'orders')()).toBe(true)
    await refixture(app, { tab: 'options' })
    await until(app, exists(app, 'answer-open'), 'its result')
    expect((await answer(app)).includes('Take profit cancelled')).toBe(true)
    await closeAnswer(app)
  },
  { targets: ['ios'] }
)

// An option that is held opens where it can be traded, and is named the same way from the tap to Send.
test(
  'positions: a tapped option opens its chain, and the ticket is ready for exactly it',
  async () => {
    const s = await testServer()
    const app = await fixture({ reset: '1', canvas: '0', biometry: 'pass', lock: '0', tradekey: '1', pose: 'closed', tab: 'positions', pair: s.pairLink() })
    await until(app, exists(app, 'held-NVDA-0'), 'the option that is held')
    await app.getByTestId('held-NVDA-0').tap()
    await until(app, exists(app, 'held-NVDA-0-options'), 'position opened')
    const trade = await app.getByTestId('held-NVDA-0-trade').text()
    const name = /Trade (NVDA \d\d\/\d\d\/\d\d [\d.]+P)/.exec(trade)?.[1]
    expect(!!name).toBe(true)
    await app.getByTestId('held-NVDA-0-options').tap()
    await until(app, exists(app, 'chain-expirations'), 'its chain')
    await app.getByTestId('bar-trade').tap()
    await until(app, exists(app, 'ticket-buy-symbol'), 'ticket')
    await until(app, shows(app, name!), 'the ticket offers exactly that option')
    await app.getByTestId('ticket-buy-symbol').tap()
    await until(app, exists(app, 'ticket-limit'), 'limit field')
    // what is held of it is said there, and one tap fills in the order for all of it, once
    await until(app, shows(app, '2 short'), 'what is held')
    await until(app, async () => (await app.getByTestId('ticket-close-held').text()) === 'Close 2', 'its button')
    const before = s.intents().length
    await app.getByTestId('ticket-close-held').tap()
    await until(app, shows(app, 'This order closes it'), 'the ticket is that order')
    expect(await app.getByTestId('ticket-close-held').count()).toBe(0)
    expect(s.intents().length).toBe(before)
    await type(app, 'ticket-qty', '1')
    await until(app, exists(app, 'ticket-close-held'), 'the button again, for an order that closes 1')
    await type(app, 'ticket-limit', '1')
    await app.getByTestId('ticket-review').tap()
    await until(app, exists(app, 'ticket-send'), 'reviewed order')
    // The title of the stored review and the exact terms under Send.
    await until(app, shows(app, `Buy to close 1 ${name}`), 'the review names it in words')
    expect((await app.getByTestId('ticket-send').text()).includes(`BUY TO CLOSE 1 ${name}, LMT 1.00, DAY, SIM, account …0001`)).toBe(true)
  },
  { targets: ['ios'] }
)

// "/ES" itself has no quotes or candles: Chart opens the contract that is held.
test(
  'positions: Chart on a future opens the contract that is held',
  async () => {
    const s = await testServer()
    const app = await fixture({ reset: '1', canvas: '0', biometry: 'pass', lock: '0', later: '1', pose: 'closed', tab: 'positions', pair: s.pairLink() })
    await until(app, exists(app, 'held-/ES-0'), 'the future that is held')
    await app.getByTestId('held-/ES-0').tap()
    await until(app, exists(app, 'held-/ES-0-chart'), 'future opened')
    expect((await app.getByTestId('held-/ES-0-trade').text()).trim()).toBe('Trade /ESH7')
    expect((await app.getByTestId('symbol-strip').text()).includes('SPY')).toBe(true)
    await app.getByTestId('held-/ES-0-chart').tap()
    // the header names what every screen now follows, and its price
    const strip = () => app.getByTestId('symbol-strip').text()
    await until(app, async () => /^\/ESH7\D+\d+\.\d\d/.test(await strip()), 'the contract, with its price')
    console.log('follows:', JSON.stringify(await strip()))
  },
  { targets: ['ios'] }
)
