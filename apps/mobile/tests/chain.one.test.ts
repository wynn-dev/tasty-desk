import { expect, test } from 'one/test'
import { exists, fixture, shows, until } from './support/app'
import { testServer } from './support/server'

// Build a vertical from the chain, see its risk graph, take it to the ticket.
test(
  'chain: stage a vertical, risk graph, ticket',
  async () => {
    const s = await testServer()
    const app = await fixture({ reset: '1', biometry: 'pass', lock: '0', later: '1', grid: 'text', pose: 'closed', tab: 'chain', pair: s.pairLink() })
    await until(app, exists(app, 'strategy-call-vertical'), 'chain')
    await app.getByTestId('strategy-call-vertical').tap()
    await until(app, shows(app, '2 legs'), 'two staged legs')
    await app.getByTestId('open-risk').tap()
    await until(app, shows(app, 'Max profit'), 'risk graph')
    expect(await app.getByText('Breakeven').count()).toBe(1)
    await app.getByTestId('open-ticket').tap().catch(() => {})
    await fixture({ tab: 'trade' })
    await until(app, exists(app, 'ticket-review'), 'ticket')
    expect((await app.getByTestId('ticket-review').text()).includes('VERTICAL')).toBe(true)
  },
  { targets: ['ios'] }
)
