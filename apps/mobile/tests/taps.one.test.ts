import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { expect, test } from 'one/test'
import { exists, fixture, shows, until } from './support/app'
import { testServer } from './support/server'

type App = Awaited<ReturnType<typeof fixture>>
const tap = (app: App, x: number, y: number) =>
  app.touch([
    { phase: 'down', atMs: 0, point: { x, y } },
    { phase: 'up', atMs: 60, point: { x, y } }
  ])

/** A fling of 8 moves, `step` points each, and a tap at x, y while the list still coasts. */
async function flingThenTap(app: App, x: number, y: number, from: number, wait: number, step = -28) {
  await app.touch([
    { phase: 'down', atMs: 0, point: { x, y: from } },
    ...Array.from({ length: 8 }, (_, i) => ({ phase: 'move' as const, atMs: (i + 1) * 8, point: { x, y: from + (i + 1) * step } })),
    { phase: 'up', atMs: 68, point: { x, y: from + 8 * step } }
  ])
  await new Promise((r) => setTimeout(r, wait))
  await tap(app, x, y)
}

test(
  'chain: a touch that stops a coasting list, or drifts, stages nothing; a tap does, and its row stays put',
  async () => {
    const s = await testServer()
    const app = await fixture({ reset: '1', canvas: '0', biometry: 'pass', lock: '0', later: '1', grid: 'canvas', pose: 'iphone', tab: 'options', symbol: 'NVDA', pair: s.pairLink() })
    const centre = async () => Number(await app.getByTestId('chain-canvas-centre').text())
    // the calls' bids stand right of the 112 points of chart
    const bid = { x: 142, y: 480 }
    const staged = exists(app, 'staged-bar')
    await until(app, async () => (await centre()) > 0, 'chain')
    await app.clock.advance(1000)
    const opened = await centre()

    await flingThenTap(app, bid.x, bid.y, 630, 0)
    await app.clock.advance(1500)
    expect(await staged()).toBe(false)
    // the highest strike is at the top, as on the chart
    const flung = await centre()
    expect(flung < opened).toBe(true)

    // back again, so gently that it is still coasting then: a near expiration has few rows, and at
    // the end of them the list stands, where a tap does stage
    await flingThenTap(app, bid.x, bid.y, 400, 400, 9)
    await app.clock.advance(1500)
    expect(await staged()).toBe(false)
    // it went further than the finger, which moved it two strikes of 2.5
    expect((await centre()) - flung > 5).toBe(true)

    // a finger that slides off the price it landed on
    await app.touch([
      { phase: 'down', atMs: 0, point: bid },
      { phase: 'move', atMs: 60, point: { x: bid.x + 9, y: bid.y + 4 } },
      { phase: 'move', atMs: 120, point: { x: bid.x + 18, y: bid.y + 5 } },
      { phase: 'up', atMs: 180, point: { x: bid.x + 18, y: bid.y + 5 } }
    ])
    await app.clock.advance(500)
    expect(await staged()).toBe(false)

    const stood = await centre()
    await tap(app, bid.x, bid.y)
    await until(app, staged, 'a tap on a list that stands still stages')
    await app.clock.advance(800)
    // the legs take the place of the symbol in the bar, and no room of the list
    expect(await centre()).toBe(stood)
  },
  { targets: ['ios'] }
)

test(
  'watchlist: a touch that stops a coasting list picks no symbol; a tap does',
  async () => {
    const s = await testServer()
    // a list long enough to coast
    const items = ['SPY', ...Array.from({ length: 60 }, (_, i) => `ZZ${String.fromCharCode(65 + (i % 26))}${i < 26 ? 'A' : i < 52 ? 'B' : 'C'}`)].map((symbol) => ({ symbol, instrumentType: 'Equity', streamerSymbol: symbol }))
    const sql = (q: string) => execFileSync('sqlite3', [join(s.config, 'data', 'simulator', 'tdsrv.db'), q], { encoding: 'utf8' })
    const was = sql("select quote(value) from kv where key = 'watchlists'").trim()
    sql(`insert or replace into kv (key, value) values ('watchlists', '${JSON.stringify({ lists: [{ name: 'Main', items }], rev: 50 })}')`)
    try {
      const app = await fixture({ reset: '1', canvas: '0', biometry: 'pass', lock: '0', later: '1', grid: 'canvas', pose: 'closed', tab: 'lists', pair: s.pairLink() })
      // a picked symbol opens its chart; a tab is not built before it is first shown
      const picked = exists(app, 'page-chart')
      await until(app, shows(app, 'ZZDA'), 'watchlist')
      await app.clock.advance(1000)
      for (const wait of [0, 400]) {
        await flingThenTap(app, 200, 315, 535, wait)
        await app.clock.advance(1500)
        expect(await picked()).toBe(false)
      }
      await tap(app, 200, 315)
      await until(app, picked, 'a tap picks the symbol')
    } finally {
      // the suites after this one share the server
      sql(was ? `update kv set value = ${was} where key = 'watchlists'` : "delete from kv where key = 'watchlists'")
    }
  },
  { targets: ['ios'] }
)
