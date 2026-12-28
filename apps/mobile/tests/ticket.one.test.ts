import { expect, test } from 'one/test'
import { exists, fixture, pickInMenu, refixture, scrollTicket, shows, type, until } from './support/app'
import { pickSymbol } from './support/pick'
import { confirm } from './support/press'
import { testServer } from './support/server'

// Review first, then a send that spells out the order and is signed with the trade key.
test(
  'ticket: dry run, exact send text, confirmed with the trade key',
  async () => {
    const s = await testServer()
    const app = await fixture({ reset: '1', canvas: '0', biometry: 'pass', lock: '0', tradekey: '1', pose: 'closed', tab: 'ticket', pair: s.pairLink() })
    // it starts with the symbol on the chart, and nothing is asked of the server for that
    await until(app, exists(app, 'ticket-limit'), 'an order to start with')
    expect(s.intents().length).toBe(0)
    // the prices to pick from are live
    await app.getByTestId('ticket-limit').tap()
    const mid = () => app.getByTestId('ticket-keys-mid').text()
    await until(app, exists(app, 'ticket-keys-mid'), 'market prices above the keyboard')
    const first = await mid()
    await until(app, async () => (await mid()) !== first, `a mid other than ${first}`)
    await type(app, 'ticket-limit', '1')
    await app.getByTestId('ticket-review').tap()
    await until(app, exists(app, 'ticket-send'), 'reviewed order')
    const sendText = await app.getByTestId('ticket-send').text()
    console.log('send button:', JSON.stringify(sendText))
    expect(sendText.includes('BUY TO CLOSE 1 SPY, LMT 1.00, DAY, SIM, account …0001')).toBe(true)
    expect(sendText.includes('Send with')).toBe(true)

    // Edit goes back to the fields and drops the review
    await app.getByTestId('ticket-edit').tap()
    await until(app, exists(app, 'ticket-review'), 'the fields')
    expect(await app.getByTestId('ticket-send').count()).toBe(0)
    await type(app, 'ticket-limit', '1.01')
    await app.getByTestId('ticket-review').tap()
    await until(app, exists(app, 'ticket-send'), 'reviewed again')
    expect((await app.getByTestId('ticket-send').text()).includes('LMT 1.01')).toBe(true)
    await confirm(app, 'ticket-send')
    // it is the market's now: the ticket closes, and its notice tells the rest
    await until(app, async () => (await app.getByTestId('answer-open').text()).includes(`Sent, order ${s.intents()[0].orderId}`), 'sent')
    expect(await app.getByTestId('ticket-send').count()).toBe(0)
    await until(app, async () => (await app.getByTestId('ticket-sheet').count()) === 0, 'the ticket closed')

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
// Duo the review is in view, and Send names each exit with its own time in force.
test(
  'ticket: on the folded Duo a bracket is reviewed and sent with both exits in view',
  async () => {
    const s = await testServer()
    const app = await fixture({ reset: '1', canvas: '0', biometry: 'pass', lock: '0', tradekey: '1', grid: 'text', pose: 'closed', tab: 'lists', pair: s.pairLink() })
    // the ticket starts with the symbol that was picked, wherever that was
    await pickSymbol(app, 'JPM')
    // its price is there before the ticket opens, which starts with it
    await until(app, async () => /^JPM\D+\d+\.\d\d/.test(await app.getByTestId('symbol-strip').text()), 'its price')
    await app.getByTestId('bar-trade').tap()
    await until(app, exists(app, 'ticket-sl'), 'a ticket with exits')
    await type(app, 'ticket-tp', '400')
    await type(app, 'ticket-sl', '200')

    await app.getByTestId('ticket-review').tap()
    await until(app, exists(app, 'ticket-send'), 'reviewed bracket')
    await app.clock.advance(1000)
    const sendText = await app.getByTestId('ticket-send').text()
    console.log('send button:', JSON.stringify(sendText))
    expect(/BUY 1 JPM, LMT [\d.]+, DAY, TP 400.00 GTC \/ SL 200.00 GTC, SIM/.test(sendText)).toBe(true)
    // Send is at the end of the review: this tap lands only if both are in view
    await confirm(app, 'ticket-send')
    await until(app, async () => s.intents()[0]?.dispatch === 'acknowledged', 'bracket sent')
  },
  { targets: ['ios'] }
)

// A Review that did not pass never looks like a dead tap: its reason is in view
// above it, also when the same Review fails twice in a row.
test(
  'ticket: on the folded Duo the reason a Review failed comes into view, every time',
  async () => {
    const s = await testServer()
    // one server for every test here: the ones before this have sent orders
    const sends = () => s.audit(50).filter((x) => x.action === 'orders.submit').length
    const before = sends()
    const app = await fixture({ reset: '1', canvas: '0', biometry: 'pass', lock: '0', tradekey: '1', pose: 'closed', tab: 'ticket', pair: s.pairLink() })
    await until(app, exists(app, 'ticket-limit'), 'an order to start with')
    await pickInMenu(app, 'Order type, Limit', 'Stop limit')
    await until(app, exists(app, 'ticket-stop'), 'stop field')
    // the sheet grows by a row, and Review moves with it
    await app.clock.advance(1500)

    const failReview = async () => {
      await app.getByTestId('ticket-review').tap()
      await until(app, shows(app, 'Enter a stop price'), 'why it was not sent')
      await app.clock.advance(1000)
    }
    await failReview()
    // a field changes, and the reason for the order before it goes
    await type(app, 'ticket-qty', '2')
    await until(app, async () => !(await shows(app, 'Enter a stop price')()), 'the reason gone')

    await failReview()
    // wherever the ticket was scrolled to
    await scrollTicket(app, 'down')
    await failReview()
    // the reason was in view there and nothing moved: the prices are above it, a scroll away
    await scrollTicket(app, 'up')
    await type(app, 'ticket-stop', '1000')
    await until(app, async () => !(await shows(app, 'Enter a stop price')()), 'the reason gone after a second failure')
    expect(sends()).toBe(before)
  },
  { targets: ['ios'] }
)

test(
  'ticket: read-only disables sending and says why; review still works',
  async () => {
    const s = await testServer()
    const app = await fixture({ reset: '1', canvas: '0', biometry: 'pass', lock: '0', tradekey: '1', pose: 'auto', tab: 'portfolio', pair: s.pairLink() })
    await until(app, exists(app, 'page-portfolio'), 'app')
    const before = s.audit(50).filter((a) => a.action === 'orders.submit').length
    await app.getByRole('button', { name: 'Settings' }).tap()
    await until(app, exists(app, 'readonly'), 'read-only control')
    await app.getByTestId('readonly').tap()
    // it asks first: nothing is on until the second tap
    await until(app, exists(app, 'readonly-confirm'), 'the question')
    expect(await app.getByTestId('bar-read-only').count()).toBe(0)
    expect(s.audit(50).some((a) => a.action === 'server.setReadOnly')).toBe(false)
    await confirm(app, 'readonly-confirm')
    await until(app, exists(app, 'bar-read-only'), 'the bar says so')

    const why = 'Read-only is on. An admin device can turn it off in Settings. Review still works.'
    await refixture(app, { tab: 'ticket' })
    await until(app, exists(app, 'ticket-limit'), 'an order to start with')
    await until(app, shows(app, why), 'disabled reason')
    await type(app, 'ticket-limit', '1')
    await app.getByTestId('ticket-review').tap()
    await until(app, exists(app, 'review-bp-effect'), 'review passes in read-only')
    // where Send would stand is why there is none
    await app.clock.advance(1500)
    expect(await app.getByTestId('ticket-send').count()).toBe(0)
    expect(await shows(app, why)()).toBe(true)
    expect(s.audit(50).filter((a) => a.action === 'orders.submit').length).toBe(before)

    // turn it off again (this device holds admin): Settings is still under the ticket
    const head = app.getByTestId('ticket-review-result')
    await app.swipe({ locator: head, x: 180, y: 2 }, { locator: head, x: 180, y: 420 }, { durationMs: 200 })
    await until(app, exists(app, 'readonly'), 'read-only control again')
    await app.getByTestId('readonly').tap()
    await until(app, async () => s.audit(50).filter((a) => a.action === 'server.setReadOnly').length === 2, 'read-only off')
    await until(app, async () => (await app.getByTestId('bar-read-only').count()) === 0, 'the bar offers Trade again')
  },
  { targets: ['ios'] }
)

// A sheet's content is laid out beside the window. When Search's field got the
// keyboard after the ticket had been open, iOS scrolled the whole app 136 points
// to the left to show it, and every tab stayed there.
test(
  'ticket: once it has closed, Search still stands in the whole width of the screen',
  async () => {
    const s = await testServer()
    const app = await fixture({ reset: '1', canvas: '0', biometry: 'pass', lock: '0', tradekey: '1', pose: 'iphone', tab: 'portfolio', pair: s.pairLink() })
    const keys = (up: boolean) => until(app, async () => ((await app.native()).keyboardFrame !== null) === up, up ? 'the keyboard' : 'no keyboard')
    await until(app, exists(app, 'held-NVDA-0'), 'the option that is held')
    await app.getByTestId('held-NVDA-0').tap()
    await until(app, exists(app, 'held-NVDA-0-trade'), 'position opened')
    await app.getByTestId('held-NVDA-0-trade').tap()
    await until(app, exists(app, 'ticket-close-held'), 'the ticket')
    await app.clock.advance(600)
    await app.getByTestId('ticket-close-held').tap()
    await until(app, exists(app, 'ticket-limit'), 'its price')
    await app.getByTestId('ticket-limit').tap()
    await keys(true)
    // it is still on its way up, and its button with it: until it stands, a touch on it does nothing
    await app.clock.advance(800)
    await app.getByTestId('ticket-keys-close').tap()
    await keys(false)
    await app.clock.advance(600)
    const sheet = app.getByTestId('ticket-sheet')
    await app.swipe({ locator: sheet, x: 200, y: 10 }, { locator: sheet, x: 200, y: 400 }, { durationMs: 200 })
    await until(app, async () => (await app.getByTestId('ticket-sheet').count()) === 0, 'the ticket closed')

    await app.getByTestId('tab-search').tap()
    await keys(true)
    await until(app, async () => (await exists(app, 'search-result-NVDA')()) && (await exists(app, 'search-result-SPY')()), 'the last two symbols')
    await app.clock.advance(1000)
    // a place on the screen, not in the row: 136 points further left the row would end before it, however often it is touched
    const there = { x: 320, y: 145 }
    await until(
      app,
      async () => {
        if (await exists(app, 'page-chart')()) return true
        await app.touch([
          { phase: 'down', atMs: 0, point: there },
          { phase: 'up', atMs: 60, point: there }
        ])
        return false
      },
      'a symbol picked at the right of its row',
      8000
    )
  },
  { targets: ['ios'] }
)
