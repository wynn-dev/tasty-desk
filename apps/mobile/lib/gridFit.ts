// How large a drawn table is at the reader's text size. The whole table grows,
// text, rows and columns alike, as far as the columns it must show still fit;
// the others are left out first.

import { formatStrike, parseOcc } from '@tasty-desk/core/symbols'
import { optionTerms } from './options'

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

export const WATCH = { symbol: 70, spark: 64, last: 82, pct: 74, row: 46, denseRow: 34, pad: 12, name: 13.5, sub: 10.5 }

export interface WatchFit {
  zoom: number
  /** row height at the standard size; times `zoom` on screen */
  row: number
  /** the day's line: the first thing to go in a narrow pane or at large text */
  spark: boolean
  /** the day's change: goes next, where large text would otherwise stay small; the price then takes its colour */
  pct: boolean
  /** points at the standard size the symbol has to itself, drawn or laid out: both keep `WATCH.pad` */
  name: number
}

export function watchFit(width: number, text: number, dense: boolean): WatchFit {
  const row = dense ? WATCH.denseRow : WATCH.row
  const all = WATCH.symbol + WATCH.last + WATCH.pct
  const pct = text < 1.35 || !width || width / all >= 1.2
  const needs = pct ? all : all - WATCH.pct
  const zoom = gridZoom(text, width || needs * text, needs, row)
  const spark = !dense && pct && width / zoom >= needs + WATCH.spark
  const wide = width ? width / zoom : needs
  return { zoom, row, pct, spark, name: wide - WATCH.last - (pct ? WATCH.pct : 0) - (spark ? WATCH.spark : 0) - WATCH.pad }
}

/** An option's name on two lines, "SPY 660C" over "12/24/26"; every other symbol is its own. */
export function watchName(symbol: string): { name: string; sub?: string } {
  const t = optionTerms(symbol)
  if (!t) return { name: symbol }
  const [root, series] = symbol.startsWith('./') ? symbol.slice(1).split(/\s+/) : [parseOcc(symbol)!.root]
  const [yy, mm, dd] = t.expiration.slice(2).split('-')
  return { name: `${root} ${formatStrike(t.strike)}${t.type}`, sub: `${mm}/${dd}/${yy}${series ? ` ${series}` : ''}` }
}

/** One name per row for the list's editor. Two contracts that would read the same keep their symbols. */
export function editNames(symbols: string[]): string[] {
  const names = symbols.map((s) => Object.values(watchName(s)).join(' '))
  return names.map((n, i) => (names.indexOf(n) === names.lastIndexOf(n) ? n : symbols[i]))
}

/** The widest a bold character is drawn, as a share of its size: capitals, figures, the rest. */
const em = (c: string) => (/[A-Z@&]/.test(c) ? (/[MW]/.test(c) ? 0.92 : 0.74) : /[\d×]/.test(c) ? 0.65 : 0.33)

/** The size at which `text` stands whole in `room` points, `most` at the largest. */
export const nameSize = (text: string, room: number, most: number) => Math.min(most, Math.floor((10 * room) / [...text].reduce((n, c) => n + em(c), 0)) / 10)
