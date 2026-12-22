import { describe, expect, it } from 'vitest'
import { parsePrice, parseQuantity, priceText } from '../lib/priceText'

describe('typed prices', () => {
  it('reads the comma of a European number pad as the decimal sign', () => {
    expect(parsePrice('684,95')).toBe(684.95)
    expect(parsePrice(',5')).toBe(0.5)
    expect(priceText('684,95')).toBe('684.95')
  })

  it('reads plain prices, also half typed ones', () => {
    expect(['684.95', '1.', '.05', ' 12 ', '0'].map(parsePrice)).toEqual([684.95, 1, 0.05, 12, 0])
    expect(parsePrice(' ')).toBeUndefined()
  })

  it('refuses what is not one price instead of guessing', () => {
    for (const t of ['1,234.56', '1.2.3', '-1.05', '1e5', '.', '$5', '1 2', 'NaN', 'Infinity']) expect(parsePrice(t), t).toBeNaN()
  })

  it('takes whole quantities only', () => {
    expect(['10', '', '1,5', '1.5', '1,000', '-1', '1e3'].map(parseQuantity)).toEqual([10, 0, 0, 0, 0, 0, 0])
  })
})
