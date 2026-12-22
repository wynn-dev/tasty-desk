// Test-only state (used when TEST_HOOKS is on; inert in release builds).
import type { LayoutInput } from './layout'
import { createStore } from './store'

/**
 * Tests on iOS wait for the app to settle after each touch; a canvas that
 * redraws on every quote never settles. `canvas=0` replaces the streaming
 * canvases (chart, canvas grid, sparklines) with placeholders.
 */
export const noCanvas = createStore(false)

/** Force a window shape (size class, hinge, segments) for layout tests. */
export const layoutOverride = createStore<LayoutInput | null>(null)

const camera = { x: 867, y: 0, width: 84, height: 124 }
const island = { x: 382, y: 0, width: 84, height: 174 }

/** The iPhone Duo poses as measured on the simulator (see lib/layout.ts). */
export const DUO_POSES: Record<string, LayoutInput> = {
  closed: { width: 466, height: 678, horizontal: 'compact', hinge: { status: 'closed' }, segments: [{ x: 0, y: 0, width: 466, height: 678 }], occlusions: [island] },
  flat: { width: 951, height: 669, horizontal: 'regular', hinge: { status: 'fullyOpen' }, segments: [{ x: 0, y: 0, width: 951, height: 669 }], occlusions: [camera] },
  book: {
    width: 951,
    height: 669,
    horizontal: 'regular',
    hinge: { status: 'partiallyOpen' },
    segments: [
      { x: 0, y: 0, width: 455.5, height: 669 },
      { x: 495.5, y: 0, width: 455.5, height: 669 }
    ],
    occlusions: [camera]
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
    occlusions: []
  },
  iphone: { width: 402, height: 874, horizontal: 'compact', hinge: null, segments: [{ x: 0, y: 0, width: 402, height: 874 }], occlusions: [] }
}
