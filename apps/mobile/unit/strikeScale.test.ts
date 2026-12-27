import { describe, expect, it } from 'vitest'
import { dodge, placeNames, priceAt, rowOf } from '../lib/strikeScale'

const spy = [695, 694, 693, 692, 691, 690]
// 2.5 apart near the money, 5 further out
const mixed = [215, 210, 205, 200, 197.5, 195, 192.5, 190, 187.5, 185, 180, 175]

describe('one price scale for strikes and chart', () => {
  it('puts every strike in the middle of its own row', () => {
    for (const list of [spy, mixed]) list.forEach((k, i) => expect(rowOf(list, k)).toBeCloseTo(i + 0.5, 9))
  })
  it('puts a price between the strikes it is between, by its share of the step', () => {
    expect(rowOf(spy, 692.25)).toBeCloseTo(3.25, 9)
    // 186.53 lies 0.97 of 2.5 under 187.5
    expect(rowOf(mixed, 186.53)).toBeCloseTo(8.5 + 0.97 / 2.5, 9)
    // a step of 5 has the same height as one of 2.5
    expect(rowOf(mixed, 202.5)).toBeCloseTo(3, 9)
    expect(rowOf(mixed, 198.75)).toBeCloseTo(4, 9)
  })
  it('goes on past both ends with the last step there', () => {
    expect(rowOf(mixed, 220)).toBeCloseTo(-0.5, 9)
    expect(rowOf(mixed, 170)).toBeCloseTo(12.5, 9)
  })
  it('only ever goes down as the price does', () => {
    let last = -Infinity
    for (let p = 230; p > 160; p -= 0.13) {
      const r = rowOf(mixed, p)!
      expect(r).toBeGreaterThan(last)
      last = r
    }
  })
  it('gives the price back', () => {
    for (const p of [226, 212.4, 199, 197.5, 186.53, 177, 161]) expect(priceAt(mixed, rowOf(mixed, p)!)).toBeCloseTo(p, 9)
  })
  it('has nothing to say without two strikes or a price', () => {
    expect(rowOf([], 5)).toBeUndefined()
    expect(rowOf([5], 5)).toBeUndefined()
    expect(rowOf(spy, undefined)).toBeUndefined()
    expect(rowOf(spy, NaN)).toBeUndefined()
    expect(priceAt([5], 0)).toBeUndefined()
  })
})

describe('the price tag covers no strike', () => {
  const need = 16
  it('moves the strike out of its way, and only as far as needed', () => {
    expect(dodge(20, need)).toBe(0)
    for (const d of [-15, -8, -1, 0, 1, 8, 15]) expect(Math.abs(d + dodge(d, need))).toBeCloseTo(need, 9)
    expect(dodge(10, need)).toBe(6)
    expect(dodge(-10, need)).toBe(-6)
  })
  it('stays on its side while the price is about on the strike', () => {
    const above = dodge(-1, need)
    expect(above).toBeLessThan(0)
    expect(dodge(1, need, above)).toBeLessThan(0)
    expect(dodge(5, need, above)).toBeGreaterThan(0)
  })
})

describe('names on the lines', () => {
  const four = (one: number, two: number) => [
    { y: 100 - one, text: '+1σ', up: true },
    { y: 100 + one, text: '−1σ', up: false },
    { y: 100 - two, text: '+2σ', up: true },
    { y: 100 + two, text: '−2σ', up: false }
  ]
  it('all stand where the lines are far apart', () => {
    expect(placeNames(four(40, 80), 14)).toEqual(four(40, 80))
  })
  it('go to the other side of the line, or away, before they cover another', () => {
    expect(placeNames([{ y: 50, text: 'a', up: true }, { y: 52, text: 'b', up: true }], 14).map((n) => n.up)).toEqual([true, false])
    // the nearer lines keep their names
    expect(placeNames(four(5, 10), 14).map((n) => n.text)).toEqual(['+1σ', '−1σ'])
  })
})
