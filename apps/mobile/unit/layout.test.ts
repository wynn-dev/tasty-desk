import { describe, expect, it } from 'vitest'
import { chooseLayout, clampSplit, type LayoutInput } from '../lib/layout'

// Values read from the iPhone Duo simulator (iOS 27.2) in each pose.
const camera = { x: 867, y: 0, width: 84, height: 124 }
const island = { x: 382, y: 0, width: 84, height: 174 }
const closed: LayoutInput = { width: 466, height: 678, horizontal: 'compact', hinge: { status: 'closed' }, segments: [{ x: 0, y: 0, width: 466, height: 678 }], occlusions: [island] }
const flat: LayoutInput = { width: 951, height: 669, horizontal: 'regular', hinge: { status: 'fullyOpen' }, segments: [{ x: 0, y: 0, width: 951, height: 669 }], occlusions: [camera] }
const half: LayoutInput = {
  ...flat,
  hinge: { status: 'partiallyOpen' },
  segments: [
    { x: 0, y: 0, width: 455.5, height: 669 },
    { x: 495.5, y: 0, width: 455.5, height: 669 }
  ]
}

describe('Duo layouts', () => {
  it('uses the compact tab layout on the outer screen and on a normal iPhone', () => {
    expect(chooseLayout(closed)).toEqual({ mode: 'compact', occlusion: island })
    expect(chooseLayout({ ...closed, width: 402, height: 874, hinge: null, occlusions: [] })).toEqual({ mode: 'compact', occlusion: null })
  })

  it("keeps nothing clear on an ordinary iPhone, whose occlusion is the whole status bar", () => {
    const bar = { x: 0, y: 0, width: 402, height: 54 }
    expect(chooseLayout({ ...closed, width: 402, height: 874, hinge: null, occlusions: [bar] })).toEqual({ mode: 'compact', occlusion: null })
  })

  it('opens flat into a three-pane desk that keeps clear of the camera', () => {
    expect(chooseLayout(flat)).toEqual({ mode: 'desk', columns: 3, occlusion: camera })
  })

  it('splits across the fold when half open (book), and stacks when the fold is horizontal (tabletop)', () => {
    expect(chooseLayout(half)).toMatchObject({ mode: 'split', axis: 'row', first: half.segments[0], second: half.segments[1] })
    const tabletop: LayoutInput = {
      ...half,
      width: 669,
      height: 951,
      segments: [
        { x: 0, y: 0, width: 669, height: 455.5 },
        { x: 0, y: 495.5, width: 669, height: 455.5 }
      ]
    }
    expect(chooseLayout(tabletop)).toMatchObject({ mode: 'split', axis: 'column' })
  })

  it('gives an iPad two or three panes', () => {
    expect(chooseLayout({ ...flat, width: 820, height: 1180, hinge: null, occlusions: [] })).toEqual({ mode: 'desk', columns: 2, occlusion: null })
    expect(chooseLayout({ ...flat, width: 1180, height: 820, hinge: null, occlusions: [] })).toMatchObject({ mode: 'desk', columns: 3 })
  })

  it('clamps the draggable split', () => {
    expect(clampSplit(0.05, 951, 200)).toBeCloseTo(200 / 951)
    expect(clampSplit(0.99, 951, 200)).toBeCloseTo(1 - 200 / 951)
    expect(clampSplit(0.4, 300, 200)).toBe(0.5)
  })
})
