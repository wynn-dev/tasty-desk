// Watchlist edits: applied locally at once, then written to the server with a
// revision check. On a conflict (another device edited) the same edit is
// re-applied to the server's latest lists.
import type { Instrument, Watchlist } from '@tasty-desk/core/types'
import { ERR, RpcError } from '@tasty-desk/protocol'
import { call, conn } from './conn'
import { itemOf, watchlists } from './data'
import { writeJson } from './persist'

type Op = (lists: Watchlist[]) => Watchlist[]

export async function editLists(op: Op): Promise<void> {
  const cur = watchlists.get()
  const next = op(cur.lists)
  watchlists.set({ lists: next, rev: cur.rev })
  writeJson('td.lists.local', next)
  const c = conn.get()
  if (c.state !== 'ready' || !c.features.includes('watchlists') || cur.rev < 0) return
  for (let attempt = 0; attempt < 3; attempt++) {
    const base = watchlists.get()
    try {
      watchlists.set(await call('watchlists.set', { lists: attempt ? op(base.lists) : next, baseRev: base.rev }))
      return
    } catch (e) {
      if (!(e instanceof RpcError) || e.code !== ERR.conflict) throw e
      watchlists.set(await call('watchlists.get'))
    }
  }
}

const sameList = (name: string) => (l: Watchlist) => l.name === name

export function addSymbol(list: string, inst: Instrument) {
  return editLists((ls) => {
    const out = ls.some(sameList(list)) ? ls : [...ls, { name: list, items: [] }]
    return out.map((l) => (l.name === list && !l.items.some((i) => i.symbol === inst.symbol) ? { ...l, items: [...l.items, itemOf(inst)] } : l))
  })
}

export function removeSymbol(list: string, symbol: string) {
  return editLists((ls) => ls.map((l) => (l.name === list ? { ...l, items: l.items.filter((i) => i.symbol !== symbol) } : l)))
}

export function moveSymbol(list: string, symbol: string, anchor: string, after: boolean) {
  return editLists((ls) =>
    ls.map((l) => {
      if (l.name !== list || symbol === anchor) return l
      const source = l.items.findIndex((item) => item.symbol === symbol)
      if (source < 0) return l
      const items = l.items.slice()
      const [moved] = items.splice(source, 1)
      const target = items.findIndex((item) => item.symbol === anchor)
      if (target < 0) return l
      items.splice(target + Number(after), 0, moved!)
      return { ...l, items }
    })
  )
}

export function createList(name: string) {
  return editLists((ls) => (ls.some((l) => l.name.toLowerCase() === name.toLowerCase()) ? ls : [...ls, { name, items: [] }]))
}

export function deleteList(name: string) {
  return editLists((ls) => ls.filter((l) => l.name !== name))
}
