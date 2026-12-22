import { describe, expect, it } from 'vitest'
import {
  bsDelta,
  breakevens,
  payoffAt,
  payoffLine,
  probAbove,
  probAboveStrike,
  probabilityOfProfit,
  putCallRatio,
  strategyRisk,
  type PayoffLeg,
  type SmilePoint
} from '../src/options'

// Every number below is worked by hand from the leg prices in the comment.
const leg = (sig: string, expiration = '2027-01-15'): PayoffLeg => {
  const m = /^([+-])(\d+)([CP])([\d.]+)$/.exec(sig)!
  return { side: m[1] === '+' ? 'buy' : 'sell', ratio: Number(m[2]), right: m[3] === 'C' ? 'call' : 'put', strike: Number(m[4]), expiration }
}
const legs = (s: string) => s.split(' ').map((x) => leg(x))
const amount = (points: number) => ({ kind: 'amount', points: expect.closeTo(points, 9) })
const near = (xs: number[]) => xs.map((x) => expect.closeTo(x, 9))

describe('risk of each strategy at expiration', () => {
  it('long call 100 @ 3.20', () => {
    const r = strategyRisk(legs('+1C100'), 3.2)
    expect(r.maxProfit).toEqual({ kind: 'unlimited' })
    expect(r.maxLoss).toEqual(amount(3.2))
    expect(r.breakevens).toEqual(near([103.2]))
  })

  it('short call 100 @ 3.20', () => {
    const r = strategyRisk(legs('-1C100'), -3.2)
    expect(r.maxProfit).toEqual(amount(3.2))
    expect(r.maxLoss).toEqual({ kind: 'unlimited' })
    expect(r.breakevens).toEqual(near([103.2]))
  })

  it('long and short put 100 @ 2.80 are bounded by zero', () => {
    const long = strategyRisk(legs('+1P100'), 2.8)
    expect(long.maxProfit).toMatchObject({ ...amount(97.2), why: expect.stringContaining('zero') })
    expect(long.maxLoss).toEqual(amount(2.8))
    expect(long.breakevens).toEqual(near([97.2]))
    const short = strategyRisk(legs('-1P100'), -2.8)
    expect(short.maxProfit).toEqual(amount(2.8))
    expect(short.maxLoss).toMatchObject({ ...amount(97.2), why: expect.stringContaining('zero') })
  })

  it('bull call spread 100/105: buy 5.20, sell 2.70 = 2.50 debit', () => {
    const r = strategyRisk(legs('+1C100 -1C105'), 2.5)
    expect(r.maxProfit).toEqual(amount(2.5))
    expect(r.maxLoss).toEqual(amount(2.5))
    expect(r.breakevens).toEqual(near([102.5]))
  })

  it('bear call spread 105/110: sell 2.70, buy 1.20 = 1.50 credit', () => {
    const r = strategyRisk(legs('-1C105 +1C110'), -1.5)
    expect(r.maxProfit).toEqual(amount(1.5))
    expect(r.maxLoss).toEqual(amount(3.5))
    expect(r.breakevens).toEqual(near([106.5]))
  })

  it('bull put spread 95/90: sell 2.00, buy 0.90 = 1.10 credit', () => {
    const r = strategyRisk(legs('-1P95 +1P90'), -1.1)
    expect(r.maxProfit).toEqual(amount(1.1))
    expect(r.maxLoss).toEqual(amount(3.9))
    expect(r.breakevens).toEqual(near([93.9]))
  })

  it('bear put spread 100/90: buy 4.00, sell 0.90 = 3.10 debit', () => {
    const r = strategyRisk(legs('+1P100 -1P90'), 3.1)
    expect(r.maxProfit).toEqual(amount(6.9))
    expect(r.maxLoss).toEqual(amount(3.1))
    expect(r.breakevens).toEqual(near([96.9]))
  })

  it('straddle 100: call 5.20 + put 4.80 = 10.00', () => {
    const long = strategyRisk(legs('+1C100 +1P100'), 10)
    expect(long.maxProfit).toEqual({ kind: 'unlimited' })
    expect(long.maxLoss).toEqual(amount(10))
    expect(long.breakevens).toEqual(near([90, 110]))
    const short = strategyRisk(legs('-1C100 -1P100'), -10)
    expect(short.maxProfit).toEqual(amount(10))
    expect(short.maxLoss).toEqual({ kind: 'unlimited' })
  })

  it('short strangle 90/110: 1.40 + 1.10 = 2.50 credit', () => {
    const r = strategyRisk(legs('-1P90 -1C110'), -2.5)
    expect(r.maxProfit).toEqual(amount(2.5))
    expect(r.maxLoss).toEqual({ kind: 'unlimited' })
    expect(r.breakevens).toEqual(near([87.5, 112.5]))
  })

  it('short iron condor 85/90/110/115 for 1.60: risks width less credit', () => {
    const r = strategyRisk(legs('+1P85 -1P90 -1C110 +1C115'), -1.6)
    expect(r.maxProfit).toEqual(amount(1.6))
    expect(r.maxLoss).toEqual(amount(3.4))
    expect(r.breakevens).toEqual(near([88.4, 111.6]))
    // the long one is its mirror image
    const long = strategyRisk(legs('-1P85 +1P90 +1C110 -1C115'), 1.6)
    expect(long.maxProfit).toEqual(amount(3.4))
    expect(long.maxLoss).toEqual(amount(1.6))
  })

  it('an iron condor with uneven wings risks the wider one', () => {
    expect(strategyRisk(legs('+1P80 -1P90 -1C110 +1C115'), -2).maxLoss).toEqual(amount(8))
  })

  it('long call butterfly 95/100/105: 7.60 − 2 × 4.50 + 2.40 = 1.00 debit', () => {
    const l = legs('+1C95 -2C100 +1C105')
    const r = strategyRisk(l, 1)
    expect(r.maxProfit).toEqual(amount(4))
    expect(r.maxLoss).toEqual(amount(1))
    expect(r.breakevens).toEqual(near([96, 104]))
    // the body really counts twice: with a single short it would be an open-ended position
    expect(payoffAt(l, 1, 200)).toBeCloseTo(-1, 9)
    expect(payoffAt(l, 1, 100)).toBeCloseTo(4, 9)
  })

  it('a price that cannot make (or lose) money says so', () => {
    expect(strategyRisk(legs('+1C100 -1C105'), 5.1).maxProfit).toEqual({ kind: 'none' })
    expect(strategyRisk(legs('+1C100 -1C105'), 5.1).breakevens).toEqual([])
    expect(strategyRisk(legs('+1C100 -1C105'), -0.1).maxLoss).toEqual({ kind: 'none' })
  })

  it('a free butterfly breaks even at its wings', () => {
    expect(breakevens(legs('+1C95 -2C100 +1C105'), 0)).toEqual([95, 105])
  })
})

describe('strategies across two expirations', () => {
  const cal = (side: 'long' | 'short', right: 'C' | 'P') =>
    side === 'long' ? [leg(`-1${right}100`), leg(`+1${right}100`, '2027-02-19')] : [leg(`+1${right}100`), leg(`-1${right}100`, '2027-02-19')]

  it('long calendar 100: far 6.10, near 4.00 = 2.10 debit', () => {
    const r = strategyRisk(cal('long', 'C'), 2.1, true)
    expect(r.maxLoss).toMatchObject(amount(2.1))
    expect(r.maxProfit.kind).toBe('undefined')
    expect(r.breakevens).toBeUndefined()
    expect(r.why).toMatch(/volatility/)
    expect(probabilityOfProfit(cal('long', 'C'), 2.1, () => 0.5)).toBeUndefined()
  })

  it('short calendars leave the later option uncovered', () => {
    const call = strategyRisk(cal('short', 'C'), -2.1, true)
    expect(call.maxProfit).toMatchObject(amount(2.1))
    expect(call.maxLoss.kind).toBe('unlimited')
    expect(strategyRisk(cal('short', 'P'), -2.1).maxLoss.kind).toBe('undefined')
  })

  it('does not cap a calendar at its price unless early exercise is certain', () => {
    // 6850 put calendar for 51.15, first settlement at 5500, 35 days and 4% left on the later put, deep in the money:
    // worth about 6850·e^(−0.04·35/365) − 5500 = 1323.8 against 1350 owed, so the loss is about 51.15 + 26 = 77, not 51.15.
    const t = 35 / 365
    expect(6850 * Math.exp(-0.04 * t) - 5500 - 1350).toBeLessThan(-26)
    for (const r of ['C', 'P'] as const) {
      expect(strategyRisk(cal('long', r), 51.15).maxLoss).toMatchObject({ kind: 'undefined', why: expect.stringContaining('exercised early') })
      expect(strategyRisk(cal('short', r), -51.15).maxProfit.kind).toBe('undefined')
    }
  })

  it('claims nothing for a diagonal, or a calendar quoted at a credit', () => {
    const diag = strategyRisk([leg('-1C105'), leg('+1C100', '2027-02-19')], 4)
    expect([diag.maxProfit.kind, diag.maxLoss.kind]).toEqual(['undefined', 'undefined'])
    expect(strategyRisk(cal('long', 'C'), -0.2, true).maxLoss.kind).toBe('undefined')
  })

  it('the same date on two roots (SPX at the open, SPXW at the close) is two expirations', () => {
    const r = strategyRisk([{ ...leg('+1C100'), root: 'SPX' }, { ...leg('-1C105'), root: 'SPXW' }], 1)
    expect(r.breakevens).toBeUndefined()
  })
})

describe('probability of profit', () => {
  // S = 100, σ = 20%, three months: σ√t = 0.1, no carry
  const t = 0.25
  const greeks = (k: number, call: boolean) => ({ delta: bsDelta(100, k, t, 0.2, call), iv: 0.2 })
  const smile: SmilePoint[] = Array.from({ length: 31 }, (_, i) => 70 + 2 * i).map((k) => ({ strike: k, above: probAboveStrike(k, 100, t, greeks(k, true), greeks(k, false))! }))
  const above = (x: number) => probAbove(smile, x)

  it('reads N(d2) off the greeks', () => {
    // K = 105: d2 = (ln(100/105) − 0.005) / 0.1 = −0.5379 → N(d2) = 0.2953
    expect(above(105)).toBeCloseTo(0.2953, 3)
    // K = 95: d2 = (0.05129 − 0.005) / 0.1 = 0.4629 → 0.6783
    expect(above(95)).toBeCloseTo(0.6783, 3)
    expect(above(0)).toBe(1)
    expect(above(Infinity)).toBe(0)
  })

  it('adds up the profitable side(s) of the breakevens', () => {
    expect(probabilityOfProfit(legs('+1C100'), 5, above)).toBeCloseTo(0.2953, 3)
    expect(probabilityOfProfit(legs('-1C100'), -5, above)).toBeCloseTo(0.7047, 3)
    // short straddle for 5: between 95 and 105 → 0.6783 − 0.2953
    expect(probabilityOfProfit(legs('-1C100 -1P100'), -5, above)).toBeCloseTo(0.383, 3)
    expect(probabilityOfProfit(legs('+1C100 +1P100'), 5, above)).toBeCloseTo(0.617, 3)
  })

  it('works without a call or put side, and gives up without enough strikes', () => {
    expect(probAboveStrike(105, 100, t, undefined, greeks(105, false))).toBeCloseTo(0.2953, 3)
    expect(probAboveStrike(105, 100, t, undefined, undefined)).toBeUndefined()
    expect(probAbove(smile.slice(0, 1), 100)).toBeUndefined()
    expect(probabilityOfProfit(legs('+1C100'), 5, () => undefined)).toBeUndefined()
  })

  it('is 0 where no price is profitable and 1 where every price is', () => {
    expect(probabilityOfProfit(legs('+1C100 -1C105'), 5.1, above)).toBe(0)
    expect(probabilityOfProfit(legs('+1C100 -1C105'), -0.1, above)).toBe(1)
  })
})

it('draws the profit line through its corners', () => {
  expect(payoffLine(legs('+1C100 -1C105'), 2.5, 90, 120)).toEqual([
    { s: 90, pnl: -2.5 },
    { s: 100, pnl: -2.5 },
    { s: 102.5, pnl: 0 },
    { s: 105, pnl: 2.5 },
    { s: 120, pnl: 2.5 }
  ])
})

it('put/call ratios', () => {
  expect(putCallRatio(1500, 1000)).toBe(1.5)
  expect(putCallRatio(0, 1000)).toBe(0)
  expect(putCallRatio(10, 0)).toBeUndefined()
})
