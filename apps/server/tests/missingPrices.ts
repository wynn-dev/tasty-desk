// Bun preload for the two app tests. Only the simulator's reports change.
// Leave SPY intact beside a holding without a cost (AAPL) and one without a day
// basis either (NVDA), and show both kinds of fills.
import { buildOcc, parseOcc } from '@tasty-desk/core'
import { simExpirations } from '../src/sim/market'
import { MockTransport } from '../src/sim/transport'

const request = MockTransport.prototype.request
MockTransport.prototype.request = async function (method, path, opts) {
  const reply: any = await request.call(this, method, path, opts)
  if (method === 'GET' && path.endsWith('/positions')) {
    for (const p of reply.data.items) {
      if (p.symbol === 'AAPL') delete p['average-open-price']
      if (p['underlying-symbol'] === 'NVDA') {
        // The third available expiration even on a holiday week.
        p.symbol = buildOcc({ ...parseOcc(p.symbol)!, expiration: simExpirations('NVDA')[2].date })
        delete p['average-open-price']
        delete p['average-daily-market-close-price']
      }
    }
  }
  if (method === 'GET' && path === '/accounts/5WT00001/orders/live') {
    Object.assign(reply.pagination, { 'total-items': 2, 'total-pages': 1, 'current-item-count': 2 })
    const now = new Date().toISOString()
    reply.data.items = ['AMD', 'SPY'].map((symbol, i) => ({
      id: 101 + i, 'account-number': path.split('/')[2], status: 'Filled', 'order-type': 'Limit', 'time-in-force': 'Day',
      price: i ? '700' : '222', 'price-effect': 'Debit', 'received-at': now, 'updated-at': Date.now(),
      legs: [{
        symbol, 'instrument-type': 'Equity', action: 'Buy to Open', quantity: '10', 'remaining-quantity': '0',
        fills: [{ quantity: '10', 'filled-at': now, ...(i ? { 'fill-price': '690' } : {}) }]
      }]
    }))
  }
  return reply
}
