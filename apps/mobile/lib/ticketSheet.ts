// How tall the ticket's sheet is. iOS lays its content out for the tallest
// height it can be pulled to, and only shows less of it: so all that matters
// most stands at its top, and the keyboard's own height is one of its own.
import { sheetFills, sheetRoom } from './layout'
import type { LayoutInput } from './layout'
import { createStore } from './store'

/** iOS keeps this much between a sheet and the window's edge. */
export const EDGE = 8
/** Smaller differences are not worth a second height. */
const STEP = 24

export interface TicketHeights {
  /** where it rests, the lowest first */
  stops: number[]
  /** what its content is laid out in */
  height: number
  /** what is left under Review where it rests: kept empty, so that no half row looks out there */
  spare: number
  /** not even its tallest shows all that matters most: Review is held at its foot then */
  tight?: boolean
}

/** The most a sheet takes that is as tall as its content: iOS counts the home indicator's room in there. */
export const askRoom = (w: LayoutInput) => (sheetFills(w) ? w.height : sheetRoom(w) + w.insets.bottom)

/** The most of the ticket that can be in view, less what covers its foot. */
export const ticketRoom = (w: LayoutInput, keyboard: number) =>
  sheetFills(w) ? w.height - Math.max(w.insets.bottom, keyboard) : keyboard ? Math.floor(w.height - keyboard - Math.max(EDGE, w.hinge ? 0 : w.insets.top)) : sheetRoom(w)

/** `needs`: all that matters most, name and Review with it. It is never pulled up into a clock or housing; with the keyboard up it is as tall as that leaves room for. */
export function ticketHeights(w: LayoutInput, needs: number, keyboard: number): TicketHeights {
  if (sheetFills(w)) return { stops: [w.height], height: w.height - keyboard, spare: 0 }
  const room = ticketRoom(w, keyboard)
  if (keyboard) {
    const height = Math.min(needs, room)
    return { stops: [height], height, spare: 0 }
  }
  // The only stop is a point lower than the pulled-up one. A sheet stays at a height it still has: it would rest
  // pulled up, on half a row, once smaller text gives it a lower one again.
  const [stops, spare] = needs + STEP < room ? [[needs, room], 0] : [[room - 1], Math.max(0, room - needs)]
  // iOS adds the home indicator's room to a height it is given: that shows too
  return { stops, height: room, spare: spare + w.insets.bottom, tight: needs > room }
}

/** One line of what scrolls, from the top of it all. */
export interface TicketRow {
  top: number
  height: number
  /** the order's price: better cut than not there */
  keep?: boolean
}

/** Where Review is held at the foot, as much of the `view` over it stays empty as leaves no half a row there. */
export function cutOff(rows: readonly TicketRow[], view: number): number {
  const line = Math.min(view, ...rows.filter((r) => r.top < view - 1 && r.top + r.height > view + 1).map((r) => r.top))
  return rows.some((r) => r.keep && r.top + r.height > line) ? 0 : Math.ceil(view - line)
}

/** The body's own room over its first row. A row further down that comes first has as much: the gap before it is wider. */
const OVER = 6

/** Above the keyboard: how far the rows are scrolled and what stays empty under them, so that each in the `view` is whole, and the one with the field among them. */
export function aboveKeys(rows: readonly TicketRow[], field: Pick<TicketRow, 'top' | 'height'>, view: number): { from: number; cut: number } {
  const foot = field.top + field.height
  const tops = rows.map((r) => r.top).filter((t) => t <= field.top)
  const from = Math.max(0, Math.min(field.top, ...tops.filter((t) => foot <= Math.max(0, t - OVER) + view)) - OVER)
  // where not even the field has room for all of itself, its top is what shows: its name and what is typed
  const here = rows.map((r) => ({ top: r.top - from, height: r.height, keep: r.top < foot && r.top + r.height > field.top }))
  return { from, cut: cutOff(here, view) }
}

/** How much of the window's height the sheet covers where it opens; 0 while there is none. A chart keeps its prices above it. */
export const ticketCovers = createStore(0)
