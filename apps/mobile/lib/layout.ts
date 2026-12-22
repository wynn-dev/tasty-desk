// Which shell to show for a window: pure, so the Duo poses are unit tested.
//
// iPhone Duo (measured on the iOS 27.2 simulator):
//   closed      outer panel 466x678 pt, size class compact/regular        -> compact (tab bar)
//   outer island an active occlusion at the top right (84x174 pt)          -> header kept clear
//   open flat   inner panel 951x669 pt, regular/regular, one segment       -> desk (3 panes)
//   half open   951x669, an active division at x 455.5..495.5 (40 pt)      -> split across the fold
//   camera      an active occlusion at the top right (84x124 pt)           -> kept clear
// iPhone 18 Pro portrait is compact -> compact. iPad is regular -> desk.

export interface Rect {
  x: number
  y: number
  width: number
  height: number
}

export interface LayoutInput {
  width: number
  height: number
  horizontal: 'compact' | 'regular' | 'unspecified'
  hinge: { status: 'unknown' | 'closed' | 'partiallyOpen' | 'fullyOpen' } | null
  /** free parts of the window between active divisions (useWindowSegments) */
  segments: readonly Rect[]
  /** active occlusions (camera housings) in window points */
  occlusions: readonly Rect[]
}

export type Layout =
  | { mode: 'compact'; occlusion: Rect | null }
  | { mode: 'desk'; columns: 2 | 3; occlusion: Rect | null }
  | { mode: 'split'; axis: 'row' | 'column'; first: Rect; second: Rect; occlusion: Rect | null }

/**
 * The occlusion in the top-right corner, if any (where top bars must end early).
 * An ordinary iPhone reports its whole status bar, which the safe area already
 * keeps clear: not this.
 */
export function topRight(input: Pick<LayoutInput, 'width' | 'occlusions'>): Rect | null {
  let best: Rect | null = null
  for (const o of input.occlusions) {
    if (o.y > 8 || o.x < input.width / 2) continue
    if (!best || o.width * o.height > best.width * best.height) best = o
  }
  return best
}

export function chooseLayout(input: LayoutInput): Layout {
  const occlusion = topRight(input)
  if (input.segments.length >= 2) {
    const [a, b] = input.segments
    const axis: 'row' | 'column' = Math.abs(a.y - b.y) < 1 ? 'row' : 'column'
    // Too small to split usefully (e.g. a narrow multitasking window): stay compact.
    const min = axis === 'row' ? Math.min(a.width, b.width) : Math.min(a.height, b.height)
    if (min >= 280) return { mode: 'split', axis, first: a, second: b, occlusion }
  }
  if (input.horizontal !== 'regular' || input.width < 600) return { mode: 'compact', occlusion }
  return { mode: 'desk', columns: input.width >= 880 ? 3 : 2, occlusion }
}

/** Clamp a draggable split so neither pane gets narrower than `min`. */
export function clampSplit(fraction: number, total: number, min: number): number {
  if (total <= 2 * min) return 0.5
  return Math.min(1 - min / total, Math.max(min / total, fraction))
}
