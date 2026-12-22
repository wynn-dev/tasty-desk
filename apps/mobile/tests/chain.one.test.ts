import { expect, test } from 'one/test'
import { exists, fixture, refixture, shows, until } from './support/app'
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
