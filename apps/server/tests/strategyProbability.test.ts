import { afterEach, describe, expect, it, mock, spyOn } from 'bun:test'
import { breakevens, impliedForward, midNet, MAX_IV_AGE_MS, normCdf, normInv, probAbove, probabilityOfProfit, probItm, roundToTick, strikesAround, yearsToExpiry, type PayoffLeg, type StrikeIv } from '@tasty-desk/core'
import { MockMarket } from '../src/sim/market'

// The probability of profit while the underlying moves. The builder reads the
// volatilities of the strikes around each breakeven live, and those of every
// other strike from a scan that is up to a minute old. Both the price and the
// probability must be those of now: the reference below reads every strike's
// greeks at this moment.

let now = 0
// Restored, not reset: a reset spy returns undefined, and every test file run after this one shares the clock.
afterEach(() => void mock.restore())

interface Case {
  start: string
  symbol: string
  expiration: string
  strikes: number[]
  legs: [side: 'buy' | 'sell', right: 'call' | 'put', strike: number][]
  /** how long the market has moved since the scan */
  seconds: number
}

function replay({ start, symbol, expiration, strikes, legs: spec, seconds }: Case) {
  now = Date.parse(start)
  spyOn(Date, 'now').mockImplementation(() => now)
  const m = new MockMarket()
  const u = m.equity(symbol)
  const from = u.price
  const q = (strike: number, right: 'call' | 'put') => m.optionQuote({ underlying: symbol, expiration, settlement: 'PM', call: right === 'call', strike })!
  const read = (strike: number): StrikeIv => ({ call: q(strike, 'call').iv, put: q(strike, 'put').iv, at: now })
  const list = strikes.map((strike) => ({ strike }))
  const scan = new Map(strikes.map((k) => [k, read(k)]))
  for (let i = 0; i < seconds * 10; i++) {
    now += 100
    m.step(0.1)
  }
  const legs: PayoffLeg[] = spec.map(([side, right, strike]) => ({ side, right, strike, ratio: 1, expiration }))
  const priced = midNet(legs.map((l) => ({ quantity: 1, action: l.side === 'buy' ? 'Buy to Open' as const : 'Sell to Open' as const })), legs.map((l) => q(l.strike, l.right)))!
  const net = (priced.effect === 'Credit' ? -1 : 1) * roundToTick(priced.magnitude)
  const t = yearsToExpiry(expiration, 'PM', now)

  // Everything at this moment, from the deltas themselves.
  const current = (x: number) => {
    if (x <= 0 || x === Infinity) return x <= 0 ? 1 : 0
    const z = (k: number) => {
      const right = k < u.price ? 'put' : 'call'
      const g = q(k, right)
      const itm = probItm(g.delta, g.iv, t, right === 'call')!
      return normInv(right === 'call' ? itm : 1 - itm)
    }
    const [a, b] = strikesAround(list, x)!
    return normCdf(z(a.strike) + ((z(b.strike) - z(a.strike)) * Math.log(x / a.strike)) / Math.log(b.strike / a.strike))
  }

  const near = new Set(breakevens(legs, net).flatMap((b) => strikesAround(list, b)!.map((s) => s.strike)))
  const atm = strikes.reduce((a, k) => (Math.abs(k - u.price) < Math.abs(a - u.price) ? k : a))
  const forward = impliedForward(atm, q(atm, 'call'), q(atm, 'put'), u.price)
  /** `iv` picks what is known of a strike: live now, or from the scan. */
  const shown = (iv: (k: number) => StrikeIv | undefined) => probabilityOfProfit(legs, net, (x) => probAbove({ strikes: list, iv: (s) => iv(s.strike), forward, t, now }, x))
  return { moved: u.price - from, net, near, scan, read, shown, reference: probabilityOfProfit(legs, net, current)! }
}

const range = (from: number, to: number, step: number) => Array.from({ length: (to - from) / step + 1 }, (_, i) => from + i * step)
const spy = { symbol: 'SPY', strikes: range(610, 760, 5) }
const sameDay: Case = { ...spy, start: '2026-12-22T19:55:00Z', expiration: '2026-12-22', legs: [['buy', 'call', 685], ['sell', 'call', 690]], seconds: 10 }

/** What the builder has: the strikes around the breakevens stream, the rest come from the scan. */
const live = (r: ReturnType<typeof replay>) => r.shown((k) => (r.near.has(k) ? r.read(k) : r.scan.get(k)))

describe('probability of profit in a moving market', () => {
  it('a same-day call spread, ten seconds after the scan', () => {
    const r = replay(sameDay)
    expect(r.moved).toBeCloseTo(0.54, 2)
    expect(r.net).toBeCloseTo(0.8, 9)
    expect(r.reference).toBeCloseTo(0.324, 3)
    expect(Math.abs(live(r)! - r.reference)).toBeLessThan(0.005)
    // Before the live strikes arrive the scan's volatilities stand in, at the new spot. The old deltas said 18.0%.
    expect(Math.abs(r.shown((k) => r.scan.get(k))! - r.reference)).toBeLessThan(0.03)
  })

  it('a month out, where interest moves the forward', () => {
    const r = replay({ ...spy, start: '2026-12-22T15:00:00Z', expiration: '2027-01-22', legs: [['buy', 'call', 685], ['sell', 'call', 700]], seconds: 60 })
    expect(Math.abs(live(r)! - r.reference)).toBeLessThan(0.005)
  })

  it('a put spread sold, and a condor with two breakevens', () => {
    const put = replay({ ...spy, start: '2026-12-22T19:00:00Z', expiration: '2026-12-23', legs: [['sell', 'put', 680], ['buy', 'put', 670]], seconds: 30 })
    expect(put.net).toBeLessThan(0)
    expect(put.reference).toBeGreaterThan(0.5)
    expect(Math.abs(live(put)! - put.reference)).toBeLessThan(0.005)
    const condor = replay({ ...spy, start: '2026-12-22T15:00:00Z', expiration: '2026-12-30', legs: [['buy', 'put', 660], ['sell', 'put', 670], ['sell', 'call', 700], ['buy', 'call', 710]], seconds: 45 })
    expect(condor.near.size).toBe(4)
    expect(Math.abs(live(condor)! - condor.reference)).toBeLessThan(0.005)
  })

  // Prices, deltas and the probability must all read the same time left, down to settlement.
  // Strikes $1 apart, as SPY lists them: with minutes left a delta 5 points away is exactly 0, and says nothing.
  const settles = Date.parse('2026-12-22T21:00:00Z')
  const last: [right: 'call' | 'put', minutes: number][] = (['call', 'put'] as const).flatMap((right) => [65, 30, 5, 1, -1].map((m) => [right, m] as [typeof right, number]))
  it.each(last)('a same-day %s spread, %d minutes before settlement', (right, minutes) => {
    const start = new Date(settles - minutes * 60_000 - 10_000).toISOString()
    const r = replay({ ...sameDay, strikes: range(660, 710, 1), start, legs: [['buy', right, 685], ['sell', right, right === 'call' ? 690 : 680]] })
    expect(now).toBe(settles - minutes * 60_000)
    expect(r.reference).toBeGreaterThan(0.05)
    expect(Math.abs(live(r)! - r.reference)).toBeLessThan(0.005)
  })

  it('a scan too old to use does not matter where strikes stream, and is never shown where they do not', () => {
    const r = replay({ ...sameDay, seconds: MAX_IV_AGE_MS / 1000 + 1 })
    expect(Math.abs(live(r)! - r.reference)).toBeLessThan(0.005)
    const [first] = r.near
    expect(r.shown((k) => (r.near.has(k) && k !== first ? r.read(k) : r.scan.get(k)))).toBeUndefined()
  })
})
