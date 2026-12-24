import { describe, expect, it } from 'vitest'
import { parsePrice, parseWhole, plainNumber, plainText, pricePoint } from '../src/typed'

describe('typed numbers', () => {
  it('reads one plain number, also a half typed one, and blank as none', () => {
    expect(['684.95', '1.', '.05', ' 12 ', '0'].map(plainNumber)).toEqual([684.95, 1, 0.05, 12, 0])
    expect(['', ' ', '\t'].map(plainNumber)).toEqual([undefined, undefined, undefined])
  })

  it('refuses anything else instead of guessing', () => {
    for (const t of ['1e3', '0x10', '-5', '+5', '1 2', '.', '1.2.3', '1,000', '$5', 'NaN', 'Infinity']) expect(plainNumber(t), t).toBeNaN()
  })

  it('reads the comma of a price as the decimal sign, and shows the point', () => {
    expect([parsePrice('684,95'), pricePoint('684,95')]).toEqual([684.95, '684.95'])
    expect(parsePrice('1,234.56')).toBeNaN()
    expect(parsePrice(' ')).toBeUndefined()
  })

  it('takes whole numbers only', () => {
    expect(['10', '', '1.5', '1,000', '-1', '1e3'].map(parseWhole)).toEqual([10, 0, 0, 0, 0, 0])
  })

  it('writes a number the way it is read back', () => {
    expect([100, 1.5, 0.0000001, 1234.5, 0].map(plainText)).toEqual(['100', '1.5', '0.0000001', '1234.5', '0'])
  })
})
