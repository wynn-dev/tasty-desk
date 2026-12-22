import { expect, test } from 'one/test'
import { exists, fixture, layoutMode, refixture, until } from './support/app'
import { testServer } from './support/server'

// The iPhone Duo poses (window shapes measured on the simulator) pick the
// layout; the staged order survives unfolding and folding. Poses are forced
// (lib/testing.ts) because One 3.18's test driver cannot touch the Duo
// simulator; the real fold is checked with agent-device (docs/README).
// On a narrow test window the forced desk is wider than the screen, so the
// test checks the chosen mode and the state after folding back, not off-screen panes.
test(
  'layout: closed → tabs, flat → 3-pane desk, half open → split across the fold; state carries over',
  async () => {
    const s = await testServer()
    const app = await fixture({ reset: '1', canvas: '0', biometry: 'pass', lock: '0', later: '1', pose: 'closed', tab: 'trade', pair: s.pairLink() })
    await until(app, exists(app, 'layout-mode'), 'shell')
    expect(await layoutMode(app)).toBe('compact')
    await until(app, exists(app, 'ticket-buy-symbol'), 'ticket')
    await app.getByTestId('ticket-buy-symbol').tap()
    await until(app, exists(app, 'ticket-limit'), 'staged order')

    await refixture(app, { pose: 'flat' })
    await until(app, async () => (await layoutMode(app)) === 'desk-3', 'desk')

    await refixture(app, { pose: 'book' })
    await until(app, async () => (await layoutMode(app)) === 'split-row', 'book split')
    await refixture(app, { pose: 'tabletop' })
    await until(app, async () => (await layoutMode(app)) === 'split-column', 'tabletop split')
    await refixture(app, { pose: 'iphone' })
    await until(app, async () => (await layoutMode(app)) === 'compact', 'iPhone 18 Pro')
    // the staged order and the tab survived every pose change (one store, shells swap)
    await until(app, exists(app, 'ticket-limit'), 'staged order after folding')
    await refixture(app, { pose: 'auto' })
  },
  { targets: ['ios'] }
)
