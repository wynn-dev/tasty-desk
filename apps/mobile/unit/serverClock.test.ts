// What time it can be at the server: a span that a late message never moves back, and none at all once it is too wide.
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { applyBatch } from '../lib/quotes'
import { forgetServerTime, moment, noteServerTime, serverNow } from '../lib/serverClock'

vi.mock('one/values', () => ({ Values: { value: () => ({ get: () => 0, set() {} }) } }))

const T = Date.parse('2026-12-28T15:00:00Z')
const span = (from: number, to = from) => ({ from: T + from, to: T + to })
/** This phone sleeps, or its clock is set: only that one goes on. */
const setClock = (ms: number) => vi.setSystemTime(Date.now() + ms)
beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(T)
  forgetServerTime()
})
afterEach(() => vi.useRealTimers())

it('is not known before the server said a time, nor after leaving it', () => {
  expect(serverNow()).toBeUndefined()
  noteServerTime(T)
  expect(serverNow()).toEqual(span(0))
  forgetServerTime()
  expect(serverNow()).toBeUndefined()
  noteServerTime(Number.NaN)
  expect(serverNow()).toBeUndefined()
})

it.each([1, -1])("is between the server's time and this phone's, and unknown over a minute between them (%i)", (way) => {
  noteServerTime(T + way * 60_000)
  expect(serverNow()).toEqual(way > 0 ? span(0, 60_000) : span(-60_000, 0))
  noteServerTime(T + way * 60_001)
  expect(serverNow()).toBeUndefined()
})

it('is not known from an old answer, nor once the clock was set', () => {
  noteServerTime(T)
  vi.advanceTimersByTime(120_000)
  expect(serverNow()).toEqual(span(120_000))
  vi.advanceTimersByTime(1)
  expect(serverNow()).toBeUndefined()
  for (const ms of [61_000, -61_000]) {
    noteServerTime(Date.now())
    setClock(ms)
    expect(serverNow()).toBeUndefined()
  }
})

it('comes with every quote batch', () => {
  applyBatch({ ts: T + 30_000, data: new Float64Array() })
  expect(serverNow()).toEqual(span(0, 30_000))
  applyBatch({ ts: T + 90_000, data: new Float64Array() })
  expect(serverNow()).toBeUndefined()
})

it('is as late as a review allows, counted from when it was asked for, and no late quote makes it earlier', () => {
  setClock(-20_000)
  noteServerTime(T)
  const asked = moment()
  vi.advanceTimersByTime(3000)
  const trip = { server: T + 2000, asked, answered: moment() }
  vi.advanceTimersByTime(7000)
  // 7 s since the answer, 10 s since it was asked for
  expect(serverNow(trip)?.to).toBe(T + 12_000)
  noteServerTime(T + 1000)
  expect(serverNow(trip)?.to).toBe(T + 12_000)
  // one that says it is later is believed
  noteServerTime(T + 15_000)
  expect(serverNow(trip)?.to).toBe(T + 15_000)
})

it('counts by the clock that says more, for the end, and by the other for the start', () => {
  const trip = { server: T, asked: moment(), answered: moment() }
  setClock(30_000)
  noteServerTime(T + 30_000)
  expect(serverNow(trip)).toEqual(span(0, 30_000))
  // asleep for longer than that, there is no telling
  setClock(31_000)
  noteServerTime(T + 61_000)
  expect(serverNow(trip)).toBeUndefined()
})

it('a review older than two minutes says nothing any more, nor one without a time', () => {
  const asked = moment()
  const trip = { server: T, asked, answered: asked }
  vi.advanceTimersByTime(120_000)
  noteServerTime(Date.now())
  expect(serverNow(trip)).toEqual(span(120_000))
  vi.advanceTimersByTime(1)
  expect(serverNow(trip)).toBeUndefined()
  expect(serverNow({ server: Number.NaN, asked: moment(), answered: moment() })).toBeUndefined()
})
