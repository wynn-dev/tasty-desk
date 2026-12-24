import type { AccountSnapshot } from '@shared/types'

/** The same data, field by field. A field that is there without a value differs from one that is not. */
function same(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (typeof a !== 'object' || typeof b !== 'object' || !a || !b || Array.isArray(a) !== Array.isArray(b)) return false
  const fields = Object.keys(a)
  return fields.length === Object.keys(b).length && fields.every((k) => Object.hasOwn(b, k) && same(a[k as keyof typeof a], b[k as keyof typeof b]))
}

function keepItems<T>(was: T[], now: T[], id: (x: T) => string): T[] {
  const before = new Map(was.map((x) => [id(x), x]))
  const items = now.map((x) => {
    const old = before.get(id(x))
    return old && same(old, x) ? old : x
  })
  return items.length === was.length && items.every((x, i) => x === was[i]) ? was : items
}

/**
 * `now`, with every position and order that did not change still the same
 * object as in `was`, so that only the rows of those that did redraw. A list
 * in which nothing changed is the same list.
 */
export function keepUnchanged(was: AccountSnapshot, now: AccountSnapshot): AccountSnapshot {
  return {
    ...now,
    positions: keepItems(was.positions, now.positions, (p) => `${p.accountNumber}:${p.key}`),
    orders: keepItems(was.orders, now.orders, (o) => `${o.accountNumber}:${o.id}`)
  }
}
