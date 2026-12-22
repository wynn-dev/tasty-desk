import { describe, expect, it } from 'vitest'
import { buildStrategy, strategyName, strategyNatural, strategyNet, strikeIndex, type StrategyLeg } from '../src/options'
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

  it('single legs', () => {
    expect(sig(buildStrategy({ kind: 'single', side: 'sell', right: 'put', strike: 95, width: 1, expiration: near }))).toEqual(['sell 1x P95'])
  })

  it('takes the inner strikes picked by delta', () => {
    const body = { put: 93, call: 104 }
    expect(sig(buildStrategy({ kind: 'strangle', side: 'sell', strike: 100, width: 1, body, expiration: near }))).toEqual(['sell 1x P93', 'sell 1x C104'])
    expect(sig(buildStrategy({ kind: 'ironCondor', side: 'sell', strike: 100, width: 1, wing: 3, body, expiration: near }))).toEqual([
      'buy 1x P90',
      'sell 1x P93',
      'sell 1x C104',
      'buy 1x C107'
    ])
    expect(() => buildStrategy({ kind: 'strangle', side: 'sell', strike: 100, width: 1, body: { put: 101, call: 101 }, expiration: near })).toThrow(/below the call/)
  })

  it('keeps wings equally wide where the strike spacing changes', () => {
    // 1-wide from 95 to 105, 5-wide outside
    const ks = [80, 85, 90, 95, 96, 97, 98, 99, 100, 101, 102, 103, 104, 105, 110, 115, 120]
    const uneven: ChainExpiration = { ...near, strikes: ks.map((k) => ({ strike: k, call: `C${k}`, callStreamer: `.C${k}`, put: `P${k}`, putStreamer: `.P${k}` })) }
    // centered on 103: down 1, 2, 3 are listed but up only 1, 2, then 7 (= 96) and 12 (not listed below)
    expect(sig(buildStrategy({ kind: 'butterfly', side: 'buy', right: 'call', strike: 103, width: 2, expiration: uneven }))).toEqual(['buy 1x C101', 'sell 2x C103', 'buy 1x C105'])
    expect(sig(buildStrategy({ kind: 'butterfly', side: 'buy', right: 'call', strike: 103, width: 3, expiration: uneven }))).toEqual(['buy 1x C96', 'sell 2x C103', 'buy 1x C110'])
    expect(sig(buildStrategy({ kind: 'ironCondor', side: 'sell', strike: 100, width: 5, wing: 1, expiration: uneven }))).toEqual(['buy 1x P90', 'sell 1x P95', 'sell 1x C105', 'buy 1x C110'])
  })

  it('a calendar is one strike on one underlying', () => {
    const coarse: ChainExpiration = { ...far, strikes: far.strikes.filter((s) => s.strike % 5 === 0) }
    expect(() => buildStrategy({ kind: 'calendar', side: 'buy', right: 'call', strike: 102, width: 1, expiration: near, far: coarse })).toThrow(/does not list the 102 strike/)
    const h = { ...near, underlying: '/ESH7' }
    const m = { ...far, underlying: '/ESM7' }
    expect(() => buildStrategy({ kind: 'calendar', side: 'buy', right: 'call', strike: 100, width: 1, expiration: h, far: m })).toThrow(/not the same underlying/)
    expect(sig(buildStrategy({ kind: 'calendar', side: 'buy', right: 'call', strike: 100, width: 1, expiration: h, far: { ...far, underlying: '/ESH7' } }))).toHaveLength(2)
  })

  it('names them the way traders do', () => {
    expect(strategyName('vertical', 'buy', 'call')).toBe('Bull call spread')
    expect(strategyName('vertical', 'sell', 'call')).toBe('Bear call spread')
    expect(strategyName('vertical', 'buy', 'put')).toBe('Bear put spread')
    expect(strategyName('vertical', 'sell', 'put')).toBe('Bull put spread')
    expect(strategyName('ironCondor', 'sell')).toBe('Short iron condor')
    expect(strategyName('calendar', 'buy', 'put')).toBe('Long put calendar')
  })

  it('refuses widths the chain cannot express', () => {
    // 108 + 5 is past the last strike: an error, never a silent 2-wide
    expect(() => buildStrategy({ kind: 'vertical', side: 'buy', right: 'call', strike: 108, width: 5, expiration: near })).toThrow(/Not enough strikes/)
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
