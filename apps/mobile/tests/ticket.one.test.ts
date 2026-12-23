import { expect, test } from 'one/test'
import { exists, fixture, scrollTicket, shows, type, until } from './support/app'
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
    await scrollTicket(app, 'down')
    await type(app, 'ticket-limit', '1')
    await app.getByTestId('ticket-review').tap()
    await until(app, exists(app, 'ticket-send'), 'reviewed order')
    const sendText = await app.getByTestId('ticket-send').text()
    console.log('send button:', JSON.stringify(sendText))
    expect(sendText.includes('BUY TO CLOSE 1 SPY · LMT 1.00 · DAY · SIM')).toBe(true)
    expect(sendText.includes('Confirm with')).toBe(true)

    // an edit drops the review
    await scrollTicket(app, 'up')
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

// What can be signed without scrolling says all that will be sent: on the folded
// Duo the review comes into view, and Send names each exit with its own time in force.
test(
  'ticket: on the folded Duo a bracket is reviewed and sent with both exits in view',
  async () => {
    const s = await testServer()
    const app = await fixture({ reset: '1', canvas: '0', biometry: 'pass', lock: '0', tradekey: '1', grid: 'text', pose: 'closed', tab: 'watch', pair: s.pairLink() })
    await until(app, exists(app, 'watch-add'), 'watchlist')
    await app.getByTestId('watch-add').tap()
    await until(app, exists(app, 'search-input'), 'search sheet')
    await app.getByTestId('search-input').fill('JPM')
    await until(app, exists(app, 'search-result-JPM'), 'JPM suggestion')
    await app.getByTestId('search-result-JPM').tap()
    await until(app, async () => (await app.getByTestId('symbol-strip').text()).includes('JPM'), 'JPM selected')
    await app.clock.advance(1000)
    await app.getByTestId('tab-trade').tap()
    await until(app, exists(app, 'ticket-buy-symbol'), 'empty ticket')
    await app.getByTestId('ticket-buy-symbol').tap()
    await until(app, exists(app, 'ticket-limit'), 'limit field')
    await scrollTicket(app, 'down')
    await app.getByTestId('ticket-bracket').tap()
    await until(app, exists(app, 'ticket-sl'), 'exits')
    await type(app, 'ticket-tp', '400')
    await type(app, 'ticket-sl', '200')

    await app.getByTestId('ticket-review').tap()
    await until(app, exists(app, 'ticket-send'), 'reviewed bracket')
    await app.clock.advance(1000)
    const sendText = await app.getByTestId('ticket-send').text()
    console.log('send button:', JSON.stringify(sendText))
    expect(/BUY 1 JPM · LMT [\d.]+ · DAY · TP 400.00 GTC \/ SL 200.00 GTC · SIM/.test(sendText)).toBe(true)
    // Send is at the end of the review: this tap lands only if both came into view
    await app.getByTestId('ticket-send').tap()
    await until(app, async () => s.intents()[0]?.dispatch === 'acknowledged', 'bracket sent')
  },
  { targets: ['ios'] }
)

// A Review that did not pass never looks like a dead tap: its reason comes into
// view at the end of the form, also when the same Review fails twice in a row.
test(
  'ticket: on the folded Duo the reason a Review failed comes into view, every time',
  async () => {
    const s = await testServer()
    const app = await fixture({ reset: '1', canvas: '0', biometry: 'pass', lock: '0', tradekey: '1', pose: 'closed', tab: 'trade', pair: s.pairLink() })
    await until(app, exists(app, 'ticket-buy-symbol'), 'empty ticket')
    await app.getByTestId('ticket-buy-symbol').tap()
    await until(app, exists(app, 'ticket-limit'), 'limit field')
    await app.getByText('STP LMT').tap()
    await until(app, exists(app, 'ticket-stop'), 'stop field')

    // the bracket switch is right above the reason, below the fold until the
    // form scrolls there: these taps land only if it did
    const failReview = async () => {
      await app.getByTestId('ticket-review').tap()
      await until(app, shows(app, 'Enter a stop price'), 'why it was not sent')
      await app.clock.advance(1000)
    }
    await failReview()
    await app.getByTestId('ticket-bracket').tap()
    await until(app, exists(app, 'ticket-tp'), 'bracket on')
    await app.getByTestId('ticket-bracket').tap()
    await until(app, async () => !(await exists(app, 'ticket-tp')()), 'bracket off')

    await failReview()
    await scrollTicket(app, 'up')
    await failReview()
    await app.getByTestId('ticket-bracket').tap()
    await until(app, exists(app, 'ticket-tp'), 'bracket on after a second failure')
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
    await until(app, exists(app, 'readonly'), 'read-only control')
    await app.getByTestId('readonly').tap()
    // it asks first: nothing is on until the second tap
    await until(app, exists(app, 'readonly-confirm'), 'the question')
    expect(await app.getByText('READ-ONLY').count()).toBe(0)
    await app.clock.advance(1000)
    await app.getByTestId('readonly-confirm').tap()
    await until(app, async () => (await app.getByText('READ-ONLY').count()) > 0, 'read-only badge')
    await app.getByText('DONE').tap()
    await app.clock.advance(600)

    await app.getByTestId('ticket-buy-symbol').tap()
    await until(app, shows(app, 'Read-only is on. An admin device can turn it off in Settings. Review still works.'), 'disabled reason')
    await scrollTicket(app, 'down')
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
