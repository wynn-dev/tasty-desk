import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { along, barDrag } from '../lib/barDrag'

beforeEach(() => void vi.useFakeTimers())
afterEach(() => void vi.useRealTimers())

const bar = () => {
  const to = { claim: vi.fn(), step: vi.fn(), pull: vi.fn(), done: vi.fn() }
  return { to, drag: barDrag(() => 150, to) }
}

describe('a finger on the bar', () => {
  it.each([70, 100, 220])('goes one symbol on with a flick of %i points', (far) => {
    const { to, drag } = bar()
    drag.down(120, 20)
    for (let d = 0; d <= far; d += 10) drag.moved(120 - d, 21)
    drag.up(true)
    expect(to.claim).toHaveBeenCalledTimes(1)
    expect(to.step.mock.calls).toEqual([[1]])
    expect(to.done).toHaveBeenCalledWith(true)
  })
  it('stays at one while a slow finger goes no further than a flick', () => {
    const { to, drag } = bar()
    drag.down(120, 20)
    for (let d = 0; d <= 100; d++) {
      vi.advanceTimersByTime(20)
      drag.moved(120 - d, 21)
    }
    expect(to.step.mock.calls).toEqual([[1]])
  })
  it('runs through the list while the finger keeps sliding', () => {
    const { to, drag } = bar()
    drag.down(120, 20)
    for (let d = 0; d <= 200; d++) {
      vi.advanceTimersByTime(5)
      drag.moved(120 - d, 21)
    }
    expect(to.step.mock.calls.map((c) => c[0])).toEqual([1, 2, 3, 4])
  })
  it('goes back with a swipe right, and to where it began when the finger returns', () => {
    const { to, drag } = bar()
    drag.down(60, 20)
    drag.moved(80, 20)
    drag.moved(62, 20)
    expect(to.step.mock.calls.map((c) => c[0])).toEqual([-1, 0])
  })
  it('says when iOS took the finger away, so that nothing is followed', () => {
    const { to, drag } = bar()
    drag.down(60, 20)
    drag.moved(20, 20)
    drag.up(false)
    expect(to.done).toHaveBeenCalledWith(false)
  })
  it('opens the quote once when pulled up, however far', () => {
    const { to, drag } = bar()
    drag.down(60, 40)
    drag.moved(61, 20)
    expect(to.pull).not.toHaveBeenCalled()
    drag.moved(61, 5)
    drag.moved(10, -40)
    drag.up(true)
    expect(to.pull).toHaveBeenCalledTimes(1)
    expect([to.step, to.done].some((f) => f.mock.calls.length)).toBe(false)
  })
  it.each([
    ['one that hardly moves', 60, 68, 24],
    ['one pulled down', 60, 62, 60],
    ['one on the interval or Trade', 200, 120, 20]
  ])('leaves %s to the buttons', (_, x, toX, y) => {
    const { to, drag } = bar()
    drag.down(x, 20)
    drag.moved(toX, y)
    drag.up(true)
    expect(Object.values(to).some((f) => f.mock.calls.length)).toBe(false)
  })
})

describe('along a list', () => {
  const list = ['SPY', 'QQQ', 'IWM'].map((symbol) => ({ symbol }))
  it.each([
    ['SPY', 1, 'QQQ'],
    ['QQQ', -1, 'SPY'],
    ['IWM', 2, 'IWM'],
    ['SPY', -3, 'SPY'],
    ['NVDA', 1, 'SPY'],
    ['NVDA', 9, 'IWM'],
    ['NVDA', -1, undefined]
  ])('%s and %i gives %s', (from, n, to) => expect(along(list, from, n)?.symbol).toBe(to))
  it('has none in an empty list', () => expect(along([], 'SPY', 1)).toBeUndefined())
})
