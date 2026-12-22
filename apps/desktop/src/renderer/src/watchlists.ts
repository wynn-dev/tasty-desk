import type { Watchlist } from '@shared/types'

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase()

/** The free name closest to `name`: itself, then "name (tt)", "name (tt 2)"… (`tag` = "tt"). */
function freeName(lists: Watchlist[], name: string, tag: string): string {
  const taken = (n: string) => lists.some((l) => same(l.name, n))
  if (!taken(name)) return name
  let n = tag ? `${name} (${tag})` : `${name} (2)`
  for (let i = tag ? 2 : 3; taken(n); i++) n = tag ? `${name} (${tag} ${i})` : `${name} (${i})`
  return n
}

/** Lists are picked, edited and deleted by name, so every name must be its own (older imports saved twins). */
export function withUniqueNames(lists: Watchlist[]): Watchlist[] {
  const out: Watchlist[] = []
  for (const l of lists) {
    const name = out.some((o) => o.name === l.name) ? freeName([...out, ...lists], l.name, '') : l.name
    out.push(name === l.name ? l : { ...l, name })
  }
  return out
}

const symbols = (l: Watchlist) => JSON.stringify(l.items.map((i) => i.symbol))

/**
 * Add the tastytrade lists we don't have yet. A list already here under its
 * own name or an earlier import's "(tt)" name with the same symbols is
 * skipped, and an existing list is never changed, so importing again adds nothing.
 */
export function mergeImported(lists: Watchlist[], remote: Watchlist[]): Watchlist[] {
  const out = [...lists]
  for (const r of remote) {
    const imported = (n: string) => n === r.name || (n.startsWith(`${r.name} (tt`) && /^ \(tt( \d+)?\)$/.test(n.slice(r.name.length)))
    if (out.some((l) => imported(l.name) && symbols(l) === symbols(r))) continue
    out.push({ ...r, name: freeName(out, r.name, 'tt') })
  }
  return out
}

/** Why `name` can't be a new list's name, or null when it can. */
export function newListError(lists: Watchlist[], name: string): string | null {
  if (!name.trim()) return 'Enter a name for the list.'
  const twin = lists.find((l) => same(l.name, name))
  return twin ? `You already have a list named “${twin.name}”.` : null
}
