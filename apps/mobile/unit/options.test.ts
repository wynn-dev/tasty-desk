import type { OptionChain } from '@tasty-desk/core/types'
import { strategyRisk } from '@tasty-desk/core/options'
import { describe, expect, it } from 'vitest'
import { atmIndex, blackScholes, buildStrategy, normCdf, pnlAt, riskCurve, riskLegsOf, riskMarketOf, riskRange, STRATEGIES, type RiskInput, type StrategyKind } from '../lib/options'

const strikes = [580, 585, 590, 595, 600, 605, 610, 615, 620].map((k) => ({
  strike: k,
  call: `SPY   261218C00${k}000`,
  callStreamer: `.SPY261218C${k}`,
  put: `SPY   261218P00${k}000`,
  putStreamer: `.SPY261218P${k}`
}))
const chain: OptionChain = { underlying: 'SPY', instrumentType: 'Equity Option', sharesPerContract: 100, expirations: [{ date: '2026-12-18', dte: 30, type: 'Regular', strikes }] }

describe('Black-Scholes', () => {
  it('matches textbook values and put-call parity', () => {
    expect(normCdf(0)).toBeCloseTo(0.5, 6)
    expect(normCdf(1.96)).toBeCloseTo(0.975, 3)
    // Hull: S=42, K=40, r=10%, sigma=20%, T=0.5 -> C=4.76, P=0.81
    expect(blackScholes('C', 42, 40, 0.5, 0.2, 0.1).price).toBeCloseTo(4.76, 2)
    expect(blackScholes('P', 42, 40, 0.5, 0.2, 0.1).price).toBeCloseTo(0.81, 2)
    const c = blackScholes('C', 100, 100, 0.25, 0.3, 0.04)
    const p = blackScholes('P', 100, 100, 0.25, 0.3, 0.04)
    expect(c.price - p.price).toBeCloseTo(100 - 100 * Math.exp(-0.04 * 0.25), 6)
    expect(c.delta - p.delta).toBeCloseTo(1, 6)
  })
})

describe('strategies', () => {
  it('builds around the money', () => {
    expect(atmIndex(strikes, 601)).toBe(4)
    const v = buildStrategy('call-vertical', chain, chain.expirations[0], 601)
    expect(v.map((l) => [l.instrument.symbol.slice(-8), l.side])).toEqual([
      ['00600000', 'buy'],
      ['00605000', 'sell']
    ])
    const ic = buildStrategy('iron-condor', chain, chain.expirations[0], 601)
    expect(ic.map((l) => `${l.side} ${l.instrument.symbol.slice(12, 13)}${Number(l.instrument.symbol.slice(-8)) / 1000}`)).toEqual([
      'sell P595',
      'buy P590',
      'sell C605',
      'buy C610'
    ])
    expect(ic[0].instrument.multiplier).toBe(100)
  })

  const listing = (...ks: number[]): OptionChain => ({
    ...chain,
    expirations: [{ ...chain.expirations[0], strikes: ks.map((k) => ({ strike: k, call: `C${k}`, callStreamer: `.C${k}`, put: `P${k}`, putStreamer: `.P${k}` })) }]
  })
  const build = (kind: StrategyKind, spot: number, ...ks: number[]) => {
    const c = listing(...ks)
    return buildStrategy(kind, c, c.expirations[0], spot).map((l) => `${l.side} ${l.instrument.symbol}`)
  }

  it('builds nothing where the list has no strikes for it, never the same strike twice', () => {
    const at = (spot: number) => STRATEGIES.map((s) => s.id).filter((id) => !build(id, spot, 90, 95, 100).length)
    expect(at(100)).toEqual(['call-vertical', 'call-credit', 'strangle', 'iron-condor'])
    expect(at(90)).toEqual(['put-vertical', 'put-credit', 'strangle', 'iron-condor'])
    expect(at(95)).toEqual(['put-credit', 'call-credit', 'iron-condor'])
    expect(build('put-credit', 100, 90, 95, 100)).toEqual(['sell P95', 'buy P90'])
  })

  it('a condor has wings of one width where the strikes are uneven, or is not built', () => {
    expect(build('iron-condor', 100, 95, 97.5, 100, 105, 110)).toEqual([])
    expect(build('iron-condor', 100, 90, 95, 97.5, 100, 105, 110)).toEqual(['sell P95', 'buy P90', 'sell C105', 'buy C110'])
  })
})

describe('what staged legs are priced against', () => {
  const aapl: OptionChain = { ...chain, underlying: 'AAPL', expirations: [{ ...chain.expirations[0], strikes: [{ strike: 280, call: 'AAPL  261218C00280000', callStreamer: '.AAPL261218C280', put: 'AAPL  261218P00280000', putStreamer: '.AAPL261218P280' }] }] }
  const es: OptionChain = {
    underlying: '/ES',
    instrumentType: 'Future Option',
    sharesPerContract: 1,
    expirations: [{ date: '2027-01-08', dte: 17, type: 'Weekly', multiplier: 50, underlyingStreamer: '/ESH27:XCME', strikes: [{ strike: 6325, call: './ESH7 ESW 270108C6325', callStreamer: './ESWF27C6325', put: './ESH7 ESW 270108P6325', putStreamer: './ESWF27P6325' }] }]
  }
  const put = buildStrategy('long-put', es, es.expirations[0], 6325)
  const spy = buildStrategy('long-call', chain, chain.expirations[0], 600)

  it('a futures put pays as a put, on its own future and contract size', () => {
    const market = riskMarketOf(put, [chain, es])
    expect(market).toEqual({ streamer: '/ESH27:XCME', multiplier: 50, rate: 0 })
    const legs = riskLegsOf(put, () => 0.2)
    expect(legs[0].option).toEqual({ type: 'P', strike: 6325, expiration: '2027-01-08' })
    expect(pnlAt({ legs, quantity: 1, multiplier: 50, netPrice: 10, spot: 6325 }, 6325, 'expiry')).toBe(-500)
    expect(pnlAt({ legs, quantity: 1, multiplier: 50, netPrice: 10, spot: 6325 }, 6225, 'expiry')).toBe(4500)
  })

  it('stays with the legs when another symbol is followed', () => {
    expect(riskMarketOf(spy, [aapl])).toEqual({ streamer: 'SPY', multiplier: 100 })
  })

  it('says why rather than showing a graph that is wrong', () => {
    expect(riskMarketOf([...spy, ...buildStrategy('long-put', aapl, aapl.expirations[0], 280)], [chain, aapl])).toMatch(/different underlyings/)
    expect(riskMarketOf(put, [chain])).toMatch(/Open the \/ESH7 chain/)
    const odd = { ...put[0], instrument: { ...put[0].instrument, symbol: './ESH7 ODD' } }
    const stock = { ...spy[0], instrument: { symbol: 'SPY', streamerSymbol: 'SPY', instrumentType: 'Equity' as const } }
    const unsized = buildStrategy('long-put', es, { ...es.expirations[0], multiplier: undefined }, 6325)
    expect(riskMarketOf(unsized, [es])).toMatch(/contract size/)
    expect(riskMarketOf(spy.map((l) => ({ ...l, instrument: { ...l.instrument, multiplier: undefined } })), [chain])).toMatch(/contract size/)
    for (const l of [odd, stock]) expect(riskMarketOf([l], [es])).toMatch(/options only/)
  })
})

describe('risk graph', () => {
  const vertical: RiskInput = {
    legs: [
      { side: 'buy', ratio: 1, option: { type: 'C', strike: 600, expiration: '2026-12-18' }, iv: 0.2 },
      { side: 'sell', ratio: 1, option: { type: 'C', strike: 605, expiration: '2026-12-18' }, iv: 0.2 }
    ],
    quantity: 1,
    multiplier: 100,
    netPrice: 2,
    spot: 601,
    now: Date.parse('2026-11-18T15:00:00Z')
  }

  it('computes P/L at expiry, breakeven, and bounded max profit/loss for a debit vertical', () => {
    expect(pnlAt(vertical, 590, 'expiry')).toBeCloseTo(-200, 6)
    expect(pnlAt(vertical, 620, 'expiry')).toBeCloseTo(300, 6)
    const r = riskCurve(vertical)
    expect(r.breakevens).toHaveLength(1)
    expect(r.breakevens[0]).toBeCloseTo(602, 0)
    expect(r.maxProfit).toBeCloseTo(300, 6)
    expect(r.maxLoss).toBeCloseTo(-200, 6)
    // with a month to go, today's curve sits between the extremes
    const today = pnlAt(vertical, 602, 'today')
    expect(today).toBeGreaterThan(-200)
    expect(today).toBeLessThan(300)
  })

  it('knows a put is worth its strike at zero, so a put diagonal has no break-even down there', () => {
    const now = Date.parse('2026-12-23T15:00:00Z')
    expect(blackScholes('P', 0, 700, 0.1, 0.15).price).toBeCloseTo(blackScholes('P', 0.01, 700, 0.1, 0.15).price, 1)
    expect(blackScholes('P', 0, 700, 0, 0.15).price).toBe(700)
    expect(blackScholes('C', 0, 700, 0.1, 0.15).price).toBe(0)
    const r = riskCurve({
      legs: [
        { side: 'sell', ratio: 1, option: { type: 'P', strike: 685, expiration: '2027-01-15' }, iv: 0.1532 },
        { side: 'buy', ratio: 1, option: { type: 'P', strike: 700, expiration: '2027-02-19' }, iv: 0.1465 }
      ],
      quantity: 1,
      multiplier: 100,
      netPrice: 12.2,
      spot: 685,
      now
    })
    expect(r.breakevens).toHaveLength(1)
    expect(r.breakevens[0]).toBeGreaterThan(690)
    // what the February put is still worth in January is not known today
    expect(r.maxLoss).toBeUndefined()
    expect(r.maxProfit).toBeUndefined()
    expect(r.xs[0]).toBeGreaterThan(600)
  })

  it('flags unlimited profit for a long call and unlimited loss for a short one', () => {
    const long: RiskInput = { ...vertical, legs: [vertical.legs[0]], netPrice: 10 }
    expect(riskCurve(long).maxProfit).toBeNull()
    expect(riskCurve(long).maxLoss).toBeCloseTo(-1000, 6)
    const short: RiskInput = { ...long, legs: [{ ...vertical.legs[0], side: 'sell' }], netPrice: -10 }
    expect(riskCurve(short).maxLoss).toBeNull()
  })

  it('gives the most a trade can lose down to a price of zero, as the Mac does', () => {
    const one = (side: 'buy' | 'sell', type: 'C' | 'P', strike: number, netPrice: number, spot = strike): RiskInput => ({
      ...vertical,
      netPrice,
      spot,
      legs: [{ side, ratio: 1, option: { type, strike, expiration: '2026-12-18' }, iv: 0.2 }]
    })
    const limits = (i: RiskInput) => [riskCurve(i).maxProfit, riskCurve(i).maxLoss]
    expect(limits(one('sell', 'P', 100, -3))).toEqual([300, -9700])
    expect(limits(one('sell', 'P', 6000, -50))).toEqual([5000, -595000])
    expect(limits(one('buy', 'P', 100, 3))).toEqual([9700, -300])
    // far out of the money: ten times the price is still below the strike
    expect(limits(one('sell', 'C', 5, -0.05, 0.4))).toEqual([5, null])
    expect(limits(one('buy', 'C', 5, 0.05, 0.4))).toEqual([null, -5])
    const mac = strategyRisk([{ side: 'sell', right: 'put', strike: 100, ratio: 1, expiration: '2026-12-18' }], -3)
    expect(mac.maxLoss).toMatchObject({ kind: 'amount', points: 97 })
  })

  it('limits a calendar to the debit only where the options are known to be American', () => {
    const calendar: RiskInput = {
      ...vertical,
      legs: [
        { side: 'sell', ratio: 1, option: { type: 'C', strike: 600, expiration: '2026-12-18' }, iv: 0.2 },
        { side: 'buy', ratio: 1, option: { type: 'C', strike: 600, expiration: '2027-01-15' }, iv: 0.2 }
      ]
    }
    expect(riskCurve({ ...calendar, american: true }).maxLoss).toBe(-200)
    expect(riskCurve(calendar).maxLoss).toBeUndefined()
    const spy = buildStrategy('long-call', chain, chain.expirations[0], 600)
    expect(riskMarketOf(spy, [{ ...chain, american: true }])).toMatchObject({ american: true })
  })

  it('knows SPX and SPXW on one date as two expirations', () => {
    const leg = (root: string, side: 'buy' | 'sell') => ({ side, ratio: 1, instrument: { symbol: `${root.padEnd(6)}261218C06000000`, streamerSymbol: '', instrumentType: 'Equity Option' as const } })
    const legs = riskLegsOf([leg('SPX', 'sell'), leg('SPXW', 'buy')], () => 0.2)
    expect(riskCurve({ ...vertical, spot: 6000, legs }).maxLoss).toBeUndefined()
  })

  it("prices today's curve to the close in New York, in summer as in winter and on short days", () => {
    const call = (expiration: string, now: string) =>
      pnlAt({ legs: [{ side: 'buy', ratio: 1, option: { type: 'C', strike: 600, expiration }, iv: 0.15 }], quantity: 1, multiplier: 1, netPrice: 0, spot: 600, now: Date.parse(now) }, 600, 'today')
    const hour = call('2027-01-15', '2027-01-15T20:00:00Z')
    expect(hour).toBeCloseTo(0.385, 2)
    expect(call('2026-07-17', '2026-07-17T19:00:00Z')).toBeCloseTo(hour, 6)
    expect(call('2026-11-27', '2026-11-27T17:00:00Z')).toBeCloseTo(hour, 6)
    expect(call('2026-07-17', '2026-07-17T20:00:00Z')).toBe(0)
  })

  it('finds both breakevens of a straddle', () => {
    const straddle: RiskInput = {
      ...vertical,
      legs: [vertical.legs[0], { side: 'buy', ratio: 1, option: { type: 'P', strike: 600, expiration: '2026-12-18' }, iv: 0.2 }],
      netPrice: 20
    }
    const be = riskCurve(straddle).breakevens
    expect(be).toHaveLength(2)
    expect(be[0]).toBeCloseTo(580, 0)
    expect(be[1]).toBeCloseTo(620, 0)
  })

  it('is as wide as the trade needs: strikes, break-evens and the expected move', () => {
    const now = Date.parse('2026-12-11T15:00:00Z')
    const leg = (side: 'buy' | 'sell', type: 'C' | 'P', strike: number, expiration = '2026-12-18') => ({ side, ratio: 1, option: { type, strike, expiration }, iv: 0.12 })
    const week: RiskInput = { ...vertical, now, spot: 600, netPrice: -1.5, legs: [leg('buy', 'P', 585), leg('sell', 'P', 590), leg('sell', 'C', 610), leg('buy', 'C', 615)] }
    const [lo, hi] = riskRange(week)
    // the strikes fill most of it: a week's condor is no needle in the middle
    expect(30 / (hi - lo)).toBeGreaterThan(0.7)
    expect(lo).toBeLessThan(585)
    expect(hi).toBeGreaterThan(615)
    const r = riskCurve(week)
    expect(r.breakevens.map((b) => Math.round(b * 10) / 10)).toEqual([588.5, 611.5])
    // every corner of the line is a sample
    for (const k of [585, 590, 610, 615]) expect(r.xs).toContain(k)

    // a year's call: the expected move is what counts
    const year: RiskInput = { ...week, netPrice: 40, legs: [leg('buy', 'C', 600, '2027-12-17')] }
    const [ylo, yhi] = riskRange(year)
    expect(ylo).toBeLessThan(600 * (1 - 0.12))
    expect(yhi).toBeGreaterThan(600 * (1 + 0.12))
    // a break-even far away is still on it
    const dear: RiskInput = { ...week, netPrice: 100, legs: [leg('buy', 'C', 600)] }
    expect(riskCurve(dear).breakevens[0]).toBeCloseTo(700, 0)
    expect(riskRange(dear)[1]).toBeGreaterThan(700)
  })
})
