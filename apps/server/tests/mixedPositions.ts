// Bun preload for the app's test of the positions list: stock, options, spreads and futures, several to an underlying.
import { buildOcc } from '@tasty-desk/core'
import { simExpirations } from '../src/sim/market'
import { MockTransport } from '../src/sim/transport'

const start = MockTransport.prototype.start
MockTransport.prototype.start = async function (this: any) {
  await start.call(this)
  const account = '5WT00001'
  this.books.get(account).clear()
  const stock = (symbol: string, qty: number, paid: number) => this.seedPosition(account, symbol, 'Equity', symbol, qty, this.market.equity(symbol).price * paid, 1)
  const option = (root: string, n: number, type: 'C' | 'P', steps: number, qty: number, avg: number) => {
    const strike = Math.max(5, Math.round(this.market.equity(root).price / 5) * 5 + 5 * steps)
    this.seedPosition(account, buildOcc({ root, expiration: simExpirations(root)[n].date, type, strike }), 'Equity Option', root, qty, avg, 100)
  }
  // covered calls, a put spread, an iron condor, options of two dates, futures with an option
  stock('AAPL', 300, 0.95)
  option('AAPL', 2, 'C', 2, -2, 4.2)
  option('AAPL', 3, 'C', 3, -1, 6.1)
  option('NVDA', 2, 'P', 0, -2, 4.1)
  option('NVDA', 2, 'P', -2, 2, 2.3)
  for (const [type, steps, qty] of [['P', -4, 5], ['P', -2, -5], ['C', 2, -5], ['C', 4, 5]] as const) option('SPY', 2, type, steps, qty, 3.4)
  option('TSLA', 1, 'C', 0, 4, 9.5)
  option('TSLA', 3, 'P', -1, 3, 11.2)
  const [es, next] = this.market.futuresFor('ES')
  this.seedPosition(account, es.symbol, 'Future', '/ES', 2, es.product.price - 20, 50)
  this.seedPosition(account, next.symbol, 'Future', '/ES', -1, next.product.price - 12, 50)
  const date = simExpirations('SPY')[3].date
  const code = es.symbol.slice(1)
  this.seedPosition(account, `./${code} ${code} ${date.slice(2).replaceAll('-', '')}P${Math.round(es.product.price / 25) * 25 - 100}`, 'Future Option', '/ES', -1, 38, 50)
  stock('AMD', -150, 1.04)
  stock('MSFT', 40, 0.9)
  stock('META', 25, 1.02)
  option('AMZN', 2, 'C', 1, 3, 5.5)
}
