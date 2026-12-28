import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { expect, test } from 'one/test'
import type { SyncedWatchlists } from '@tasty-desk/core/types'
import { exists, fixture, pickInMenu, shows, until } from './support/app'
import { testServer } from './support/server'

type App = Awaited<ReturnType<typeof fixture>>
type Handle = { locator: ReturnType<App['getByRole']> }

// Give the native handle time to lift before moving to the target.
async function drag(app: App, from: Handle, to: Handle) {
  await app.touch([
    { phase: 'down', atMs: 0, point: from },
    { phase: 'move', atMs: 550, point: from },
    { phase: 'move', atMs: 1100, point: to },
    { phase: 'up', atMs: 1500, point: to }
  ])
}

// Live quotes stream into the watchlist; adding a symbol syncs to the server.
test(
  'watchlist: streams live prices and adds a symbol through search',
  async () => {
    const s = await testServer()
    const app = await fixture({ reset: '1', canvas: '0', biometry: 'pass', lock: '0', later: '1', grid: 'text', pose: 'iphone', tab: 'lists', pair: s.pairLink() })
    await until(app, exists(app, 'symbol-strip'), 'symbol strip')
    const strip = app.getByTestId('symbol-strip')
    await app.clock.advance(1000)
    await until(app, async () => /\d+\.\d\d/.test(await strip.text()), 'a live price')
    const first = await strip.text()
    await until(app, async () => (await strip.text()) !== first, 'a price change', 10_000)

    await app.getByRole('button', { name: 'Add symbol' }).tap()
    await until(app, exists(app, 'search-input'), 'search sheet')
    await app.clock.advance(600)
    await app.getByTestId('search-input').fill('JPM')
    await until(app, exists(app, 'search-result-JPM'), 'JPM suggestion')
    await app.getByTestId('search-result-JPM').tap()
    // picking it selects it everywhere and appends it to the list (synced to the server)
    await until(app, async () => (await strip.text()).includes('JPM'), 'JPM selected')
    await until(app, async () => /JPM,\s*\d+\.\d\d/.test(await strip.text()), 'a live JPM price')
  },
  { targets: ['ios'] }
)

const keyboard = async (app: App) => (await app.native()).keyboardFrame !== null

async function search(app: App) {
  await until(app, exists(app, 'tab-search'), 'the tabs')
  await app.getByTestId('tab-search').tap()
}

// A row can look right and take no touch: each of these is one short touch, and it has to count.
// It could go dead when the keyboard came up after it, so some are touched before that and some after.
test(
  'search: the keyboard comes up each time it opens empty and stays away from results; the first touch on a result opens its chart',
  async () => {
    const s = await testServer()
    const app = await fixture({ reset: '1', canvas: '0', biometry: 'pass', lock: '0', later: '1', pose: 'iphone', tab: 'chart', pair: s.pairLink() })
    const spy = app.getByTestId('search-result-SPY')
    const open = async (n: string) => {
      const there = { locator: spy, x: 120, y: 26 }
      await app.touch([
        { phase: 'down', atMs: 0, point: there },
        { phase: 'up', atMs: 60, point: there }
      ])
      await until(app, exists(app, 'page-chart'), `the chart after touch ${n}`, 2500)
    }
    for (let i = 0; i < 8; i++) {
      await search(app)
      await until(app, exists(app, 'search-result-SPY'), 'SPY')
      if (i % 2) await until(app, () => keyboard(app), `the keyboard on opening ${i + 1}`, 5000)
      await open(`${i + 1}`)
    }
    await search(app)
    await until(app, () => keyboard(app), 'the keyboard', 5000)
    await app.getByText('Symbol or company').fill('SP')
    await until(app, exists(app, 'search-result-SPX'), 'what SP finds')
    await open('on a result')
    for (let i = 0; i < 6; i++) {
      await search(app)
      await until(app, exists(app, 'search-result-SPX'), 'the results again')
      await app.clock.advance([200, 500, 800][i % 3]!)
      expect(await keyboard(app)).toBe(false)
      await open(`${i + 1} on return`)
    }
  },
  { targets: ['ios'] }
)

test(
  'search: the last result can be scrolled out from under the keyboard',
  async () => {
    const s = await testServer()
    const app = await fixture({ reset: '1', canvas: '0', biometry: 'pass', lock: '0', later: '1', pose: 'iphone', tab: 'chart', pair: s.pairLink() })
    await search(app)
    await until(app, () => keyboard(app), 'the keyboard', 5000)
    await app.getByText('Symbol or company').fill('S')
    await until(app, exists(app, 'search-result-SPY'), 'the first of nine')
    await app.clock.advance(800)
    const list = { locator: app.getByTestId('search-page'), x: 150 }
    await app.swipe({ ...list, y: 330 }, { ...list, y: 60 }, { durationMs: 250 })
    await app.clock.advance(1200)
    expect(await keyboard(app)).toBe(true)
    await until(app, exists(app, 'search-result-SPX'), 'the ninth')
    await app.getByTestId('search-result-SPX').tap()
    await until(app, exists(app, 'page-chart'), 'its chart')
  },
  { targets: ['ios'] }
)

test(
  'watchlist: drag a native handle across several rows and back, syncing each drop',
  async () => {
    const server = await testServer()
    const app = await fixture({ reset: '1', canvas: '0', biometry: 'pass', lock: '0', later: '1', pose: 'iphone', tab: 'lists', pair: server.pairLink(['read']) })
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
    await app.clock.advance(950)
    await drag(app, handle(first), handle(original[3]!))
    await until(app, async () => saved()[3] === first, 'downward drop on server')
    expect(saved()).toEqual([...original.slice(1, 4), first, ...original.slice(4)])
    await app.getByRole('button', { name: 'Done' }).tap()
    await app.getByRole('button', { name: 'Edit watchlist' }).tap()
    await app.clock.advance(950)
    await drag(app, handle(first), handle(original[1]!))
    await until(app, async () => saved()[0] === first, 'upward drop on server')
    expect(saved()).toEqual(original)
  },
  { targets: ['ios'] }
)

// At the largest text size the flat Duo's list is too narrow for two contracts of one root: they are edited in a sheet.
test(
  'watchlist: an edit from the sheet that is not saved says why in the sheet, until one is',
  async () => {
    const server = await testServer()
    const db = join(server.config, 'data', 'simulator', 'tdsrv.db')
    const sql = (q: string) => execFileSync('sqlite3', [db, q], { encoding: 'utf8' })
    const symbols = ['SPXW  261223C06850000', 'SPXW  261224C06850000']
    const lists = [{ name: 'Main', items: symbols.map((symbol) => ({ symbol, instrumentType: 'Equity Option', streamerSymbol: `.SPXW${symbol.slice(6, 13)}6850` })) }]
    sql(`insert or replace into kv (key, value) values ('watchlists', '${JSON.stringify({ lists, rev: 50 })}')`)
    const app = await fixture({ reset: '1', canvas: '0', biometry: 'pass', lock: '0', later: '1', pose: 'flat', tab: 'lists', text: '2', pair: server.pairLink(['read']) })
    const saved = () => (JSON.parse(sql("select value from kv where key='watchlists'")) as SyncedWatchlists).lists[0]!.items.map((i) => i.symbol)
    const handle = (day: number) => ({ locator: app.getByRole('button', { name: `Reorder SPXW 12/${day}/26 6850C` }) })

    await app.getByRole('button', { name: 'Edit watchlist' }).tap()
    await until(app, exists(app, 'watch-edit-done'), 'the editor in its sheet')
    await app.clock.advance(800)
    sql("create trigger refuse before insert on kv when new.key = 'watchlists' begin select raise(abort, 'disk full'); end")
    await app.clock.advance(950)
    await drag(app, handle(23), handle(24))
    await until(app, exists(app, 'watch-notice'), 'why it was not saved')
    expect(await app.getByTestId('watch-notice').count()).toBe(1)
    expect(await app.getByTestId('watch-edit-done').count()).toBe(1)
    expect(saved()).toEqual(symbols)

    sql('drop trigger refuse')
    await app.clock.advance(800)
    // the rows are back as the server has them: the same drag works again
    await app.clock.advance(950)
    await drag(app, handle(23), handle(24))
    await until(app, async () => saved()[0] === symbols[1], 'the next drop on the server')
    await until(app, async () => (await app.getByTestId('watch-notice').count()) === 0, 'the notice gone')

    await app.getByTestId('watch-edit-done').tap()
    await until(app, async () => (await app.getByTestId('watch-edit-done').count()) === 0, 'the sheet closed')
    await app.clock.advance(800)
    // the pane keeps a way back to the rows, however often the sheet is closed
    await app.getByRole('button', { name: 'Edit watchlist' }).tap()
    await until(app, exists(app, 'watch-edit-done'), 'the sheet again')
    await app.clock.advance(800)
    await app.getByTestId('watch-edit-done').tap()
    await until(app, async () => (await app.getByTestId('watch-edit-done').count()) === 0, 'the sheet closed again')
    await app.clock.advance(800)
    await pickInMenu(app, 'Watchlists', 'Rename')
    await until(app, shows(app, 'Rename Main'), 'Rename, from the pane')
  },
  { targets: ['ios'] }
)
