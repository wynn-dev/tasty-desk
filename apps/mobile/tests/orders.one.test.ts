import { expect, test } from 'one/test'
import { exists, fixture, layoutMode, refixture, scrollTicket, shows, type, until } from './support/app'
import { confirm } from './support/press'
import { testServer } from './support/server'

// Place, change and cancel on the device: each is its own server intent, signed once and sent once.
test(
  'orders: change the price of a working order, then cancel it, each signed with the trade key',
  async () => {
    const s = await testServer()
    const app = await fixture({ reset: '1', canvas: '0', biometry: 'pass', lock: '0', tradekey: '1', pose: 'closed', tab: 'trade', pair: s.pairLink() })
    await until(app, exists(app, 'ticket-buy-symbol'), 'empty ticket')
    await app.getByTestId('ticket-buy-symbol').tap()
    await until(app, exists(app, 'ticket-limit'), 'limit field')
    await scrollTicket(app, 'down')
    await type(app, 'ticket-limit', '1')
    await app.getByTestId('ticket-review').tap()
    await until(app, exists(app, 'ticket-send'), 'reviewed order')
    await confirm(app, 'ticket-send')
    await until(app, () => shows(app, `Sent · order ${s.intents()[0].orderId}`)(), 'sent')
    expect(await shows(app, 'BUY TO CLOSE 1 SPY · LMT 1.00 · DAY · SIM · account …0001')()).toBe(true)
    const placed = s.intents()[0]
    expect(placed.operation === 'place' && placed.dispatch === 'acknowledged').toBe(true)

    await app.getByTestId('tab-account').tap()
    await until(app, exists(app, 'tab-orders'), 'account')
    await app.getByTestId('tab-orders').tap()
    // a tap opens the order in place, with everything that can be done to it
    await until(app, exists(app, `open-${placed.orderId}`), 'working order')
    expect(await app.getByTestId(`change-${placed.orderId}`).count()).toBe(0)
    await app.getByTestId(`open-${placed.orderId}`).tap()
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
    expect(words.startsWith(`Change order #${placed.orderId} to Limit $1.05 debit, Day · SIM`)).toBe(true)
    await until(app, shows(app, `Change order #${placed.orderId} (Live, Limit $1.00 debit, Day) to:`), 'the old terms, from the review')
    await confirm(app, 'change-send')
    await until(app, async () => s.intents()[0].operation === 'replace' && s.intents()[0].dispatch === 'acknowledged', 'change sent')
    const changed = s.intents()[0]
    // accepted: the sheet closes by itself
    await until(app, async () => (await app.getByTestId('change-price').count()) === 0, 'change sheet closed')

    // The closed order's row tells where it went, too.
    await until(app, exists(app, `done-${placed.orderId}`), 'the original order in history')
    expect(await shows(app, 'Cancelled')()).toBe(false)
    expect(await shows(app, 'Was 1.00')()).toBe(true)
    expect(await shows(app, `Working · order ${changed.orderId} · changed from ${placed.orderId}`)()).toBe(true)

    // the ticket that sent it follows the order: tastytrade cancelled the old one, and the new one works
    await app.clock.advance(1000)
    await app.getByTestId('tab-trade').tap()
    await until(app, shows(app, `Working · order ${changed.orderId} · changed from ${placed.orderId}`), 'the ticket follows the change')
    // and says what works now, not what was sent first
    await until(app, shows(app, 'BUY TO CLOSE 1 SPY · LMT 1.05 · DAY · SIM · account …0001'), 'the new price')
    expect(await shows(app, 'BUY TO CLOSE 1 SPY · LMT 1.00 · DAY · SIM · account …0001')()).toBe(false)
    // read here: the ticket's own answer is told nowhere else
    await app.clock.advance(1500)
    await app.getByTestId('tab-account').tap()
    await until(app, exists(app, 'tab-orders'), 'account again')
    await app.getByTestId('tab-orders').tap()

    const row = `order-${changed.orderId}`
    await until(app, exists(app, row), 'replacement order')
    const order = app.getByTestId(row)
    // the sheet takes touches until it has slid away
    await app.clock.advance(1000)
    await app.swipe({ locator: order, x: 340, y: 20 }, { locator: order, x: 120, y: 20 })
    await until(app, shows(app, 'Cancel'), 'cancel action')
    // fully open: a tap while the row still slides only closes it
    await app.clock.advance(800)
    await app.getByText('Cancel').tap()
    // the server lists what it ends, and nothing is sent before that is on screen
    await until(app, exists(app, 'cancel-send'), 'reviewed cancel')
    await until(app, shows(app, `#${changed.orderId} Buy to Close 1 SPY · Limit $1.05 debit, Day · Live`), 'the order it ends')
    expect((await app.getByTestId('cancel-send').text()).startsWith(`Cancel order #${changed.orderId} · SIM`)).toBe(true)
    expect(s.audit(50).filter((a) => a.action === 'trade.confirmed').length).toBe(2)
    await confirm(app, 'cancel-send')
    await until(app, async () => s.intents()[0].operation === 'cancel' && s.intents()[0].dispatch === 'acknowledged', 'cancel sent')
    await until(app, async () => (await app.getByTestId(row).count()) === 0, 'order gone from the working list')
    await until(app, shows(app, `Cancelled · order ${changed.orderId} · changed from ${placed.orderId}`), 'the replacement really was cancelled')
    // nothing moved under the sheet: Orders says the rest, and no strip does
    await app.clock.advance(2500)
    await app.getByTestId('tab-watch').tap()
    await until(app, async () => (await app.getByTestId(row).count()) === 0 && (await app.getByTestId('tab-orders').count()) === 0, 'the watch list')
    expect(await app.getByTestId('answer').count()).toBe(0)

    const rows = s.audit(50)
    const signed = rows.filter((a) => a.action === 'trade.confirmed').map((a) => a.detail.split(' ')[0])
    console.log('signed:', signed.join(', '))
    expect(signed.join()).toBe('orders.submit,orders.submit,orders.submit')
    expect(rows.filter((a) => a.action === 'orders.submit' || a.action === 'orders.cancel').every((a) => a.outcome === 'ok')).toBe(true)
  },
  { targets: ['ios'] }
)

// Folding swaps every screen: what the person confirms, and its answer, is not on one of them.
test(
  'orders: a fold takes neither the sheet of a cancel nor the answer to an order',
  async () => {
    const s = await testServer()
    const app = await fixture({ reset: '1', canvas: '0', biometry: 'pass', lock: '0', tradekey: '1', pose: 'closed', tab: 'trade', side: 'orders', pair: s.pairLink() })
    await until(app, exists(app, 'ticket-buy-symbol'), 'empty ticket')
    // unfolds later, while Settings lies over the ticket's answer
    await refixture(app, { pose: 'flat', posein: '20000' })
    await app.getByTestId('ticket-buy-symbol').tap()
    await until(app, exists(app, 'ticket-limit'), 'limit field')
    await scrollTicket(app, 'down')
    await type(app, 'ticket-limit', '1')
    await app.getByTestId('ticket-review').tap()
    await until(app, exists(app, 'ticket-send'), 'reviewed order')
    await confirm(app, 'ticket-send')
    await until(app, exists(app, 'ticket-outcome'), 'the answer')
    // longer than it takes to read it, and then the ticket is gone
    await app.getByTestId('open-settings').tap()
    await until(app, shows(app, 'DONE'), 'Settings')
    await app.clock.advance(3000)
    expect(await layoutMode(app)).toBe('compact')
    await until(app, async () => (await layoutMode(app)) === 'desk-3', 'unfolded')
    // a tap in the same instant as the unfold is lost: the sheet is still moving to its new place
    await app.clock.advance(1000)
    await app.getByText('DONE').tap()
    await app.clock.advance(1000)
    await until(app, exists(app, 'answer'), 'the answer, without the ticket on the screen')
    const { orderId } = s.intents()[0]
    expect(await shows(app, `Sent · order ${orderId}`)()).toBe(true)
    await app.getByTestId('answer-close').tap()
    await until(app, async () => (await app.getByTestId('answer').count()) === 0, 'the answer closed')

    await refixture(app, { pose: 'closed', tab: 'account' })
    await until(app, exists(app, 'tab-orders'), 'account')
    await app.getByTestId('tab-orders').tap()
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
    await until(app, exists(app, 'answer'), 'its result')
    expect(await shows(app, 'Cancel: cancelled')()).toBe(true)
    expect(await exists(app, 'orders')()).toBe(true)
    await app.clock.advance(2500)
    expect(await exists(app, 'answer')()).toBe(true)
    await app.getByTestId('answer-close').tap()
    await until(app, async () => (await app.getByTestId('answer').count()) === 0, 'the result closed')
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
