import { describe, expect, it } from 'vitest'
import { FieldIndex, num, walkCompact } from '../src/main/stream/compact'

describe('COMPACT parsing', () => {
  it('walks multiple event types and rows', () => {
    const idx = new FieldIndex({ Quote: ['eventType', 'eventSymbol', 'bidPrice', 'askPrice'], Trade: ['eventType', 'eventSymbol', 'price'] })
    const seen: [string, string, unknown][] = []
    const n = walkCompact(
      ['Quote', ['Quote', 'SPY', 1, 2, 'Quote', 'AAPL', 'NaN', 4], 'Trade', ['Trade', 'SPY', 1.5]],
      idx,
      (type, row, o, col) => seen.push([type, row[o + col.eventSymbol] as string, row[o + (col.bidPrice ?? col.price)]])
    )
    expect(n).toBe(3)
    expect(seen).toEqual([
      ['Quote', 'SPY', 1],
      ['Quote', 'AAPL', 'NaN'],
      ['Trade', 'SPY', 1.5]
    ])
    expect(Number.isNaN(num('NaN'))).toBe(true)
    expect(num('Infinity')).toBe(Infinity)
  })
})
