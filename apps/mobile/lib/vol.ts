// What a touch in the volatility views selects, and what they say about an
// expiration the surface does not have. Pure; unit tested.
import { expirationKey, ivAtCallDelta, resolveSelection, type Slice, type SlicePoint } from '@tasty-desk/core/options'
import type { ChainExpiration } from '@tasty-desk/core/types'
import { expiryDate } from './chain'

/** Heatmap columns: call deltas from put wing to call wing; fewer on a narrow screen. */
const HEAT_WIDE = [0.95, 0.9, 0.85, 0.8, 0.75, 0.7, 0.6, 0.5, 0.4, 0.3, 0.25, 0.2, 0.15, 0.1, 0.05]
const HEAT_MID = [0.95, 0.9, 0.8, 0.7, 0.6, 0.5, 0.4, 0.3, 0.2, 0.1, 0.05]
const HEAT_NARROW = [0.9, 0.8, 0.7, 0.6, 0.5, 0.4, 0.3, 0.2, 0.1]
// the narrowest pane at the largest text: figures of more columns would run into each other
const HEAT_LEAST = [0.9, 0.7, 0.5, 0.3, 0.1]
export const heatDeltas = (w: number) => (w >= 600 ? HEAT_WIDE : w >= 400 ? HEAT_MID : w >= 270 ? HEAT_NARROW : HEAT_LEAST)

/** Selection for a touched heatmap cell: the cell itself and the listed strike nearest to it. Without a quoted cell, the expiration alone. */
export function cellSelection(slice: Slice, delta: number | undefined): { expiry: string; strike?: number; delta?: number } {
  const cell = delta === undefined ? undefined : ivAtCallDelta(slice, delta)
  const near = cell && resolveSelection([slice], { expiry: slice.key, strike: cell.strike })?.point
  return near ? { expiry: slice.key, strike: near.strike, delta } : { expiry: slice.key, delta: undefined }
}

/** What the heatmap reads out: the touched cell while the heatmap has that column, with the strike nearest to it now, else the quoted point. */
export function heatReadout(slice: Slice, point: SlicePoint | undefined, delta: number | undefined, w: number): { delta?: number; iv?: number; strike?: number; cell: boolean } {
  const cell = delta !== undefined && heatDeltas(w).includes(delta) ? ivAtCallDelta(slice, delta) : undefined
  return cell ? { delta, iv: cell.iv, strike: cellSelection(slice, delta).strike, cell: true } : { delta: point?.delta, iv: point?.iv, strike: point?.strike, cell: false }
}

/** least height of a line of dates that still reads on its own */
const DATE_LINE = 11

/** Rows of the heatmap that are named: all, or in a low panel every so many, counted from the selected one. */
export function namedRows(rows: number, rowHeight: number, selected: number): (row: number) => boolean {
  const step = Math.max(1, Math.ceil(DATE_LINE / rowHeight))
  return (r) => (r - Math.max(0, Math.min(rows - 1, selected))) % step === 0
}

type Named = Pick<ChainExpiration, 'date' | 'root'> & { settlement?: string }

/** The server samples some expirations, one root a date. Says so when the chosen one is not among them and another is shown. */
export function missingSlice(chosen: Named, shown: Named, today: string): string | undefined {
  if (expirationKey(chosen) === expirationKey(shown)) return undefined
  const name = (e: Named) => [expiryDate(e.date, today), ...(chosen.root !== shown.root ? [e.root, e.settlement] : [])].filter(Boolean).join(' ')
  return `No surface for ${name(chosen)}. Showing ${name(shown)}.`
}
