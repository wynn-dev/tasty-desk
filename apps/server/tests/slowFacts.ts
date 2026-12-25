import { OrderEngine } from '../src/orders/engine'

// Preload for the app's end-to-end tests: the broker reads before a send take until just
// before its review expires, for every change, cancel and MSFT order.
const LEFT_MS = 1800
const engine = OrderEngine.prototype as any
const { fetchFacts } = engine
engine.fetchFacts = async function (row: any) {
  if (row.operation !== 'place' || JSON.stringify(row.request).includes('MSFT')) await Bun.sleep(Math.max(0, row.expiresAt - Date.now() - LEFT_MS))
  return fetchFacts.call(this, row)
}
