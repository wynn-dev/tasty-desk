// Which shell to show for a window, and where its panes may draw: pure, so
// every pose is unit tested. Measured on the iOS 27.2 simulator, iPhone Duo:
//   closed        466x678 compact      housing 84x174 top right               -> compact (tab bar)
//   closed, sideways  678x466          housing 84x82 top left or bottom right -> compact
//   open flat     951x669 regular      housing 84x124 top right               -> desk (3 panes)
//   flat, upright 669x951 regular      clock and housing 144x82 top right     -> desk (2 panes)
//   book          951x669              a 40 pt fold at x 455.5..495.5         -> split
//   tabletop      669x951              a 40 pt fold at y 455.5..495.5, clock and housing 144x82 -> split
// An iPhone's status bar comes as an occlusion too, as wide as the window: it
// is a top edge, not a corner. iPad is regular -> desk.

export interface Rect {
  x: number
  y: number
  width: number
  height: number
}

export interface Insets {
  top: number
  right: number
  bottom: number
  left: number
}

export interface LayoutInput {
  width: number
  height: number
  horizontal: 'compact' | 'regular' | 'unspecified'
  hinge: { status: 'unknown' | 'closed' | 'partiallyOpen' | 'fullyOpen' } | null
  /** free parts of the window between active divisions (useWindowSegments) */
  segments: readonly Rect[]
  /** active occlusions (camera housing, clock, status bar) in window points */
  occlusions: readonly Rect[]
  /** the window's safe area insets */
  insets: Insets
}

export type Layout =
  | { mode: 'compact' }
  | { mode: 'desk'; columns: 2 | 3 }
  | { mode: 'split'; axis: 'row' | 'column'; first: Rect; second: Rect }

export function chooseLayout(input: Pick<LayoutInput, 'width' | 'horizontal' | 'segments'>): Layout {
  if (input.segments.length >= 2) {
    const [a, b] = input.segments
    const axis: 'row' | 'column' = Math.abs(a.y - b.y) < 1 ? 'row' : 'column'
    // Too small to split usefully (e.g. a narrow multitasking window): stay compact.
    const min = axis === 'row' ? Math.min(a.width, b.width) : Math.min(a.height, b.height)
    if (min >= 280) return { mode: 'split', axis, first: a, second: b }
  }
  if (input.horizontal !== 'regular' || input.width < 600) return { mode: 'compact' }
  return { mode: 'desk', columns: input.width >= 880 ? 3 : 2 }
}

/** All that decides which panes are up and where: once any of it differs, what stood on the screen can be out of view. The keyboard and the safe areas move no pane. */
export const arrangement = (layout: Layout, { width, height }: Pick<LayoutInput, 'width' | 'height'>, fullscreen: boolean) => [JSON.stringify(layout), width, height, fullscreen] as const

// ------------------------------------------------------------------ free space

export interface Size {
  width: number
  height: number
}

/** What covers a pane: whole edges, and housing or clock in its corners, as far as they reach into it past the edges. */
export interface Space extends Insets {
  tl: Size | null
  tr: Size | null
  bl: Size | null
  br: Size | null
}

/** between the housing and what stands beside it */
const GAP = 6
const NEAR = 8

type Window = Pick<LayoutInput, 'width' | 'height' | 'occlusions' | 'insets'>

/** An occlusion that sits in one of the window's corners. */
function corner(o: Rect, w: Window): { top: boolean; left: boolean } | null {
  if (o.width >= w.width * 0.6 || o.height >= w.height * 0.6) return null
  const left = o.x <= NEAR
  const right = o.x + o.width >= w.width - NEAR
  const top = o.y <= NEAR
  const bottom = o.y + o.height >= w.height - NEAR
  return (left || right) && (top || bottom) ? { top, left } : null
}

/**
 * The parts of `pane` (the window when absent) that must stay clear. A safe
 * area inset spares the whole edge even when only a corner of it is covered,
 * so a side whose inset a corner explains keeps the rest of its edge.
 */
export function spaceIn(w: Window, pane: Rect = { x: 0, y: 0, width: w.width, height: w.height }): Space {
  const corners = w.occlusions.map((rect) => ({ rect, at: corner(rect, w) })).filter((c) => c.at)
  const free = (inset: number, reaches: (r: Rect, at: { top: boolean; left: boolean }) => number) =>
    corners.some((c) => reaches(c.rect, c.at!) >= inset - 2) ? 0 : inset
  const edge: Insets = {
    top: free(w.insets.top, (r, at) => (at.top ? r.height : 0)),
    left: free(w.insets.left, (r, at) => (at.left ? r.width : 0)),
    right: free(w.insets.right, (r, at) => (at.left ? 0 : r.width)),
    // the home indicator is there beside a corner too
    bottom: w.insets.bottom
  }
  const right = pane.x + pane.width
  const bottom = pane.y + pane.height
  const top = Math.max(0, edge.top - pane.y)
  const space: Space = {
    top,
    left: Math.max(0, edge.left - pane.x),
    right: Math.max(0, right - (w.width - edge.right)),
    bottom: Math.max(0, bottom - (w.height - edge.bottom)),
    tl: null,
    tr: null,
    bl: null,
    br: null
  }
  for (const { rect: r, at } of corners) {
    if (r.x >= right || r.x + r.width <= pane.x || r.y >= bottom || r.y + r.height <= pane.y) continue
    const height = at!.top ? r.y + r.height - pane.y - top : bottom - r.y
    if (height <= 0) continue
    const width = Math.ceil((at!.left ? r.x + r.width - pane.x - space.left : right - space.right - r.x) + GAP)
    const key = at!.top ? (at!.left ? 'tl' : 'tr') : at!.left ? 'bl' : 'br'
    const had = space[key]
    space[key] = { width: Math.max(width, had?.width ?? 0), height: Math.max(Math.ceil(height), had?.height ?? 0) }
  }
  return space
}

/** How tall a pane's top must be so what is under it is clear of the corners. */
export const cornerHeight = (s: Space) => Math.max(s.tl?.height ?? 0, s.tr?.height ?? 0)

/** The width left between the corners. */
export const besideCorners = (width: number, s: Space) => width - s.left - s.right - (s.tl?.width ?? 0) - (s.tr?.width ?? 0)

/** How high the notices get in `height`: at least one with the button that closes it. */
export const noticesMost = (height: number) => Math.max(56, Math.floor(height / 3))

/**
 * The room of the notices that stand across `pane` from `y` down. At the sides
 * they keep clear of a housing deeper than the bar above them, which would
 * cover the button that closes one. However many there are, they take a third
 * of the height (`most`) and scroll, so the screen under them stays in use.
 */
export function noticeRoom(w: Window, pane: Rect, y: number): { left: number; right: number; most: number } {
  const s = spaceIn(w, { ...pane, y, height: pane.y + pane.height - y })
  return { left: s.tl?.width ?? 0, right: s.tr?.width ?? 0, most: noticesMost(pane.y + pane.height - y) }
}

/**
 * A page that scrolls as one column (pairing, the trade key). Half open it
 * stands on the first side of the fold, whose middle can be neither seen nor touched.
 */
export function pageIn(w: LayoutInput) {
  const l = chooseLayout(w)
  const pane = l.mode === 'split' ? l.first : { x: 0, y: 0, width: w.width, height: w.height }
  const s = spaceIn(w, pane)
  return {
    room: { maxWidth: Math.floor(pane.width), maxHeight: Math.floor(pane.height) },
    pad: {
      paddingLeft: 24 + s.left,
      paddingRight: 24 + s.right,
      paddingTop: 12 + s.top + cornerHeight(s),
      paddingBottom: 24 + Math.max(s.bottom, s.bl?.height ?? 0, s.br?.height ?? 0)
    }
  }
}

// ------------------------------------------------------------------ desk

export const BAR = 42

/**
 * The desk's top bar. Where the housing is about two rows deep the bar takes
 * both, so the panes under it start on one clear line; a deeper one reaches
 * into the pane below, whose own top goes round it.
 */
export function deskBar(s: Space): { height: number; rows: 1 | 2 } {
  const h = cornerHeight(s)
  return h > BAR && h <= 2 * BAR ? { height: Math.max(h, 2 * BAR - 4), rows: 2 } : { height: BAR, rows: 1 }
}

export const SASH = 11
/** The least a pane can be and still show its rows whole. */
export const PANE_MIN = { watch: 232, chart: 260, side: 300 }

export interface DeskSplit {
  /** three panes: the watchlist's end and the chart's end, as fractions of the width */
  three: [number, number]
  /** two panes: the chart's end */
  two: number
}

export const DESK_SPLIT: DeskSplit = { three: [0.25, 0.64], two: 0.53 }

export interface PaneWidths {
  watch: number
  chart: number
  side: number
}

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(Math.max(lo, hi), v))

/** The panes' widths for a chosen split: each at least its minimum, and together with the sashes exactly the width. */
export function deskWidths(width: number, columns: 2 | 3, split: DeskSplit): PaneWidths {
  if (columns === 2) {
    const room = width - SASH
    const chart = clamp(Math.round(split.two * width - SASH / 2), PANE_MIN.chart, room - PANE_MIN.side)
    return { watch: 0, chart, side: room - chart }
  }
  const room = width - 2 * SASH
  const watch = clamp(Math.round(split.three[0] * width - SASH / 2), PANE_MIN.watch, room - PANE_MIN.chart - PANE_MIN.side)
  const chart = clamp(Math.round(split.three[1] * width - SASH / 2) - watch - SASH, PANE_MIN.chart, room - watch - PANE_MIN.side)
  return { watch, chart, side: room - watch - chart }
}

/** A sash dragged by `dx` points from where it stood. The other sash stays, as far as the minimums let it. */
export function dragSash(width: number, columns: 2 | 3, from: DeskSplit, sash: 'watch' | 'side', dx: number): DeskSplit {
  const w = deskWidths(width, columns, from)
  const end = (x: number) => (x + SASH / 2) / width
  if (columns === 2) return { ...from, two: end(clamp(w.chart + dx, PANE_MIN.chart, width - SASH - PANE_MIN.side)) }
  const chartEnd = w.watch + SASH + w.chart
  if (sash === 'watch') return { ...from, three: [end(clamp(w.watch + dx, PANE_MIN.watch, chartEnd - SASH - PANE_MIN.chart)), end(chartEnd)] }
  return { ...from, three: [end(w.watch), end(clamp(chartEnd + dx, w.watch + SASH + PANE_MIN.chart, width - SASH - PANE_MIN.side))] }
}

// ------------------------------------------------------------------ compact

/** a line of the header */
const LINE = 40

/** A window this low shares its header's lines: the panel under it needs the height. */
const LOW = 520

/**
 * The compact header's lines: status, symbol and account each on their own;
 * symbol and account together where they fit or the window is low; and all in
 * one where a low window's housing does not take two anyway.
 */
export function headerLines(width: number, height: number, s: Space, text: number): 1 | 2 | 3 {
  const free = besideCorners(width, s)
  const low = height < LOW
  if (low && cornerHeight(s) <= BAR && free >= 700 * text) return 1
  return low || free >= 540 * text ? 2 : 3
}

/**
 * How tall each line of the compact header is: the same on every tab, so the
 * account and Settings stay where they are. On the chart the last line of a
 * header as deep as the housing is the chart's own title: `corner` is what it
 * stands beside.
 */
export function headerRows(s: Space, lines: 1 | 2 | 3, chart: boolean): { row: number; corner?: Size } {
  const deep = cornerHeight(s)
  const row = Math.max(LINE, Math.floor((deep - 1) / lines))
  const rest = deep - 2 * row
  return chart && lines === 3 && s.tr && !s.tl && rest > 0 ? { row, corner: { width: s.tr.width, height: rest } } : { row }
}

// ------------------------------------------------------------------ tabs

/** a capital of a side tab at 100%, and the room around a label */
const TAB_CHAR = 8
const TAB_PAD = 11

/** The side tabs' text scale: the reader's, or as much of it as shows every tab whole. */
export function tabText(room: number, labels: readonly string[], text: number): number {
  const most = (room - labels.length * TAB_PAD) / (labels.join('').length * TAB_CHAR)
  return Math.max(0.8, Math.min(text, Math.floor(most * 100) / 100))
}

// ------------------------------------------------------------------ sheets

/** iOS centres a sheet, no wider than `max`, `edge` from the window's sides and bottom. */
const SHEET = { max: 652, edge: 8 }

/** An iPhone on its side gives every sheet the whole window, whatever height it asks for. The Duo's stand over the desk both ways. */
export const sheetFills = (w: Pick<LayoutInput, 'width' | 'height' | 'hinge'>) => !w.hinge && w.width > w.height && w.height < 500

type SheetWindow = Window & Pick<LayoutInput, 'hinge'>

/** What a sheet has to keep clear, in its own points. */
export interface SheetSpace {
  /** housing or clock beside its first `deep` points, or a sheet that fills the window down its sides: how much of each they take */
  left: number
  right: number
  deep: number
  /** more room at its end, for a housing at the bottom or the home indicator */
  foot: number
}

/** How wide a sheet is. */
export const sheetWidth = (w: SheetWindow) => (sheetFills(w) ? w.width - w.insets.left - w.insets.right : Math.min(SHEET.max, w.width - 2 * SHEET.edge))

/** The corners a sheet's sides reach into. */
function sheetCorners(w: Window): { r: Rect; at: { top: boolean; left: boolean }; width: number }[] {
  const x = Math.max(SHEET.edge, (w.width - SHEET.max) / 2)
  return w.occlusions.flatMap((r) => {
    const at = corner(r, w)
    if (!at) return []
    const width = Math.ceil((at.left ? r.x + r.width - x : w.width - x - r.x) + GAP)
    return width > GAP ? [{ r, at, width }] : []
  })
}

/** The most a sheet's content can take, without the home indicator, and still end under the clock and housing; all of a window it fills. */
export function sheetRoom(w: SheetWindow): number {
  if (sheetFills(w)) return w.height
  const top = Math.max(SHEET.edge, ...sheetCorners(w).map((c) => (c.at.top ? c.r.y + c.r.height + GAP : 0)), spaceIn(w).top)
  return Math.floor(w.height - top - SHEET.edge - w.insets.bottom)
}

/** For a sheet now `height` tall. The keyboard pushes one up to the window's top, whatever covers that. */
export function sheetSpace(w: SheetWindow, height: number, keyboard = 0): SheetSpace {
  if (sheetFills(w)) return { left: w.insets.left, right: w.insets.right, deep: 0, foot: w.insets.bottom }
  const top = Math.max(SHEET.edge, w.height - Math.max(SHEET.edge, keyboard) - height)
  const out: SheetSpace = { left: 0, right: 0, deep: 0, foot: 0 }
  for (const { r, at, width } of sheetCorners(w)) {
    if (!at.top) {
      if (!keyboard) out.foot = Math.max(out.foot, w.height - r.y - w.insets.bottom)
      continue
    }
    const deep = Math.ceil(r.y + r.height - top)
    if (deep <= 0) continue
    out.deep = Math.max(out.deep, deep)
    if (at.left) out.left = Math.max(out.left, width)
    else out.right = Math.max(out.right, width)
  }
  return out
}
