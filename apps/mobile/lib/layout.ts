// How a window is divided, and where its panes may draw: pure, so
// every pose is unit tested. Measured on the iOS 27.2 simulator, iPhone Duo:
//   closed        466x678 compact      housing 84x174 top right               -> compact
//   closed, sideways  678x466          housing 84x82 top left or bottom right -> compact
//   open flat     951x669 regular      housing 84x124 top right               -> desk (3 panes)
//   flat, upright 669x951 regular      clock and housing 144x82 top right     -> desk (2 panes)
//   book          951x669              a 40 pt fold at x 455.5..495.5         -> split
//   tabletop      669x951              a 40 pt fold at y 455.5..495.5, clock and housing 144x82 -> split
// An iPhone's status bar comes as an occlusion too, as wide as the window: it
// is a top edge, not a corner. iPad is regular -> desk.
import type { Tab } from './nav'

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

/** How high the notices get in `height`: at least one with the button that closes it. */
export const noticesMost = (height: number) => Math.max(56, Math.floor(height / 3))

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

// ------------------------------------------------------------------ panes

/** How wide the part beside the chart is on each tab, and how much of an upright window the chart takes: as dragged. */
export interface PaneSizes {
  chart: number
  /** the chart's own: the chain takes the rest */
  options: number
  lists: number
  portfolio: number
  search: number
  /** upright: the chart's part of the height */
  stacked: number
}
export const PANES: PaneSizes = { chart: 248, options: 430, lists: 392, portfolio: 480, search: 392, stacked: 0.55 }

/** The least a pane can be and still show its rows whole, the chart its bar, and the most a list needs. */
const PANE = { list: 200, listMost: 480, chart: 320, chain: 300, low: 220 }
export const SASH = 11
/** The ticket beside a chart: a panel that floats clear of the window's edges and the tabs, and of an iPad's `buttons` at the top right. */
const TICKET = { width: 330, edge: 14, tabs: 4, buttons: 52 }

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(Math.max(lo, hi), v))

export interface Panes {
  chart?: Rect
  /** the tab's own content */
  own?: Rect
  /** none: the ticket is a sheet here */
  ticket?: Rect
  /** the edge between the two that can be dragged */
  sash?: { across: boolean; at: number }
}

type PaneWindow = Pick<LayoutInput, 'width' | 'height' | 'horizontal' | 'segments'>

/**
 * What a tab shows, and where, in window points. `insets`: what the system's
 * bars cover of it. Compact: the chart, or the tab's own. Wide: both, side by
 * side or upright one over the other. Half open: one on each side of the fold,
 * in full screen too, which then only puts the bars away.
 * A ticket takes the place of what is beside the chart; on Options, of the chart.
 */
export function panesIn(w: PaneWindow, tab: Tab, { ticket, full, sizes, insets }: { ticket: boolean; full: boolean; sizes: PaneSizes; insets: Insets }): Panes {
  const all: Rect = { x: 0, y: 0, width: w.width, height: w.height }
  const layout = chooseLayout(w)
  if (layout.mode === 'split') return { chart: layout.first, ...(ticket ? { ticket: layout.second } : { own: layout.second }) }
  if (full) return { chart: all }
  if (layout.mode === 'compact') return tab === 'chart' ? { chart: all } : { own: all }
  if (layout.columns === 2) {
    const at = Math.round(clamp(sizes.stacked * w.height, PANE.low, w.height - PANE.low))
    return { chart: { ...all, height: at }, own: { ...all, y: at, height: w.height - at }, sash: { across: true, at } }
  }
  if (ticket) {
    const y = railed(insets) ? TICKET.edge : insets.top + TICKET.buttons
    const panel: Rect = { x: w.width - insets.right - TICKET.tabs - TICKET.width, y, width: TICKET.width, height: w.height - y - TICKET.edge }
    return tab === 'options' ? { own: all, ticket: panel } : { chart: all, ticket: panel }
  }
  const room = w.width - insets.left - insets.right
  const first = insets.left + Math.round(tab === 'options' ? clamp(sizes.options, PANE.chart, room - PANE.chain) : clamp(sizes[tab], PANE.list, Math.min(PANE.listMost, room - PANE.chart)))
  const left: Rect = { ...all, width: first }
  const right: Rect = { ...all, x: first, width: w.width - first }
  return { ...(tab === 'options' ? { chart: left, own: right } : { own: left, chart: right }), sash: { across: false, at: first } }
}

/** The glass bar above the tabs: no safe area counts it. `rail`: the tabs stand at the right, as on the Duo, and it is alone down there. `tabs`: an iPhone's, with the home indicator. */
const GLASS = { height: 48, gap: 12, side: 8, rail: 60, railBottom: 24, tabs: 83, full: 16 }
/** Between the window's top and a screen's first line where no navigation bar stands. */
const TOP = 14

/** The system has the tabs and a screen's buttons in a rail at the right. Its title would have a row of its own at the top: no tab has one there. */
export const railed = (safe: Insets) => safe.right >= GLASS.rail

/** Where a tab's rows begin: under the navigation bar, `header` high with the status bar, or at the top. */
export const rowsTop = (safe: Insets, header: number) => (railed(safe) ? Math.max(safe.top, TOP) : Math.max(safe.top, header))

/**
 * What the system covers of a window: its safe area, and the glass bar unless
 * the chart is `full` screen. `below`: the tabs are at the bottom. A screen just
 * pushed is told of the home indicator alone, so they are counted here.
 */
export function underBars(safe: Insets, full: boolean, below = false): Insets {
  // times end over the home indicator, which is thinner than its safe area
  if (full) return { ...safe, bottom: Math.min(safe.bottom, GLASS.full) }
  const under = railed(safe) ? GLASS.railBottom : below ? Math.max(safe.bottom, GLASS.tabs) : safe.bottom
  return { ...safe, bottom: under + GLASS.height + GLASS.gap }
}

/**
 * Where a list and the chart stand side by side the glass bar is the chart's
 * alone, and ours to place: the system's runs across the window, over the list's last rows.
 */
export function barInColumn(w: PaneWindow): boolean {
  const l = chooseLayout(w)
  return l.mode === 'desk' && l.columns === 3
}

/** That bar in its chart's pane, from what covers the pane (clearIn, with underBars). */
export const barPlace = (clear: Insets) => ({ left: clear.left + GLASS.side, right: clear.right + GLASS.side, bottom: clear.bottom - GLASS.gap - GLASS.height, height: GLASS.height })

/** What of a pane the system's bars, and a panel over it, cover. */
export function clearIn(pane: Rect, w: Pick<LayoutInput, 'width' | 'height'>, insets: Insets, panel?: Rect): Insets {
  const right = Math.min(w.width - insets.right, panel && panel.x > pane.x ? panel.x - TICKET.tabs : Infinity)
  return {
    top: Math.max(0, insets.top - pane.y),
    left: Math.max(0, insets.left - pane.x),
    right: Math.max(0, pane.x + pane.width - right),
    bottom: Math.max(0, pane.y + pane.height - (w.height - insets.bottom))
  }
}

/** An edge dragged to `at`, as the tab keeps it. */
export function dragPane(w: PaneWindow, tab: Tab, sizes: PaneSizes, at: number): PaneSizes {
  const across = chooseLayout(w)
  if (across.mode === 'desk' && across.columns === 2) return { ...sizes, stacked: clamp(at, PANE.low, w.height - PANE.low) / w.height }
  return { ...sizes, [tab]: tab === 'options' ? Math.max(PANE.chart, at) : clamp(at, PANE.list, PANE.listMost) }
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
