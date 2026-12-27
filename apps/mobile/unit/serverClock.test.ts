// Whether this phone's clock can be believed: by a time from the server, and only by a recent one.
import { beforeEach, expect, it, vi } from 'vitest'
import { applyBatch } from '../lib/quotes'
import { forgetServerTime, madeBetween, noteServerTime, serverNow } from '../lib/serverClock'

vi.mock('one/values', () => ({ Values: { value: () => ({ get: () => 0, set() {} }) } }))

const T = Date.parse('2026-12-28T15:00:00Z')
beforeEach(forgetServerTime)

it('is not known before the server said a time, nor after leaving it', () => {
  expect(serverNow(T)).toBeUndefined()
  noteServerTime(T, T)
  expect(serverNow(T)).toBe(T)
  forgetServerTime()
  expect(serverNow(T)).toBeUndefined()
  noteServerTime(Number.NaN, T)
  expect(serverNow(T)).toBeUndefined()
})

it("is the server's time, up to a minute off this phone's, and none beyond that either way", () => {
  noteServerTime(T + 60_000, T)
  expect(serverNow(T + 5000)).toBe(T + 65_000)
  noteServerTime(T - 60_000, T)
  expect(serverNow(T)).toBe(T - 60_000)
  noteServerTime(T + 60_001, T)
  expect(serverNow(T)).toBeUndefined()
  noteServerTime(T - 60_001, T)
  expect(serverNow(T)).toBeUndefined()
})

it('is not known from an old answer, nor once the clock was set back', () => {
  noteServerTime(T, T)
  expect(serverNow(T + 120_000)).toBe(T + 120_000)
  expect(serverNow(T + 120_001)).toBeUndefined()
  expect(serverNow(T - 1)).toBeUndefined()
})

it('comes with every quote batch', () => {
  applyBatch({ ts: Date.now() + 30_000, data: new Float64Array() })
  expect(serverNow()! - Date.now()).toBeGreaterThan(29_000)
  applyBatch({ ts: Date.now() + 90_000, data: new Float64Array() })
  expect(serverNow()).toBeUndefined()
})

it('a review was made while this phone waited for it, to the minute', () => {
  expect(madeBetween(T - 60_000, T, T + 3000)).toBe(true)
  expect(madeBetween(T + 63_000, T, T + 3000)).toBe(true)
  expect(madeBetween(T - 60_001, T, T + 3000)).toBe(false)
  expect(madeBetween(T + 63_001, T, T + 3000)).toBe(false)
})
