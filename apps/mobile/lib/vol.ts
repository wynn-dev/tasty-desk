// What a touch in the volatility views selects, and what they say about an
// expiration the surface does not have. Pure; unit tested.
import { expirationKey, ivAtCallDelta, resolveSelection, skewByExpiry, termStructure, type Slice, type SlicePoint } from '@tasty-desk/core/options'
import type { ChainExpiration, OptionChain, VolSurface } from '@tasty-desk/core/types'
import { moveText } from './chain'
import { dateWords } from './legWords'
import type { VolViewId } from './state'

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

/** Dec 31, and Jan 15 ’28 where the month alone would not tell the year. */
export const volDate = (date: string, today: string): string => dateWords(date, today).replace(/, \d\d(\d\d)$/, ' ’$1')

/** The server samples some expirations, one root a date. The names of the chosen one it does not have and of the nearest it has. */
export function missingSlice(chosen: Named, shown: Named, today: string): { chosen: string; nearest: string } | undefined {
  if (expirationKey(chosen) === expirationKey(shown)) return undefined
  const name = (e: Named) => [volDate(e.date, today), ...(chosen.root !== shown.root ? [e.root, e.settlement] : [])].filter(Boolean).join(' ')
  return { chosen: name(chosen), nearest: name(shown) }
}

/**
 * Where the views open while nobody has picked an expiration: on the one they
 * would start at if the surface has it, else on the nearest it has. A picked
 * one is never changed: the views then say what they lack.
 */
export function volExpiration(chain: OptionChain, surface: Pick<VolSurface, 'expiries'> | null | undefined, start: ChainExpiration): ChainExpiration {
  const has = new Set(surface?.expiries.map((e) => expirationKey(e)))
  const key = expirationKey(start)
  if (!has.size || has.has(key)) return start
  const away = (e: ChainExpiration) => Math.abs(Date.parse(e.date) - Date.parse(start.date))
  return chain.expirations.filter((e) => e.strikes.length && has.has(expirationKey(e))).reduce<ChainExpiration | undefined>((a, b) => (a && away(a) <= away(b) ? a : b), undefined) ?? start
}

const pc = (v: number | undefined) => (v === undefined ? '–' : `${(v * 100).toFixed(1)}%`)
const points = (v: number | undefined) => (v === undefined ? '–' : `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v * 100).toFixed(1)}`)
const isPut = (delta: number) => delta >= 0.5

/** The picked point in words, over the drawing: what it is, and its figures. */
export function volReadout(view: VolViewId, slices: readonly Slice[], s: Slice, p: SlicePoint | undefined, cell: ReturnType<typeof heatReadout>, today: string): { name: string; figures: string } {
  const date = volDate(s.date, today)
  if (view === 'term') {
    const t = termStructure(slices).find((x) => x.key === s.key)
    return { name: date, figures: [pc(t?.iv), `forward ${pc(t?.forward)}`, s.expectedMove && `move ${moveText(s.expectedMove)}`].filter(Boolean).join(', ') }
  }
  if (view === 'skew') {
    const k = skewByExpiry(slices).find((x) => x.key === s.key)
    return { name: date, figures: `Skew ${points(k?.skew)}, butterfly ${points(k?.fly)}, put ${pc(k?.put)}, call ${pc(k?.call)}` }
  }
  // a cell lies between listed strikes: its own delta and IV, and the strike a touch picks now
  if (view === 'heatmap' && cell.cell) {
    const d = cell.delta!
    return { name: isPut(d) ? `${Math.round((1 - d) * 100)} delta put` : `${Math.round(d * 100)} delta call`, figures: [pc(cell.iv), date, cell.strike !== undefined && `near strike ${cell.strike}`].filter(Boolean).join(', ') }
  }
  if (!p) return { name: date, figures: '–' }
  const put = p.delta !== undefined && isPut(p.delta)
  // as the strikes give it: a put's is negative
  const delta = p.delta === undefined ? undefined : `delta ${put ? '−' : ''}${(put ? 1 - p.delta : p.delta).toFixed(2)}`
  const quoted = view === 'smile' && p.bid !== undefined && p.ask !== undefined ? `bid ${(p.bid * 100).toFixed(1)}, ask ${(p.ask * 100).toFixed(1)}` : undefined
  return { name: `${p.strike}${p.delta === undefined ? '' : put ? ' put' : ' call'}`, figures: [pc(p.iv), delta, view === 'smile' ? quoted : date].filter(Boolean).join(', ') }
}
