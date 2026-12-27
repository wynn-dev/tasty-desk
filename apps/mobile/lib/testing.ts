// Test-only state (used when TEST_HOOKS is on; inert in release builds).
import type { ReactNode } from 'react'
import type { OpenSheet } from './answers'
import type { LayoutInput } from './layout'
import { createStore } from './store'

/**
 * Tests on iOS wait for the app to settle after each touch; a canvas that
 * redraws on every quote never settles. `canvas=0` replaces the streaming
 * canvases (chart, canvas grid, sparklines) with placeholders.
 */
export const noCanvas = createStore(false)

/** Log what cannot be read on the screen (lib/audit.ts) whenever that changes. */
export const auditing = createStore(false)

/** Force a window shape (size class, hinge, segments) for layout tests. */
export const layoutOverride = createStore<LayoutInput | null>(null)

const whole = (width: number, height: number) => [{ x: 0, y: 0, width, height }]
const inset = (top: number, right: number, bottom: number, left: number) => ({ top, right, bottom, left })
const housing = { x: 867, y: 0, width: 84, height: 124 }
const clock = { x: 525, y: 0, width: 144, height: 82 }

/** The poses as measured on the simulators (see lib/layout.ts). */
export const DUO_POSES = {
  closed: { width: 466, height: 678, horizontal: 'compact', hinge: { status: 'closed' }, segments: whole(466, 678), occlusions: [{ x: 382, y: 0, width: 84, height: 174 }, { x: 400, y: 29, width: 37, height: 37 }], insets: inset(0, 84, 34, 0) },
  closedLeft: { width: 678, height: 466, horizontal: 'compact', hinge: { status: 'closed' }, segments: whole(678, 466), occlusions: [{ x: 0, y: 0, width: 84, height: 82 }], insets: inset(82, 0, 34, 0) },
  closedRight: { width: 678, height: 466, horizontal: 'compact', hinge: { status: 'closed' }, segments: whole(678, 466), occlusions: [{ x: 594, y: 384, width: 84, height: 82 }], insets: inset(0, 0, 34, 0) },
  flat: { width: 951, height: 669, horizontal: 'regular', hinge: { status: 'fullyOpen' }, segments: whole(951, 669), occlusions: [housing], insets: inset(0, 84, 34, 0) },
  upright: { width: 669, height: 951, horizontal: 'regular', hinge: { status: 'fullyOpen' }, segments: whole(669, 951), occlusions: [clock], insets: inset(82, 0, 34, 0) },
  book: {
    width: 951,
    height: 669,
    horizontal: 'regular',
    hinge: { status: 'partiallyOpen' },
    segments: [
      { x: 0, y: 0, width: 455.5, height: 669 },
      { x: 495.5, y: 0, width: 455.5, height: 669 }
    ],
    occlusions: [housing],
    insets: inset(0, 84, 34, 0)
  },
  tabletop: {
    width: 669,
    height: 951,
    horizontal: 'regular',
    hinge: { status: 'partiallyOpen' },
    segments: [
      { x: 0, y: 0, width: 669, height: 455.5 },
      { x: 0, y: 495.5, width: 669, height: 455.5 }
    ],
    occlusions: [clock],
    insets: inset(82, 0, 34, 0)
  },
  iphone: { width: 402, height: 874, horizontal: 'compact', hinge: null, segments: whole(402, 874), occlusions: [{ x: 0, y: 0, width: 402, height: 54 }], insets: inset(62, 0, 34, 0) },
  iphoneSide: { width: 874, height: 402, horizontal: 'compact', hinge: null, segments: whole(874, 402), occlusions: [], insets: inset(0, 62, 20, 62) }
} satisfies Record<string, LayoutInput>

/** The test build's controls, for the sheet on top to hold (app/FixtureControl.tsx); the app sets it. */
export const inSheets: { controls?: (p: { sheet?: OpenSheet }) => ReactNode } = {}
