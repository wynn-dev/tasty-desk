import { expect, test } from 'one/test'
import { exists, fixture, shows, until } from './support/app'
import { start } from './support/server'

test(
  'missing prices: positions and fills keep quantities and hide unknown prices',
  async () => {
    const s = await start('../server/tests/missingPrices.ts')
    const app = await fixture({ reset: '1', canvas: '0', lock: '0', later: '1', pose: 'closed', tab: 'account', pair: s.pairLink(['read']) })
    const text = (id: string) => app.getByTestId(id).text()
    await until(app, async () => (await text('held-SPY-0')).includes('$'), 'complete position')
    const stock = await text('held-AAPL-0')
    expect(/100 AAPL \d+\.\d+ avg —/.test(stock)).toBe(true)
    // Its day is known from tastytrade's own day basis, without what was paid.
    expect(/— [+-]?\$[\d,]+$/.test(stock)).toBe(true)
    expect(/— [+-]?\$[\d,]+$/.test(await text('held-AAPL'))).toBe(true)
    expect((await text('held-NVDA-0')).endsWith('— —')).toBe(true)
    expect((await text('held-NVDA')).endsWith('— —')).toBe(true)
    expect((await text('held-SPY-0')).includes('avg 690.00')).toBe(true)
    expect(await exists(app, 'day-pl-stale')()).toBe(true)

    await app.getByTestId('tab-orders').tap()
    await until(app, exists(app, 'done-101'), 'filled orders')
    expect(await shows(app, 'BUY OPEN 10 AMD')()).toBe(true)
    expect(await shows(app, '—')()).toBe(true)
    expect(await shows(app, '0.00')()).toBe(false)
    expect(await shows(app, '690.00')()).toBe(true)
  },
  { targets: ['ios'] }
)

test(
  'missing multiplier keeps the option mark but hides P&L and delta',
  async () => {
    const s = await start('../server/tests/missingMultiplier.ts')
    const app = await fixture({ reset: '1', canvas: '0', lock: '0', later: '1', pose: 'closed', tab: 'account', pair: s.pairLink(['read']) })
    const text = (id: string) => app.getByTestId(id).text()
    await until(app, async () => (await text('held-SPY-1')).includes('$'), 'complete call')
    expect(/675C .*avg 22.05 Δ \d+/.test(await text('held-SPY-1'))).toBe(true)
    expect(/670C \d+\.\d+ avg 22.05 Δ — — —$/.test(await text('held-SPY-0'))).toBe(true)
    expect(await exists(app, 'day-pl-stale')()).toBe(true)
  },
  { targets: ['ios'] }
)
