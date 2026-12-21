import { expect, test } from 'one/test'
import { exists, fixture, layoutMode, until } from './support/app'
import { testServer } from './support/server'

// The iPhone Duo poses (window shapes measured on the simulator) pick the
// layout; the symbol and the staged order survive unfolding.
test(
  'layout: closed → tabs, flat → 3-pane desk, half open → split across the fold; state carries over',
  async () => {
    const s = await testServer()
    let app = await fixture({ reset: '1', biometry: 'pass', lock: '0', later: '1', pose: 'closed', tab: 'trade', pair: s.pairLink() })
    await until(app, exists(app, 'layout-mode'), 'shell')
    expect(await layoutMode(app)).toBe('compact')
    await until(app, exists(app, 'ticket-buy-symbol'), 'ticket')
    await app.getByTestId('ticket-buy-symbol').tap()
    await until(app, exists(app, 'ticket-limit'), 'staged order')

    app = await fixture({ pose: 'flat' })
    await until(app, async () => (await layoutMode(app)) === 'desk-3', 'desk')
    expect(await app.getByTestId('side-ticket').count()).toBe(1)
    // the staged order is still there after unfolding
    expect(await app.getByTestId('ticket-limit').count()).toBe(1)

    app = await fixture({ pose: 'book' })
    await until(app, async () => (await layoutMode(app)) === 'split-row', 'book split')
    app = await fixture({ pose: 'tabletop' })
    await until(app, async () => (await layoutMode(app)) === 'split-column', 'tabletop split')
    app = await fixture({ pose: 'iphone' })
    await until(app, async () => (await layoutMode(app)) === 'compact', 'iPhone 18 Pro')
    await fixture({ pose: 'auto' })
  },
  { targets: ['ios'] }
)
