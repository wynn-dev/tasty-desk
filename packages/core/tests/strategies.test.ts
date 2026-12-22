import { describe, expect, it } from 'vitest'
import { buildStrategy, strategyNatural, strategyNet, strikeIndex, type StrategyLeg } from '../src/options'
import type { ChainExpiration } from '../src/types'

const exp = (date: string, from = 90, to = 110): ChainExpiration => ({
  date,
  dte: 0,
  type: 'Regular',
  strikes: Array.from({ length: to - from + 1 }, (_, i) => {
    const k = from + i
    return { strike: k, call: `C${date}${k}`, callStreamer: `.C${date}${k}`, put: `P${date}${k}`, putStreamer: `.P${date}${k}` }
  })
})
const near = exp('2027-01-15')
const far = exp('2027-02-19')
const sig = (legs: StrategyLeg[]) => legs.map((l) => `${l.side} ${l.ratio}x ${l.right[0].toUpperCase()}${l.strike}${l.expiration === far.date ? 'F' : ''}`)

describe('strategy legs', () => {
  it('verticals go OTM from the anchor', () => {
    expect(sig(buildStrategy({ kind: 'vertical', side: 'buy', right: 'call', strike: 100, width: 5, expiration: near }))).toEqual(['buy 1x C100', 'sell 1x C105'])
    expect(sig(buildStrategy({ kind: 'vertical', side: 'buy', right: 'put', strike: 100, width: 5, expiration: near }))).toEqual(['buy 1x P100', 'sell 1x P95'])
    expect(sig(buildStrategy({ kind: 'vertical', side: 'sell', right: 'put', strike: 100, width: 2, expiration: near }))).toEqual(['sell 1x P100', 'buy 1x P98'])
  })

  it('straddles, strangles, condors and butterflies', () => {
    expect(sig(buildStrategy({ kind: 'straddle', side: 'buy', strike: 100.4, width: 1, expiration: near }))).toEqual(['buy 1x C100', 'buy 1x P100'])
    expect(sig(buildStrategy({ kind: 'strangle', side: 'sell', strike: 100, width: 3, expiration: near }))).toEqual(['sell 1x P97', 'sell 1x C103'])
    expect(sig(buildStrategy({ kind: 'ironCondor', side: 'sell', strike: 100, width: 4, wing: 2, expiration: near }))).toEqual([
      'buy 1x P94',
      'sell 1x P96',
      'sell 1x C104',
      'buy 1x C106'
    ])
    expect(sig(buildStrategy({ kind: 'butterfly', side: 'buy', right: 'call', strike: 100, width: 5, expiration: near }))).toEqual(['buy 1x C95', 'sell 2x C100', 'buy 1x C105'])
  })

  it('calendars and diagonals span two expirations', () => {
    expect(sig(buildStrategy({ kind: 'calendar', side: 'buy', right: 'call', strike: 100, width: 1, expiration: near, far }))).toEqual(['sell 1x C100', 'buy 1x C100F'])
    expect(sig(buildStrategy({ kind: 'diagonal', side: 'buy', right: 'call', strike: 100, width: 1, offset: 2, expiration: near, far }))).toEqual(['sell 1x C100', 'buy 1x C98F'])
    expect(sig(buildStrategy({ kind: 'diagonal', side: 'buy', right: 'put', strike: 100, width: 1, expiration: near, far }))).toEqual(['sell 1x P100', 'buy 1x P101F'])
    expect(() => buildStrategy({ kind: 'calendar', side: 'buy', right: 'call', strike: 100, width: 1, expiration: far, far: near })).toThrow(/later/)
    expect(() => buildStrategy({ kind: 'calendar', side: 'buy', right: 'call', strike: 100, width: 1, expiration: near })).toThrow(/later expiration/)
  })

  it('refuses widths the chain cannot express', () => {
    expect(() => buildStrategy({ kind: 'vertical', side: 'buy', right: 'call', strike: 110, width: 5, expiration: near })).toThrow(/Not enough strikes/)
    expect(strikeIndex(near.strikes, 200, 3)).toBe(near.strikes.length - 1)
  })

  it('prices at the mids and at the natural', () => {
    const legs = buildStrategy({ kind: 'vertical', side: 'buy', right: 'call', strike: 100, width: 5, expiration: near })
    const q: Record<string, { bid: number; ask: number }> = { [legs[0].streamerSymbol]: { bid: 3, ask: 3.2 }, [legs[1].streamerSymbol]: { bid: 1, ask: 1.1 } }
    expect(strategyNet(legs, (s) => q[s])).toBeCloseTo(3.1 - 1.05, 10)
    expect(strategyNatural(legs, (s) => q[s])).toBeCloseTo(3.2 - 1, 10)
    expect(strategyNet(legs, () => undefined)).toBeUndefined()
    const fly = buildStrategy({ kind: 'butterfly', side: 'buy', right: 'call', strike: 100, width: 5, expiration: near })
    expect(strategyNet(fly, () => ({ bid: 1, ask: 1 }))).toBeCloseTo(0, 10)
  })
})
