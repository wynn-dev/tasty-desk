// Bun preload for the app's test of long lists: 300 positions, five to an underlying (QAA, QAB, …), all with different sizes.
import { buildOcc } from '@tasty-desk/core'
import { simExpirations } from '../src/sim/market'
import { MockTransport } from '../src/sim/transport'

const start = MockTransport.prototype.start
MockTransport.prototype.start = async function (this: any) {
  await start.call(this)
  this.books.get('5WT00001').clear()
  for (let i = 0; i < 300; i++) {
    const n = Math.floor(i / 5)
    const root = `Q${String.fromCharCode(65 + Math.floor(n / 26), 65 + (n % 26))}`
    const { price } = this.market.equity(root)
    if (i % 5 === 0) this.seedPosition('5WT00001', root, 'Equity', root, 1000 + i, price, 1)
    else {
      const strike = Math.max(5, Math.round(price / 5) * 5) + 5 * (i % 5)
      this.seedPosition('5WT00001', buildOcc({ root, expiration: simExpirations(root)[2].date, type: 'C', strike }), 'Equity Option', root, i, 4.1, 100)
    }
  }
}
