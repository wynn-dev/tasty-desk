import { ERR, RpcError } from '@tasty-desk/protocol'
import { describe, expect, it, vi } from 'vitest'
import { WatchlistSync } from '../src/main/watchlists'
import type { SyncedWatchlists, Watchlist } from '../src/shared/types'

const items = (...syms: string[]) => syms.map((s) => ({ symbol: s, instrumentType: 'Equity' as const, streamerSymbol: s }))
const list = (name: string, ...syms: string[]): Watchlist => ({ name, items: items(...syms) })
const add = (to: string, s: string) => ({ op: 'add' as const, list: to, item: items(s)[0]! })
const settle = () => new Promise((r) => setTimeout(r, 5))

/** The server's side of the contract: a write needs the current revision, and everyone else hears of it. */
class Server {
  data: SyncedWatchlists = { lists: [], rev: 0 }
  clients = new Set<Client>()
  sets = 0
  set(lists: Watchlist[], baseRev = this.data.rev, from?: Client) {
    if (baseRev !== this.data.rev) throw new RpcError(ERR.conflict, 'changed on another device')
    if (lists.some((l) => l.items.length > 500)) throw new RpcError(ERR.badRequest, 'A watchlist holds at most 500 symbols')
    this.data = structuredClone({ lists, rev: this.data.rev + 1 })
    for (const c of this.clients) if (c !== from) c.emit('watchlists', this.data)
    return this.data
  }
}

class Client {
  state = 'idle'
  features = ['watchlists']
  private on_ = new Map<string, Set<(p: never) => void>>()
  /** runs before the server sees the next call */
  before: ((method: string) => unknown) | undefined
  constructor(private server: Server) {}
  on(e: string, cb: (p: never) => void) {
    if (!this.on_.has(e)) this.on_.set(e, new Set())
    this.on_.get(e)!.add(cb)
    return () => this.on_.get(e)!.delete(cb)
  }
  emit(e: string, p?: unknown) {
    for (const cb of this.on_.get(e) ?? []) cb(p as never)
  }
  async up() {
    this.server.clients.add(this)
    this.state = 'ready'
    this.emit('state')
    this.emit('ready')
    await settle()
  }
  down() {
    this.server.clients.delete(this)
    this.state = 'offline'
    this.emit('state')
  }
  async call(method: string, p?: { lists: Watchlist[]; baseRev: number }) {
    await this.before?.(method)
    if (this.state !== 'ready') throw new RpcError(ERR.connectionLost, 'gone')
    if (method === 'watchlists.get') return structuredClone(this.server.data)
    this.server.sets++
    return structuredClone(this.server.set(p!.lists, p!.baseRev, this))
  }
}

function desktop(server: Server, initial: { cached?: Watchlist[]; own?: Watchlist[] } = {}) {
  const client = new Client(server)
  const notify = vi.fn()
  const keepOwn = vi.fn()
  const sync = new WatchlistSync(initial, { notify, keepOwn, retryMs: 1 })
  sync.attach(client as never)
  return { client, sync, notify, keepOwn, lists: () => sync.view().lists }
}

describe('the desktop shows the lists of the server', () => {
  it('an edit on one device shows on the other', async () => {
    const server = new Server()
    server.set([list('Main', 'SPY')])
    const a = desktop(server)
    const b = desktop(server)
    await a.client.up()
    await b.client.up()
    await a.sync.edit(add('Main', 'AAPL'))
    expect(b.lists()).toEqual([list('Main', 'SPY', 'AAPL')])
    expect(b.notify).toHaveBeenLastCalledWith(expect.objectContaining({ lists: b.lists() }))
    await b.sync.edit({ op: 'delete', list: 'Main' })
    expect(a.lists()).toEqual([])
  })

  it('an edit shows at once, and is made again on the newest lists when another device was first', async () => {
    const server = new Server()
    server.set([list('Main', 'SPY')])
    const { sync, client, lists } = desktop(server)
    await client.up()
    client.before = (m) => {
      if (m !== 'watchlists.set') return
      client.before = undefined
      // written behind this client's back: its event is still on the way
      server.data = { lists: [list('Main', 'SPY', 'TLT'), list('Phone')], rev: server.data.rev + 1 }
    }
    const done = sync.edit(add('Main', 'AAPL'))
    expect(lists()).toEqual([list('Main', 'SPY', 'AAPL')])
    await done
    expect(server.data.lists).toEqual([list('Main', 'SPY', 'TLT', 'AAPL'), list('Phone')])
    expect(lists()).toEqual(server.data.lists)
  })

  it('edits made at the same time are all kept, in order', async () => {
    const server = new Server()
    const { sync, client, lists } = desktop(server, { cached: [list('Main')] })
    await client.up()
    await Promise.all(['A', 'B', 'C'].map((s) => sync.edit(add('Main', s))))
    expect(server.data.lists).toEqual([list('Main', 'A', 'B', 'C')])
    expect(lists()).toEqual(server.data.lists)
  })

  it('a refused edit is taken back, with the reason', async () => {
    const server = new Server()
    server.set([list('Main', 'SPY')])
    const { sync, client, lists } = desktop(server)
    await client.up()
    client.before = (m) => {
      if (m === 'watchlists.set') throw new RpcError(ERR.badRequest, 'too many')
    }
    await expect(sync.edit(add('Main', 'AAPL'))).rejects.toThrow('Not saved: too many')
    expect(lists()).toEqual([list('Main', 'SPY')])
  })
})

describe('without a server', () => {
  it('the last lists are shown and cannot be changed; what changed meanwhile shows on reconnect', async () => {
    const server = new Server()
    server.set([list('Main', 'SPY')])
    const { sync, client, lists } = desktop(server, { cached: [list('Main', 'OLD')] })
    expect(lists()).toEqual([list('Main', 'OLD')])
    expect(sync.view().locked).toMatch(/Offline/)
    await expect(sync.edit(add('Main', 'AAPL'))).rejects.toThrow(/Offline/)
    expect(lists()).toEqual([list('Main', 'OLD')])

    await client.up()
    expect(sync.view()).toEqual({ lists: [list('Main', 'SPY')], locked: undefined, problem: undefined })
    client.down()
    server.set([list('Main', 'TLT')])
    expect(lists()).toEqual([list('Main', 'SPY')])
    await client.up()
    expect(lists()).toEqual([list('Main', 'TLT')])
  })

  it('an edit the connection dropped under says so, and the lists then show whether it was saved', async () => {
    const server = new Server()
    server.set([list('Main', 'SPY')])
    const { sync, client, lists } = desktop(server)
    await client.up()
    client.before = (m) => m === 'watchlists.set' && client.down()
    await expect(sync.edit(add('Main', 'AAPL'))).rejects.toThrow(/did not answer/)
    client.before = undefined
    await client.up()
    expect(lists()).toEqual([list('Main', 'SPY')])
  })

  it('a server too old to keep lists says so', async () => {
    const { sync, client } = desktop(new Server(), { own: [list('Main', 'SPY')] })
    client.features = []
    await client.up()
    await expect(sync.edit(add('Main', 'AAPL'))).rejects.toThrow(/Update it/)
    expect(sync.view().lists).toEqual([list('Main', 'SPY')])
  })
})

describe('the lists a desktop had of its own', () => {
  it('go to a server that has none', async () => {
    const server = new Server()
    const own = [list('Mine', 'NVDA'), list('Mine', 'AMD')]
    const { client, lists, keepOwn } = desktop(server, { own })
    // shown before there is a server, twins apart
    expect(lists()).toEqual([list('Mine', 'NVDA'), list('Mine (2)', 'AMD')])
    await client.up()
    expect(server.data).toEqual({ lists: lists(), rev: 1 })
    expect(keepOwn).toHaveBeenCalledTimes(1)
  })

  it('join the lists of a server that has some, once', async () => {
    const server = new Server()
    server.set([list('Main', 'TLT', 'SPY')])
    const { client, sync, lists, keepOwn } = desktop(server, { own: [list('Main', 'SPY', 'QQQ'), list('Mine', 'NVDA')] })
    await client.up()
    expect(server.data.lists).toEqual([list('Main', 'TLT', 'SPY', 'QQQ'), list('Mine', 'NVDA')])
    expect(keepOwn).toHaveBeenCalledTimes(1)
    // removed afterwards, here and on the phone: gone for good
    await sync.edit({ op: 'delete', list: 'Mine' })
    server.set([list('Main', 'TLT')])
    client.down()
    await client.up()
    expect(lists()).toEqual([list('Main', 'TLT')])
    expect(server.data.lists).toEqual([list('Main', 'TLT')])
    expect(keepOwn).toHaveBeenCalledTimes(1)
  })

  it('that the server refuses stay shown, say why, and go with the next edit that makes them fit', async () => {
    const server = new Server()
    server.set([list('Main', 'SPY')])
    const { client, sync, lists, keepOwn } = desktop(server, { own: [list('Mine', 'NVDA'), list('Bad')] })
    client.before = (m) => {
      if (m === 'watchlists.set' && sync.view().lists.length > 2) throw new RpcError(ERR.badRequest, 'too many lists')
    }
    await client.up()
    expect(sync.view().problem).toMatch(/too many lists/)
    expect(lists()).toHaveLength(3)
    expect(keepOwn).not.toHaveBeenCalled()
    await sync.edit({ op: 'delete', list: 'Bad' })
    expect(server.data.lists).toEqual([list('Main', 'SPY'), list('Mine', 'NVDA')])
    expect(sync.view().problem).toBeUndefined()
    expect(keepOwn).toHaveBeenCalledTimes(1)
  })

  it('that do not fit with the server’s can be trimmed one symbol at a time, and join once they fit', async () => {
    const server = new Server()
    const theirs = Array.from({ length: 498 }, (_, i) => `S${i}`)
    server.set([list('Main', ...theirs)])
    const { client, sync, lists, keepOwn } = desktop(server, { own: [list('main', 'SPY', 'QQQ', 'IWM', 'AAPL', 'MSFT')] })
    await client.up()
    expect(lists()[0]!.items).toHaveLength(503)
    expect(sync.view().problem).toMatch(/at most 500/)

    // one only this computer has: kept back here, for the next start too
    await sync.edit({ op: 'remove', list: 'Main', symbol: 'SPY' })
    expect(lists()[0]!.items).toHaveLength(502)
    expect(server.data.lists[0]!.items).toHaveLength(498)
    expect(keepOwn).toHaveBeenLastCalledWith([list('main', 'QQQ', 'IWM', 'AAPL', 'MSFT')])
    // one of the server's, and an edit that has nothing to do with it
    await sync.edit({ op: 'remove', list: 'Main', symbol: 'S0' })
    await sync.edit({ op: 'create', list: 'New' })
    expect(server.data.lists.map((l) => [l.name, l.items.length])).toEqual([['Main', 497], ['New', 0]])
    expect(sync.view().problem).toMatch(/at most 500/)

    await sync.edit({ op: 'remove', list: 'Main', symbol: 'QQQ' })
    expect(server.data.lists[0]).toEqual(list('Main', ...theirs.slice(1), 'IWM', 'AAPL', 'MSFT'))
    expect(lists()).toEqual(server.data.lists)
    expect(sync.view().problem).toBeUndefined()
    expect(keepOwn).toHaveBeenLastCalledWith(undefined)
  })

  it('that are too long by themselves can be trimmed on an empty server, also after a restart', async () => {
    const server = new Server()
    const long = Array.from({ length: 503 }, (_, i) => `S${i}`)
    const first = desktop(server, { own: [list('Main', ...long)] })
    await first.client.up()
    expect(first.sync.view().problem).toMatch(/at most 500/)
    first.client.down()

    const { client, sync, lists, keepOwn } = desktop(server, { own: [list('Main', ...long)], cached: first.sync.forCache() })
    expect(lists()).toEqual([list('Main', ...long)])
    await client.up()
    await sync.edit({ op: 'remove', list: 'Main', symbol: 'S0' })
    await sync.edit({ op: 'remove', list: 'Main', symbol: 'S1' })
    expect(lists()).toEqual([list('Main', ...long.slice(2))])
    expect(keepOwn).toHaveBeenLastCalledWith(lists())
    expect(server.data).toEqual({ lists: [], rev: 0 })
    await sync.edit({ op: 'remove', list: 'Main', symbol: 'S2' })
    expect(server.data.lists).toEqual([list('Main', ...long.slice(3))])
    expect(sync.view().problem).toBeUndefined()
  })

  it('never become one with an imported list of the same name while they do not fit', async () => {
    const server = new Server()
    const theirs = Array.from({ length: 500 }, (_, i) => `S${i}`)
    server.set([list('Main', ...theirs)])
    const { client, sync, lists } = desktop(server, { own: [list('Main', 'SPY'), list('Tech', 'TLT')] })
    await client.up()
    const imported = { op: 'import' as const, lists: [list('Tech', 'NVDA'), list('Futures', '/ES')] }
    await sync.edit(imported)
    expect(server.data.lists.slice(1)).toEqual([list('Tech (tt)', 'NVDA'), list('Futures', '/ES')])
    await sync.edit(imported)
    expect(server.data.lists).toHaveLength(3)
    await sync.edit({ op: 'remove', list: 'Main', symbol: 'SPY' })
    expect(server.data.lists).toEqual([list('Main', ...theirs), list('Tech (tt)', 'NVDA'), list('Futures', '/ES'), list('Tech', 'TLT')])
    expect(lists()).toEqual(server.data.lists)
  })

  it('are kept while the connection drops under the upload', async () => {
    const server = new Server()
    const { client, keepOwn } = desktop(server, { own: [list('Mine', 'NVDA')] })
    client.before = (m) => m === 'watchlists.set' && client.down()
    await client.up()
    expect(keepOwn).not.toHaveBeenCalled()
    client.before = undefined
    await client.up()
    expect(server.data.lists).toEqual([list('Mine', 'NVDA')])
    expect(keepOwn).toHaveBeenCalledTimes(1)
  })
})

describe('pairing with another server', () => {
  it('never takes the lists of the one before to it', async () => {
    const one = new Server()
    one.set([list('Only on A', 'AMD')])
    const { client, sync, lists } = desktop(one)
    await client.up()
    expect(lists()).toEqual([list('Only on A', 'AMD')])

    const two = new Server()
    const next = new Client(two)
    client.down()
    sync.attach(next as never)
    // the app learns that the server is another one as it connects
    next.on('ready', () => sync.reset())
    await next.up()
    expect(two.data.lists.map((l) => l.name)).toEqual(['Main'])
    expect(lists()).toEqual(two.data.lists)
  })
})

describe('a desktop without lists of its own', () => {
  it('gives the ones it shows to a new server, but adds nothing to one that has lists', async () => {
    const fresh = new Server()
    const a = desktop(fresh)
    await a.client.up()
    expect(fresh.data.lists.map((l) => l.name)).toEqual(['Main'])

    const used = new Server()
    used.set([list('Phone', 'GLD')])
    const b = desktop(used)
    await b.client.up()
    expect(b.lists()).toEqual([list('Phone', 'GLD')])
    expect(used.sets).toBe(0)
  })

  it('takes the lists of a phone that seeded the new server first', async () => {
    const server = new Server()
    const { client, lists } = desktop(server)
    client.before = (m) => {
      if (m !== 'watchlists.set' || server.data.rev) return
      server.data = { lists: [list('Phone', 'GLD')], rev: 1 }
    }
    await client.up()
    expect(server.data.lists).toEqual([list('Phone', 'GLD')])
    expect(lists()).toEqual(server.data.lists)
  })
})
