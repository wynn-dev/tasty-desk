import { expect, it } from 'vitest'
import { legendFits, statsText } from '../lib/chartFit'

it('keeps the legend off a small plot', () => {
  expect(legendFits(816, 197)).toBe(false)
  expect(legendFits(160, 500)).toBe(false)
  expect(legendFits(400, 260)).toBe(true)
})

it('quote stats: every column is whole in every panel, at every text size', () => {
  const cells = (price: string, size: string): [string, string][] => [
    ['Bid', `${price} × ${size}`],
    ['Ask', `${price} × ${size}`],
    ['Day range', `${price} – ${price}`],
    ['Volume', '26.47M'],
    ['Open', price],
    ['Prev close', price],
    ['Spread', '0.0100'],
    ['IV', '15.2%']
  ]
  const need = (c: [string, string][]) => [0, 1, 2, 3].reduce((n, i) => n + Math.max(...[c[i], c[i + 4]].map(([k, v]) => Math.max(k.length * 7.7, v.length * 7.4))), 0)
  for (const c of [cells('680.16', '20'), cells('6850.25', '1.2K')])
    for (const text of [0.9, 1, 1.15, 1.3])
      for (const width of [360, 402, 440, 466, 678]) {
        const scale = statsText(width, c, 4, text)
        expect(scale).toBeLessThanOrEqual(text)
        expect(need(c) * scale + 80).toBeLessThanOrEqual(Math.max(width, need(c) * 0.75 + 80))
      }
  // the closed Duo needs no smaller type for a stock
  expect(statsText(466, cells('680.16', '20'), 4, 1)).toBe(1)
})
