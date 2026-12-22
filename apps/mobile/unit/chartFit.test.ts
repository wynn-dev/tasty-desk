import { expect, it } from 'vitest'
import { changeFits, chartFit, legendFits, statsText, titleRoom } from '../lib/chartFit'

// the chart panel's own size in each place it is shown
it.each([
  ['iPhone upright', 402, 560, { stats: true, intervals: 'row', tools: 'title' }],
  ['closed Duo', 466, 420, { stats: true, intervals: 'row', tools: 'title' }],
  ['iPhone on its side', 874, 240, { stats: false, intervals: 'title', tools: 'title' }],
  ['half of a Duo folded like a laptop', 951, 270, { stats: false, intervals: 'title', tools: 'title' }],
  ['a low, not very wide panel', 466, 250, { stats: false, intervals: 'button', tools: 'title' }],
  ['the middle of the open Duo, sashes drawn in', 160, 600, { stats: true, intervals: 'row', tools: 'row' }],
  ['open Duo', 360, 600, { stats: true, intervals: 'row', tools: 'title' }]
])('%s: the plot comes first', (_where, width, height, fit) => {
  expect(chartFit(width, height)).toEqual(fit)
})

it('leaves a readable plot in every panel an iPhone can have', () => {
  for (let height = 240; height <= 900; height += 10)
    for (const width of [160, 340, 402, 466, 640, 874]) {
      const f = chartFit(width, height)
      const plot = height - 38 - (f.intervals === 'row' ? 41 : 0) - (f.stats ? 100 : 0)
      expect(plot).toBeGreaterThanOrEqual(f.intervals === 'row' && f.tools === 'title' ? 200 : 160)
    }
})

it('shows the change whole, the percentage alone, or nothing', () => {
  const fits = (room: number) => changeFits(room, 'AAPL', '282.11', '+7.45', '+2.71%')
  expect(fits(240)).toBe('all')
  expect(fits(170)).toBe('percent')
  expect(fits(110)).toBe('none')
  expect(changeFits(200, '/ESH7', '6850.25', '−125.50', '−1.80%')).toBe('percent')
})

it('counts the title\'s buttons at their full size when the text is smaller', () => {
  // the open Duo upright: 355 points of chart, buttons 192 of them at 90% and at 100%
  for (const text of [0.9, 1]) expect(titleRoom(355 / text, text, chartFit(355 / text, 600)) * text).toBeCloseTo(355 - 192, 6)
  expect(titleRoom(355, 1.3, chartFit(355, 600))).toBe(355 - 192)
})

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
