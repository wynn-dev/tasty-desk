import { expect, it, vi } from 'vitest'
import { pressRule } from '../lib/press'

vi.mock('one', () => ({ One: {} }))
vi.mock('../lib/persist', () => ({ readJson: () => undefined, stored: (k: string) => k }))

let now = 0
const rule = () => {
  now = 5000
  return pressRule(() => now)
}
/** A click at `at`. */
const tap = (r: ReturnType<typeof rule>, at: number) => {
  now = 5000 + at
  return r.counts()
}

it('nothing counts before it is shown', () => {
  expect(tap(rule(), 9000)).toBe(false)
})

it.each([50, 300, 999])('a press %i ms after it came up does not count, one after a second does', (gap) => {
  const r = rule()
  r.shown()
  expect(tap(r, gap)).toBe(false)
  expect(tap(r, 1000)).toBe(true)
})

it('one press answers one thing: the next is seen for a second again', () => {
  const r = rule()
  r.shown()
  expect(tap(r, 1500)).toBe(true)
  expect(tap(r, 1700)).toBe(false)
  expect(tap(r, 2600)).toBe(true)
})

it('what it stands for changed: seen anew', () => {
  const r = rule()
  r.shown()
  now += 2000
  r.shown()
  expect(tap(r, 2900)).toBe(false)
  expect(tap(r, 3000)).toBe(true)
})

it('out of view, no press counts, and back in view it is seen anew', () => {
  const r = rule()
  r.shown()
  r.hidden()
  expect(tap(r, 3000)).toBe(false)
  now = 9000
  r.shown()
  expect(tap(r, 4500)).toBe(false)
  expect(tap(r, 5100)).toBe(true)
})
