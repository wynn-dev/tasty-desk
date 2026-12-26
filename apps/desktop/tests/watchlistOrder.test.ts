import { resolve } from 'node:path'
import { ERR, RpcError } from '@tasty-desk/protocol'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { WatchlistSync } from '../src/main/watchlists'
import { moveTo, pricesOf, sortValue, stepOf, Steps } from '../src/renderer/src/panels/watchlistOrder'
import { sortRows } from '../src/renderer/src/components/sort'
import type { Quote, SyncedWatchlists, Watchlist } from '../src/shared/types'
import { applyEdit, type WatchlistEdit } from '../src/shared/watchlists'

// The iPhone app's own code, on the server below.
const phone = vi.hoisted(() => ({ call: vi.fn(), lists: { value: { lists: [], rev: 0 } as { lists: unknown[]; rev: number } } }))
vi.mock('../../mobile/lib/conn', () => ({ call: phone.call, conn: { get: () => ({ state: 'ready', features: ['watchlists'] }) } }))
vi.mock('../../mobile/lib/data', () => ({ itemOf: (i: unknown) => i, watchlists: { get: () => phone.lists.value, set: (v: never) => (phone.lists.value = v) } }))
// By a name TypeScript does not follow: that app is checked with its own settings.
const IPHONE = resolve(import.meta.dirname, '../../mobile/lib/lists.ts')
const { moveSymbol, removeSymbol, renameList } = (await import(IPHONE)) as {
  moveSymbol(list: string, symbol: string, anchor: string, after: boolean): Promise<void>
  removeSymbol(list: string, symbol: string): Promise<void>
  renameList(from: string, to: string): Promise<void>
}

const items = (...syms: string[]) => syms.map((s) => ({ symbol: s, instrumentType: 'Equity' as const, streamerSymbol: s }))
const list = (name: string, ...syms: string[]): Watchlist => ({ name, items: items(...syms) })
const brief = (lists: Watchlist[]) => lists.map((l) => `${l.name}: ${l.items.map((i) => i.symbol).join(' ')}`)
const settle = () => new Promise((r) => setTimeout(r, 2))
const move = (symbol: string, anchor: string, after: boolean): WatchlistEdit => ({ op: 'move', list: 'Main', symbol, anchor, after })

/** One server, the iPhone app and as many desktops as wanted; every write is checked against the newest revision. */
function world(...first: Watchlist[]) {
  let data: SyncedWatchlists = { lists: first, rev: 1 }
  const hear = new Set<(w: SyncedWatchlists) => void>()
  const server = async (method: string, p?: { lists: Watchlist[]; baseRev: number }) => {
    await settle()
    if (method === 'watchlists.get') return structuredClone(data)
    if (p!.baseRev !== data.rev) throw new RpcError(ERR.conflict, 'changed on another device')
    if (new Set(p!.lists.map((l) => l.name.toLowerCase())).size < p!.lists.length) throw new RpcError(ERR.badRequest, 'Duplicate watchlist name')
    data = structuredClone({ lists: p!.lists, rev: data.rev + 1 })
    for (const cb of hear) cb(structuredClone(data))
    return structuredClone(data)
  }
  phone.lists.value = structuredClone(data)
  phone.call.mockImplementation(server)
  const desktop = async () => {
    const on: Record<string, ((p?: never) => void)[]> = {}
    const client = {
      state: 'ready',
      features: ['watchlists'],
      on: (e: string, cb: never) => ((on[e] ??= []).push(cb), () => {}),
      call: async (method: string, p?: never) => {
        const lost = client.lost
        if (lost === 'request') throw client.down()
        const out = await server(method, p)
        if (lost === 'answer') throw client.down()
        return out
      },
      lost: undefined as 'request' | 'answer' | undefined,
      down: () => {
        client.state = 'offline'
        client.lost = undefined
        for (const cb of on.state ?? []) cb()
        return new RpcError(ERR.connectionLost, 'gone')
      },
      up: async () => {
        client.state = 'ready'
        for (const cb of [...(on.state ?? []), ...(on.ready ?? [])]) cb()
        await settle()
        await settle()
      }
    }
    const sync = new WatchlistSync({}, { notify: () => {}, keepOwn: () => {}, retryMs: 1 })
    hear.add((w) => client.state === 'ready' && on.watchlists?.forEach((cb) => cb(w as never)))
    sync.attach(client as never)
    await settle()
    await settle()
    return { client, sync, edit: (e: WatchlistEdit) => sync.edit(e), lists: () => brief(sync.view().lists) }
  }
  return { desktop, lists: () => brief(data.lists), iphone: () => brief(phone.lists.value.lists as Watchlist[]) }
}

beforeEach(() => void phone.call.mockReset())

describe('the desktop and the iPhone app', () => {
  it('move and rename by the same rule, whatever is asked', async () => {
    const syms = ['A', 'B', 'C', 'D', 'E']
    const pick = (n: number) => [...syms, 'GONE'][n % 6]!
    let seed = 7
    const rand = () => (seed = (seed * 48271) % 2147483647)
    let lists = [list('Main', ...syms), list('Other', 'X')]
    for (let i = 0; i < 300; i++) {
      const [symbol, anchor, after, name] = [pick(rand()), pick(rand()), rand() % 2 === 0, rand() % 3 ? 'Main' : 'Other']
      phone.lists.value = { lists, rev: 1 }
      phone.call.mockImplementation(async (_m, p) => ({ lists: p.lists, rev: 2 }))
      await moveSymbol(name, symbol, anchor, after)
      const next = applyEdit(lists, { op: 'move', list: name, symbol, anchor, after })
      expect(next).toEqual(phone.lists.value.lists)
      expect([...next[0]!.items].map((x) => x.symbol).sort()).toEqual(syms)
      lists = next
    }
    await renameList('Other', 'Main 2')
    expect(applyEdit(lists, { op: 'rename', list: 'Other', to: 'Main 2' })).toEqual(phone.lists.value.lists)
  })

  it('order the same list at the same moment, and both moves hold', async () => {
    const w = world(list('Main', 'A', 'B', 'C', 'D'))
    const mac = await w.desktop()
    await Promise.all([mac.edit(move('A', 'D', true)), moveSymbol('Main', 'C', 'B', false)])
    await settle()
    expect(w.lists()).toEqual(['Main: C B D A'])
    expect(mac.lists()).toEqual(w.lists())
  })

  it('remove, move, rename and undo at the same moment, and no symbol is lost or doubled', async () => {
    const w = world(list('Main', 'A', 'B', 'C', 'D'), list('Tech', 'X', 'Y'))
    const [one, two] = [await w.desktop(), await w.desktop()]
    // Each write goes to a server that one of the others changed meanwhile.
    await Promise.all([
      one.edit({ op: 'remove', list: 'Main', symbol: 'B' }),
      one.edit({ op: 'add', list: 'Main', item: items('B')[0]!, above: ['A'] }),
      two.edit(move('D', 'A', false)),
      two.edit({ op: 'rename', list: 'Tech', to: 'Chips' }),
      removeSymbol('Tech', 'X')
    ])
    await settle()
    expect(w.lists()[0]).toBe('Main: D A B C')
    // the removal on the phone may have met the list under its new name: nothing else goes
    expect(w.lists()[1]).toMatch(/^Chips: (X )?Y$/)
    expect(one.lists()).toEqual(w.lists())
    expect(two.lists()).toEqual(w.lists())
  })

  it('two lists that get the same name stay two: the server refuses the second', async () => {
    const w = world(list('A', 'X'), list('B', 'Y'))
    const mac = await w.desktop()
    const [here] = await Promise.allSettled([mac.edit({ op: 'rename', list: 'A', to: 'New' }), renameList('B', 'New')])
    await settle()
    expect(w.lists()).toHaveLength(2)
    expect(w.lists().map((l) => l.split(': ')[1])).toEqual(['X', 'Y'])
    expect(mac.lists()).toEqual(w.lists())
    if (here.status === 'rejected') expect(String(here.reason)).toMatch(/Not saved/)
  })

  it.each(['request', 'answer'] as const)('a connection that drops with the %s loses nothing, and the same step can be made again', async (lost) => {
    const w = world(list('Main', 'A', 'B', 'C'))
    const mac = await w.desktop()
    const remove: WatchlistEdit = { op: 'remove', list: 'Main', symbol: 'B' }
    const step = stepOf(remove, mac.sync.view().lists[0]!.items)!
    await mac.edit(remove)
    mac.client.lost = lost
    await expect(mac.edit(step.undo)).rejects.toThrow(/did not answer/)
    await expect(mac.edit(step.undo)).rejects.toThrow(/Offline/)
    await moveSymbol('Main', 'C', 'A', false)
    await mac.client.up()
    await mac.edit(step.undo)
    expect(w.lists()).toEqual(['Main: C A B'])
    expect(mac.lists()).toEqual(w.lists())
  })
})

describe('taking a change back', () => {
  const lists = [list('Main', 'A', 'B', 'C', 'D')]
  const back = (e: WatchlistEdit & { op: 'add' | 'remove' | 'move' }, from = lists) => applyEdit(applyEdit(from, e), stepOf(e, from[0]!.items)!.undo)

  it('puts everything where it was', () => {
    for (const symbol of ['A', 'B', 'D']) expect(back({ op: 'remove', list: 'Main', symbol })).toEqual(lists)
    for (const symbol of ['A', 'B', 'C', 'D'])
      for (const anchor of ['A', 'B', 'C', 'D'])
        for (const after of [true, false]) expect(back({ op: 'move', list: 'Main', symbol, anchor, after }), `${symbol} ${anchor} ${after}`).toEqual(lists)
    expect(back({ op: 'add', list: 'Main', item: items('E')[0]! })).toEqual(lists)
    expect(back({ op: 'remove', list: 'Main', symbol: 'A' }, [list('Main', 'A')])).toEqual([list('Main', 'A')])
  })

  it('puts a symbol below the nearest one that is still there, else on top', () => {
    const { undo } = stepOf({ op: 'remove', list: 'Main', symbol: 'D' }, lists[0]!.items)!
    expect(brief(applyEdit([list('Main', 'B', 'X', 'A')], undo))).toEqual(['Main: B D X A'])
    expect(brief(applyEdit([list('Main', 'X')], undo))).toEqual(['Main: D X'])
  })

  it('goes back one change at a time, skips what is back already, and follows a new name', () => {
    const steps = new Steps()
    let now = lists
    const act = (e: WatchlistEdit & { op: 'add' | 'remove' | 'move' }) => {
      steps.did(stepOf(e, now[0]!.items)!)
      now = applyEdit(now, e)
    }
    const go = (what: 'undo' | 'redo', name = 'Main') => {
      const step = steps.take(what, name, now)
      if (step) now = applyEdit(now, step[what])
      return step && brief(now)[0]
    }
    act({ op: 'remove', list: 'Main', symbol: 'B' })
    // one press of ⌥↓ after the other: one step
    act({ op: 'move', list: 'Main', symbol: 'A', anchor: 'C', after: true })
    act({ op: 'move', list: 'Main', symbol: 'A', anchor: 'D', after: true })
    act({ op: 'remove', list: 'Main', symbol: 'C' })
    // the phone put C back, on top
    now = applyEdit(now, { op: 'add', list: 'Main', item: items('C')[0]!, above: [] })
    expect(brief(now)).toEqual(['Main: C D A'])
    expect(go('undo', 'Other')).toBeUndefined()
    expect(go('undo')).toBe('Main: A C D')
    now = applyEdit(now, { op: 'rename', list: 'Main', to: 'Mine' })
    steps.renamed((n) => (n === 'Main' ? 'Mine' : n))
    expect(go('undo', 'Mine')).toBe('Mine: A B C D')
    expect(go('undo', 'Mine')).toBeUndefined()
    expect(go('redo', 'Mine')).toBe('Mine: A C D')
    expect(go('redo', 'Mine')).toBe('Mine: C D A')
    steps.renamed(() => undefined)
    expect(go('undo', 'Mine')).toBeUndefined()
  })

  it('that could not be saved is the next one again', () => {
    const steps = new Steps()
    const e = { op: 'remove', list: 'Main', symbol: 'B' } as const
    steps.did(stepOf(e, lists[0]!.items)!)
    const now = applyEdit(lists, e)
    const step = steps.take('undo', 'Main', now)!
    steps.failed('undo', step)
    expect(steps.take('redo', 'Main', now)).toBeUndefined()
    expect(steps.take('undo', 'Main', now)).toBe(step)
  })
})

describe('the order of the rows', () => {
  it('a row dropped in a gap lands there; the gaps beside it change nothing', () => {
    const syms = ['A', 'B', 'C', 'D']
    for (let from = 0; from < 4; from++)
      for (let gap = 0; gap <= 4; gap++) {
        const e = moveTo('Main', items(...syms), from, gap)
        const want = syms.filter((_, i) => i !== from)
        want.splice(gap > from ? gap - 1 : gap, 0, syms[from]!)
        expect(brief(e ? applyEdit([list('Main', ...syms)], e) : [list('Main', ...syms)])).toEqual([`Main: ${want.join(' ')}`])
        expect(!e).toBe(gap === from || gap === from + 1)
      }
    expect(moveTo('Main', items(...syms), 0, -1)).toBeUndefined()
    expect(moveTo('Main', items(...syms), 3, 5)).toBeUndefined()
  })

  it('sorts by what the row shows, with what has no price yet last', () => {
    const q = (o: Partial<Quote>) => o as Quote
    const quotes: Record<string, Quote | undefined> = { A: q({ last: 10, prevClose: 20 }), B: q({ bid: 29, ask: 31, prevClose: 20 }), C: undefined, D: q({ last: 21, prevClose: 20, volume: 5 }) }
    expect(pricesOf(quotes.B)).toEqual({ last: 30, chg: 10, pct: 0.5 })
    const by = (col: 'pct' | 'last' | 'vol' | 'sym', dir: 'asc' | 'desc') => sortRows(items('A', 'B', 'C', 'D'), { by: col, dir }, (i, b) => sortValue(i, quotes[i.symbol], b)).map((i) => i.symbol).join('')
    expect(by('pct', 'desc')).toBe('BDAC')
    expect(by('pct', 'asc')).toBe('ADBC')
    expect(by('last', 'desc')).toBe('BDAC')
    expect(by('vol', 'desc')).toBe('DABC')
    expect(by('sym', 'desc')).toBe('DCBA')
  })
})
