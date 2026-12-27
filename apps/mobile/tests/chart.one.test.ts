import { expect, test } from 'one/test'
import { exists, fixture, until } from './support/app'
import { testServer } from './support/server'

// The chart's own touches. The canvas is left out (see lib/testing.ts), the engine underneath is the real one.
async function chart() {
  const s = await testServer()
  const app = await fixture({ reset: '1', canvas: '0', biometry: 'pass', lock: '0', later: '1', pose: 'closed', tab: 'chart', pair: s.pairLink() })
  await until(app, exists(app, 'chart-plot'), 'the chart')
  await until(app, exists(app, 'symbol-strip'), 'the bar')
  await app.clock.advance(3000)
  return { app, gone: (id: string) => async () => !(await exists(app, id)()), plot: app.getByTestId('chart-plot') }
}

test(
  'chart: two taps put the bars away, and two more or the button bring them back',
  async () => {
    const { app, gone, plot } = await chart()
    await app.doubleTap({ locator: plot, x: 150, y: 220 })
    await until(app, gone('symbol-strip'), 'the bar gone')
    await app.clock.advance(600)
    await app.doubleTap({ locator: plot, x: 150, y: 220 })
    await until(app, exists(app, 'symbol-strip'), 'the bar back')
    // and nobody has to know that
    await app.clock.advance(600)
    await app.doubleTap({ locator: plot, x: 150, y: 220 })
    await until(app, gone('symbol-strip'), 'the bar gone again')
    await app.getByRole('button', { name: 'Leave full screen' }).tap()
    await until(app, exists(app, 'symbol-strip'), 'the bar back by the button')
  },
  { targets: ['ios'] }
)

test(
  'chart: a held price offers what can be done there, sends nothing, and a line drawn from it can be deleted',
  async () => {
    const { app, gone, plot } = await chart()
    await app.longPress({ locator: plot, x: 150, y: 220 })
    await until(app, exists(app, 'hold-order'), 'what can be done at the price')
    expect(await exists(app, 'hold-alert')()).toBe(true)
    await app.getByTestId('hold-line').tap()
    await until(app, exists(app, 'drawing-selected'), 'the line in hand')
    expect(await exists(app, 'hold')()).toBe(false)
    await app.getByTestId('drawing-remove').tap()
    await until(app, gone('drawing-selected'), 'the line deleted')

    // an order from the chart is only written: the ticket opens, and nothing is up for review
    await app.longPress({ locator: plot, x: 150, y: 220 })
    await until(app, exists(app, 'hold-order'), 'the price held again')
    await app.getByTestId('hold-order').tap()
    await until(app, exists(app, 'ticket-limit'), 'the ticket')
    expect(await exists(app, 'ticket-send')()).toBe(false)
  },
  { targets: ['ios'] }
)

test(
  'chart: indicators go on and off in their sheet, and their settings open there',
  async () => {
    const { app, gone } = await chart()
    await app.getByRole('button', { name: 'Indicators' }).tap()
    await until(app, exists(app, 'ind-rsi'), 'the sheet')
    await app.clock.advance(800)
    await app.getByTestId('ind-rsi').tap()
    await until(app, exists(app, 'ind-chip-rsi'), 'RSI on the chart')
    // the row of chips goes along to it
    await app.clock.advance(600)
    await app.getByTestId('ind-chip-rsi').tap()
    await until(app, exists(app, 'ind-settings'), 'its settings')
    await app.getByTestId('ind-remove').tap()
    await until(app, gone('ind-chip-rsi'), 'RSI gone')
    expect(await exists(app, 'ind-rsi')()).toBe(true)
  },
  { targets: ['ios'] }
)
