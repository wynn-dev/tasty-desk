import { test } from 'one/test'
import { exists, fixture, until } from './support/app'
import { testServer } from './support/server'

// Live quotes stream into the watchlist; adding a symbol syncs to the server.
test(
  'watchlist: streams live prices and adds a symbol through search',
  async () => {
    const s = await testServer()
    const app = await fixture({ reset: '1', canvas: '0', biometry: 'pass', lock: '0', later: '1', grid: 'text', pose: 'closed', tab: 'watch', pair: s.pairLink() })
    await until(app, exists(app, 'symbol-strip'), 'symbol strip')
    const strip = app.getByTestId('symbol-strip')
    await until(app, async () => /\d+\.\d\d/.test(await strip.text()), 'a live price')
    const first = await strip.text()
    await until(app, async () => (await strip.text()) !== first, 'a price change', 10_000)

    await app.getByTestId('watch-add').tap()
    await until(app, exists(app, 'search-input'), 'search sheet')
    await app.getByTestId('search-input').fill('JPM')
    await until(app, exists(app, 'search-result-JPM'), 'JPM suggestion')
    await app.getByTestId('search-result-JPM').tap()
    // picking it selects it everywhere and appends it to the list (synced to the server)
    await until(app, async () => (await strip.text()).includes('JPM'), 'JPM selected')
    await until(app, async () => /JPM \d+\.\d\d/.test(await strip.text()), 'a live JPM price')
  },
  { targets: ['ios'] }
)
