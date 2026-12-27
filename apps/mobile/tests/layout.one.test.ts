import { expect, test } from 'one/test'
import { exists, fixture, layoutMode, refixture, shows, type, until } from './support/app'
import { testServer } from './support/server'

// The iPhone Duo poses (window shapes measured on the simulator) pick the
// layout; the staged order survives unfolding and folding. Poses are forced
// (lib/testing.ts) because One 3.18's test driver cannot touch the Duo
// simulator; the real fold is checked with agent-device (docs/README).
// On a narrow test window the forced desk is wider than the screen, so the
// test checks the chosen mode and the state after folding back, not off-screen panes.
test(
  'layout: closed → one pane, flat → panes side by side, half open → split across the fold; state carries over',
  async () => {
    const s = await testServer()
    const app = await fixture({ reset: '1', canvas: '0', biometry: 'pass', lock: '0', later: '1', pose: 'closed', tab: 'ticket', pair: s.pairLink() })
    await until(app, exists(app, 'layout-mode'), 'the app')
    expect(await layoutMode(app)).toBe('compact')
    await until(app, exists(app, 'ticket-limit'), 'the ticket with an order')
    // a price of its own, so that the order after folding is this one
    await type(app, 'ticket-limit', '1.23')
    // with the number pad up the sheet stands over the field the fixtures are typed into
    await app.getByTestId('ticket-keys-close').tap()
    await app.clock.advance(1000)

    await refixture(app, { pose: 'flat' })
    await until(app, async () => (await layoutMode(app)) === 'desk-3', 'desk')

    await refixture(app, { pose: 'book' })
    await until(app, async () => (await layoutMode(app)) === 'split-row', 'book split')
    await refixture(app, { pose: 'tabletop' })
    await until(app, async () => (await layoutMode(app)) === 'split-column', 'tabletop split')
    await refixture(app, { pose: 'iphone' })
    await until(app, async () => (await layoutMode(app)) === 'compact', 'iPhone 18 Pro')
    // the staged order and the open ticket survived every pose change
    // (the runner reads a field by its label, so the price is read in the review)
    await app.getByTestId('ticket-review').tap()
    await until(app, shows(app, 'Limit 1.23, good for the day'), 'staged order after folding')
    await refixture(app, { pose: 'auto' })
  },
  { targets: ['ios'] }
)

// Neither the future nor the option is on a list. A cached price must
// not survive as current P/L when the server drops this phone.
test(
  'layout: positions after folding need live quotes, including holdings on no list',
  async () => {
    const s = await testServer()
    const app = await fixture({ reset: '1', canvas: '0', biometry: 'pass', lock: '0', later: '1', pose: 'flat', tab: 'positions', pair: s.pairLink(['read']) })
    await until(app, exists(app, 'page-portfolio'), 'desk account')
    await refixture(app, { pose: 'book' })
    await until(app, async () => (await layoutMode(app)) === 'split-row', 'account beside chart')
    await refixture(app, { pose: 'tabletop' })
    await until(app, exists(app, 'page-portfolio'), 'tabletop account')
    await refixture(app, { pose: 'closed', tab: 'positions' })
    const future = () => app.getByTestId('held-/ES-0').text()
    await until(app, exists(app, 'day-pl'), 'all positions priced')
    await until(app, async () => (await future()).includes('$'), 'live future P/L')
    const devices = JSON.parse(s.cli(['devices', 'list', '--json'])) as { id: string; createdAt: string }[]
    const me = devices.sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0]
    s.cli(['devices', 'revoke', me.id])
    await until(app, shows(app, 'This iPhone was removed from the server'), 'connection closed')
    await until(app, exists(app, 'day-pl-stale'), 'the cached total is dimmed')
    const cached = await future()
    expect(cached.includes('$')).toBe(true)
    await app.clock.advance(1000)
    expect(await future()).toBe(cached)
  },
  { targets: ['ios'] }
)
