import { expect, test } from 'one/test'
import { DUO_POSES } from '../lib/testing'
import { exists, fixture, refixture, shows, until } from './support/app'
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
    await app.getByTestId('fixture-cmd').fill('audit')
    await app.getByTestId('fixture-apply').tap()
    await until(app, async () => (await app.getByTestId('fixture-result').text()) !== 'running', 'audit')
    found = await app.getByTestId('fixture-result').text()
    if (found === 'readable') return found
  }
  return found
}

for (const pose of Object.keys(DUO_POSES) as (keyof typeof DUO_POSES)[]) {
  const tabs = DUO_POSES[pose].horizontal === 'compact'
  test(
    `readable: ${pose}, at every text size`,
    async () => {
      const s = await testServer()
      const app = await fixture({ reset: '1', canvas: '0', biometry: 'pass', lock: '0', later: '1', audit: '1', pose, pair: s.pairLink() })
      await until(app, exists(app, 'layout-mode'), 'shell')
      const bad: string[] = []
      for (const text of SIZES)
        for (const at of tabs ? ['watch', 'chart', 'chain', 'trade', 'account'] : ['ticket', 'chain', 'positions', 'orders']) {
          await refixture(app, { pose, text, [tabs ? 'tab' : 'side']: at })
          const found = await audit(app)
          if (found !== 'readable') bad.push(`${text} ${at}: ${found}`)
        }
      expect(bad).toEqual([])
    },
    { targets: ['ios'] }
  )
}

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
  'readable: a selected drawing in the narrowest chart',
  async () => {
    const s = await testServer()
    const app = await fixture({ reset: '1', canvas: '0', biometry: 'pass', lock: '0', later: '1', audit: '1', pose: 'upright', pair: s.pairLink() })
    await until(app, exists(app, 'sash-side'), 'desk')
    const sash = { locator: app.getByTestId('sash-side') }
    await app.drag(sash, { ...sash, x: -200 }, { durationMs: 600 })
    await app.getByRole('button', { name: 'Drawing tools' }).tap()
    await until(app, shows(app, 'Horizontal line'), 'the tools')
    await app.clock.advance(800)
    await app.getByText('Horizontal line').tap()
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
