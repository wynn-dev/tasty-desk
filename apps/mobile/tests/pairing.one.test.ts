import { expect, test } from 'one/test'
import { exists, fixture, openLink, refixture, shows, type, until } from './support/app'
import { testServer, type TestServer } from './support/server'

const devices = (s: TestServer) => (JSON.parse(s.cli(['devices', 'list', '--json'])) as unknown[]).length

// Pair a new install once with a link, register the biometric trade key, land on live data.
test(
  'pairing: link → device key → new install note → trade key → live watchlist',
  async () => {
    const s = await testServer()
    const app = await fixture({ reset: '1', fresh: '1', canvas: '0', biometry: 'pass', lock: '0', pose: 'closed' })
    await until(app, shows(app, 'Pair with your server'), 'pairing screen')

    // a wrong code is refused and nothing is stored
    await app.getByTestId('pair-manual').tap()
    await type(app, 'pair-url', s.url)
    await type(app, 'pair-code', 'AAAAA-AAAAA')
    await app.getByTestId('pair-submit').tap()
    await until(app, exists(app, 'pair-error'), 'pairing error')

    await app.getByTestId('pair-offer-forget').tap()
    openLink(s.pairLink(['read', 'preview', 'trade', 'modify']))
    await until(app, shows(app, s.url), 'the server behind the new link')
    await app.getByTestId('pair-submit').tap()
    // said once, before anything else: this phone knows of no earlier sends
    await until(app, exists(app, 'new-install'), 'the note of a new install')
    await app.getByTestId('new-install-done').tap()
    await until(app, exists(app, 'tradekey-enable'), 'trade key prompt')
    expect(await app.getByTestId('new-install').count()).toBe(0)
    await app.getByTestId('tradekey-enable').tap()
    await until(app, exists(app, 'page-lists'), 'the app')
    await until(app, async () => (await app.getByTestId('conn-label').count()) === 0 && await exists(app, 'symbol-strip')(), 'live connection')

    const devices = JSON.parse(s.cli(['devices', 'list', '--json'])) as { name: string; tradeKey: boolean; permissions: string[]; createdAt: string }[]
    const me = devices.sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0]
    expect(!!me).toBe(true)
    expect(me!.tradeKey).toBe(true)
    expect(me!.permissions).toEqual(['read', 'preview', 'trade', 'modify'])
  },
  { targets: ['ios'] }
)

// A link opened from outside the app (the Camera's scan, a message, a web page) is not the person's own doing yet.
test(
  'pairing: an opened link shows the server and waits for Pair',
  async () => {
    const s = await testServer()
    const app = await fixture({ reset: '1', canvas: '0', biometry: 'pass', lock: '0', later: '1', pose: 'closed' })
    await until(app, shows(app, 'Pair with your server'), 'pairing screen')
    const before = devices(s)

    // a code that is no longer good: shown all the same, and refused when Pair is pressed
    openLink(s.pairLink().replace(/code=[^&]+/, 'code=AAAAA-AAAAA'))
    await until(app, exists(app, 'pair-offer'), 'the opened link')
    await app.getByTestId('pair-submit').tap()
    await until(app, exists(app, 'pair-error'), 'pairing error')

    // a second link takes the place of the first
    openLink(s.pairLink())
    await until(app, async () => (await app.getByTestId('pair-error').count()) === 0, 'the second link')
    // each a whole line of the card: the runner reads text() of controls only
    await until(app, shows(app, s.url), 'the address of the server')
    expect(await app.getByTestId('pair-offer-address').count()).toBe(1)
    expect(await shows(app, 'The link calls it “Test desk”. Anyone can write a name into a link. Go by the address.')()).toBe(true)
    await app.clock.advance(3000)
    expect(await app.getByText('Pair with your server').count()).toBe(1)
    expect(devices(s)).toBe(before)

    await app.getByTestId('pair-submit').tap()
    await until(app, exists(app, 'page-lists'), 'the desk')
    expect(devices(s)).toBe(before + 1)
  },
  { targets: ['ios'] }
)

test(
  'pairing: a link opened while paired changes nothing, and is not used after Unpair',
  async () => {
    const s = await testServer()
    const app = await fixture({ reset: '1', canvas: '0', biometry: 'pass', lock: '0', later: '1', pose: 'closed', pair: s.pairLink() })
    await until(app, exists(app, 'page-lists'), 'the desk')
    const before = devices(s)

    openLink(s.pairLink())
    const unused = 'This iPhone is already paired with Test desk. Nothing was changed, and the link was not kept. To pair with another server, unpair in Settings first.'
    await until(app, shows(app, 'The pairing link was not used'), 'the unused link notice')
    await until(app, shows(app, unused), 'the note of a link that was not used')
    expect(await app.getByTestId('link-unused-close').count()).toBe(1)
    expect(await app.getByTestId('page-lists').count()).toBe(1)

    // unpairs as Settings › Unpair does (lib/conn.ts unpair)
    await refixture(app, { reset: '1' })
    await until(app, shows(app, 'Pair with your server'), 'pairing screen')
    await app.clock.advance(3000)
    expect(await app.getByText('Pair with your server').count()).toBe(1)
    expect(await app.getByTestId('pair-offer').count()).toBe(0)
    expect(devices(s)).toBe(before)
  },
  { targets: ['ios'] }
)

// Any other tastydesk:// link is no screen of the app: nothing changes.
test(
  'links: a link that is no pairing link leaves the app as it was',
  async () => {
    const s = await testServer()
    const app = await fixture({ reset: '1', canvas: '0', biometry: 'pass', lock: '0', later: '1', pose: 'closed', pair: s.pairLink() })
    await until(app, exists(app, 'page-lists'), 'the desk')
    await refixture(app, { tab: 'portfolio' })
    await until(app, exists(app, 'page-portfolio'), 'Portfolio')
    await app.getByRole('button', { name: 'Settings' }).tap()
    await until(app, exists(app, 'settings-conn'), 'Settings')
    for (const link of ['tastydesk://hello', 'tastydesk://nosuchroute/deeper?x=1', 'tastydesk:///pairing']) {
      openLink(link)
      await app.clock.advance(2000)
      expect(await app.getByTestId('settings-conn').count()).toBe(1)
      expect(await app.getByTestId('link-unused-close').count()).toBe(0)
    }
  },
  { targets: ['ios'] }
)
