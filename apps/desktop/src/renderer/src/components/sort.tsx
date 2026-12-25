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

/** A column's header that sorts by it, also from the keyboard. The arrow shows on the sorted one only. */
export function SortTh<C extends string>({ by, sort, onSort, first, className, children }: { by: C; sort?: Sort<C>; onSort: (s: Sort<C> | undefined) => void; first?: Dir; className?: string; children: ReactNode }) {
  const dir = sort?.by === by ? sort.dir : undefined
  return (
    <th className={className} aria-sort={dir && (dir === 'asc' ? 'ascending' : 'descending')}>
      <button className="sort" onClick={() => onSort(nextSort(sort, by, first))}>
        {children}
        {dir && (
          <svg className="sort-arrow" width={6} height={5} viewBox="0 0 7 6" aria-hidden="true">
            <path d={dir === 'asc' ? 'M3.5 0.5L6.5 5.5H0.5z' : 'M3.5 5.5L0.5 0.5H6.5z'} fill="currentColor" />
          </svg>
        )}
      </button>
    </th>
  )
}
