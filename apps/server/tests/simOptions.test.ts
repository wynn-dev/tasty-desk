import { afterAll, beforeAll, describe, expect, it, spyOn } from 'bun:test'
import { TastyApi } from '@tasty-desk/core'
import { MockMarket } from '../src/sim/market'
import { MockTransport } from '../src/sim/transport'

const sim = new MockTransport()
beforeAll(() => sim.start())
afterAll(() => sim.close())

describe('simulator options data', () => {
  it('futures chains carry what a price in dollars needs: multiplier, underlying stream and ticks', async () => {
    const chain = await new TastyApi(sim).futuresChain('/ES')
    expect(chain.expirations.length).toBeGreaterThan(0)
    for (const e of chain.expirations) {
      expect(e.multiplier).toBe(50)
      expect(e.underlyingStreamer).toMatch(/^\/ES.*:XCME$/)
      expect(e.tickSizes?.length).toBe(2)
    }
  })

  it('only options on shares are marked as exercisable early', async () => {
    const api = new TastyApi(sim)
    expect((await api.equityChain('SPY')).american).toBe(true)
    // SPX is European; an unknown style is not claimed either
    expect((await api.equityChain('SPX')).american).toBeUndefined()
    expect((await api.futuresChain('/ES')).american).toBeUndefined()
  })

  it('open interest is the same each time a contract is asked about', () => {
    const u = sim.market.equity('AAPL')
    const ref = { underlying: u.streamer, expiration: '2027-01-15', call: true, strike: Math.round(u.price) }
    const first = sim.market.optionActivity(ref)
    expect(first.openInterest).toBeGreaterThan(0)
    expect(first.volume).toBeLessThanOrEqual(first.openInterest)
    expect(sim.market.optionActivity(ref)).toEqual(first)
    expect(sim.market.optionActivity({ ...ref, call: false })).not.toEqual(first)
  })

  it('prices run down to settlement: finite, never under intrinsic value, and worth less as time runs out', () => {
    const settles = Date.parse('2026-12-22T21:00:00Z')
    const clock = spyOn(Date, 'now')
    try {
      const market = new MockMarket()
      const u = market.equity('SPY')
      const atm = u.price
      const quote = (strike: number, call: boolean) => market.optionQuote({ underlying: 'SPY', expiration: '2026-12-22', settlement: 'PM', call, strike })!
      const worth = new Map<number, number>()
      for (const minutes of [65, 30, 16, 5, 1, -1]) {
        clock.mockImplementation(() => settles - minutes * 60_000)
        for (let strike = atm - 75; strike <= atm + 75; strike++) {
          for (const call of [true, false]) {
            const q = quote(strike, call)
            for (const v of [q.price, q.delta, q.gamma, q.vega, q.theta, q.rho, q.iv, q.bid, q.ask]) expect(Number.isFinite(v)).toBe(true)
            expect(q.iv).toBeGreaterThan(0)
            expect(q.bid).toBeGreaterThanOrEqual(0)
            expect(q.ask).toBeGreaterThan(q.bid)
            // a put deep in the money may be under it by the interest left on its strike, well inside a tick
            expect(q.price - Math.max(0, call ? u.price - strike : strike - u.price)).toBeGreaterThan(-0.005)
          }
        }
        worth.set(minutes, quote(atm, true).price)
      }
      // at the money a price goes with the square root of the time left, which stops at 15 minutes
      expect(worth.get(30)! / worth.get(65)!).toBeCloseTo(Math.sqrt(30 / 65), 1)
      expect(worth.get(16)! / worth.get(65)!).toBeCloseTo(Math.sqrt(16 / 65), 1)
      expect(worth.get(1)).toBe(worth.get(5)!)
      expect(worth.get(-1)).toBe(worth.get(5)!)
    } finally {
      clock.mockRestore()
    }
  })
})
