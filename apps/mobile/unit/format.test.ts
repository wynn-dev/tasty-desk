import { describe, expect, it } from 'vitest'
import { compact, dayChange, dir, exactPx, money, pct, pnl, px, signed } from '../lib/format'

describe('format', () => {
  it('formats prices, money and changes', () => {
    expect(px(277.954)).toBe('277.95')
    expect(px(0.0525)).toBe('0.0525')
    expect(px(undefined)).toBe('—')
    // an order's price is never rounded
    expect([117.53125, 117.5, 0.03125, 100, 277.95, 0.1 + 0.2, undefined].map(exactPx)).toEqual(['117.53125', '117.50', '0.03125', '100.00', '277.95', '0.30', '—'])
    // nor one of a very small step (/6J)
    expect([0.0064235, 0.0000005].map(exactPx)).toEqual(['0.0064235', '0.0000005'])
    expect(signed(-0.001)).toBe('0.00')
    expect(signed(1.5)).toBe('+1.50')
    expect(pct(-2.345)).toBe('-2.35%')
    expect(money(1234567.891)).toBe('$1,234,567.89')
    expect(pnl(-56)).toBe('-$56.00')
    // what rounds to zero is neither a gain nor a loss
    expect([-0.4, 0.4, -0, 0].map((v) => pnl(v, 0))).toEqual(['$0', '$0', '$0', '$0'])
    expect([-0.004, 0.004].map((v) => [pnl(v), money(v), signed(v), pct(v)])).toEqual([
      ['$0.00', '$0.00', '0.00', '0.00%'],
      ['$0.00', '$0.00', '0.00', '0.00%']
    ])
    expect([dir(-0.4, 0), dir(0.4, 0), dir(-0.6, 0), dir(0.6, 0), dir(-0.01), dir(undefined)]).toEqual(['', '', 'down', 'up', 'down', ''])
    expect([pnl(-0.6, 0), pnl(0.6, 0), money(-0.6, 0)]).toEqual(['-$1', '+$1', '-$1'])
    expect(compact(1_234_567)).toBe('1.23M')
    expect(dayChange({ last: 101, prevClose: 100 })).toBe(1)
  })
})
