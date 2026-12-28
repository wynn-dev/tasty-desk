import { expect, test } from 'one/test'
import { DUO_POSES } from '../lib/testing'
import { exists, fixture, refixture, shows, type, until } from './support/app'
import { testServer } from './support/server'

// Every pose at every text size, screen by screen: no text cut off, under the
// housing or the clock, or over other text (lib/audit.ts). The poses are forced
// at their own width on an iPhone simulator, as in the layout test.
const SIZES = ['0.9', '1', '1.35', '2']

type App = Awaited<ReturnType<typeof fixture>>

/** What cannot be read on the screen now; streaming prices may be caught between two layouts, so a fault has to stay. */
async function audit(app: App): Promise<string> {
  let found = ''
  for (let i = 0; i < 3; i++) {
    await app.clock.advance(500)
    await app.getByTestId('fixture-cmd').fill('audit;')
    await until(app, async () => !/^(running|done)/.test((found = await app.getByTestId('fixture-result').text())), 'audit')
    if (found === 'readable') return found
  }
  return found
}

for (const pose of Object.keys(DUO_POSES) as (keyof typeof DUO_POSES)[]) {
  test(
    `readable: ${pose}, at every text size`,
    async () => {
      const s = await testServer()
      const app = await fixture({ reset: '1', canvas: '0', biometry: 'pass', lock: '0', later: '1', audit: '1', pose, pair: s.pairLink() })
      await until(app, exists(app, 'layout-mode'), 'the app')
      const bad: string[] = []
      for (const text of SIZES)
        for (const at of ['chart', 'options', 'lists', 'ticket', 'positions', 'orders', 'search']) {
          await refixture(app, { pose, text, tab: at })
          const found = await audit(app)
          if (found !== 'readable') bad.push(`${text} ${at}: ${found}`)
        }
      expect(bad).toEqual([])
    },
    { targets: ['ios'] }
  )
}

// The screen audit dismisses the keyboard, taking the price shortcuts with it.
test(
  'readable: Ask above the number pad is tappable at the largest text size',
  async () => {
    const s = await testServer()
    const app = await fixture({ reset: '1', canvas: '0', biometry: 'pass', lock: '0', tradekey: '1', pose: 'iphone', text: '2', tab: 'ticket', pair: s.pairLink() })
    await until(app, exists(app, 'ticket-limit'), 'limit price')
    await type(app, 'ticket-limit', '1')
    // Tap the price on the second row, below Bid and Mid. The runner can tap a clipped Ask by ID.
    const point = { locator: app.getByTestId('ticket-keys-bid'), x: 180, y: 82 }
    await app.touch([
      { phase: 'down', atMs: 0, point },
      { phase: 'up', atMs: 60, point }
    ])
    await app.clock.advance(800)
    await app.getByTestId('ticket-review').tap()
    await until(app, exists(app, 'ticket-send'), 'reviewed price')
    // SPY moves between reading the quote and tapping it. A miss would leave the $1 limit.
    expect(/LMT \d{3}\.\d{2},/.test(await app.getByTestId('ticket-send').text())).toBe(true)
  },
  { targets: ['ios'] }
)

test(
  'readable: trade key setup leaves room to type and returns on review without Send',
  async () => {
    const s = await testServer()
    const app = await fixture({ reset: '1', canvas: '0', biometry: 'pass', lock: '0', later: '1', pose: 'iphone', text: '2', tab: 'ticket', pair: s.pairLink() })
    const setup = exists(app, 'trade-disabled-reason')
    await until(app, setup, 'trade key setup')
    await type(app, 'ticket-limit', '1234.56')
    expect(await setup()).toBe(false)
    await app.getByTestId('ticket-review').tap()
    await until(app, shows(app, 'Limit 1234.56, good for the day'), 'reviewed price')
    await until(app, setup, 'trade key setup on review')
    expect(await exists(app, 'ticket-send')()).toBe(false)
  },
  { targets: ['ios'] }
)

// What stands instead of the desk before it is set up. Both scroll.
for (const pose of Object.keys(DUO_POSES) as (keyof typeof DUO_POSES)[])
  test(
    `readable: ${pose}, pairing, the note of a new install and the trade key`,
    async () => {
      const s = await testServer()
      const app = await fixture({ reset: '1', fresh: '1', canvas: '0', biometry: 'lockout', lock: '0', audit: '1', pose })
      const bad: string[] = []
      for (const [screen, there] of [['pairing', 'pairing'], ['new install', 'new-install'], ['trade key', 'tradekey-setup']]) {
        if (screen === 'new install') await refixture(app, { pair: s.pairLink(['read', 'preview', 'trade', 'modify']) })
        if (screen === 'trade key') {
          await refixture(app, { pose, text: SIZES[0] })
          await app.getByTestId('new-install-done').tap()
        }
        await until(app, exists(app, there), screen)
        for (const text of SIZES) {
          await refixture(app, { pose, text })
          const found = await audit(app)
          if (found !== 'readable') bad.push(`${text} ${screen}: ${found}`)
        }
      }
      expect(bad).toEqual([])
    },
    { targets: ['ios'] }
  )

test(
  'readable: a selected drawing in the narrowest chart of a phone',
  async () => {
    const s = await testServer()
    const app = await fixture({ reset: '1', canvas: '0', biometry: 'pass', lock: '0', later: '1', audit: '1', pose: 'closed', tab: 'chart', pair: s.pairLink() })
    await until(app, exists(app, 'chart-plot'), 'the chart')
    await app.getByRole('button', { name: 'Draw' }).tap()
    await until(app, exists(app, 'draw-hline'), 'the tools')
    await app.clock.advance(800)
    await app.getByTestId('draw-hline').tap()
    await app.clock.advance(800)
    await app.getByTestId('chart-plot').tap()
    await until(app, exists(app, 'drawing-selected'), 'the line selected')
    const bad: string[] = []
    for (const text of SIZES) {
      await refixture(app, { text })
      const found = await audit(app)
      if (found !== 'readable') bad.push(`${text}: ${found}`)
    }
    expect(bad).toEqual([])
    await app.getByTestId('drawing-remove').tap()
    await until(app, async () => !(await exists(app, 'drawing-selected')()), 'the line removed')
  },
  { targets: ['ios'] }
)
