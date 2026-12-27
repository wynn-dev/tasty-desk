import { describe, expect, it, vi } from 'vitest'
import type { RiskInput, RiskLeg } from '../lib/options'
import { TastyApi } from '@tasty-desk/core'
import type { Quote } from '@tasty-desk/core/types'
import { MockTransport } from '../../server/src/sim/transport'
import { chanceOf, chanceStrikes, expirationOf, thetaOf, zonesOf } from '../lib/risk'
import { draftOf } from '../lib/ticket'

vi.mock('../lib/conn', () => ({ call: async () => undefined, conn: { get: () => ({}), subscribe: () => () => {} }, onServer: () => {} }))
vi.mock('../lib/persist', () => ({ readJson: () => undefined, writeJson: () => {}, stored: (k: string) => k }))
vi.mock('../lib/quotes', () => ({ getQuote: () => undefined, isFresh: () => false }))

const leg = (strike: number, type: 'C' | 'P', n: number): RiskLeg => ({ side: n > 0 ? 'buy' : 'sell', ratio: 1, iv: 0.4, option: { strike, type, expiration: '2026-12-31' } })
const input = (legs: RiskLeg[], netPrice: number): RiskInput => ({ legs, quantity: 1, multiplier: 100, rate: 0.04, american: true, netPrice, spot: 186.5 })

describe('the prices the picked legs gain and lose at', () => {
  it('meet at the breakeven of a credit spread', () => {
    const zones = zonesOf(input([leg(190, 'C', -1), leg(195, 'C', 1)], -1.58))
    expect(zones.map((z) => z.gain)).toEqual([true, false])
    expect(zones[0].to).toBeCloseTo(191.58, 1)
    expect(zones[1].from).toBe(zones[0].to)
    expect(zones[1].to).toBeUndefined()
  })

  it('has the gain of a condor between its two breakevens', () => {
    const zones = zonesOf(input([leg(175, 'P', 1), leg(180, 'P', -1), leg(190, 'C', -1), leg(195, 'C', 1)], -2))
    expect(zones.map((z) => z.gain)).toEqual([false, true, false])
    expect(zones[1].from).toBeCloseTo(178, 1)
    expect(zones[1].to).toBeCloseTo(192, 1)
  })

  it('is one of loss where nothing is ever gained', () => {
    const zones = zonesOf(input([leg(190, 'C', 1), leg(195, 'C', -1)], 6))
    expect(zones).toEqual([{ from: 0, to: undefined, gain: false }])
  })
})

describe('the chance to gain, from the quotes around the breakevens', () => {
  it('is what the strikes imply, sums to one with the chance to lose, and is not known without their quotes', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-12-22T15:00:00Z') })
    try {
      const sim = new MockTransport()
      const chain = await new TastyApi(sim).equityChain('SPY')
      const spot = sim.market.equity('SPY').price
      const exp = chain.expirations[4]
      const quote = (s: string) => ({ ...sim.market.optionQuote(sim.market.parseOptionStreamer(s)!), ts: Date.now() }) as Quote
      const gain = chanceOf([{ from: 0, to: spot, gain: false }, { from: spot, gain: true }], exp, spot, quote)!
      const lose = chanceOf([{ from: 0, to: spot, gain: true }, { from: spot, gain: false }], exp, spot, quote)!
      expect(gain).toBeGreaterThan(0.4)
      expect(gain).toBeLessThan(0.6)
      expect(gain + lose).toBeCloseTo(1, 6)
      expect(chanceOf([{ from: 0, gain: false }], exp, spot, quote)).toBe(0)
      // only these are asked for, and they are enough
      const asked = new Set(chanceStrikes(exp, spot, [spot]).flatMap((s) => [s.callStreamer, s.putStreamer]))
      expect(asked.size).toBeLessThanOrEqual(6)
      const only = (s: string) => (asked.has(s) ? quote(s) : undefined)
      expect(chanceOf([{ from: spot, gain: true }], exp, spot, only)).toBeCloseTo(gain, 6)
      expect(chanceOf([{ from: spot, gain: true }], exp, spot, () => undefined)).toBeUndefined()

      const legOf = (e: typeof exp, side: 'buy' | 'sell') => ({ instrument: { symbol: e.strikes[20].call, streamerSymbol: e.strikes[20].callStreamer, instrumentType: 'Equity Option' as const }, side, ratio: 1 })
      expect(expirationOf([legOf(exp, 'buy')], [chain])).toBe(exp)
      expect(expirationOf([legOf(exp, 'buy'), legOf(chain.expirations[5], 'sell')], [chain])).toBeUndefined()
      const theta = quote(exp.strikes[20].callStreamer).theta!
      expect(thetaOf({ ...draftOf([legOf(exp, 'sell')]), quantity: 3 }, 100, quote)).toBeCloseTo(-theta * 300, 6)
      expect(thetaOf(draftOf([legOf(exp, 'sell')]), 100, () => undefined)).toBeUndefined()
    } finally {
      vi.useRealTimers()
    }
  })
})
