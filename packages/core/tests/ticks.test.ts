import { describe, expect, it } from 'vitest'
import { decimalsIn, parseTickSizes, roundToTick, stepPrice, tickFor } from '../src/orders'
import { futureOptionMultiplier } from '../src/api/tasty'

// Tables as returned by production on 2026-12-21.
const CHRW_OPT = parseTickSizes([{ threshold: '3.0', value: '0.05' }, { value: '0.1' }])
const CRWV_OPT = parseTickSizes([{ threshold: '3.0', value: '0.01' }, { value: '0.05' }])
const ES_OPT = parseTickSizes([
  { threshold: '5.0', value: '0.05' },
  { threshold: '20.0', value: '0.1' },
  { threshold: '100.0', value: '0.25' },
  { value: '0.5' }
])
const STOCK = parseTickSizes([{ threshold: '1.0', value: '0.0001' }, { value: '0.01' }])

describe('tick tables', () => {
  it('parses and orders tiers', () => {
    expect(ES_OPT).toEqual([
      { threshold: 5, value: 0.05 },
      { threshold: 20, value: 0.1 },
      { threshold: 100, value: 0.25 },
      { value: 0.5 }
    ])
    expect(parseTickSizes(undefined)).toBeUndefined()
    expect(parseTickSizes([])).toBeUndefined()
  })

  it('picks the tier for a price', () => {
    expect(tickFor({ tickSizes: CHRW_OPT }, 1.2)).toBe(0.05)
    expect(tickFor({ tickSizes: CHRW_OPT }, 3)).toBe(0.1)
    expect(tickFor({ tickSizes: CRWV_OPT }, 2.99)).toBe(0.01)
    expect(tickFor({ tickSizes: ES_OPT }, 441)).toBe(0.5)
    expect(tickFor({ tickSizes: ES_OPT }, 12)).toBe(0.1)
    expect(tickFor({ tickSizes: STOCK }, 0.5)).toBe(0.0001)
    expect(tickFor({ tickSizes: STOCK }, 731.6)).toBe(0.01)
    expect(tickFor({ tickSize: 0.25 }, 7416)).toBe(0.25)
    expect(tickFor(undefined, 5)).toBe(0.01)
  })

  it('rounds to fractional ticks without losing precision', () => {
    expect(roundToTick(106.09375, 0.03125)).toBe(106.09375)
    expect(roundToTick(106.1, 0.03125)).toBe(106.09375)
    expect(roundToTick(441.3, 0.5)).toBe(441.5)
    expect(roundToTick(1.23, 0.05)).toBe(1.25)
    expect(roundToTick(0.12345, 0.0001)).toBe(0.1235)
  })

  it('keeps every decimal of a very small tick (/6J)', () => {
    expect(roundToTick(0.0064235, 0.0000005)).toBe(0.0064235)
    expect(roundToTick(0.0064237, 0.0000005)).toBe(0.0064235)
    expect(roundToTick(0.0000009, 0.0000005)).toBe(0.000001)
    expect(roundToTick(0.0064235, 0.000001)).toBe(0.006424)
    expect(roundToTick(0.0064235, 0.000005)).toBe(0.006425)
    expect(roundToTick(100_000_000.114, 0.01)).toBe(100_000_000.11)
    expect([1, 0.25, 0.03125, 0.015625, 0.0000005, 0.1 + 0.2, 0].map(decimalsIn)).toEqual([0, 2, 5, 6, 7, 1, 0])
  })
})

describe('futures option multiplier', () => {
  it('uses the underlying future notional multiplier', () => {
    expect(futureOptionMultiplier({ 'notional-value': '0.5', 'display-factor': '0.01' }, { 'notional-multiplier': '50.0' })).toBe(50)
  })
  it('does not trust another contract or coerce malformed sizes', () => {
    const opt = { 'underlying-symbol': '/ESH7', 'notional-value': '0.5', 'display-factor': '0.01' }
    expect(futureOptionMultiplier(opt, { symbol: '/ESM7', 'notional-multiplier': 50 })).toBeUndefined()
    expect(futureOptionMultiplier(opt, { symbol: '/ESH7', 'notional-multiplier': true })).toBeUndefined()
    expect(futureOptionMultiplier({ ...opt, 'display-factor': [1] })).toBeUndefined()
  })
  it('falls back to notional-value / display-factor', () => {
    expect(futureOptionMultiplier({ 'notional-value': '0.5', 'display-factor': '0.01' })).toBe(50)
    expect(futureOptionMultiplier({})).toBeUndefined()
  })
})

describe('stepPrice', () => {
  const nickel = { tickSizes: [{ value: 0.05, threshold: 3 }, { value: 0.1 }] }
  const at = (inst: object) => (p: number) => tickFor(inst, p)
  it('goes through the tiers of a tick table one tick at a time', () => {
    expect(stepPrice(2.9, 10, at(nickel))).toBe(3.8)
    expect(stepPrice(3.8, -10, at(nickel))).toBe(2.9)
    expect(stepPrice(3, -1, at(nickel))).toBe(2.95)
    expect(stepPrice(3, 1, at(nickel))).toBe(3.1)
  })
  it('keeps every decimal of the tick, and stops at zero', () => {
    expect(stepPrice(118.5, 1, () => 0.03125)).toBe(118.53125)
    expect(stepPrice(118.5, -10, () => 0.03125)).toBe(118.1875)
    expect(stepPrice(0.05, -10, () => 0.01)).toBe(0)
  })
})
