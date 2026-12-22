import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { TastyApi } from '@tasty-desk/core'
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
})
