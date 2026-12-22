// Chart drawings, kept per symbol on the server. An edit is saved on the phone
// the moment it is made and sent from there, so leaving the chart, closing the
// app or losing the server never loses it. Unsent edits go out on the next
// connection, merged with what other devices drew meanwhile.
import { isDrawing, type ChartEngine, type Drawing } from '@tasty-desk/charts'
import { ERR, RpcError, SYNC_LIMITS } from '@tasty-desk/protocol'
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

/** What this phone drew (`base` to `mine`) on top of the server's list: neither side's edits are lost. */
export function mergeDrawings(base: Drawing[], mine: Drawing[], theirs: Drawing[]): Drawing[] {
  const by = (list: Drawing[]) => new Map(list.map((d) => [d.id, d]))
  const [was, my, their] = [by(base), by(mine), by(theirs)]
  const out: Drawing[] = []
  for (const d of theirs) {
    const m = my.get(d.id)
    const b = was.get(d.id)
    if (m) out.push(b && same(m, b) ? d : m)
    // not here: removed on this phone, unless it is new or has changed since
    else if (!b || !same(d, b)) out.push(d)
  }
  // gone there: stays only if drawn or changed here
  for (const d of mine) if (!their.has(d.id) && !same(d, was.get(d.id))) out.push(d)
  return out
}

interface Watcher {
  show(list: Drawing[]): void
  refused(why: string): void
}
const watchers = new Map<string, Set<Watcher>>()
const each = (symbol: string, tell: (w: Watcher) => void) => [...(watchers.get(symbol) ?? [])].forEach(tell)

function put(symbol: string, e: Entry) {
  const all = symbols()
  all[symbol] = e
  writeJson(book!.key, all)
  each(symbol, (w) => w.show(e.list))
}

/** The server's list, as of now. */
function receive(symbol: string, theirs: Drawing[]) {
  const e = symbols()[symbol]
  const list = e?.base ? mergeDrawings(e.base, e.list, theirs) : theirs
  put(symbol, same(list, theirs) ? { list } : { list, base: theirs })
}

// ------------------------------------------------------------------ to and from the server

const RETRY_MS = 5000
/** symbols whose server list has been read on this connection (events keep them current) */
const current = new Set<string>()
const busy = new Set<string>()
const online = () => conn.get().state === 'ready' && conn.get().features.includes('drawings')

async function sync(symbol: string): Promise<void> {
  if (busy.has(symbol) || !online()) return
  busy.add(symbol)
  const all = symbols()
  try {
    if (!current.has(symbol)) {
      const { drawings } = await call('drawings.get', { symbol })
      if (symbols() !== all) return
      current.add(symbol)
      receive(symbol, drawings as Drawing[])
    }
    while (all[symbol]?.base) {
      const sent = all[symbol].list
      await call('drawings.set', { symbol, drawings: sent })
      if (symbols() !== all) return
      const now = all[symbol].list
      put(symbol, now === sent ? { list: now } : { list: now, base: sent })
    }
  } catch (err) {
    const code = err instanceof RpcError ? err.code : ERR.internal
    if (code === ERR.notConnected || code === ERR.connectionLost) return // sent again once connected
    const e = all[symbol]
    if (code === ERR.timeout || code === ERR.rateLimited || code === ERR.internal || !e?.base) {
      setTimeout(() => void sync(symbol), RETRY_MS)
      return
    }
    if (symbols() !== all) return
    put(symbol, { list: e.base })
    each(symbol, (w) => w.refused(`The server refused the change: ${(err as Error).message}`))
  } finally {
    busy.delete(symbol)
  }
}

onServer('ready', () => {
  current.clear()
  const all = symbols()
  for (const symbol of watchers.keys()) each(symbol, (w) => w.show(all[symbol]?.list ?? []))
  for (const symbol of new Set([...watchers.keys(), ...Object.keys(all).filter((s) => all[s].base)])) void sync(symbol)
})
onServer('drawings', (d) => {
  if (!symbols()[d.symbol] && !watchers.has(d.symbol)) return
  receive(d.symbol, d.drawings as Drawing[])
  void sync(d.symbol)
})

// ------------------------------------------------------------------ the chart's side

/** Save an edit. Returns why not, when it cannot be. */
function record(symbol: string, list: Drawing[]): string | undefined {
  if (list.length > SYNC_LIMITS.drawingsPerSymbol || JSON.stringify(list).length > SYNC_LIMITS.drawingsBytes)
    return `${symbol} has as many drawings as it can keep. Remove some first.`
  const e = symbols()[symbol]
  put(symbol, { list, base: e?.base ?? e?.list ?? [] })
  void sync(symbol)
  return undefined
}

/**
 * Show a symbol's drawings on this chart and save every edit made on it. Call
 * `save` after each edit, and `stop` when the chart goes away (it saves first).
 */
export function bindDrawings(engine: ChartEngine, symbol: string, refused: (why: string) => void) {
  /** what is saved, as far as this chart can show it */
  let saved: Drawing[] = []
  const show = (list: Drawing[]) => {
    const next = list.filter(isDrawing)
    if (same(next, saved)) return
    // a drag under way stays under the finger, and is saved when it ends
    engine.setDrawings(mergeDrawings(saved, engine.getDrawings(), next))
    saved = next
  }
  const save = () => {
    const now = engine.getDrawings()
    if (same(now, saved)) return
    saved = now
    const why = record(symbol, now)
    if (!why) return
    show(symbols()[symbol]?.list ?? [])
    refused(why)
  }
  const watcher: Watcher = { show, refused }
  let set = watchers.get(symbol)
  if (!set) watchers.set(symbol, (set = new Set()))
  set.add(watcher)
  engine.setDrawings([])
  show(symbols()[symbol]?.list ?? [])
  void sync(symbol)
  return {
    save,
    stop() {
      save()
      set.delete(watcher)
      if (!set.size && watchers.get(symbol) === set) watchers.delete(symbol)
    }
  }
}
