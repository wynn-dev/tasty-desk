import { expect, it } from 'vitest'
import { legendFits } from '../lib/chartFit'

it('keeps the legend off a small plot', () => {
  expect(legendFits(816, 197)).toBe(false)
  expect(legendFits(160, 500)).toBe(false)
  expect(legendFits(400, 260)).toBe(true)
})
