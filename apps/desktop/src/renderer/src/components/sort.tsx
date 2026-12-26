import type { ReactNode } from 'react'

// Sorting a table by a click on a header: the largest first, the smallest
// first, then the table's own order again.

export interface Sort<C extends string = string> {
  by: C
  dir: 'asc' | 'desc'
}
type Dir = Sort['dir']

/** What a click on the header of `by` does. `first`: where its first click starts, "asc" for names. */
export function nextSort<C extends string>(sort: Sort<C> | undefined, by: C, first: Dir = 'desc'): Sort<C> | undefined {
  if (sort?.by !== by) return { by, dir: first }
  return sort.dir === first ? { by, dir: first === 'desc' ? 'asc' : 'desc' } : undefined
}

export type SortValue = number | string | undefined

/** `rows` in that order. What has no value goes last either way, and equal ones stay in the order they came in. */
export function sortRows<T, C extends string>(rows: readonly T[], sort: Sort<C> | undefined, value: (row: T, by: C) => SortValue): T[] {
  if (!sort) return [...rows]
  const way = sort.dir === 'asc' ? 1 : -1
  const none = (v: SortValue) => v === undefined || v === '' || Number.isNaN(v)
  return rows
    .map((row) => ({ row, v: value(row, sort.by) }))
    .sort(({ v: a }, { v: b }) => {
      if (none(a) || none(b)) return Number(none(a)) - Number(none(b))
      return way * (typeof a === 'string' || typeof b === 'string' ? String(a).localeCompare(String(b), 'en', { numeric: true }) : a! - b!)
    })
    .map((x) => x.row)
}

/**
 * The rows on screen (`was`) in their order, with those that are gone. One that
 * took the place of another (`replaces`) stands where that one stood, and any
 * other new one comes last, where it pushes nothing away.
 */
export function holdOrder(was: readonly string[], now: readonly string[], replaces: (key: string) => string | undefined = () => undefined): string[] {
  const left = new Set(now)
  const inPlaceOf = new Map<string, string>()
  for (const key of now) {
    const old = was.includes(key) ? undefined : replaces(key)
    if (old !== undefined && !left.has(old)) inPlaceOf.set(old, key)
  }
  const kept = was.map((key) => inPlaceOf.get(key) ?? key)
  return [...new Set([...kept, ...now])]
}

/** A column's header that sorts by it, also from the keyboard. The arrow shows on the sorted one only, hollow while the rows are not in that order: `late` says why. */
export function SortTh<C extends string>({ by, sort, late, onSort, first, className, title, children }: { by: C; sort?: Sort<C>; late?: string | false; onSort: (s: Sort<C> | undefined) => void; first?: Dir; className?: string; title?: string; children: ReactNode }) {
  const dir = sort?.by === by ? sort.dir : undefined
  return (
    <th className={className} aria-sort={dir && (dir === 'asc' ? 'ascending' : 'descending')}>
      <button className="sort" title={(dir && late) || title} onClick={() => onSort(nextSort(sort, by, first))}>
        {children}
        {dir && (
          <svg className="sort-arrow" width={6} height={5} viewBox="0 0 7 6" aria-hidden="true">
            <path d={dir === 'asc' ? 'M3.5 0.5L6.5 5.5H0.5z' : 'M3.5 5.5L0.5 0.5H6.5z'} fill={late ? 'none' : 'currentColor'} stroke={late ? 'currentColor' : 'none'} />
          </svg>
        )}
      </button>
    </th>
  )
}
