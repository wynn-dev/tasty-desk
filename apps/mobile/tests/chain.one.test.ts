import { expect, test } from 'one/test'
import { exists, fixture, refixture, scrollTicket, shows, type, until } from './support/app'
import { testServer } from './support/server'

// Build a vertical from the chain, see its risk graph, take it to the ticket.
test(
  'chain: stage a vertical, risk graph, ticket',
  async () => {
    const s = await testServer()
    const app = await fixture({ reset: '1', canvas: '0', biometry: 'pass', lock: '0', later: '1', grid: 'text', pose: 'closed', tab: 'chain', pair: s.pairLink() })
    await until(app, exists(app, 'strategy-call-vertical'), 'chain')
    // the strategies scroll beside the Chain/Vol switch
    const chips = { locator: app.getByTestId('strategy-long-put') }
    await app.drag({ ...chips, x: 20, y: 10 }, { ...chips, x: -90, y: 10 }, { durationMs: 700 })
    await app.clock.advance(800)
    await app.getByTestId('strategy-call-vertical').tap()
    await until(app, exists(app, 'open-risk'), 'staged legs')
    await app.getByTestId('open-risk').tap()
    await until(app, shows(app, 'Max profit'), 'risk graph')
    expect(await app.getByText('Breakeven').count()).toBe(1)
    await app.getByText('DONE').tap()
    await until(app, async () => (await app.getByText('Max profit').count()) === 0, 'risk sheet closed')
    await app.getByTestId('open-ticket').tap()
    await until(app, exists(app, 'ticket-review'), 'ticket')
    console.log('ticket button:', await app.getByTestId('ticket-review').text())
    expect((await app.getByTestId('ticket-review').text()).includes('VERTICAL')).toBe(true)
  },
  { targets: ['ios'] }
)

// The staged option's underlying has no quote yet when the sheet opens: the graph is drawn once it comes.
test(
  'chain: the risk graph of a symbol first quoted by its own sheet',
  async () => {
    const s = await testServer()
    const app = await fixture({ reset: '1', canvas: '0', biometry: 'pass', lock: '0', later: '1', grid: 'text', pose: 'closed', tab: 'chain', pair: s.pairLink() })
    await until(app, exists(app, 'strategy-call-vertical'), 'chain')
    await refixture(app, { leg: 'IBM   270108C00375000' })
    await until(app, exists(app, 'open-risk'), 'staged leg')
    await app.getByTestId('open-risk').tap()
    await until(app, exists(app, 'risk-graph'), 'quote of the underlying')
    await until(app, exists(app, 'risk-plot'), 'risk graph drawn')
  },
  { targets: ['ios'] }
)

// Four legs over two expirations are too long for the bar: it counts them, and a tap shows each in the ticket.
test(
  'chain: legs that do not fit the bar whole are counted, and all in the ticket',
  async () => {
    const s = await testServer()
    const app = await fixture({ reset: '1', canvas: '0', biometry: 'pass', lock: '0', later: '1', grid: 'text', pose: 'closed', tab: 'chain', pair: s.pairLink() })
    await until(app, exists(app, 'strategy-call-vertical'), 'chain')
    await refixture(app, { leg: '-SPXW  270108C06850000,-SPXW  270108P06850000,SPX   270115C06850000,SPX   270115P06850000' })
    await until(app, exists(app, 'staged-count'), 'the count')
    const count = await app.getByTestId('staged-count').text()
    console.log('count:', JSON.stringify(count))
    expect(/SPX · 4 legs.*2 expirations/.test(count)).toBe(true)
    await app.getByTestId('staged-count').tap()
    await until(app, exists(app, 'ticket-review'), 'ticket')
    for (const leg of ['SPXW 01/08/27 6850C', 'SPXW 01/08/27 6850P', 'SPX 01/15/27 6850C', 'SPX 01/15/27 6850P']) await until(app, shows(app, leg), leg)
  },
  { targets: ['ios'] }
)

// The server's lines above the button name the contract with the words that are signed, never by its code.
test(
  'ticket: the review of an option names its contract as the button under it does',
  async () => {
    const s = await testServer()
    const app = await fixture({ reset: '1', canvas: '0', biometry: 'pass', lock: '0', tradekey: '1', later: '1', grid: 'text', pose: 'closed', tab: 'chain', pair: s.pairLink() })
    await until(app, exists(app, 'strategy-call-vertical'), 'chain')
    await refixture(app, { leg: 'IBM   270108C00375000' })
    await until(app, exists(app, 'open-ticket'), 'staged leg')
    await app.getByTestId('open-ticket').tap()
    await until(app, exists(app, 'ticket-limit'), 'ticket')
    await scrollTicket(app, 'down')
    await type(app, 'ticket-limit', '1')
    await app.getByTestId('ticket-review').tap()
    await until(app, exists(app, 'ticket-send'), 'reviewed order')
    await until(app, shows(app, 'Buy to Open 1 IBM 01/08/27 375C (Equity Option)'), 'the review names it in words')
    const button = await app.getByTestId('ticket-send').text()
    console.log('send button:', JSON.stringify(button))
    expect(/^BUY( TO OPEN)? 1 IBM 01\/08\/27 375C · LMT 1\.00 · DAY · SIM/.test(button)).toBe(true)
  },
  { targets: ['ios'] }
)
