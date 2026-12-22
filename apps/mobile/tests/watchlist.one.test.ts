import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { expect, test } from 'one/test'
import type { SyncedWatchlists } from '@tasty-desk/core/types'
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

test(
  'watchlist: drag a native handle across several rows and back, syncing each drop',
  async () => {
    const server = await testServer()
    const app = await fixture({ reset: '1', canvas: '0', biometry: 'pass', lock: '0', later: '1', pose: 'closed', tab: 'watch', pair: server.pairLink(['read']) })
    const saved = () => {
      const db = join(server.config, 'data', 'simulator', 'tdsrv.db')
      const value = execFileSync('sqlite3', [db, "select value from kv where key='watchlists'"], { encoding: 'utf8' })
      const lists: SyncedWatchlists = JSON.parse(value)
      return lists.lists[0]!.items.map((item) => item.symbol)
    }
    await until(app, async () => saved().length >= 4, 'synced Main list')
    const original = saved()
    const first = original[0]!
    await app.getByRole('button', { name: 'Edit watchlist' }).tap()
    const handle = (symbol: string) => ({ locator: app.getByRole('button', { name: `Reorder ${symbol}` }) })
    await app.drag(handle(first), handle(original[3]!), { durationMs: 900 })
    await until(app, async () => saved()[3] === first, 'downward drop on server')
    expect(saved()).toEqual([...original.slice(1, 4), first, ...original.slice(4)])
    await app.getByRole('button', { name: 'Done' }).tap()
    await app.getByRole('button', { name: 'Edit watchlist' }).tap()
    await app.drag(handle(first), handle(original[1]!), { durationMs: 900 })
    await until(app, async () => saved()[0] === first, 'upward drop on server')
    expect(saved()).toEqual(original)
  },
  { targets: ['ios'] }
)
