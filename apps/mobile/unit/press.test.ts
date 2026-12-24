import { expect, it, vi } from 'vitest'
import { pressRule } from '../lib/press'

vi.mock('one', () => ({ One: {} }))
vi.mock('../lib/persist', () => ({ readJson: () => undefined, stored: (k: string) => k }))

let now = 0
const rule = () => {
  now = 5000
  return pressRule(() => now)
}
/** A finger down at `at`, up 60 ms later. */
const tap = (r: ReturnType<typeof rule>, at: number) => {
  now = 5000 + at
  r.down()
  now += 60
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

it('what counts is when the finger went down, not when it was lifted', () => {
  const r = rule()
  r.shown()
  now += 900
  r.down()
  now += 3000
  expect(r.counts()).toBe(false)
  // the next press is a new one
  expect(tap(r, 4000)).toBe(true)
})

it('one press answers one thing: the next is seen for a second again', () => {
  const r = rule()
  r.shown()
  expect(tap(r, 1500)).toBe(true)
  expect(tap(r, 1700)).toBe(false)
  expect(tap(r, 2600)).toBe(true)
})

it('what it stands for changed under the finger: that press does not count', () => {
  const r = rule()
  r.shown()
  now += 2000
  r.down()
  now += 20
  r.shown()
  now += 5000
  expect(r.counts()).toBe(false)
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

it('a press without a finger (VoiceOver) counts from the click, also after a finger that only scrolled', () => {
  const r = rule()
  r.shown()
  now += 400
  expect(r.counts()).toBe(false)
  r.down()
  r.cancelled()
  now += 700
  expect(r.counts()).toBe(true)
})
