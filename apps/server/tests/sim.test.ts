import { afterAll, beforeAll, describe, expect, it, setSystemTime } from 'bun:test'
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

  it('an order changed to Market does not fill while fills are paused', async () => {
    const legs = [{ 'instrument-type': 'Equity', symbol: 'AAPL', quantity: '1', action: 'Buy to Open' }]
    const r = await sim.request('POST', `/accounts/${A}/orders`, { body: { 'order-type': 'Limit', 'time-in-force': 'Day', price: '1.00', 'price-effect': 'Debit', legs } })
    const changed = await sim.request('PUT', `/accounts/${A}/orders/${r.data.order.id}`, { body: { 'order-type': 'Market', 'time-in-force': 'Day' } })
    await Bun.sleep(400)
    expect(order(changed.data.id).status).toBe('Live')
    match()
    expect(order(changed.data.id).status).toBe('Filled')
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

// developer.tastytrade.com, "Open/Close correction".
describe('a closing order and what there is to close', () => {
  const B = '5WT00002'
  const body = (action: string, quantity: string, strict: boolean) => ({
    'order-type': 'Limit',
    'time-in-force': 'Day',
    price: '1',
    'price-effect': action.startsWith('Buy') ? 'Debit' : 'Credit',
    legs: [{ 'instrument-type': 'Equity', symbol: 'AAPL', quantity, action }],
    ...(strict && { 'advanced-instructions': { 'strict-position-effect-validation': true } })
  })
  const post = (path: string, b: unknown) => sim.request('POST', `/accounts/${B}/${path}`, { body: b })
  const count = () => sim.allOrders().length

  for (const side of ['Buy', 'Sell'])
    it(`${side} to Close from flat becomes ${side} to Open, with a warning, unless the order asks to be refused`, async () => {
      const dry = await post('orders/dry-run', body(`${side} to Close`, '1', false))
      expect(dry.data.warnings).toEqual([{ code: 'closing_with_no_position', message: `You cannot route a closing order without an existing position to close. This order will be updated to a ${side} to Open order when routed.` }])
      expect((await post('orders', body(`${side} to Close`, '1', false))).data.order.legs[0].action).toBe(`${side} to Open`)

      const before = count()
      for (const path of ['orders/dry-run', 'orders'])
        await expect(post(path, body(`${side} to Close`, '1', true))).rejects.toMatchObject({
          status: 422,
          errors: [{ code: 'closing_with_no_position_error', message: 'You cannot route a closing order without an existing position to close.' }]
        })
      expect(count()).toBe(before)
    })

  it('closes what is held, and never more, whether it asks or not', async () => {
    sim.fillNow((await post('orders', body('Buy to Open', '2', false))).data.order.id)
    for (const strict of [false, true]) {
      expect((await post('orders/dry-run', body('Sell to Close', '2', strict))).data.warnings).toEqual([])
      await expect(post('orders', body('Sell to Close', '3', strict))).rejects.toMatchObject({ errors: [{ code: 'cannot_close_more_than_existing_position' }] })
    }
    expect((await post('orders', body('Sell to Close', '2', true))).data.order.legs[0].action).toBe('Sell to Close')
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

it('reports what the closes of a position made today, and the closed position where it is asked for', async () => {
  const acct = '5WT00002'
  const api = new TastyApi(sim)
  const trade = async (action: string, quantity: number) => {
    const { data } = await sim.request('POST', `/accounts/${acct}/orders`, { body: { 'order-type': 'Market', 'time-in-force': 'Day', legs: [{ 'instrument-type': 'Equity', symbol: 'MSFT', quantity, action }] } })
    sim.fillNow(data.order.id)
    return Number(order(data.order.id).legs[0].fills[0]['fill-price'])
  }
  // Other tests trade in this account too.
  const held = async () => (await api.positions(acct)).filter((p) => p.symbol === 'MSFT')
  let gain = ((await trade('Sell to Close', 10)) - 410) * 10
  expect(gain).not.toBe(0)
  expect(await held()).toMatchObject([{ quantity: 30, realizedDayGain: expect.closeTo(gain, 4) }])
  expect(await api.closedPositions(acct)).toEqual([])
  gain += ((await trade('Sell to Close', 30)) - 410) * 30
  expect(await held()).toEqual([])
  expect(await api.closedPositions(acct)).toMatchObject([{ symbol: 'MSFT', quantity: 0, realizedDayGain: expect.closeTo(gain, 4) }])
  // Held again, it counts in the position alone.
  await trade('Buy to Open', 1)
  expect(await held()).toMatchObject([{ quantity: 1, realizedDayGain: expect.closeTo(gain, 4) }])
  expect(await api.closedPositions(acct)).toEqual([])
})

it.each([
  ['long', 'Buy to Open', 'Sell to Close', '5WT00002', 'MSFT', 40, 1],
  ['short', 'Sell to Open', 'Buy to Close', '5WT00001', 'SPY', 50, -1]
] as const)('measures the day of a %s position added to today from the last close and what was added', async (_, add, reduce, acct, symbol, held, sign) => {
  const own = new MockTransport()
  const api = new TastyApi(own)
  const trade = async (action: string, quantity: number) => {
    const { data } = await own.request('POST', `/accounts/${acct}/orders`, { body: { 'order-type': 'Market', 'time-in-force': 'Day', legs: [{ 'instrument-type': 'Equity', symbol, quantity, action }] } })
    own.fillNow(data.order.id)
    return Number(own.allOrders().find((o) => o.id === data.order.id).legs[0].fills[0]['fill-price'])
  }
  const position = async () => (await api.positions(acct)).find((p) => p.symbol === symbol)!
  try {
    setSystemTime(new Date('2026-12-22T18:00:00Z'))
    await own.start()
    own.matching = false
    setSystemTime(new Date('2026-12-23T18:00:00Z'))
    const close = (await position()).closePrice!
    const from = (held * close + 10 * (await trade(add, 10))) / (held + 10)
    expect(from).not.toBe(close)
    expect((await position()).dayOpenPrice).toBeCloseTo(from, 4)
    // Selling a part leaves what the rest is measured from.
    let gain = ((await trade(reduce, 20)) - from) * 20 * sign
    expect(await position()).toMatchObject({ dayOpenPrice: expect.closeTo(from, 4), realizedDayGain: expect.closeTo(gain, 3) })
    gain += ((await trade(reduce, held - 10)) - from) * (held - 10) * sign
    expect(await api.closedPositions(acct)).toMatchObject([{ symbol, realizedDayGain: expect.closeTo(gain, 3) }])
  } finally {
    setSystemTime()
    own.close()
  }
})
