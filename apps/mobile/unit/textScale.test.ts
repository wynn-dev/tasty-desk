import { describe, expect, it } from 'vitest'
import { barText, clampText, pt } from '../lib/textScale'

describe('text size', () => {
  it('follows the phone to 200%, and to 130% in bars', () => {
    expect([0.82, 1, 1.4, 2.9].map(clampText)).toEqual([0.9, 1, 1.4, 2])
    expect([0.9, 1, 1.4, 2].map(barText)).toEqual([0.9, 1, 1.3, 1.3])
  })

  it('stays at 100% until there is something to measure', () => {
    for (const nothing of [0, Number.NaN, Number.POSITIVE_INFINITY]) expect(clampText(nothing)).toBe(1)
  })

  it('grows whatever holds text with it', () => {
    expect(pt(12.5)).toBe('calc(12.5px * var(--fs, 1))')
  })
})
