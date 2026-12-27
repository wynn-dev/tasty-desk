import { describe, expect, it, vi } from 'vitest'
import type { RiskInput, RiskLeg } from '../lib/options'
import { zonesOf } from '../lib/risk'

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
