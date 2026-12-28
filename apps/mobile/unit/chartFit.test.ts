import { expect, it } from 'vitest'
import { legendFits, legendRoom, legendTop, lowSheet, overPane, overSheet } from '../lib/chartFit'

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

it('says what of the notices is over a chart, wherever that stands', () => {
  const strip = { x: 8, y: 640, width: 386, height: 56 }
  expect(overPane(strip, { x: 0, y: 0, width: 402, height: 874 })).toEqual({ x0: 8, x1: 394, y0: 640, y1: 696 })
  expect(overPane(strip, { x: 100, y: 400, width: 302, height: 400 })).toEqual({ x0: -92, x1: 294, y0: 240, y1: 296 })
  expect(overPane(strip, { x: 0, y: 0, width: 402, height: 400 })).toBeUndefined()
  expect(overPane(null, { x: 0, y: 0, width: 402, height: 874 })).toBeUndefined()
})

it("in full screen the legend moves up beside a housing, and stays below an iPad's status bar", () => {
  // the 18 Pro, an iPad, the Duo, whose clock is in the corner
  expect([62, 32, 24, 0].map((top) => legendTop(top, true))).toEqual([58, 36, 28, 12])
  expect([62, 32, 0].map((top) => legendTop(top, false))).toEqual([76, 46, 14])
})

it('the legend makes room for the buttons of a navigation bar over it', () => {
  // the 18 Pro's chart, the same in full screen, where the buttons stay, another tab's under its title, one beside a rail, a pane that is not at the top
  expect(legendRoom(76, 116, false)).toBeGreaterThan(141)
  expect(legendRoom(58, 116, false)).toBeGreaterThan(100)
  // there the way out of it is a third
  expect(legendRoom(58, 116, false, 3)).toBeGreaterThan(legendRoom(58, 116, false) + 40)
  expect(legendRoom(130, 116, false)).toBe(0)
  expect(legendRoom(76, 116, true)).toBe(0)
  expect(legendRoom(0, 116, false)).toBe(0)
})
