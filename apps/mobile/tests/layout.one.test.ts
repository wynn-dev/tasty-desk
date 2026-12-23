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

// Neither the future nor the option is on the watchlist. A cached price must
// not survive as current P/L when the server drops this phone.
test(
  'layout: positions after folding need live quotes, including holdings outside Watch',
  async () => {
    const s = await testServer()
    const app = await fixture({ reset: '1', canvas: '0', biometry: 'pass', lock: '0', later: '1', pose: 'flat', side: 'positions', pair: s.pairLink(['read']) })
    await until(app, exists(app, 'account-line'), 'desk account')
    await refixture(app, { pose: 'book' })
    await until(app, async () => (await layoutMode(app)) === 'split-row', 'account beside chart')
    await refixture(app, { pose: 'tabletop' })
    await until(app, exists(app, 'account-line'), 'tabletop account')
    await refixture(app, { pose: 'closed', tab: 'account' })
    const future = () => app.getByTestId('held-/ES').text()
    await until(app, exists(app, 'day-pl'), 'all positions priced')
    await until(app, async () => (await future()).includes('$'), 'live future P/L')
    const devices = JSON.parse(s.cli(['devices', 'list', '--json'])) as { id: string; createdAt: string }[]
    const me = devices.sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0]
    s.cli(['devices', 'revoke', me.id])
    await until(app, exists(app, 'refused-banner'), 'connection closed')
    await until(app, exists(app, 'day-pl-stale'), 'the cached total is dimmed')
    const cached = await future()
    expect(cached.includes('$')).toBe(true)
    await app.clock.advance(1000)
    expect(await future()).toBe(cached)
  },
  { targets: ['ios'] }
)
