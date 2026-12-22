// What a chart panel shows beside the price plot at its size. The plot comes
// first: when a panel is low the quote stats go, then the row of intervals;
// when it is narrow the tools leave the title, then the day's change.

export const HEAD = 38
export const STRIP = 41
const STATS = 100
/** below these the plot stops being readable: with the stats, and at all */
const PLOT_WITH_STATS = 220
const PLOT = 200
/** symbol, price and the four tool buttons on one line */
const NARROW = 340

export interface ChartFit {
  stats: boolean
  /** the intervals: their own row, chips in the title row, or one button there */
  intervals: 'row' | 'title' | 'button'
  /** TYPE, IND and DRAW: in the title row, or first in the row of intervals */
  tools: 'title' | 'row'
}

/** `width` in points at 100% text. */
export function chartFit(width: number, height: number): ChartFit {
  const tools = width < NARROW ? 'row' : 'title'
  const low = height - HEAD - STRIP < PLOT
  return {
    stats: height - HEAD - STRIP - STATS >= PLOT_WITH_STATS,
    // a narrow panel needs the row for its tools
    intervals: !low || tools === 'row' ? 'row' : width >= 640 ? 'title' : 'button',
    tools
  }
}

/** The legend stays off a plot it would cover: only the crosshair shows it there. */
export const legendFits = (width: number, height: number) => height >= PLOT && width >= 260

/** How much of the day's change fits after the symbol and price, in `room` points at 100% text: all, the percentage, or none. Never cut off. */
export function changeFits(room: number, symbol: string, last: string, change: string, percent: string): 'all' | 'percent' | 'none' {
  // widths of the title's type, on the wide side: 15 pt symbol, 14 pt price, 12 pt change
  const left = room - symbol.length * 10.5 - last.length * 8.8 - 14
  if (left >= (change.length + percent.length + 1) * 7.6) return 'all'
  return left >= percent.length * 7.6 ? 'percent' : 'none'
}
