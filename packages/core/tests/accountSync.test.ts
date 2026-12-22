import { afterEach, describe, expect, it } from 'vitest'
import { AccountStore, compareVersions, withFills } from '../src/account'
import { executedOf, orderStatus, orderStatusText } from '../src/orderStatus'
import type { Transport } from '../src/api/http'
import { mapOrder, TastyApi } from '../src/api/tasty'
import { Brokerage } from '../src/brokerage'

// Order-safety review, round 3: an account is not tradable until the resync
// of THIS stream connection landed (S4); order versions never lose a known
// fill, and conflicts do not refetch forever (S5).

const raw = (status: string, over: { at?: number; remaining?: string; filled?: string; quantity?: string } = {}) => ({
  id: 7,
  'account-number': 'A1',
  status,
  'order-type': 'Limit',
  'time-in-force': 'Day',
  price: '1',
  'updated-at': over.at,
  legs: [
    {
      'instrument-type': 'Equity',
      symbol: 'AAPL',
      quantity: over.quantity ?? '1',
      'remaining-quantity': over.remaining,
      action: 'Buy to Open',
      fills: over.filled ? [{ 'fill-price': '1', quantity: over.filled }] : []
    }
  ]
})

class Socket {
  static OPEN = 1
  readyState = 0
  onopen: ((e: unknown) => void) | null = null
  onmessage: ((e: { data: string }) => void) | null = null
  onerror: ((e: unknown) => void) | null = null
  onclose: ((e: unknown) => void) | null = null
  acked = false
  constructor() {
    setTimeout(() => {
      this.readyState = 1
      this.onopen?.({})
    }, 1)
  }
  send(t: string) {
    const m = JSON.parse(t)
    setTimeout(() => {
      this.onmessage?.({ data: JSON.stringify({ action: m.action, status: 'ok', value: m.value, 'request-id': m['request-id'] }) })
      if (m.action === 'connect') this.acked = true
    }, 1)
  }
  close() {
    if (this.readyState === 3) return
    this.readyState = 3
    this.onclose?.({})
  }
  order(o: unknown) {
    this.onmessage?.({ data: JSON.stringify({ type: 'Order', data: o }) })
  }
}

const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms))
const until = async (f: () => boolean, what = 'condition', ms = 3000) => {
  const t0 = Date.now()
  while (!f()) {
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`)
    await tick()
  }
}

let open: Brokerage | undefined
afterEach(() => {
  open?.stop()
  open = undefined
})

/** A synchronized one-account brokerage; `lives` holds each unanswered GET orders/live once `hold` is on. */
async function synced() {
  ;(globalThis as any).WebSocket ??= Socket
  const sockets: Socket[] = []
  const ctl = {
    hold: false,
    live: [] as unknown[],
    lives: [] as { ok(items?: unknown[]): void; fail(): void }[],
    /** answers GET orders/7 */
    single: (): unknown => {
      throw new Error('HTTP 503')
    },
    singles: 0
  }
  const transport = {
    async request(_m: string, path: string) {
      if (path === '/customers/me/accounts') return { data: { items: [{ account: { 'account-number': 'A1' }, 'authority-level': 'owner' }] } }
      if (path.endsWith('/balances')) return { data: {} }
      if (path.endsWith('/positions')) return { data: { items: [] } }
      if (path.endsWith('/orders/live')) {
        if (!ctl.hold) return { data: { items: ctl.live } }
        return new Promise((res, rej) => ctl.lives.push({ ok: (items = []) => res({ data: { items } }), fail: () => rej(new Error('HTTP 503')) }))
      }
      if (path.endsWith('/orders/7')) {
        ctl.singles++
        await tick(1)
        return { data: ctl.single() }
      }
      throw new Error(`no route ${path}`)
    },
    async accessToken() {
      return 't'
    },
    close() {}
  } as unknown as Transport
  const b = new Brokerage({
    env: 'mock',
    transport,
    streamerUrl: 'ws://fake',
    onStatus: () => {},
    onAccount: () => {},
    resyncRetryMs: 5,
    streamer: {
      createSocket: () => {
        const s = new Socket()
        sockets.push(s)
        return s as unknown as WebSocket
      }
    }
  })
  open = b
  await b.start()
  await until(() => !!sockets[0]?.acked && !b.store('A1').resyncInFlight && !b.accountUnavailable('A1'), 'the first sync')
  const reconnect = async () => {
    const n = sockets.length
    sockets.at(-1)!.close()
    await until(() => sockets.length > n && sockets.at(-1)!.acked, 'the reconnect')
  }
  return { b, ctl, reconnect, sockets, socket: () => sockets.at(-1)! }
}

describe('S4: tradable only after the resync of the current connection', () => {
  it('stays blocked from the disconnect until the resync after the ack lands', async () => {
    const { b, ctl, sockets, reconnect } = await synced()
    ctl.hold = true
    const p = reconnect()
    expect(sockets).toHaveLength(1)
    expect(b.accountUnavailable('A1')).toMatch(/stream/)
    await p
    expect(b.accountUnavailable('A1')).toMatch(/still loading its orders and positions/)
    ctl.lives[0].ok([raw('Live', { at: 1 })])
    await until(() => !b.accountUnavailable('A1'))
    expect(b.store('A1').workingOrders().map((o) => o.id)).toEqual(['7'])
  })

  it('a resync already running when the stream comes back does not count: the one after it does', async () => {
    const { b, ctl, reconnect } = await synced()
    ctl.hold = true
    void b.store('A1').resync() // asked for before the gap
    expect(ctl.lives).toHaveLength(1)
    await reconnect()
    ctl.lives[0].ok([])
    await until(() => ctl.lives.length === 2, 'the coalesced run')
    expect(b.accountUnavailable('A1')).toMatch(/still loading/)
    ctl.lives[1].ok([raw('Live', { at: 1 })])
    await until(() => !b.accountUnavailable('A1'))
    expect(b.store('A1').workingOrders()).toHaveLength(1)
  })

  it('a resync that lands while the stream is down again does not unblock the next connection', async () => {
    const { b, ctl, reconnect, socket } = await synced()
    ctl.hold = true
    await reconnect()
    socket().close()
    ctl.lives[0].ok([])
    await until(() => !b.store('A1').resyncInFlight)
    await until(() => ctl.lives.length === 2, 'the resync of the next connection')
    expect(b.accountUnavailable('A1')).toMatch(/still loading/)
    ctl.lives[1].ok([])
    await until(() => !b.accountUnavailable('A1'))
  })

  it('a failed resync stays blocked until a retry succeeds', async () => {
    const { b, ctl, reconnect } = await synced()
    ctl.hold = true
    await reconnect()
    ctl.lives[0].fail()
    await until(() => ctl.lives.length === 2, 'the retry')
    expect(b.accountUnavailable('A1')).toMatch(/did not load/)
    ctl.lives[1].ok([])
    await until(() => !b.accountUnavailable('A1'))
  })

  it('a connection that reports an error is blocked before its socket closes', async () => {
    const { b, socket } = await synced()
    socket().onerror?.({})
    expect(b.accountUnavailable('A1')).toMatch(/still loading|not connected/)
  })
})

describe('S5: execution evidence never goes backwards', () => {
  const store = () => {
    const s = new AccountStore('A1', new TastyApi({} as Transport), {} as never, () => [], () => {})
    return { s, put: (o: unknown) => s.apply({ type: 'Order', data: o }), leg: () => s.order('7')!.legs[0], sum: () => executedOf(s.order('7')!) }
  }

  for (const [name, a, b] of [
    ['equal', 100, 100],
    ['both missing', undefined, undefined],
    ['missing on the first', undefined, 100],
    ['missing on the second', 100, undefined],
    ['newer on the second', 100, 200]
  ] as const) {
    it(`a partial fill survives an unfilled copy (timestamps: ${name})`, () => {
      const { s, put, leg, sum } = store()
      put(raw('Live', { at: a, remaining: '0.5', filled: '0.5' }))
      put(raw('Live', { at: b, remaining: '1' }))
      expect(leg().remainingQuantity).toBe(0.5)
      expect(sum()).toBe(0.5)
      s.dispose()
    })
    it(`a partial fill is taken over an unfilled copy (timestamps: ${name})`, () => {
      const { s, put, leg, sum } = store()
      put(raw('Live', { at: a, remaining: '1' }))
      put(raw('Live', { at: b, remaining: '0.5', filled: '0.5' }))
      expect(leg().remainingQuantity).toBe(0.5)
      expect(sum()).toBe(0.5)
      s.dispose()
    })
  }

  it('fills known only from the remaining quantity count too', () => {
    const { s, put, leg } = store()
    put(raw('Live', { at: 100, remaining: '0.5' }))
    put(raw('Live', { at: 100, remaining: '1' }))
    expect(leg().remainingQuantity).toBe(0.5)
    s.dispose()
  })

  it('a cancel that lists no fills keeps the known ones; a fill seen on a losing version is added', () => {
    const { s, put, sum } = store()
    put(raw('Live', { at: 100, remaining: '0.5', filled: '0.5' }))
    put(raw('Cancelled', { at: 100, remaining: '0' }))
    expect(s.order('7')?.status).toBe('Cancelled')
    expect(sum()).toBe(0.5)
    put(raw('Live', { at: 100, remaining: '0.25', filled: '0.75' }))
    expect(s.order('7')?.status).toBe('Cancelled')
    expect(sum()).toBe(0.75)
    s.dispose()
  })

  it('two legs of the same name share what is on record, and none gets the other’s', () => {
    const o = mapOrder({ ...raw('Live'), legs: [1, 1].map((q) => ({ 'instrument-type': 'Equity', symbol: 'AAPL', action: 'Buy to Open', quantity: q, 'remaining-quantity': q, fills: [] })) })
    const read = (filled: number) => {
      const x = withFills(o, [{ leg: 'Buy to Open AAPL', filled }])
      return [orderStatus(x), ...x.legs.map((l) => l.remainingQuantity)]
    }
    expect(read(0)).toEqual(['Live', 1, 1])
    expect(read(1)).toEqual(['Live', 0, 1])
    expect(read(2)).toEqual(['Filled', 0, 0])
  })

  it('compareVersions: same status and time, more execution wins (orders and intent rows)', () => {
    const row = (filledQuantity?: number) => ({ status: 'Live', updatedAt: 1, filledQuantity })
    expect(compareVersions(row(4), row(3))).toBe('keep')
    expect(compareVersions(row(3), row(4))).toBe('take')
    expect(compareVersions({ status: 'Live', updatedAt: 1 }, { status: 'Live', filledQuantity: 4 })).toBe('take')
    expect(compareVersions(row(4), row(4))).toBe('take')
  })
})

describe('S5: a conflict is refetched ever more slowly and blocks the account until it is settled', () => {
  /** Cancelled is kept, Filled arrives at the same time; `answers`: what each read of the order says. */
  const cancelledOrFilled = async (answers: ('Cancelled' | 'Filled' | 'fail')[]) => {
    const { b, ctl, socket, reconnect } = await synced()
    const at = Date.now() // an old finished order would be pruned
    const of = { Cancelled: raw('Cancelled', { at, remaining: '1' }), Filled: raw('Filled', { at, remaining: '0', filled: '1' }) }
    ctl.single = () => {
      const a = answers[ctl.singles - 1] ?? 'fail'
      if (a === 'fail') throw new Error('HTTP 503')
      return of[a]
    }
    socket().order(of.Cancelled)
    expect(b.accountUnavailable('A1')).toBeUndefined()
    socket().order(of.Filled)
    expect(b.accountUnavailable('A1')).toMatch(/Order 7 .*both Cancelled and Filled/)
    return { b, ctl, socket, reconnect, of, order: () => b.store('A1').order('7')! }
  }

  it('Cancelled kept, Filled confirmed by two reads: settles to Filled with its fill', async () => {
    const { b, ctl, order } = await cancelledOrFilled(['Filled', 'Filled'])
    await until(() => !b.accountUnavailable('A1'))
    expect(ctl.singles).toBe(2)
    expect(order().status).toBe('Filled')
    expect(executedOf(order())).toBe(1)
  })

  it('two reads that agree on the kept Cancelled settle it, and the fill once seen stays', async () => {
    const { b, ctl, order } = await cancelledOrFilled(['Cancelled', 'Cancelled'])
    await until(() => !b.accountUnavailable('A1'))
    expect(ctl.singles).toBe(2)
    expect(order().status).toBe('Cancelled')
    expect(executedOf(order())).toBe(1)
  })

  it('reads that disagree slow down to a capped pace, and the account stays blocked', async () => {
    const flip = Array.from({ length: 50 }, (_, n) => (n % 2 ? 'Cancelled' : 'Filled') as 'Cancelled' | 'Filled')
    const { b, ctl, socket, of, order } = await cancelledOrFilled(flip)
    // waits of 5, 10, 20, 40, 80 and then 150 ms
    await tick(400)
    const reads = ctl.singles
    expect(reads).toBeGreaterThanOrEqual(3)
    expect(reads).toBeLessThanOrEqual(8)
    socket().order(of.Filled) // the same news again starts no second refetch
    await tick(400)
    expect(ctl.singles).toBeGreaterThan(reads)
    expect(ctl.singles).toBeLessThanOrEqual(reads + 3)
    expect(b.accountUnavailable('A1')).toMatch(/both Cancelled and Filled/)
    expect(executedOf(order())).toBe(1)
  })

  it('a disagreeing read starts the count again, also when it repeats the kept state', async () => {
    const { b, ctl, socket } = await synced()
    const kept = raw('In Flight', { at: 100 })
    const other = raw('Contingent', { at: 100 })
    const said: string[] = []
    ctl.single = () => {
      said.push(b.accountUnavailable('A1') ? 'open' : 'settled')
      return ctl.singles === 2 ? kept : other
    }
    socket().order(kept)
    socket().order(other)
    // other, kept, other: still open when the fourth read is made, which settles it
    await until(() => !b.accountUnavailable('A1'))
    expect(said).toEqual(['open', 'open', 'open', 'open'])
    expect(b.store('A1').order('7')?.status).toBe('Contingent')
  })

  it('one read and stream repeats of the same state do not settle it', async () => {
    const { b, ctl, socket, of } = await cancelledOrFilled(['Filled'])
    await until(() => ctl.singles >= 3)
    for (let n = 0; n < 3; n++) socket().order(of.Filled)
    expect(b.accountUnavailable('A1')).toMatch(/both Cancelled and Filled/)
  })

  it('while the reads of the order fail, two later resyncs that agree end the block', async () => {
    const { b, ctl, reconnect, of, order } = await cancelledOrFilled([])
    await until(() => ctl.singles >= 3)
    ctl.live = [of.Filled]
    await reconnect()
    await until(() => !b.store('A1').resyncInFlight)
    expect(b.accountUnavailable('A1')).toMatch(/both Cancelled and Filled/)
    await reconnect()
    await until(() => !b.accountUnavailable('A1'))
    expect(order().status).toBe('Filled')
  })

  it('reads that fail for long go on, and settle it once tastytrade answers again', async () => {
    const { b, ctl, order } = await cancelledOrFilled([...Array(7).fill('fail'), 'Filled', 'Filled'])
    await until(() => !b.accountUnavailable('A1'), 'the settlement', 5000)
    expect(ctl.singles).toBe(9)
    expect(order().status).toBe('Filled')
  })

  it('a newer version settles it', async () => {
    const { b, socket } = await synced()
    socket().order(raw('In Flight', { at: 100 }))
    socket().order(raw('Contingent', { at: 100 }))
    expect(b.accountUnavailable('A1')).toMatch(/both In Flight and Contingent/)
    socket().order(raw('Live', { at: 101 }))
    expect(b.accountUnavailable('A1')).toBeUndefined()
  })

  it('a refetch that confirms the kept version settles it; a repeat on the stream does not, and the read must be made after it', async () => {
    const { b, ctl, socket } = await synced()
    const kept = raw('In Flight', { at: 100 })
    ctl.single = () => kept
    socket().order(kept)
    socket().order(raw('Contingent', { at: 100 }))
    socket().order(kept)
    expect(b.accountUnavailable('A1')).toMatch(/both/)
    await until(() => !b.accountUnavailable('A1'))
    expect(ctl.singles).toBe(2)
  })

  it('a failed refetch is retried', async () => {
    const { b, ctl, socket } = await synced()
    const kept = raw('In Flight', { at: 100 })
    ctl.single = () => {
      if (ctl.singles < 2) throw new Error('HTTP 503')
      return kept
    }
    socket().order(kept)
    socket().order(raw('Contingent', { at: 100 }))
    await until(() => !b.accountUnavailable('A1'))
    expect(ctl.singles).toBe(2)
  })

  const store = () => {
    const s = new AccountStore('A1', new TastyApi({} as Transport), {} as never, () => [], () => {})
    return { s, put: (o: unknown) => s.apply({ type: 'Order', data: o }), read: (o: unknown) => s.observeOrder(mapOrder(o), s.readMark) }
  }

  it('an answer older than either conflicting version settles nothing', () => {
    const { s, put, read } = store()
    put(raw('In Flight')) // no timestamp: the other version's counts
    put(raw('Contingent', { at: 200 }))
    read(raw('In Flight', { at: 100 }))
    expect(s.unavailable).toMatch(/both/)
    put(raw('Live', { at: 150 }))
    expect(s.unavailable).toMatch(/both/)
    read(raw('Live', { at: 200 }))
    expect(s.unavailable).toBeUndefined()
    s.dispose()
  })

  it('two older reads that agree on the other state settle nothing', () => {
    const { s, put, read } = store()
    put(raw('In Flight'))
    put(raw('Contingent', { at: 200 }))
    read(raw('Contingent', { at: 100 }))
    read(raw('Contingent', { at: 100 }))
    expect(s.unavailable).toMatch(/both/)
    s.dispose()
  })

  it('M9: two reads that agree but are older than another read settle nothing', () => {
    const { s, put, read } = store()
    put(raw('In Flight'))
    put(raw('Contingent', { at: 200 }))
    read(raw('Contingent', { at: 300 }))
    read(raw('In Flight', { at: 200 }))
    read(raw('In Flight', { at: 200 }))
    expect(s.unavailable).toMatch(/both In Flight and Contingent/)
    read(raw('Contingent', { at: 300 }))
    expect(s.unavailable).toBeUndefined()
    expect(s.order('7')?.status).toBe('Contingent')
    s.dispose()
  })

  it('M9: the newest updated-at counts also when a later version came without one', () => {
    const { s, put, read } = store()
    put(raw('Routed', { at: 300 }))
    put(raw('In Flight'))
    put(raw('Contingent'))
    read(raw('Contingent', { at: 200 }))
    read(raw('Contingent', { at: 200 }))
    expect(s.unavailable).toMatch(/both In Flight and Contingent/)
    s.dispose()
  })

  it('a snapshot keeps a conflict about an order that finished over a day ago', () => {
    const { s, put } = store()
    const at = Date.now() - 25 * 3600_000
    put(raw('Cancelled', { at }))
    put(raw('Filled', { at }))
    s.snapshot()
    expect(s.unavailable).toMatch(/both Cancelled and Filled/)
    s.dispose()
  })

  it('a live list requested before the conflict does not remove the order or the conflict', async () => {
    const { b, ctl, socket } = await synced()
    socket().order(raw('In Flight', { at: 100 }))
    await tick(10)
    ctl.hold = true
    const p = b.store('A1').resync()
    socket().order(raw('Contingent', { at: 100 }))
    ctl.lives[0].ok([])
    await p
    expect(b.accountUnavailable('A1')).toMatch(/both In Flight and Contingent/)
  })
  it('M6, M8: a conflict outlives the removal of its order, and ends only by reads made since', async () => {
    const { b, ctl, socket } = await synced()
    const kept = raw('In Flight', { at: 100 })
    const store = b.store('A1')
    socket().order(kept)
    await tick(10)
    socket().order(raw('Contingent', { at: 100 }))
    const early = store.readMark
    await store.resync() // the live list has no orders
    expect(store.order('7')).toBeUndefined()
    expect(b.accountUnavailable('A1')).toMatch(/both In Flight and Contingent/)
    // asked for after the conflict but before the removal: settles it, and does not list the order again
    store.observeOrder(mapOrder(kept), early)
    expect(b.accountUnavailable('A1')).toBeUndefined()
    expect(store.order('7')).toBeUndefined()
    // asked for since: tastytrade still has it
    store.observeOrder(mapOrder(kept), store.readMark)
    expect(store.order('7')?.status).toBe('In Flight')
    expect(ctl.singles).toBeGreaterThan(0)
  })

  it('M7: an answer asked for before an order left the list, or older than what is known, does not bring it back', async () => {
    const { b, socket } = await synced()
    const store = b.store('A1')
    socket().order(raw('Live', { at: 100 }))
    await tick(10)
    const early = store.readMark
    await store.resync()
    store.observeOrder(mapOrder(raw('Live', { at: 100 })), early)
    store.observeOrder(mapOrder(raw('Live', { at: 200 }))) // no mark: nothing says when it was asked for
    expect(store.order('7')).toBeUndefined()
    store.observeOrder(mapOrder(raw('Live', { at: 100 })), store.readMark)
    expect(store.order('7')).toBeUndefined()
    socket().order(raw('Live', { at: 300 }))
    expect(store.order('7')?.status).toBe('Live')
  })

  it('M13: a read asked for before the latest complete resync never lists an order that resync left out', async () => {
    const { b, ctl, socket } = await synced()
    const store = b.store('A1')
    const live = raw('Live', { at: 100 })
    // known before, and gone twice
    socket().order(live)
    await tick(10)
    await store.resync()
    const between = store.readMark
    await store.resync()
    store.observeOrder(mapOrder(live), between)
    expect(store.order('7')).toBeUndefined()
    // never known
    store.observeOrder(mapOrder({ ...live, id: 8 }), between)
    expect(store.order('8')).toBeUndefined()
    expect(b.snapshot('A1').orders).toEqual([])
    // the answer arrives while the resync is out, and its list does not have the order
    const before = store.readMark
    ctl.hold = true
    const p = store.resync()
    store.observeOrder(mapOrder({ ...live, id: 9 }), before)
    ctl.lives.at(-1)!.ok([])
    await p
    expect(store.order('9')).toBeUndefined()
    // asked for since, or just created: listed
    store.observeOrder(mapOrder(live), store.readMark)
    store.upsertOrder(mapOrder({ ...live, id: 10 }))
    expect(b.snapshot('A1').orders.map((o) => o.id).sort()).toEqual(['10', '7'])
  })

  it('M14: a late read of an order that never was listed does not keep its acknowledgement or the stream from listing it', async () => {
    const { b, socket } = await synced()
    const store = b.store('A1')
    const early = store.readMark
    await store.resync()
    const live = raw('Live', { at: 100 })
    for (const id of [8, 9]) store.observeOrder(mapOrder({ ...live, id, 'updated-at': 200 }), early)
    expect(store.workingOrders()).toEqual([])
    store.upsertOrder(mapOrder({ ...live, id: 8 }))
    socket().order({ ...live, id: 9 })
    expect(store.workingOrders().map((o) => [o.id, o.updatedAt])).toEqual([['8', 200], ['9', 200]])
  })

  it('M14: an acknowledgement lists an order that left the list, unless it is known to be finished', async () => {
    const { b, socket } = await synced()
    const store = b.store('A1')
    const live = raw('Live', { at: 100 })
    const early = store.readMark
    socket().order(live)
    await tick(10)
    await store.resync()
    expect(store.order('7')).toBeUndefined()
    store.observeOrder(mapOrder({ ...live, id: 8, status: 'Filled', 'updated-at': 200 }), early)
    store.upsertOrder(mapOrder(live))
    store.upsertOrder(mapOrder({ ...live, id: 8 }))
    expect(store.workingOrders().map((o) => o.id)).toEqual(['7'])
  })
})

describe('M16: the status everyone sees comes from the reported one and what filled', () => {
  const leg = (quantity: number, filled: number) => ({ instrumentType: 'Equity' as const, symbol: `S${quantity}${filled}`, quantity, action: 'Buy to Open' as const, fills: filled ? [{ price: 1, quantity: filled }] : [] })
  const both = (v: Parameters<typeof orderStatus>[0]) => [orderStatus(v), orderStatusText(v)]

  it('is Filled only when every leg filled completely; a finished order keeps its own status beside its fill', () => {
    for (const status of ['Rejected', 'Cancelled', 'Partially Removed', 'Live']) {
      expect(both({ status, legs: [leg(2, 2), leg(1, 1)] })).toEqual(['Filled', 'Filled'])
      expect(both({ status, quantity: 2, filledQuantity: 2 })).toEqual(['Filled', 'Filled'])
      expect(both({ status, quantity: 2 })).toEqual([status, status])
    }
    expect(both({ status: 'Rejected', legs: [leg(2, 2), leg(1, 0)] })).toEqual(['Rejected', 'Rejected, 2 of 3 filled'])
    expect(both({ status: 'Cancelled', legs: [leg(2, 1), leg(2, 2)] })).toEqual(['Cancelled', 'Cancelled, 3 of 4 filled'])
    expect(both({ status: 'Rejected', quantity: 0.3, filledQuantity: 0.1 + 0.1 })).toEqual(['Rejected', 'Rejected, 0.2 of 0.3 filled'])
    expect(both({ status: 'Live', quantity: 2, filledQuantity: 1 })).toEqual(['Live', 'Live'])
    expect(both({ status: 'Filled' })).toEqual(['Filled', 'Filled'])
  })

  it('an order list keeps a fill known only from the status Filled, over a later rejection', () => {
    const s = new AccountStore('A1', {} as any, {} as any, () => [], () => {})
    s.apply({ type: 'Order', data: raw('Filled', { at: Date.now(), quantity: '2' }) })
    s.apply({ type: 'Order', data: raw('Rejected', { at: Date.now() + 1, quantity: '2' }) })
    expect(s.order('7')!.status).toBe('Rejected')
    expect(s.snapshot().orders[0].status).toBe('Filled')
  })
})
