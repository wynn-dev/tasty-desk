import type { Candle } from '@tasty-desk/core/types'
import { describe, expect, it } from 'vitest'
import { mergeBars } from '../lib/bars'

const bar = (time: number, close = time) => ({ time, open: 1, high: 1, low: 1, close, volume: 0 }) as Candle

describe('streamed bars', () => {
  it('replaces the last one, adds the next, and puts a late one in its place', () => {
    const bars = [bar(1), bar(2), bar(4)]
    mergeBars(bars, [bar(4, 40), bar(5), bar(3), bar(2, 20)])
    expect(bars.map((b) => [b.time, b.close])).toEqual([[1, 1], [2, 20], [3, 3], [4, 40], [5, 5]])
    const none: Candle[] = []
    mergeBars(none, [bar(7)])
    expect(none).toHaveLength(1)
  })
})
