import { expect, test } from 'one/test'
import { exists, fixture, shows, type, until } from './support/app'
import { testServer } from './support/server'

// Review first, then a send that spells out the order and is signed with the trade key.
test(
  'ticket: dry run, exact send text, confirmed with the trade key',
  async () => {
    const s = await testServer()
    const app = await fixture({ reset: '1', canvas: '0', biometry: 'pass', lock: '0', tradekey: '1', pose: 'closed', tab: 'trade', pair: s.pairLink() })
    await until(app, exists(app, 'ticket-buy-symbol'), 'empty ticket')
    await app.getByTestId('ticket-buy-symbol').tap()
    await until(app, exists(app, 'ticket-limit'), 'limit field')
    // the prices to pick from are live
    const mid = () => app.getByTestId('ticket-mid').text()
    await until(app, exists(app, 'ticket-mid'), 'market prices')
    const first = await mid()
    await until(app, async () => (await mid()) !== first, `a mid other than ${first}`)
    await type(app, 'ticket-limit', '1')
    await app.getByTestId('ticket-review').tap()
    await until(app, exists(app, 'ticket-send'), 'reviewed order')
    const sendText = await app.getByTestId('ticket-send').text()
    console.log('send button:', JSON.stringify(sendText))
    expect(sendText.includes('BUY TO CLOSE 1 SPY · LMT 1 · DAY · SIM')).toBe(true)
    expect(sendText.includes('Confirm with')).toBe(true)

    // an edit drops the review
    await type(app, 'ticket-limit', '1.01')
    await until(app, exists(app, 'ticket-review'), 'review again')
    expect(await app.getByTestId('ticket-send').count()).toBe(0)
    await app.getByTestId('ticket-review').tap()
    await until(app, exists(app, 'ticket-send'), 'reviewed again')
    await app.getByTestId('ticket-send').tap()
    await until(app, () => shows(app, `Sent · order ${s.intents()[0].orderId}`)(), 'sent')

    // the server checked one trade-key signature and sent one order
    const rows = s.audit(20)
    const signed = rows.filter((a) => a.action === 'trade.confirmed')
    expect(signed.length === 1 && signed[0].detail.startsWith('orders.submit')).toBe(true)
    const submits = rows.filter((a) => a.action === 'orders.submit')
    expect(submits.length === 1 && submits[0].outcome === 'ok').toBe(true)
  },
  { targets: ['ios'] }
)

test(
  'ticket: read-only disables sending and says why; review still works',
  async () => {
    const s = await testServer()
    const app = await fixture({ reset: '1', canvas: '0', biometry: 'pass', lock: '0', tradekey: '1', pose: 'closed', tab: 'trade', pair: s.pairLink() })
    await until(app, exists(app, 'open-settings'), 'app')
    const before = s.audit(50).filter((a) => a.action === 'orders.submit').length
    await app.getByTestId('open-settings').tap()
    await until(app, shows(app, 'Turn on'), 'read-only control')
    await app.getByText('Turn on').tap()
    await until(app, async () => (await app.getByText('READ-ONLY').count()) > 0, 'read-only badge')
    await app.getByText('DONE').tap()
    await app.clock.advance(600)

    await app.getByTestId('ticket-buy-symbol').tap()
    await until(app, shows(app, 'Read-only is on. An admin device can turn it off in Settings. Review still works.'), 'disabled reason')
    await type(app, 'ticket-limit', '1')
    await app.getByTestId('ticket-review').tap()
    await until(app, exists(app, 'ticket-send'), 'review passes in read-only')
    expect((await app.getByTestId('ticket-send').text()).includes('Trading disabled')).toBe(true)
    await app.getByTestId('ticket-send').tap()
    await app.clock.advance(800)
    expect(s.audit(50).filter((a) => a.action === 'orders.submit').length).toBe(before)

    // turn it off again (this device holds admin)
    await app.getByTestId('open-settings').tap()
    await until(app, shows(app, 'Turn off'), 'turn off control')
    await app.getByText('Turn off').tap()
  },
  { targets: ['ios'] }
)
