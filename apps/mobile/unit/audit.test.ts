// The rules of the test build's screen check (lib/audit.ts).
import { describe, expect, it } from 'vitest'
import { type Box, faults } from '../lib/audit'

const screen = { x: 0, y: 0, width: 466, height: 678 }
const box = (name: string, x: number, y: number, width: number, height: number, more: Partial<Box> = {}): Box => ({
  name, x, y, width, height, clip: screen, scrollsX: false, scrollsY: false, spills: false, root: 0, ...more
})
const housing = { x: 382, y: 0, width: 84, height: 174 }

describe('what cannot be read', () => {
  it('nothing, where each text has its own place', () => {
    expect(faults([box('LIVE', 8, 8, 40, 20), box('SPY', 8, 40, 40, 20)], [housing])).toEqual([])
  })
  it('text under the housing, unless it scrolls clear', () => {
    expect(faults([box('Settings', 370, 8, 60, 20)], [housing])).toEqual(['covered: Settings'])
    expect(faults([box('row', 370, 8, 60, 20, { scrollsY: true })], [housing])).toEqual([])
  })
  it('text its pane cuts, unless that pane scrolls that way', () => {
    const clip = { x: 0, y: 0, width: 100, height: 100 }
    expect(faults([box('wide', 60, 10, 60, 20, { clip })], [])).toEqual(['cut: wide'])
    expect(faults([box('wide', 60, 10, 60, 20, { clip, scrollsX: true })], [])).toEqual([])
    expect(faults([box('low', 10, 90, 60, 20, { clip })], [])).toEqual(['cut below: low'])
    expect(faults([box('spills', 10, 10, 20, 20, { spills: true })], [])).toEqual(['cut: spills'])
  })
  it('text wholly scrolled away is no fault', () => {
    expect(faults([box('gone', 10, 700, 60, 20)], [])).toEqual([])
  })
  it('text over other text, but not a sheet over the desk', () => {
    const a = box('BUY', 10, 10, 60, 20)
    expect(faults([a, box('SELL', 50, 12, 60, 20)], [])).toEqual(['over each other: BUY / SELL'])
    expect(faults([a, box('SELL', 50, 12, 60, 20, { root: 1 })], [])).toEqual([])
  })
})
