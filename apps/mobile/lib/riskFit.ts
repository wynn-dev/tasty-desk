// How high the ticket's risk graph can be. Cut at the foot it would show what
// an order makes and hide what it loses: so it is whole, or it is not there and
// only its figures are. Lower than usual is fine, as it is drawn to its height.

/** The plot, and the prices under it, at the usual text size. */
export const PLOT = 128
export const AXIS = 22
/** Under this its two halves cannot be told apart. */
const LEAST = 64

/** The plot's height where the graph has `free` points, with `k` for the text size (barText); 0: not at all. */
export function plotIn(free: number, k: number): number {
  const h = Math.min(PLOT, Math.floor(free / k) - AXIS)
  return h >= LEAST ? h : 0
}
/** All of the graph's height, without its figures. */
export const graphHeight = (plot: number, k: number) => (plot ? (plot + AXIS) * k : 0)
