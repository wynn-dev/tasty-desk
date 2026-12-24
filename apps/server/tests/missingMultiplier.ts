// Both apps see two SPY calls beside a fully reported contract at the next strike.
import { MockTransport } from '../src/sim/transport'

const request = MockTransport.prototype.request
MockTransport.prototype.request = async function (method, path, opts) {
  const reply: any = await request.call(this, method, path, opts)
  if (method === 'GET' && path.endsWith('/positions')) {
    const call = {
      'account-number': path.split('/')[2], 'instrument-type': 'Equity Option', 'underlying-symbol': 'SPY',
      quantity: '2', 'quantity-direction': 'Long', 'average-open-price': '22.05', 'close-price': '21',
      'realized-day-gain': '0', 'realized-day-gain-effect': 'None', 'created-at': new Date().toISOString()
    }
    reply.data.items = [{ ...call, symbol: 'SPY   270115C00670000' }, { ...call, symbol: 'SPY   270115C00675000', multiplier: 100 }]
  }
  return reply
}
