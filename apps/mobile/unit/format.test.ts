import { describe, expect, it } from 'vitest'
import { compact, dayChange, money, pct, pnl, px, signed } from '../lib/format'

describe('format', () => {
  it('formats prices, money and changes', () => {
    expect(px(277.954)).toBe('277.95')
    expect(px(0.0525)).toBe('0.0525')
    expect(px(undefined)).toBe('—')
    expect(signed(-0.001)).toBe('0.00')
    expect(signed(1.5)).toBe('+1.50')
    expect(pct(-2.345)).toBe('-2.35%')
    expect(money(1234567.891)).toBe('$1,234,567.89')
    expect(pnl(-56)).toBe('-$56.00')
    expect(compact(1_234_567)).toBe('1.23M')
    expect(dayChange({ last: 101, prevClose: 100 })).toBe(1)
  })
})
