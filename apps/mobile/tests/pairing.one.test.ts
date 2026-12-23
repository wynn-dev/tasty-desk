import { expect, test } from 'one/test'
import { exists, fixture, shows, type, until } from './support/app'
import { testServer } from './support/server'

// Pair a new install once with a link, register the biometric trade key, land on live data.
test(
  'pairing: link → device key → new install note → trade key → live watchlist',
  async () => {
    const s = await testServer()
    const app = await fixture({ reset: '1', fresh: '1', canvas: '0', biometry: 'pass', lock: '0', pose: 'closed' })
    await until(app, shows(app, 'Pair with your server'), 'pairing screen')

    // a wrong code is refused and nothing is stored
    await type(app, 'pair-link', s.pairLink().replace(/code=[^&]+/, 'code=AAAAA-AAAAA'))
    await app.getByTestId('pair-submit').tap()
    await until(app, exists(app, 'pair-error'), 'pairing error')

    await type(app, 'pair-link', s.pairLink(['read', 'preview', 'trade', 'modify']))
    await app.getByTestId('pair-submit').tap()
    // said once, before anything else: this phone knows of no earlier sends
    await until(app, exists(app, 'new-install'), 'the note of a new install')
    await app.getByTestId('new-install-done').tap()
    await until(app, exists(app, 'tradekey-enable'), 'trade key prompt')
    expect(await app.getByTestId('new-install').count()).toBe(0)
    await app.getByTestId('tradekey-enable').tap()
    await until(app, exists(app, 'tab-watch'), 'the app')
    await until(app, async () => (await app.getByText('LIVE').count()) > 0, 'live connection')

    const devices = JSON.parse(s.cli(['devices', 'list', '--json'])) as { name: string; tradeKey: boolean; permissions: string[]; createdAt: string }[]
    const me = devices.sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0]
    expect(!!me).toBe(true)
    expect(me!.tradeKey).toBe(true)
    expect(me!.permissions).toEqual(['read', 'preview', 'trade', 'modify'])
  },
  { targets: ['ios'] }
)
