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

/** What names an option; undefined for every other symbol. */
function optionName(symbol: string) {
  const t = optionTerms(symbol)
  if (!t) return undefined
  const [root, series] = symbol.startsWith('./') ? symbol.slice(1).split(/\s+/) : [parseOcc(symbol)!.root]
  const [yy, mm, dd] = t.expiration.slice(2).split('-')
  return { root, series, day: `${mm}/${dd}`, yy, strike: `${formatStrike(t.strike)}${t.type}` }
}

/** An option's name on two lines, "SPY 660C" over "12/24/26"; every other symbol is its own. */
export function watchName(symbol: string): { name: string; sub?: string } {
  const o = optionName(symbol)
  return o ? { name: `${o.root} ${o.strike}`, sub: `${o.day}/${o.yy}${o.series ? ` ${o.series}` : ''}` } : { name: symbol }
}

/**
 * The list's editor is iOS's own list: one line, 14 points at the standard text
 * size, between the red button and the handle. An option's row shows no price,
 * so its name has all of `room`; any other row's price takes `price`. iOS draws
 * the button and the handle larger with the text.
 */
export const EDIT = { size: 14, room: (pane: number, text = 1) => pane - 116 - 50 * Math.max(0, text - 1), price: 72 }

/** The editor's text size: the reader's, or as much of it as shows every name whole. */
export function editText(names: readonly string[], room: number, text: number): number {
  const need = Math.max(1, ...names.map((n) => ems(n) * EDIT.size + (n.includes(' ') ? 0 : EDIT.price)))
  return Math.min(text, Math.max(1, Math.floor((room / need) * 100) / 100))
}

/**
 * One name per row of the editor, whole in `room` and no two alike: with the
 * year where that fits, else without. `fits` is false where neither does: the
 * names then need a wider list.
 */
export function editNames(symbols: string[], room: number): { names: string[]; fits: boolean } {
  const options = symbols.map(optionName)
  const named = (year: boolean) =>
    symbols.map((s, i) => {
      const o = options[i]
      return o ? [o.root, o.series, year ? `${o.day}/${o.yy}` : o.day, o.strike].filter(Boolean).join(' ') : s
    })
  const differ = (names: string[]) => new Set(names).size === new Set(symbols).size
  const full = named(true)
  for (const names of [full, named(false)]) if (differ(names) && names.every((n, i) => !options[i] || ems(n) * EDIT.size <= room)) return { names, fits: true }
  return { names: differ(full) ? full : symbols, fits: false }
}

/** The widest a bold character is drawn, as a share of its size: capitals, figures and signs, the rest. */
const em = (c: string) => (/[MW%—]/.test(c) ? 0.92 : /[A-Z@&]/.test(c) ? 0.74 : /[\d×+$]/.test(c) ? 0.65 : c === '-' ? 0.47 : 0.33)
export const ems = (text: string) => [...text].reduce((n, c) => n + em(c), 0)

/** The size at which `text` stands whole in `room` points, `most` at the largest. */
export const nameSize = (text: string, room: number, most: number) => Math.min(most, Math.floor((10 * room) / ems(text)) / 10)
