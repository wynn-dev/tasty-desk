import type { Position, Quote } from '@shared/types'
import { nameOf } from '@shared/symbols'
import { isOption } from '@tasty-desk/core/symbols'
import { sortRows, type Sort } from '../components/sort'
import { waitingFor } from '../format'
import { POSITION_COLUMNS, positionFigures, type PositionColumn, type PositionColumnId } from './positionColumns'

// What the Positions panel works out from the positions: which belong
// together, how they sort, what they add up to, and which a search finds. Pure.

export type PositionSort = Sort<PositionColumnId | 'symbol'>

export const underlyingOf = (p: Position) => p.underlying || p.symbol

/** The positions of each underlying, A to Z: the panel's own order. */
export function groupPositions(positions: readonly Position[]): Map<string, Position[]> {
  const m = new Map<string, Position[]>()
  for (const p of positions) {
    const k = underlyingOf(p)
    if (!m.has(k)) m.set(k, [])
    m.get(k)!.push(p)
  }
  return new Map([...m].sort((a, b) => a[0].localeCompare(b[0])))
}

const HEADING = 'group:'

/** The keys of the list in order: each position's, and one for the line above those of an underlying held in several. */
export function withHeadings(sorted: readonly Position[], groups: ReadonlyMap<string, Position[]>, keyOf: (p: Position) => string): string[] {
  let last: string | undefined
  return sorted.flatMap((p) => {
    const name = underlyingOf(p)
    const heads = name !== last && groups.get(name)!.length > 1
    last = name
    return heads ? [HEADING + name, keyOf(p)] : [keyOf(p)]
  })
}

/** A line of the list: a position, `leg` when it stands under its underlying's line; or that line, over `found` positions. */
export type Line = { key: string; p: Position; leg: boolean } | { key: string; p?: undefined; name: string; found: number }

/**
 * The lines to draw for `keys`, without those folded away. While the list is in
 * use `keys` can be out of order: a position that came just now is last, and is
 * not of the underlying above it.
 */
export function linesOf(keys: readonly string[], at: ReadonlyMap<string, Position>, folded: readonly string[]): Line[] {
  const lines: Line[] = []
  let head: Extract<Line, { name: string }> | undefined
  for (const key of keys) {
    const p = at.get(key)
    if (!p) {
      head = { key, name: key.slice(HEADING.length), found: 0 }
      lines.push(head)
      continue
    }
    if (head?.name !== underlyingOf(p)) head = undefined
    if (head) head.found++
    if (!head || !folded.includes(head.name)) lines.push({ key, p, leg: !!head })
  }
  return lines
}

type QuoteOf = (streamerSymbol: string | undefined) => Quote | undefined

/**
 * All positions in the order to list them; those of one underlying stay
 * together. An underlying stands by its total, or where the column has none by
 * the first of its positions in that order: the largest, or the smallest.
 */
export function sortPositions(groups: ReadonlyMap<string, Position[]>, sort: PositionSort | undefined, quote: QuoteOf, today: string): Position[] {
  if (!sort) return [...groups.values()].flat()
  const names = [...groups.keys()]
  if (sort.by === 'symbol') return sortRows(names, sort, (n) => n).flatMap((n) => groups.get(n)!)
  const column = POSITION_COLUMNS.find((c) => c.id === sort.by)!
  const ranked = [...groups.values()].map((ps) => {
    const rows = sortRows(ps.map((p) => ({ p, v: column.value(positionFigures(p, quote(p.streamerSymbol), today)) })), sort, (r) => r.v)
    const v = column.total ? sum(rows.map((r) => r.v)) : rows[0].v
    return { rows, v }
  })
  return sortRows(ranked, sort, (g) => g.v).flatMap((g) => g.rows.map((r) => r.p))
}

/** What is known of it; undefined while nothing is. */
function sum(values: readonly (number | undefined)[]): number | undefined {
  let all: number | undefined
  for (const v of values) if (v !== undefined) all = (all ?? 0) + v
  return all
}

/** One column's total of an underlying. `waiting`: what it lacks, or has at an older price only, as with the account's total. */
export function columnTotal(c: PositionColumn, positions: readonly Position[], quote: QuoteOf, live: (streamerSymbol: string | undefined) => boolean, today: string): { value?: number; waiting?: string } {
  const old: string[] = []
  const values = positions.map((p) => {
    if (c.without?.(p)) return
    const name = nameOf(p.symbol, p.instrumentType)
    const v = c.value(positionFigures(p, quote(p.streamerSymbol), today))
    // the delta of shares and futures is their number: no price is in it
    const priced = c.id !== 'delta' || isOption(p.instrumentType)
    if (p.stale) old.push(`${name} (position)`)
    else if (p.multiplier === undefined) old.push(`${name} (contract size)`)
    else if (c.id === 'open' && p.averageOpenPrice === undefined) old.push(`${name} (average cost)`)
    else if (priced && !live(p.streamerSymbol)) old.push(name)
    else if (v === undefined) old.push(`${name} (${c.name})`)
    return v
  })
  return { value: sum(values), waiting: waitingFor(old) }
}

const wordsOf = (s: string) => s.toLowerCase().split(/\s+/).filter(Boolean)

/**
 * Which positions `text` finds: every word of it starts a word of the
 * position's symbol or contract. A word that is an underlying held finds that
 * one only, so that F does not also find FDX.
 */
export function finder(text: string, positions: readonly Position[]): (p: Position) => boolean {
  const words = wordsOf(text)
  const held = new Set(positions.map((p) => underlyingOf(p).toLowerCase()))
  return (p) => {
    const has = [underlyingOf(p), p.symbol, nameOf(p.symbol, p.instrumentType)].flatMap(wordsOf).flatMap((w) => [w, w.replace(/^[./(]+/, '')])
    return words.every((w) => (held.has(w) ? underlyingOf(p).toLowerCase() === w : has.some((h) => h.startsWith(w))))
  }
}
