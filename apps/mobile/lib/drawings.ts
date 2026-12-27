// Chart drawings, kept per symbol on the server. An edit is saved on the phone
// the moment it is made and sent from there, so leaving the chart, closing the
// app or losing the server never loses it. Unsent edits go out on the next
// connection, merged with what other devices drew meanwhile.
import { DEFAULT_SYMBOL_STATE, isDrawing, mergeDrawings, type ChartEngine, type Drawing } from '@tasty-desk/charts'
import { plainWords } from '@tasty-desk/core/orderWords'
import { chartStateKey } from '@tasty-desk/core/symbols'
import { ERR, RpcError, USER_STATE_MAX_VALUE_BYTES, type UserStateEntry } from '@tasty-desk/protocol'
import { call, conn, getClient, onServer } from './conn'
import { readJson, writeJson } from './persist'

interface Entry {
  /** what the chart shows */
  list: Drawing[]
  /** set while edits are unsent: the server's list they were made on */
  base?: Drawing[]
}

/** One server's drawings, by symbol. */
let book: { key: string; symbols: Record<string, Entry> } | null = null

function symbols(): Record<string, Entry> {
  // the connected server's own id: while pairing again, the saved pairing is still the old one
  const key = `td.drawings.${getClient()?.server?.id ?? conn.get().pairing?.serverId ?? 'none'}`
  if (book?.key !== key) book = { key, symbols: readJson(key) ?? {} }
  return book.symbols
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

interface Watcher {
  show(list: Drawing[]): void
  /** what the server does not have yet, after `show` */
  unsent(ids: ReadonlySet<string>): void
  refused(why: string): void
}
const watchers = new Map<string, Set<Watcher>>()
const each = (key: string, tell: (w: Watcher) => void) => [...(watchers.get(key) ?? [])].forEach(tell)

function put(key: string, e: Entry) {
  const all = symbols()
  all[key] = e
  writeJson(book!.key, all)
  each(key, (w) => w.show(e.list))
  each(key, (w) => w.unsent(unsentOf(e)))
}

const unsentOf = ({ list, base }: Entry): ReadonlySet<string> =>
  new Set(base ? list.filter((d) => !base.some((b) => same(b, d))).map((d) => d.id) : [])

// Only the drawings go to disk. Keep the complete document for the next
// conditional write so other clients' fields round-trip even on older phones.
const RETRY_MS = 5000
/** Sent sooner than this, a drawing never says that it waits. */
const WAIT_MS = 1000
const current = new Map<string, UserStateEntry | undefined>()
let busy = new Set<string>()

function receive(key: string, entry?: UserStateEntry) {
  current.set(key, entry)
  const drawings = (entry?.value as { drawings?: unknown })?.drawings
  const theirs = Array.isArray(drawings) ? drawings.filter(isDrawing) : []
  const e = symbols()[key]
  const list = e?.base ? mergeDrawings(e.base, e.list, theirs) : theirs
  put(key, same(list, theirs) ? { list } : { list, base: theirs })
}

async function sync(key: string): Promise<void> {
  if (busy.has(key) || conn.get().state !== 'ready') return
  const connection = busy
  connection.add(key)
  const all = symbols()
  const active = () => connection === busy && all === symbols()
  try {
    while (active()) {
      if (!current.has(key)) {
        const { entries } = await call('state.get', { keys: [key] })
        if (!active()) return
        // A live update can arrive while the initial read is in flight.
        if (!current.has(key)) receive(key, entries[0])
      }
      if (!all[key]?.base) return
      const sent = all[key].list
      const entry = current.get(key)
      const doc = (entry?.value ?? DEFAULT_SYMBOL_STATE) as { drawings?: unknown[] }
      // A newer engine may have tools this phone cannot display or edit.
      const hidden = Array.isArray(doc.drawings) ? doc.drawings.filter((d) => !isDrawing(d)) : []
      const value = { ...doc, drawings: [...sent, ...hidden] }
      try {
        const saved = await call('state.set', { key, value, baseRev: entry?.deleted ? 0 : entry?.rev ?? 0 })
        if (!active()) return
        if ((current.get(key)?.rev ?? 0) > saved.rev) continue
        current.set(key, saved)
        const now = all[key].list
        put(key, now === sent ? { list: now } : { list: now, base: sent })
      } catch (err) {
        if (!(err instanceof RpcError && err.code === ERR.conflict)) throw err
        if (connection === busy) current.delete(key)
      }
    }
  } catch (err) {
    if (!active()) return
    const code = err instanceof RpcError ? err.code : ERR.internal
    if (code === ERR.notConnected || code === ERR.connectionLost) return // sent again once connected
    const e = all[key]
    if (code === ERR.timeout || code === ERR.rateLimited || code === ERR.internal || !e?.base) {
      setTimeout(() => void sync(key), RETRY_MS)
      return
    }
    put(key, { list: e.base })
    each(key, (w) => w.refused(`The server refused the change: ${(err as Error).message}`))
  } finally {
    connection.delete(key)
  }
}

onServer('ready', () => {
  busy = new Set()
  current.clear()
  const all = symbols()
  for (const key of watchers.keys())
    each(key, (w) => {
      w.show(all[key]?.list ?? [])
      w.unsent(unsentOf(all[key] ?? { list: [] }))
    })
  for (const key of new Set([...watchers.keys(), ...Object.keys(all).filter((k) => all[k].base)])) void sync(key)
})
onServer('userState', (e) => {
  if (!e.key.startsWith('chart/') || (!symbols()[e.key] && !watchers.has(e.key))) return
  if ((current.get(e.key)?.rev ?? 0) >= e.rev) return
  receive(e.key, e)
  void sync(e.key)
})

// ------------------------------------------------------------------ the chart's side

/** Save an edit. Returns why not, when it cannot be. */
function record(key: string, symbol: string, list: Drawing[]): string | undefined {
  if (list.length > 500 || JSON.stringify(list).length > USER_STATE_MAX_VALUE_BYTES)
    return `${plainWords(symbol)} has as many drawings as it can keep. Remove some first.`
  const e = symbols()[key]
  put(key, { list, base: e?.base ?? e?.list ?? [] })
  void sync(key)
  return undefined
}

/**
 * Show a symbol's drawings on this chart and save every edit made on it. Call
 * `save` after each edit, and `stop` when the chart goes away (it saves first).
 */
export function bindDrawings(engine: ChartEngine, symbol: string, refused: (why: string) => void) {
  const key = chartStateKey(symbol)
  /** what is saved, as far as this chart can show it */
  let saved: Drawing[] = []
  const show = (next: Drawing[]) => {
    if (same(next, saved)) return
    // a drag under way stays under the finger, and is saved when it ends
    engine.setDrawings(mergeDrawings(saved, engine.getDrawings(), next))
    saved = next
  }
  const save = () => {
    const now = engine.getDrawings()
    if (same(now, saved)) return
    saved = now
    const why = record(key, symbol, now)
    if (!why) return
    show(symbols()[key]?.list ?? [])
    refused(why)
  }
  let waits: ReturnType<typeof setTimeout> | undefined
  const unsent = (ids: ReadonlySet<string>) => {
    clearTimeout(waits)
    if (ids.size) waits = setTimeout(() => engine.setWaiting(ids), WAIT_MS)
    else engine.setWaiting(ids)
  }
  const watcher: Watcher = { show, unsent, refused }
  let set = watchers.get(key)
  if (!set) watchers.set(key, (set = new Set()))
  set.add(watcher)
  engine.setDrawings([])
  const entry = symbols()[key]
  if (entry) {
    show(entry.list)
    unsent(unsentOf(entry))
  }
  void sync(key)
  return {
    save,
    stop() {
      save()
      clearTimeout(waits)
      set.delete(watcher)
      if (!set.size && watchers.get(key) === set) watchers.delete(key)
    }
  }
}
