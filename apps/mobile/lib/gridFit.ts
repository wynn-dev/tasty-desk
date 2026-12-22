// How large a drawn table is at the reader's text size. The whole table grows,
// text, rows and columns alike, as far as the columns it must show still fit;
// the others are left out first.

/** Below this the text is too small to read: a pane that narrow cuts instead. */
const SMALLEST = 0.85

/**
 * How much to enlarge a table `width` points wide at this text size, when the
 * columns it never drops need `needs` points at the standard size. Rows come
 * out on whole points, so every hairline is as sharp as the next.
 */
export function gridZoom(text: number, width: number, needs: number, rowHeight: number): number {
  const z = Math.min(text, Math.max(SMALLEST, width / needs))
  return (z >= text ? Math.round(z * rowHeight) : Math.floor(z * rowHeight)) / rowHeight
}

export const WATCH = { symbol: 70, spark: 64, last: 82, pct: 74, row: 46, denseRow: 34 }

export interface WatchFit {
  zoom: number
  /** row height at the standard size; times `zoom` on screen */
  row: number
  /** the day's line: the first thing to go in a narrow pane or at large text */
  spark: boolean
}

export function watchFit(width: number, text: number, dense: boolean): WatchFit {
  const row = dense ? WATCH.denseRow : WATCH.row
  const needs = WATCH.symbol + WATCH.last + WATCH.pct
  const zoom = gridZoom(text, width || needs * text, needs, row)
  return { zoom, row, spark: !dense && width / zoom >= needs + WATCH.spark }
}
