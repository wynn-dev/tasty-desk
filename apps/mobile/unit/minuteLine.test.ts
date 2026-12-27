import { expect, it } from 'vitest'
import { minuteLine, MINUTES } from '../lib/minuteLine'

const minute = 30_000_000
const bar = (i: number, close = 100 + i) => ({ time: (minute + i) * 60, close })

it('the same minute can have different offsets on rows whose newest trades differ', () => {
  const a = minuteLine([bar(0), bar(1), bar(2)])
  const b = minuteLine([bar(1, 200), bar(4, 201)])
  const i = minute + 1
  expect(a.line[i - a.start]).toBe(101)
  expect(b.line[i - b.start]).toBe(200)
  expect(b.gaps).toContain(i + 1 - b.start)
  expect(a.gaps).not.toContain(i + 1 - a.start)
  expect(a.line[i + 3 - a.start]).toBeUndefined()
})

it('keeps at most 92 minutes, never pads an empty line with invented prices', () => {
  expect(minuteLine([]).line).toEqual([])
  const bars = Array.from({ length: 480 }, (_, i) => bar(i))
  const s = minuteLine(bars)
  expect(s.line).toHaveLength(MINUTES)
  expect(s.gaps).toEqual([])
  expect(s.line[0]).toBe(bars.at(-MINUTES)?.close)
  expect(s.line.at(-1)).toBe(bars.at(-1)?.close)
})
