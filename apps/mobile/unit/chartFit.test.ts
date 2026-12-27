import { expect, it } from 'vitest'
import { legendFits, lowSheet, overSheet } from '../lib/chartFit'

it('keeps the legend off a small plot', () => {
  expect(legendFits(816, 197)).toBe(false)
  expect(legendFits(160, 500)).toBe(false)
  expect(legendFits(400, 260)).toBe(true)
})

it('prices end above a sheet over the chart, where there is room for both', () => {
  const bar = { top: 14, left: 0, right: 84, bottom: 80 }
  // the folded Duo and the 18 Pro
  expect(lowSheet(678)).toBe(353)
  expect(lowSheet(874)).toBe(430)
  expect(overSheet(bar, 678, 361)).toEqual({ ...bar, bottom: 361 })
  expect(overSheet(bar, 678, 0)).toBe(bar)
  // a sheet that fills the window, and a chart with the list below it
  expect(overSheet(bar, 402, 402)).toBe(bar)
  expect(overSheet({ ...bar, bottom: 0 }, 500, 361)).toMatchObject({ bottom: 0 })
})
