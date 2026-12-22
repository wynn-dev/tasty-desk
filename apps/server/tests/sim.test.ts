import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { buildOcc, SymbolResolver, TastyApi } from '@tasty-desk/core'
import { nextFridays } from '../src/sim/market'
import { MockTransport } from '../src/sim/transport'

// Finding #24: the simulator's Stop Limit honours the limit after the trigger,
// and spreads are priced per gcd unit like the real API.

const sim = new MockTransport()
beforeAll(async () => {
  await sim.start()
  sim.matching = false
})
afterAll(() => sim.close())

const A = '5WT00001'
const match = () => (sim as unknown as { matchOrders(): void }).matchOrders()
const order = (id: number) => sim.allOrders().find((o) => o.id === id)

describe('simulator order matching', () => {
  it('a triggered Stop Limit rests at its limit instead of filling at the market', async () => {
    const px = sim.market.equity('AAPL').price
    const r = await sim.request('POST', `/accounts/${A}/orders`, {
      body: {
        'order-type': 'Stop Limit',
        'time-in-force': 'Day',
        // a buy stop already through the market, limit far below it
        'stop-trigger': String((px * 0.5).toFixed(2)),
        price: String((px * 0.5).toFixed(2)),
        'price-effect': 'Debit',
        legs: [{ 'instrument-type': 'Equity', symbol: 'AAPL', quantity: '1', action: 'Buy to Open' }]
      }
    })
    const id = r.data.order.id
    match()
    expect(order(id).triggered).toBe(true)
    expect(order(id).status).toBe('Live')
    // a plain Stop with the same trigger fills at once
    const s = await sim.request('POST', `/accounts/${A}/orders`, {
      body: { 'order-type': 'Stop', 'time-in-force': 'Day', 'stop-trigger': String((px * 0.5).toFixed(2)), legs: [{ 'instrument-type': 'Equity', symbol: 'AAPL', quantity: '1', action: 'Buy to Open' }] }
    })
    match()
    expect(order(s.data.order.id).status).toBe('Filled')
  })

  it('prices a ratio spread per gcd unit', async () => {
    const chain = await sim.request('GET', '/option-chains/SPY/nested')
    const strikes = chain.data.items[0].expirations[2].strikes
    const mid = Math.floor(strikes.length / 2)
    const a = strikes[mid].call
    const b = strikes[mid + 2].call
    const dry = await sim.request('POST', `/accounts/${A}/orders/dry-run`, {
      body: {
        'order-type': 'Limit',
        'time-in-force': 'Day',
        price: '1.00',
        'price-effect': 'Debit',
        legs: [
          { 'instrument-type': 'Equity Option', symbol: b, quantity: '4', action: 'Sell to Open' },
          { 'instrument-type': 'Equity Option', symbol: a, quantity: '2', action: 'Buy to Open' }
        ]
      }
    })
    // $1.00 per unit × gcd(4,2)=2 units × 100 = $200 (the old simulator used the first leg's 4 → $400)
    expect(Number(dry.data['buying-power-effect']['change-in-buying-power'])).toBeCloseTo(200)
  })
})

describe('simulator option underlyings', () => {
  it.each([
    ['BRK/A', 'BRKA'],
    ['BRK/B', 'BRKB'],
    ['BF/A', 'BFA'],
    ['BF/B', 'BFB'],
    ['SPX', 'SPXW'],
    ['AAPL', 'AAPL']
  ])('orders and positions in %s options (%s) carry that underlying', async (underlying, root) => {
    const api = new TastyApi(sim)
    const chain = await api.equityChain(underlying)
    const strikes = chain.expirations.find((e) => e.root === root)!.strikes
    const symbol = strikes[Math.floor(strikes.length / 2)].call
    const r = await sim.request('POST', `/accounts/${A}/orders`, {
      body: { 'order-type': 'Limit', 'time-in-force': 'Day', price: '1', 'price-effect': 'Debit', legs: [{ 'instrument-type': 'Equity Option', symbol, quantity: '1', action: 'Buy to Open' }] }
    })
    expect(r.data.order['underlying-symbol']).toBe(underlying)
    sim.fillNow(r.data.order.id)
    expect((await api.positions(A)).find((p) => p.symbol === symbol)?.underlying).toBe(underlying)
    expect((await new SymbolResolver(api).resolve(symbol)).underlying).toBe(underlying)
  })
  // AAPL1 is Apple's contract after a corporate action, not a stock.
  it.each([
    ['AAPL1', 'AAPL'],
    ['BRKB1', 'BRK/B']
  ])('an adjusted contract (%s) has no stock or chain of its own and is quoted, ordered and held on %s', async (root, underlying) => {
    const api = new TastyApi(sim)
    const resolver = new SymbolResolver(api)
    await expect(resolver.resolve(root)).rejects.toThrow(`Unknown symbol ${root}`)
    expect((await api.equityChain(root)).expirations).toEqual([])
    expect(await api.marketMetrics([root])).toEqual([])
    expect(sim.market.underlyingByStreamer(root)).toBeUndefined()

    const spot = sim.market.equity(underlying)
    const symbol = buildOcc({ root, expiration: nextFridays(3)[2], type: 'C', strike: Math.round(spot.price) })
    const option = await resolver.resolve(symbol)
    expect(option).toMatchObject({ symbol, underlying })
    expect(sim.market.optionQuote(sim.market.parseOptionStreamer(option.streamerSymbol)!)?.u).toBe(spot)
    const r = await sim.request('POST', `/accounts/${A}/orders`, {
      body: { 'order-type': 'Limit', 'time-in-force': 'Day', price: '1', 'price-effect': 'Debit', legs: [{ 'instrument-type': 'Equity Option', symbol, quantity: '1', action: 'Buy to Open' }] }
    })
    expect(r.data.order['underlying-symbol']).toBe(underlying)
    sim.fillNow(r.data.order.id)
    expect((await api.positions(A)).find((p) => p.symbol === symbol)?.underlying).toBe(underlying)
  })
})
