import { describe, expect, it } from 'vitest'
import { bsDelta } from '../src/shared/options'
import type { ChainExpiration } from '../src/shared/types'
import { defaultFar, farExpirations, legsOf, place, strikeByDelta, whole, widthPoints, type BuilderChoice } from '../src/renderer/src/panels/options/builder'

const expiration = (date: string, extra: Partial<ChainExpiration> = {}): ChainExpiration => ({
  date,
  dte: 30,
  type: 'Regular',
  strikes: Array.from({ length: 41 }, (_, i) => 80 + i).map((k) => ({ strike: k, call: `C${k}`, callStreamer: `.C${k}`, put: `P${k}`, putStreamer: `.P${k}` })),
  ...extra
})
const exp = expiration('2027-01-15')
// S = 100, σ = 20%, σ√t = 0.0577, t = 1/12
const delta = (k: number, right: 'call' | 'put') => bsDelta(100, k, 1 / 12, 0.2, right === 'call')
const choice = (c: Partial<BuilderChoice>): BuilderChoice => ({ kind: 'vertical', side: 'sell', right: 'put', by: 'delta', delta: 30, width: 5, wing: 5, ...c })
const sig = (c: BuilderChoice, spot = 100, far?: ChainExpiration) => {
  const p = place(c, exp, spot, delta)
  const r = p && legsOf(c, p, exp, far)
  return !r ? 'waiting' : 'error' in r ? r.error : r.legs.map((l) => `${l.side === 'buy' ? '+' : '-'}${l.ratio}${l.right === 'call' ? 'C' : 'P'}${l.strike}`).join(' ')
}

describe('placing a strategy', () => {
  it('by delta: the strike nearest it, on the side asked for', () => {
    // N⁻¹(0.16) = −0.9945: call K = 100·e^(0.9945·0.0577 + 0.00167) = 106.1, put K = 100·e^(−0.0574 + 0.00167) = 94.6
    expect(strikeByDelta(exp, 'call', 0.16, delta)).toBe(106)
    expect(strikeByDelta(exp, 'put', 0.16, delta)).toBe(95)
    expect(sig(choice({ kind: 'strangle', delta: 16 }))).toBe('-1P95 -1C106')
    expect(sig(choice({ kind: 'ironCondor', delta: 16, wing: 5 }))).toBe('+1P90 -1P95 -1C106 +1C111')
    // 30 delta put: 100·e^(−0.5244·0.0577 + 0.00167) = 97.2
    expect(sig(choice({}))).toBe('-1P97 +1P92')
    expect(sig(choice({ kind: 'single', side: 'buy', right: 'call', delta: 50 }))).toBe('+1C100')
  })

  it('by strike: at the money until one is picked', () => {
    expect(sig(choice({ by: 'strike', kind: 'straddle' }), 103.4)).toBe('-1C103 -1P103')
    expect(sig(choice({ by: 'strike', kind: 'butterfly', side: 'buy', right: 'call', strike: 105, width: 3 }))).toBe('+1C102 -2C105 +1C108')
    expect(sig(choice({ by: 'strike', kind: 'ironCondor', strike: 100, width: 8, wing: 2 }))).toBe('+1P90 -1P92 -1C108 +1C110')
  })

  it('waits for what it needs, and says when the chain is too short', () => {
    expect(place(choice({}), exp, 100, () => undefined)).toBeUndefined()
    expect(place(choice({ by: 'strike' }), exp, undefined, delta)).toBeUndefined()
    expect(sig(choice({ width: 30 }))).toMatch(/Not enough strikes/)
  })

  it('reports the distance its steppers control in points', () => {
    const pts = (c: BuilderChoice) => {
      const r = legsOf(c, place(c, exp, 100, delta)!, exp, undefined)
      return 'legs' in r ? widthPoints(c.kind, r.legs) : r
    }
    expect(pts(choice({}))).toEqual({ width: 5 })
    expect(pts(choice({ by: 'strike', kind: 'ironCondor', width: 8, wing: 2 }))).toEqual({ width: 8, wing: 2 })
    expect(pts(choice({ by: 'strike', kind: 'butterfly', width: 3 }))).toEqual({ width: 3 })
  })
})

describe('what is typed or not placed yet', () => {
  it('has no width without legs', () => {
    for (const kind of ['vertical', 'strangle', 'ironCondor', 'butterfly'] as const) expect(widthPoints(kind, [])).toEqual({})
  })

  it('a quantity is a whole number in range or nothing, never its valid prefix', () => {
    expect(whole('1200', 1, 9999)).toBe(1200)
    for (const t of ['', ' ', '0', '12000', '1.5', '-3', '1e3', 'x']) expect(whole(t, 1, 9999)).toBeUndefined()
  })
})

describe('the later expiration of a calendar', () => {
  it('is about a month out, on the same root, and lists the strike', () => {
    const near = expiration('2027-01-15', { root: 'SPXW' })
    const feb = expiration('2027-02-14', { root: 'SPX' })
    const feb2 = expiration('2027-02-19', { root: 'SPXW' })
    const mar = expiration('2027-03-19', { root: 'SPXW' })
    expect(defaultFar([near, feb, feb2, mar], near, 100)?.date).toBe('2027-02-19')
    const coarse = { ...feb2, strikes: feb2.strikes.filter((s) => s.strike % 5 === 0) }
    expect(defaultFar([near, coarse, mar], near, 101)?.date).toBe('2027-03-19')
  })
  it('stays on the same future', () => {
    const h = expiration('2027-01-15', { underlying: '/ESH7' })
    const h2 = expiration('2027-02-19', { underlying: '/ESH7' })
    const m = expiration('2027-02-12', { underlying: '/ESM7' })
    expect(farExpirations([h, h2, m], h)).toEqual([h2])
  })
})
