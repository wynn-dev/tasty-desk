import { expect, test } from 'one/test'
import { exists, fixture, shows, until } from './support/app'
import { testServer } from './support/server'

// Pair once with a link, register the biometric trade key, land on live data.
test(
  'pairing: link → device key → trade key → live watchlist',
  async () => {
    const s = await testServer()
    const app = await fixture({ reset: '1', canvas: '0', biometry: 'pass', lock: '0', pose: 'closed' })
    await until(app, shows(app, 'Pair with your server'), 'pairing screen')

    // a wrong code is refused and nothing is stored
    await app.getByTestId('pair-link').fill(s.pairLink().replace(/code=[^&]+/, 'code=AAAAA-AAAAA'))
    await app.getByTestId('pair-submit').tap()
    await until(app, exists(app, 'pair-error'), 'pairing error')

    await app.getByTestId('pair-link').fill(s.pairLink(['read', 'preview', 'trade', 'modify']))
    await app.getByTestId('pair-submit').tap()
    await until(app, exists(app, 'tradekey-enable'), 'trade key prompt')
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
