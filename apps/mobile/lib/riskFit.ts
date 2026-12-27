// How much of an order's risk its ticket has room for. Cut at the foot, the
// graph would show what the order makes and hide what it loses: so graph and
// figures are whole, or not there. Lower than usual is fine for the graph, as it
// is drawn to its height.

/** The plot, and the prices under it, at the usual text size. */
export const PLOT = 128
export const AXIS = 22
/** Under this its two halves cannot be told apart. */
const LEAST = 64
/** Between the parts of the ticket (ticket.css). */
export const GAP = 10

export interface RiskRoom {
  /** the plot's height; 0: not at all */
  plot: number
  /** what it makes, what it loses, where it breaks even */
  figures: boolean
}

/** All of the graph's height, without its figures. `k`: the text size (barText). */
export const graphHeight = (plot: number, k: number) => (plot ? (plot + AXIS) * k : 0)
/** The figures', two lines of text. */
export const figuresHeight = (text: number) => 6 + 37 * text

/** What of it can stand in `free` points. The figures come first. */
export function riskIn(free: number, k: number, text: number): RiskRoom {
  const left = free - GAP - figuresHeight(text)
  if (left < 0) return { plot: 0, figures: false }
  const plot = Math.min(PLOT, Math.floor(left / k) - AXIS)
  return { plot: plot >= LEAST ? plot : 0, figures: true }
}
