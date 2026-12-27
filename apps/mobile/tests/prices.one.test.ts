import { expect, test } from 'one/test'
import { exists, fixture, refixture, until } from './support/app'
import { start } from './support/server'

test(
  'missing prices: positions and fills keep quantities and hide unknown prices',
  async () => {
    const s = await start('../server/tests/missingPrices.ts')
    const app = await fixture({ reset: '1', canvas: '0', lock: '0', later: '1', pose: 'closed', tab: 'positions', pair: s.pairLink(['read']) })
    const text = (id: string) => app.getByTestId(id).text()
    await until(app, async () => (await text('held-SPY-0')).includes('$'), 'complete position')
    const stock = await text('held-AAPL-0')
    expect(/AAPL, 100 shares, .*average –, now \d+\.\d+/.test(stock)).toBe(true)
    // Its day is known from tastytrade's own day basis, without what was paid.
    expect(/open –, day [+-]?\$[\d,]+/.test(stock)).toBe(true)
    expect((await text('held-NVDA-0')).includes('open –, day –')).toBe(true)
    expect((await text('held-SPY-0')).includes('average 690.00')).toBe(true)
    expect(await exists(app, 'day-pl-stale')()).toBe(true)

    await refixture(app, { tab: 'orders' })
    await until(app, exists(app, 'done-row-101'), 'filled orders')
    const missing = await text('done-row-101')
    expect(missing.includes('Buy open 10 AMD')).toBe(true)
    expect(missing.endsWith('–')).toBe(true)
    expect(missing.includes('0.00')).toBe(false)
    expect((await text('done-row-102')).endsWith('690.00')).toBe(true)
  },
  { targets: ['ios'] }
)

test(
  'missing multiplier keeps the option mark but hides P&L and delta',
  async () => {
    const s = await start('../server/tests/missingMultiplier.ts')
    const app = await fixture({ reset: '1', canvas: '0', lock: '0', later: '1', pose: 'closed', tab: 'positions', pair: s.pairLink(['read']) })
    const text = (id: string) => app.getByTestId(id).text()
    // Its "$" is there from yesterday's close already. The delta comes with the first quote.
    await until(app, async () => /delta \d+/.test(await text('held-SPY-1')), 'complete call')
    expect(/675C, .*average 22.05, .*delta \d+/.test(await text('held-SPY-1'))).toBe(true)
    expect(/670C, .*average 22.05, now \d+\.\d+, open –, day –, delta –/.test(await text('held-SPY-0'))).toBe(true)
    // The incomplete group never makes up the missing contract's delta.
    expect((await text('held-SPY')).includes('Δ –')).toBe(true)
    expect(await exists(app, 'day-pl-stale')()).toBe(true)
  },
  { targets: ['ios'] }
)
