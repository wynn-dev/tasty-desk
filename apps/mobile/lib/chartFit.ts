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

/** What the title's buttons leave for the symbol and its price, in points at 100% text. Text below 100% does not make the buttons smaller. */
export function titleRoom(width: number, text: number, fit: ChartFit): number {
  const buttons = 64 + (fit.tools === 'title' ? 128 : 0) + (fit.intervals === 'title' ? 390 : fit.intervals === 'button' ? 44 : 0)
  return width - buttons / Math.min(1, text)
}

/** How much of the day's change fits after the symbol and price, in `room` points at 100% text: all, the percentage, or none. Never cut off. */
export function changeFits(room: number, symbol: string, last: string, change: string, percent: string): 'all' | 'percent' | 'none' {
  // widths of the title's type, on the wide side: 15 pt symbol, 14 pt price, 12 pt change
  const left = room - symbol.length * 10.5 - last.length * 8.8 - 14
  if (left >= (change.length + percent.length + 1) * 7.6) return 'all'
  return left >= percent.length * 7.6 ? 'percent' : 'none'
}

/** Points at 100%: a digit of a quote stat, a letter of its label, and the room around one. */
const STAT = { digit: 7.4, letter: 7.7, pad: 20 }

/** The quote stats' text scale: the reader's, or as much of it as shows every column whole. */
export function statsText(width: number, cells: readonly (readonly [label: string, value: string])[], columns: number, text: number): number {
  let need = 0
  for (let c = 0; c < columns; c++) need += Math.max(...cells.filter((_, i) => i % columns === c).map(([k, v]) => Math.max(k.length * STAT.letter, v.length * STAT.digit)))
  return Math.max(0.75, Math.min(text, Math.floor(((width - columns * STAT.pad) / need) * 100) / 100))
}
