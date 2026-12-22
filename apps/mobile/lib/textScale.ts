// Text sizes: the phone's setting, in steps the desk can hold. iOS grows each
// px font by its own curve, up to three times, and a grid drawn on a canvas
// not at all. So the desk opts out (theme.css), measures how far the setting
// goes for its body text, and applies that itself: whatever has to fit text is
// sized with pt(), and grids drawn on a canvas take the same number.
import { createStore, useStore } from './store'

/** Body text as large as 200%; bars and tabs, whose place is fixed, to 130%. */
export const TEXT_MAX = 2
export const BAR_MAX = 1.3
const TEXT_MIN = 0.9

export const clampText = (measured: number) => (Number.isFinite(measured) && measured > 0 ? Math.round(Math.max(TEXT_MIN, Math.min(TEXT_MAX, measured)) * 100) / 100 : 1)
export const barText = (scale: number) => Math.min(BAR_MAX, scale)

/** What the phone's setting comes to, measured by app/TextProbe.tsx. */
export const measuredText = createStore(1)
/** Tests: a scale instead of the phone's own. */
export const forcedText = createStore<number | null>(null)

export function useTextScale(): number {
  const measured = useStore(measuredText)
  const forced = useStore(forcedText)
  return clampText(forced ?? measured)
}

/** `n` points at the reader's text size; inside a bar, at the bar's. */
export const pt = (n: number) => `calc(${n}px * var(--fs, 1))`
