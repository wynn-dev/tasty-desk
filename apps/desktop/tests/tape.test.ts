import { expect, it } from 'vitest'
import type { TimeSale } from '@shared/types'
import { Tape } from '../src/renderer/src/store/tape'

let clock = 0
const trade = (size: number, price = 100, side: TimeSale['side'] = 'UNDEFINED'): TimeSale => ({ time: ++clock, price, size, bid: 0, ask: 0, side, exchange: 'Q' })
const many = (n: number, size: number) => Array.from({ length: n }, () => trade(size))
const sizes = (t: Tape) => t.shown.map((r) => r.size)

it('lists the newest 300 first', () => {
  const t = new Tape()
  t.add(many(299, 1))
  t.add([trade(2), trade(3)])
  expect(t.shown).toHaveLength(300)
  expect(sizes(t).slice(0, 3)).toEqual([3, 2, 1])
})

it('keeps the list as it is while it is read, however many come in, and counts them', () => {
  const t = new Tape()
  t.add(many(50, 1))
  const read = [...t.shown]
  t.hold()
  for (let i = 0; i < 10; i++) t.add(many(100, 2))
  expect(t.shown).toEqual(read)
  expect(t.fresh).toBe(1000)
  t.release()
  expect(t.fresh).toBe(0)
  expect(new Set(sizes(t))).toEqual(new Set([2]))
})

it('small trades never push a big one out, and are not counted', () => {
  const t = new Tape(500)
  t.add([trade(500), trade(499)])
  t.hold()
  t.add(many(1000, 100))
  expect(t.fresh).toBe(0)
  t.add([trade(900)])
  expect(t.fresh).toBe(1)
  t.release()
  expect(sizes(t)).toEqual([900, 500])
})

it('a higher smallest size keeps the big ones listed; a lower one brings back the latest small ones', () => {
  const t = new Tape(100)
  t.add([trade(1000), ...many(400, 1), trade(150), trade(7)])
  expect(sizes(t)).toEqual([150, 1000])
  t.setMin(500)
  expect(sizes(t)).toEqual([1000])
  t.setMin(0)
  expect(sizes(t).slice(0, 3)).toEqual([7, 150, 1])
})

it('a lower smallest size keeps the big ones listed that small trades since have outnumbered', () => {
  const t = new Tape(500)
  t.add([trade(1000), ...many(300, 10)])
  t.add([trade(200), trade(600)])
  t.setMin(200)
  expect(sizes(t)).toEqual([600, 200, 1000])
})

it('colours a trade by its side, else against the trade before it, listed or not', () => {
  const t = new Tape(100)
  t.add([trade(100, 10), trade(1, 12), trade(100, 11), trade(100, 11, 'BUY'), trade(100, 12, 'SELL')])
  t.add([trade(100, 13)])
  expect(t.shown.map((r) => r.dir)).toEqual([1, -1, 1, -1, 0])
})
