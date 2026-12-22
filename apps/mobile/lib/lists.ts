// Watchlist edits: shown at once, then written to the server with a revision
// check, and taken back with a reason when they cannot be saved. On a conflict
// (another device edited) the same edit is made again on the server's latest lists.
import type { Instrument, SyncedWatchlists, Watchlist } from '@tasty-desk/core/types'
import { ERR, RpcError, SYNC_LIMITS } from '@tasty-desk/protocol'
import { call, conn, type Conn } from './conn'
import { itemOf, watchlists } from './data'

type Op = (lists: Watchlist[]) => Watchlist[]

/** Why lists cannot be changed now, if so: an edit the server cannot take would be gone at the next sync. */
export function listsLocked(c: Pick<Conn, 'state' | 'features'>, rev: number): string | null {
  if (c.state !== 'ready') return 'Offline: lists can be changed once the server is back.'
  if (!c.features.includes('watchlists')) return 'This server does not keep watchlists. Update it to change them.'
  if (rev < 0) return 'Loading the lists from the server…'
  return null
}

/** the lists as shown with an edit the server has not answered yet, and the ones before it */
let shown: SyncedWatchlists | null = null
let confirmed: SyncedWatchlists | null = null
let queue: Promise<unknown> = Promise.resolve()

function show(op: Op): SyncedWatchlists {
  const cur = watchlists.get()
  if (cur !== shown) confirmed = cur
  shown = { lists: op(cur.lists), rev: cur.rev }
  watchlists.set(shown)
  return shown
}

/** Show an edit at once and save it. Throws the reason, with the edit taken back, when it could not be saved. */
export async function editLists(op: Op): Promise<void> {
  const why = listsLocked(conn.get(), watchlists.get().rev)
  if (why) throw new Error(why)
  show(op)
  // one at a time, each on the lists the one before left
  const sent = queue.then(() => send(op))
  queue = sent.catch(() => {})
  await sent
}

async function send(op: Op): Promise<void> {
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      const { lists, rev } = show(op)
      try {
        return watchlists.set(await call('watchlists.set', { lists, baseRev: rev }))
      } catch (e) {
        if (!(e instanceof RpcError) || e.code !== ERR.conflict) throw e
        watchlists.set(await call('watchlists.get'))
      }
    }
    throw new Error('the lists kept changing on another device')
  } catch (e) {
    if (watchlists.get() === shown && confirmed) watchlists.set(confirmed)
    throw new Error(`Not saved: ${(e as Error).message}`)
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

/** Why a list cannot have this name, if so. `from` is the list being renamed. */
export function listNameError(lists: readonly Watchlist[], name: string, from?: string): string | null {
  const n = name.trim()
  if (!n) return 'Name the list.'
  if (n.length > 64) return 'Use a name of 64 characters or fewer.'
  if (lists.some((l) => l.name !== from && l.name.toLowerCase() === n.toLowerCase())) return `There is already a list called ${n}.`
  if (from === undefined && lists.length >= SYNC_LIMITS.lists) return `The server keeps up to ${SYNC_LIMITS.lists} lists.`
  return null
}

export function createList(name: string) {
  return editLists((ls) => (ls.some((l) => l.name.toLowerCase() === name.toLowerCase()) ? ls : [...ls, { name, items: [] }]))
}

export function renameList(from: string, to: string) {
  return editLists((ls) => ls.map((l) => (l.name === from ? { ...l, name: to } : l)))
}

export function deleteList(name: string) {
  return editLists((ls) => ls.filter((l) => l.name !== name))
}
