import { test } from 'one/test'
import { exists, fixture, until } from './support/app'
import { testServer } from './support/server'
import { simExpirations } from '../../server/src/sim/market'

// The chain opens at the money, and opens there again for another expiration
// after the first was scrolled far away. NVDA trades near 180 in the simulator
// and its strikes start tens of dollars lower.
test(
  'chain: opens at the money, for every expiration',
  async () => {
    const s = await testServer()
    const app = await fixture({ reset: '1', canvas: '0', biometry: 'pass', lock: '0', later: '1', grid: 'canvas', pose: 'iphone', tab: 'options', symbol: 'NVDA', pair: s.pairLink() })
    const centre = async () => Number(await app.getByTestId('chain-canvas-centre').text())
    // the navigation bar reads "NVDA SIM 182.35 0.66%"
    const spot = async () => Number(/\d+\.\d+/.exec(await app.getByTestId('options-title').text())?.[0])
    const atTheMoney = async () => Math.abs((await centre()) - (await spot())) <= 4
    await until(app, exists(app, 'chain-canvas-centre'), 'chain')
    await until(app, atTheMoney, 'the first expiration opens at the money')

    // scroll to far lower strikes, then pick another expiration
    for (let i = 0; i < 2; i++) {
      await app.swipe({ x: 200, y: 640 }, { x: 200, y: 400 }, { durationMs: 250 })
      await app.clock.advance(800)
    }
    await until(app, async () => (await spot()) - (await centre()) > 10, 'the chain scrolls away from the money')
    await app.getByTestId(`exp-${simExpirations('NVDA')[2].date}`).tap()
    await until(app, atTheMoney, 'the next expiration opens at the money')
  },
  { targets: ['ios'] }
)
