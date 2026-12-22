import { expect, test } from 'one/test'
import { exists, fixture, shows, type, until } from './support/app'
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
    await type(app, 'ticket-limit', '1')
    await app.getByTestId('ticket-review').tap()
    await until(app, exists(app, 'ticket-send'), 'reviewed order')
    await app.getByTestId('ticket-send').tap()
    await until(app, () => shows(app, `Sent · order ${s.intents()[0].orderId}`)(), 'sent')
    const placed = s.intents()[0]
    expect(placed.operation === 'place' && placed.dispatch === 'acknowledged').toBe(true)

    await app.getByTestId('tab-account').tap()
    await until(app, exists(app, 'tab-orders'), 'account')
    await app.getByTestId('tab-orders').tap()
    await until(app, exists(app, `price-${placed.orderId}`), 'working order')
    await app.getByTestId(`price-${placed.orderId}`).tap()
    await until(app, exists(app, 'change-input'), 'change price sheet')
    // as many regions' number pads type it
    await type(app, 'change-input', '1,04')
    // the order came without its tick: the step says it once the server has
    await until(app, async () => (await app.getByTestId('change-up').text()).includes('0.01'), 'tick')
    await app.getByTestId('change-up').tap()
    await app.getByTestId('change-review').tap()
    await until(app, exists(app, 'change-send'), 'reviewed change')
    const words = await app.getByTestId('change-send').text()
    console.log('change button:', JSON.stringify(words))
    expect(words.includes('Change to 1.05')).toBe(true)
    await app.getByTestId('change-send').tap()
    await until(app, async () => s.intents()[0].operation === 'replace' && s.intents()[0].dispatch === 'acknowledged', 'change sent')
    const changed = s.intents()[0]
    // accepted: the sheet closes by itself
    await until(app, async () => (await app.getByTestId('change-price').count()) === 0, 'change sheet closed')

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
    await until(app, async () => s.intents()[0].operation === 'cancel' && s.intents()[0].dispatch === 'acknowledged', 'cancel sent')
    await until(app, async () => (await app.getByTestId(row).count()) === 0, 'order gone from the working list')

    const rows = s.audit(50)
    const signed = rows.filter((a) => a.action === 'trade.confirmed').map((a) => a.detail.split(' ')[0])
    console.log('signed:', signed.join(', '))
    expect(signed.join()).toBe('orders.cancel,orders.submit,orders.submit')
    expect(rows.filter((a) => a.action === 'orders.submit' || a.action === 'orders.cancel').every((a) => a.outcome === 'ok')).toBe(true)
  },
  { targets: ['ios'] }
)
