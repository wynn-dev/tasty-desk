import { describe, expect, it } from 'vitest'
import {
  CHAIN_COLUMNS,
  DEFAULT_CHAIN_COLUMNS,
  chainLevels,
  chainMarks,
  chosenExpiration,
  expirationMarks,
  expirationViews,
  legMarksOn,
  normalizeChainColumns,
  sigmaLabels,
  visibleChainColumns
} from '../src/options'
import type { ChainExpiration, MarketMetrics, OptionChain, Order, Position } from '../src/types'

const NOW = Date.parse('2027-01-11T17:00:00Z') // Monday, noon in New York

const exp = (date: string, type: string, settlement: string, root: string): ChainExpiration => ({ date, dte: 0, type, settlement, root, strikes: [] })
const chain = (underlying: string, expirations: ChainExpiration[]) => ({ underlying, instrumentType: 'Equity Option', sharesPerContract: 100, tickSizes: [], expirations }) as unknown as OptionChain
const metrics = (o: Partial<MarketMetrics>) => ({ symbol: 'X', expirationIvs: [], fetchedAt: NOW, ...o }) as MarketMetrics

describe('chain columns', () => {
  it('always has bid and ask, in display order, whatever was stored', () => {
    expect(normalizeChainColumns(undefined)).toEqual(DEFAULT_CHAIN_COLUMNS)
    expect(normalizeChainColumns('junk')).toEqual(DEFAULT_CHAIN_COLUMNS)
    expect(normalizeChainColumns([])).toEqual(['bid', 'ask'])
    expect(normalizeChainColumns(['delta', 'gone', 'oi', 'delta'])).toEqual(['oi', 'delta', 'bid', 'ask'])
  })

  it('drops the least useful columns first and never bid or ask', () => {
    const all = CHAIN_COLUMNS.map((c) => c.id)
    const at = (w: number, pw?: number) => visibleChainColumns(all, w, pw).map((c) => c.id)
    expect(at(2000)).toEqual(all)
    expect(at(210)).toEqual(['iv', 'delta', 'bid', 'ask'])
    expect(at(160)).toEqual(['delta', 'bid', 'ask'])
    expect(at(10)).toEqual(['bid', 'ask'])
    expect(at(210, 70)).toEqual(['delta', 'bid', 'ask']) // four-digit premiums need room
    // a column that needs more than its own width has it
    expect(visibleChainColumns(all, 210, 0, new Map([['ask', 70], ['bid', 70]])).map((c) => [c.id, c.width])).toEqual([['delta', 46], ['bid', 70], ['ask', 70]])
    for (let w = 100; w < 900; w += 7) {
      const cols = visibleChainColumns(all, w)
      if (cols.length > 2) expect(cols.reduce((s, c) => s + c.width, 0)).toBeLessThanOrEqual(w)
    }
  })
})

describe('expiration strip', () => {
  const spx = chain('SPX', [
    exp('2027-01-15', 'Regular', 'AM', 'SPX'),
    exp('2027-01-15', 'Weekly', 'PM', 'SPXW'),
    exp('2027-01-11', 'Weekly', 'PM', 'SPXW'),
    exp('2027-01-29', 'End-Of-Month', 'PM', 'SPXW'),
    exp('2027-03-31', 'Quarterly', 'PM', 'SPXW')
  ])

  it('tells apart class, settlement and root, by date', () => {
    const v = expirationViews(spx, { now: NOW })
    expect(v.map((x) => [x.date, x.kind, x.settlement, x.root, x.dte])).toEqual([
      ['2027-01-11', 'W', 'PM', 'SPXW', 0],
      ['2027-01-15', 'M', 'AM', 'SPX', 4],
      ['2027-01-15', 'W', 'PM', 'SPXW', 4],
      ['2027-01-29', 'EOM', 'PM', 'SPXW', 18],
      ['2027-03-31', 'Q', 'PM', 'SPXW', 79]
    ])
    expect(new Set(v.map((x) => x.key)).size).toBe(5)
    // the AM contract settles 6.5 hours sooner
    expect((v[2].t - v[1].t) * 365 * 24).toBeCloseTo(6.5, 6)
  })

  it('leaves out a root that says nothing', () => {
    expect(expirationViews(chain('AAPL', [exp('2027-01-15', 'Regular', 'PM', 'AAPL')]), { now: NOW })[0].root).toBeUndefined()
  })

  it('gives the 1σ move in points and percent from the metrics IV at the live spot', () => {
    const m = metrics({ expirationIvs: [{ date: '2027-01-15', settlement: 'AM', chainType: 'Standard', iv: 0.2 }, { date: '2027-01-15', settlement: 'PM', chainType: 'Standard', iv: 0.22 }] })
    const v = expirationViews(spx, { now: NOW, metrics: m, spot: () => 6000 })
    expect(v[1].iv).toBe(0.2)
    expect(v[2].iv).toBe(0.22)
    expect(v[1].move).toBeCloseTo(6000 * 0.2 * Math.sqrt(v[1].t), 8)
    expect(v[1].movePct).toBeCloseTo(v[1].move! / 6000, 12)
    expect(v[3].move).toBeUndefined() // no IV: no invented move
  })

  it('falls back to an IV the caller has (futures have no metrics)', () => {
    const v = expirationViews(chain('/ESH7', [exp('2027-01-15', 'Weekly', 'PM', 'EW2')]), { now: NOW, spot: () => 5000, iv: () => 0.15 })
    expect(v[0].iv).toBe(0.15)
    expect(v[0].move).toBeGreaterThan(0)
  })

  it('marks events on the first expiration that spans them only', () => {
    const c = chain('NVDA', ['2027-01-15', '2027-01-22', '2027-01-29'].map((d) => exp(d, 'Weekly', 'PM', 'NVDA')))
    const on = (m: Partial<MarketMetrics>) => {
      const v = expirationViews(c, { now: NOW, metrics: metrics(m) })
      return { e: v.filter((x) => x.earnings).map((x) => x.date), d: v.filter((x) => x.dividend).map((x) => x.date) }
    }
    expect(on({ earnings: { date: '2027-01-20', timeOfDay: 'AMC' }, dividendExDate: '2027-01-14' })).toEqual({ e: ['2027-01-22'], d: ['2027-01-15'] })
    // reported after the close on expiration day: the next expiration carries it
    expect(on({ earnings: { date: '2027-01-15', timeOfDay: 'AMC' } }).e).toEqual(['2027-01-22'])
    expect(on({ earnings: { date: '2027-01-15', timeOfDay: 'BTO' } }).e).toEqual(['2027-01-15'])
    // over, or beyond the last expiration
    expect(on({ earnings: { date: '2027-01-08' }, dividendExDate: '2027-03-01' })).toEqual({ e: [], d: [] })
  })

  it('marks every root that shares the event date', () => {
    const c = chain('X', [exp('2027-01-15', 'Regular', 'AM', 'X'), exp('2027-01-15', 'Weekly', 'PM', 'XW')])
    expect(expirationViews(c, { now: NOW, metrics: metrics({ dividendExDate: '2027-01-14' }) }).map((v) => !!v.dividend)).toEqual([true, true])
  })
})

describe('the expiration chosen, under the next symbol', () => {
  const on = (list: [date: string, dte: number, type: string, settlement: string, root: string][]) => list.map(([date, dte, type, settlement, root]) => ({ ...exp(date, type, settlement, root), dte }))
  const spy = on([['2027-01-11', 0, 'Weekly', 'PM', 'SPY'], ['2027-01-12', 1, 'Weekly', 'PM', 'SPY'], ['2027-01-15', 4, 'Regular', 'PM', 'SPY'], ['2027-01-22', 11, 'Weekly', 'PM', 'SPY']])
  const spx = on([['2027-01-11', 0, 'Weekly', 'PM', 'SPXW'], ['2027-01-15', 4, 'Regular', 'AM', 'SPX'], ['2027-01-15', 4, 'Weekly', 'PM', 'SPXW'], ['2027-01-22', 11, 'Weekly', 'AM', 'SPXO'], ['2027-01-22', 11, 'Weekly', 'PM', 'SPXW']])
  const monthly = on([['2027-01-15', 4, 'Regular', 'PM', 'XYZ'], ['2027-02-19', 39, 'Regular', 'PM', 'XYZ']])
  const es = on([['2027-01-13', 2, 'Weekly', 'PM', 'E2C'], ['2027-01-15', 4, 'Weekly', 'PM', 'EW3'], ['2027-01-20', 9, 'Weekly', 'PM', 'E3C'], ['2027-01-24', 13, 'Weekly', 'PM', 'E4A']])
  const shown = (list: ChainExpiration[], choice?: Parameters<typeof chosenExpiration>[1]) => {
    const e = chosenExpiration(list, choice, NOW)
    return e && `${e.date} ${e.root}`
  }

  it('is the same date', () => {
    expect(shown(spy, { key: '2027-01-22|QQQ', kind: 'W', settlement: 'PM' })).toBe('2027-01-22 SPY')
    // today too, when it was picked
    expect(shown(spy, { key: '2027-01-11|QQQ', kind: 'W', settlement: 'PM' })).toBe('2027-01-11 SPY')
    expect(shown(es, { key: '2027-01-15|SPY', kind: 'M', settlement: 'PM' })).toBe('2027-01-15 EW3')
  })

  it('stays a monthly or a weekly where both share the date, and goes back to the very same one', () => {
    expect(shown(spx, { key: '2027-01-15|SPY', kind: 'M', settlement: 'PM' })).toBe('2027-01-15 SPX')
    expect(shown(spx, { key: '2027-01-15|AAPL', kind: 'W', settlement: 'PM' })).toBe('2027-01-15 SPXW')
    expect(shown(spx, { key: '2027-01-22|AAPL', kind: 'W', settlement: 'PM' })).toBe('2027-01-22 SPXW')
    expect(shown(spx, { key: '2027-01-15|SPXW', kind: 'W', settlement: 'PM' })).toBe('2027-01-15 SPXW')
    expect(shown(spx, { key: '2027-01-15|SPXW' })).toBe('2027-01-15 SPXW')
  })

  it('is the nearest date otherwise, never one that expires today', () => {
    expect(shown(monthly, { key: '2027-01-22|SPY', kind: 'W', settlement: 'PM' })).toBe('2027-01-15 XYZ')
    expect(shown(monthly, { key: '2028-01-21|SPY', kind: 'M', settlement: 'PM' })).toBe('2027-02-19 XYZ')
    expect(shown(spx, { key: '2027-01-12|SPY', kind: 'W', settlement: 'PM' })).toBe('2027-01-15 SPXW')
    expect(shown(es, { key: '2027-01-22|SPY', kind: 'W', settlement: 'PM' })).toBe('2027-01-20 E3C')
  })

  it('is the first one to come without a choice, or when its date has passed', () => {
    expect(shown(spy)).toBe('2027-01-12 SPY')
    expect(shown(spy, { key: '2027-01-08|SPY', kind: 'W', settlement: 'PM' })).toBe('2027-01-12 SPY')
    expect(shown([], { key: '2027-01-15|SPY' })).toBeUndefined()
  })
})

describe('levels on strikes', () => {
  const strikes = [90, 95, 100, 105, 110].map((strike) => ({ strike }))

  it('puts spot between the strikes around it', () => {
    expect(chainLevels(strikes, 101)).toMatchObject({ atm: 2, spot: 3 })
    expect(chainLevels(strikes, 104)).toMatchObject({ atm: 3, spot: 3 })
    expect(chainLevels(strikes, 100)).toMatchObject({ atm: 2, spot: 2 })
    expect(chainLevels(strikes, 80)).toMatchObject({ atm: 0, spot: 0 })
    expect(chainLevels(strikes, 120)).toMatchObject({ atm: 4, spot: 5 })
  })

  it('places ±1σ and ±2σ and leaves out what is off the list', () => {
    expect(chainLevels(strikes, 101, 4)!.sigmas).toEqual([
      { sigma: -2, price: 93, at: 1 },
      { sigma: -1, price: 97, at: 2 },
      { sigma: 1, price: 105, at: 3 },
      { sigma: 2, price: 109, at: 4 }
    ])
    expect(chainLevels(strikes, 101, 8)!.sigmas.map((s) => s.sigma)).toEqual([-1, 1])
    expect(chainLevels(strikes, 101)!.sigmas).toEqual([])
  })

  it('has nothing to say without a spot or strikes', () => {
    expect(chainLevels(strikes, undefined, 4)).toBeUndefined()
    expect(chainLevels([], 100)).toBeUndefined()
  })
})

describe('sigmaLabels', () => {
  const at = (...xs: [-2 | -1 | 1 | 2, number][]) => xs.map(([sigma, at]) => ({ sigma, at, price: 100 + sigma }))
  it('names every level, also where several share a line', () => {
    expect(sigmaLabels(at([-2, 3], [-1, 6], [1, 9], [2, 12]))).toEqual([
      { at: 3, name: '−2σ', other: undefined, price: 98 },
      { at: 6, name: '−1σ', other: undefined, price: 99 },
      { at: 9, name: '+1σ', other: undefined, price: 101 },
      { at: 12, name: '+2σ', other: undefined, price: 102 }
    ])
    const names = (xs: ReturnType<typeof at>) => sigmaLabels(xs).map((l) => [l.at, l.name, l.other])
    expect(names(at([-2, 5], [-1, 6], [1, 6], [2, 7]))).toEqual([[5, '−2σ', undefined], [6, '±1σ', undefined], [7, '+2σ', undefined]])
    expect(names(at([-1, 6], [1, 6], [2, 6]))).toEqual([[6, '±1σ', '+2σ']])
    expect(names(at([-2, 6], [-1, 6], [1, 6], [2, 6]))).toEqual([[6, '±1σ', '±2σ']])
  })
})

describe('marks on strikes', () => {
  const pos = (symbol: string, quantity: number, averageOpenPrice = 1, instrumentType = 'Equity Option') => ({ symbol, quantity, averageOpenPrice, instrumentType }) as Position
  const order = (id: string, status: string, legs: [string, string, number, number?][]) =>
    ({
      id,
      status,
      orderType: 'Limit',
      timeInForce: 'Day',
      price: 1.2,
      priceEffect: 'Debit',
      legs: legs.map(([symbol, action, quantity, remainingQuantity]) => ({ symbol, action, quantity, remainingQuantity, instrumentType: 'Equity Option' }))
    }) as unknown as Order

  it('leaves the opening price unknown if any lot lacks a cost, in either order', () => {
    const known = pos('A C100', -2, 0)
    const missing = { ...pos('A C100', -1), averageOpenPrice: undefined }
    expect(chainMarks([known], []).get(known.symbol)?.averageOpenPrice).toBe(0)
    for (const lots of [[missing, known], [known, missing]]) {
      expect(chainMarks(lots, []).get(known.symbol)).toMatchObject({ quantity: -3, averageOpenPrice: undefined })
    }
  })

  it('shows option positions and only what still works of live orders', () => {
    const m = chainMarks(
      [pos('A C100', -2, 3), pos('A C100', -1, 6), pos('AAPL', 100, 1, 'Equity'), pos('A P90', 0)],
      [
        order('1', 'Live', [['A C100', 'Buy to Close', 3, 1], ['A C105', 'Sell to Open', 3, 0]]),
        order('2', 'Filled', [['A P95', 'Buy to Open', 1]]),
        order('3', 'Contingent', [['A P95', 'Sell to Close', 2]])
      ]
    )
    expect([...m.keys()].sort()).toEqual(['A C100', 'A P95'])
    expect(m.get('A C100')).toMatchObject({ quantity: -3, averageOpenPrice: 4, orders: [{ id: '1', side: 'buy', quantity: 1, legs: 2, price: 1.2 }] })
    expect(m.get('A P95')!.orders).toMatchObject([{ id: '3', side: 'sell', quantity: 2, legs: 1 }])
  })

  it('says of a position that is being read again that it is not current', () => {
    const m = chainMarks([{ ...pos('A C100', -2), stale: true }, pos('A P90', 1)], [])
    expect([m.get('A C100')!.stale, m.get('A P90')!.stale]).toEqual([true, undefined])
  })

  it('says what is left of an order whose report lacks the remaining quantity, and nothing of one that filled', () => {
    const filled = (id: string, quantity: number) => {
      const o = order(id, 'Live', [['A C100', 'Buy to Open', 10]])
      return { ...o, legs: [{ ...o.legs[0], fills: [{ price: 1, quantity }] }] } as Order
    }
    expect(chainMarks([], [filled('1', 6), filled('2', 10)]).get('A C100')!.orders).toMatchObject([{ id: '1', quantity: 4 }])
  })

  it('nets strategy legs on the expiration on screen', () => {
    const l = (strike: number, right: 'call' | 'put', side: 'buy' | 'sell', ratio: number, expKey = 'e') => ({ expKey, strike, right, side, ratio })
    const m = legMarksOn([l(95, 'call', 'buy', 1), l(100, 'call', 'sell', 2), l(105, 'call', 'buy', 1), l(105, 'call', 'sell', 1), l(100, 'put', 'buy', 1, 'far')], 'e')
    expect([...m]).toEqual([['C95', 1], ['C100', -2]])
    expect(legMarksOn([l(95, 'call', 'buy', 1)], undefined).size).toBe(0)
  })
})

describe('marks on expirations', () => {
  const at = (date: string, root: string, strikes: number[]): ChainExpiration => ({
    ...exp(date, 'Weekly', 'PM', root),
    strikes: strikes.map((strike) => ({ strike, call: `${root} ${date} C${strike}`, put: `${root} ${date} P${strike}`, callStreamer: '', putStreamer: '' }))
  })
  const list = [at('2027-01-15', 'SPX', [100, 105]), at('2027-01-15', 'SPXW', [100, 105]), at('2027-01-22', 'SPXW', [100])]
  const order = (id: string, side: 'buy' | 'sell', unconfirmed = false) => ({ id, side, quantity: 1, type: 'Limit', tif: 'Day', status: 'Live', unconfirmed, legs: 2 })

  it('gathers positions and orders of all strikes, apart for two roots on one date', () => {
    const m = expirationMarks(list, new Map([
      ['SPXW 2027-01-15 C100', { quantity: 3, orders: [order('1', 'buy')] }],
      ['SPXW 2027-01-15 P105', { quantity: -2, stale: true, orders: [order('1', 'sell'), order('2', 'sell', true)] }],
      ['SPXW 2027-01-22 C100', { quantity: 0, orders: [] }],
      ['OTHER', { quantity: 9, orders: [] }]
    ]))
    expect([...m]).toEqual([['2027-01-15|SPXW', { long: 3, short: 2, stale: true, buys: new Set(['1']), sells: new Set(['1', '2']), unconfirmed: true }]])
  })
})
