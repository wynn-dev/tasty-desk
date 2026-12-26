import type { WatchItem, Watchlist } from './types'

/** One change to the lists. Made again on the newest lists when another device got there first, so making it twice is the same as once. */
export type WatchlistEdit =
  /** `above`: put back below the first of these that is still there, and on top without any; else it goes last */
  | { op: 'add'; list: string; item: WatchItem; above?: string[] }
  | { op: 'remove'; list: string; symbol: string }
  /** next to `anchor`, wherever that is by then: the iPhone app's rule too, so two devices end up with the same order */
  | { op: 'move'; list: string; symbol: string; anchor: string; after: boolean }
  | { op: 'create'; list: string }
  | { op: 'rename'; list: string; to: string }
  | { op: 'delete'; list: string }
  /** the owner's tastytrade lists */
  | { op: 'import'; lists: Watchlist[] }

/** The lists as every window shows them. */
export interface WatchlistsView {
  lists: Watchlist[]
  /** why they cannot be changed now, if so */
  locked?: string
  /** why this computer's own lists are not on the server yet, if the server refused them */
  problem?: string
}

/** The longest list name the server takes. */
export const NAME_MAX = 64

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase()

/** The free name closest to `name`: itself, then "name (tt)", "name (tt 2)"… (`tag` = "tt"). */
function freeName(lists: Watchlist[], name: string, tag: string): string {
  const taken = (n: string) => lists.some((l) => same(l.name, n))
  const named = (suffix: string) => name.trim().slice(0, NAME_MAX - suffix.length) + suffix
  let n = named('')
  if (!taken(n)) return n
  n = named(tag ? ` (${tag})` : ' (2)')
  for (let i = tag ? 2 : 3; taken(n); i++) n = named(tag ? ` (${tag} ${i})` : ` (${i})`)
  return n
}

/** Lists are picked, edited and deleted by name, so every name must be its own (older imports saved twins). */
export function withUniqueNames(lists: Watchlist[]): Watchlist[] {
  const out: Watchlist[] = []
  for (const l of lists) {
    const name = freeName([], l.name, '')
    out.push({ ...l, name: out.some((o) => same(o.name, name)) ? freeName([...out, ...lists], name, '') : name })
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
  return out.length === lists.length ? lists : out
}

/**
 * The server's lists with this computer's own from before it used them: lists
 * of the same name become one, the server's symbols first. `server` itself when
 * that adds nothing.
 */
export function mergeOwn(server: Watchlist[], own: Watchlist[]): Watchlist[] {
  let out = server
  for (const mine of own) {
    const there = out.find((l) => same(l.name, mine.name))
    const missing = mine.items.filter((i) => !there?.items.some((x) => x.symbol === i.symbol))
    if (!there) out = [...out, mine]
    else if (missing.length) out = out.map((l) => (l === there ? { ...l, items: [...l.items, ...missing] } : l))
  }
  return out
}

/** The lists after `e`; `lists` itself when it changes nothing. */
export function applyEdit(lists: Watchlist[], e: WatchlistEdit): Watchlist[] {
  if (e.op === 'import') return mergeImported(lists, e.lists)
  const at = lists.find((l) => l.name === e.list)
  const items = (next: WatchItem[]) => lists.map((l) => (l === at ? { ...l, items: next } : l))
  switch (e.op) {
    case 'add':
      // The list may be gone by now (deleted on another device): the symbol is kept, and brings it back.
      if (!at) return [...lists, { name: e.list, items: [e.item] }]
      if (at.items.some((i) => i.symbol === e.item.symbol)) return lists
      if (e.above) {
        const next = at.items.slice()
        // -1 + 1: on top
        next.splice(next.findIndex((i) => i.symbol === e.above!.find((s) => at.items.some((x) => x.symbol === s))) + 1, 0, e.item)
        return items(next)
      }
      return items([...at.items, e.item])
    case 'remove':
      return at?.items.some((i) => i.symbol === e.symbol) ? items(at.items.filter((i) => i.symbol !== e.symbol)) : lists
    case 'move': {
      const moved = at?.items.find((i) => i.symbol === e.symbol)
      if (!at || !moved || e.symbol === e.anchor) return lists
      const next = at.items.filter((i) => i !== moved)
      const target = next.findIndex((i) => i.symbol === e.anchor)
      if (target < 0) return lists
      next.splice(target + Number(e.after), 0, moved)
      return next.every((x, i) => x === at.items[i]) ? lists : items(next)
    }
    case 'create':
      return lists.some((l) => same(l.name, e.list)) ? lists : [...lists, { name: e.list, items: [] }]
    case 'rename':
      // A name another device took meanwhile is the server's to refuse: never two lists in one.
      return at && e.to !== e.list ? lists.map((l) => (l === at ? { ...l, name: e.to } : l)) : lists
    case 'delete':
      return at ? lists.filter((l) => l !== at) : lists
  }
}

/** This computer's own lists after `e`: what is removed or renamed is so in them too; the rest is for the server's lists alone. */
export function editOwn(own: Watchlist[], e: WatchlistEdit): Watchlist[] {
  if (e.op === 'delete') return own.filter((l) => !same(l.name, e.list))
  if (e.op === 'remove') return own.map((l) => (same(l.name, e.list) ? { ...l, items: l.items.filter((i) => i.symbol !== e.symbol) } : l))
  if (e.op === 'rename') return own.map((l) => (same(l.name, e.list) ? { ...l, name: e.to } : l))
  return own
}

/** The new name of the list that was called `name`: the one that appeared with its symbols as it went. Undefined when it was deleted. */
export function renamedTo(before: Watchlist[], after: Watchlist[], name: string): string | undefined {
  const was = before.find((l) => l.name === name)
  const recased = after.find((l) => same(l.name, name))
  if (recased) return recased.name
  return was && after.find((l) => !before.some((b) => b.name === l.name) && symbols(l) === symbols(was))?.name
}

/** Why `name` can't be the name of a new list, or of the one called `from`; null when it can. */
export function newListError(lists: Watchlist[], name: string, from?: string): string | null {
  if (!name.trim()) return 'Enter a name for the list.'
  const twin = lists.find((l) => l.name !== from && same(l.name, name))
  return twin ? `You already have a list named “${twin.name}”.` : null
}
