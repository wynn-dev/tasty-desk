import { afterEach, describe, expect, it, vi } from 'vitest'
import { AccountStore, compareVersions, withFills, type OrderBook } from '../src/account'
import { executedOf, orderStatus, orderStatusText, wholeOrder } from '../src/orderStatus'
import { ApiError, type Transport } from '../src/api/http'
import { mapOrder, TastyApi } from '../src/api/tasty'
import { Brokerage } from '../src/brokerage'
import { orderWords } from '../src/orderWords'
import { workingOrders } from '../src/replaced'
import type { Order } from '../src/types'

// Order-safety review, round 3: an account is not tradable until the resync
// of THIS stream connection landed (S4); order versions never lose a known
// fill, and conflicts do not refetch forever (S5).

const raw = (status: string | undefined, over: { at?: number; remaining?: string; filled?: string; quantity?: string } = {}) => ({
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

/** tastytrade has no such order */
const gone = (): never => {
  throw new ApiError('Not found', 404)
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
    singles: 0,
    /** answers GET orders, once set */
    history: undefined as unknown[] | undefined,
    /** answers GET orders/<id> of any other order, and which were asked for */
    others: {} as Record<string, () => unknown>,
    asked: [] as string[]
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
      if (path.endsWith('/orders') && ctl.history) return { data: { items: ctl.history } }
      const id = path.split('/orders/')[1]
      if (id && ctl.others[id]) {
        ctl.asked.push(id)
        await tick(1)
        return { data: ctl.others[id]!() }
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
  // Of ten ordered, six remaining proves four fills. Zero may also mean the rest was cancelled.
  for (const [status, zero, six] of [
    [undefined, 0, 4],
    ['Unrecognized', 0, 4],
    ['Live', 10, 4],
    ['Cancel Requested', 10, 4],
    ['Cancelled', 0, 4],
    ['Rejected', 0, 4],
    ['Filled', 10, 10]
  ] as const)
    for (const [remaining, inferred] of [['0', zero], ['6', six]] as const)
      for (const filled of [undefined, '5'])
        it(`${status ?? 'no status'}, ${remaining} remaining, ${filled ?? 'no'} listed fills`, () => {
          const order = mapOrder(raw(status, { quantity: '10', remaining, filled }))
          expect(executedOf(order)).toBe(Math.max(inferred, Number(filled ?? 0)))
        })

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

  it('a read asked for once another one has arrived, before all of that one is in, counts after it: two that agree around it settle nothing', () => {
    const { s, put, read } = store()
    const [kept, other] = [raw('In Flight', { at: 100 }), raw('Contingent', { at: 100 })]
    put(kept)
    put(other)
    const first = s.readMark
    s.hearOrder(mapOrder(other), first)
    const second = s.readMark
    s.observeOrder(mapOrder(other), first)
    s.hearOrder(mapOrder(kept), second)
    s.observeOrder(mapOrder(kept), second)
    read(other)
    expect(s.unavailable).toMatch(/both In Flight and Contingent/)
    read(other)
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
    ctl.single = gone
    await store.resync() // the live list has no orders
    await until(() => !store.order('7'), 'the removal')
    expect(b.accountUnavailable('A1')).toMatch(/both In Flight and Contingent/)
    // asked for after the conflict but before the removal: settles nothing, and does not list the order again
    store.observeOrder(mapOrder(kept), early)
    expect(b.accountUnavailable('A1')).toMatch(/both In Flight and Contingent/)
    expect(store.order('7')).toBeUndefined()
    // asked for since: tastytrade still has it
    store.observeOrder(mapOrder(kept), store.readMark)
    expect(store.order('7')?.status).toBe('In Flight')
    expect(b.accountUnavailable('A1')).toBeUndefined()
    expect(ctl.singles).toBeGreaterThan(0)
  })

  it('M7: an answer asked for before an order left the list, or older than what is known, does not bring it back', async () => {
    const { b, ctl, socket } = await synced()
    const store = b.store('A1')
    socket().order(raw('Live', { at: 100 }))
    await tick(10)
    const early = store.readMark
    ctl.single = gone
    await store.resync()
    await until(() => !store.order('7'), 'the removal')
    store.observeOrder(mapOrder(raw('Live', { at: 100 })), early)
    store.observeOrder(mapOrder(raw('Live', { at: 200 }))) // no mark: nothing says when it was asked for
    expect(store.order('7')).toBeUndefined()
    expect(store.recordOf('7')!.notFound).toBe(true)
    store.observeOrder(mapOrder(raw('Live', { at: 100 })), store.readMark)
    expect(store.order('7')).toBeUndefined()
    socket().order(raw('Live', { at: 300 }))
    expect(store.order('7')?.status).toBe('Live')
    expect(store.recordOf('7')!.notFound).toBeUndefined()
  })

  it('M13: a read asked for before the latest complete resync never lists an order that resync left out', async () => {
    const { b, ctl, socket } = await synced()
    const store = b.store('A1')
    const live = raw('Live', { at: 100 })
    // known before, and gone twice
    socket().order(live)
    await tick(10)
    ctl.single = gone
    await store.resync()
    await until(() => !store.order('7'), 'the removal')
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
    ctl.others[9] = gone
    ctl.lives.at(-1)!.ok([])
    await p
    await until(() => !store.order('9'), 'the removal')
    // asked for since, or just created: listed
    store.observeOrder(mapOrder(live), store.readMark)
    store.upsertOrder(mapOrder({ ...live, id: 10 }))
    expect(b.snapshot('A1').orders.map((o) => o.id).sort()).toEqual(['10', '7'])
  })

  // By what was asked for and heard first, and never by the clock: that may stand still between the two, or be set back.
  for (const [clock, later] of [['in the same millisecond', 0], ['with the clock set back in between', -5000], ['a while later', 5000]] as const)
    it(`a resync whose list lacks an order asks for one the stream told before it was asked for, and not for one told since: ${clock}`, async () => {
      const { b, ctl, socket } = await synced()
      const store = b.store('A1')
      const now = vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000)
      const passes = () => now.mockReturnValue(Date.now() + later)
      try {
        socket().order(raw('Live', { at: 100 }))
        passes()
        ctl.hold = true
        const done = store.resync()
        passes()
        socket().order({ ...raw('Live', { at: 100 }), id: 8 })
        ctl.lives.at(-1)!.ok([])
        await done
        expect(store.workingOrders().map((o) => [o.id, orderStatusText(o)])).toEqual([['7', 'Live, unconfirmed'], ['8', 'Live']])
      } finally {
        now.mockRestore()
      }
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
    const { b, ctl, socket } = await synced()
    const store = b.store('A1')
    const live = raw('Live', { at: 100 })
    const early = store.readMark
    socket().order(live)
    await tick(10)
    ctl.single = gone
    await store.resync()
    await until(() => !store.order('7'), 'the removal')
    store.observeOrder(mapOrder({ ...live, id: 8, status: 'Filled', 'updated-at': 200 }), early)
    store.upsertOrder(mapOrder(live))
    store.upsertOrder(mapOrder({ ...live, id: 8 }))
    expect(store.workingOrders().map((o) => o.id)).toEqual(['7'])
    // 8 never was on the list, so nothing took it off: it is listed, as finished.
    expect(store.order('8')?.status).toBe('Filled')
  })
})

describe('a complete list of live orders that leaves one out', () => {
  const at = (status: string, id: number, from?: number) => ({ ...raw(status, { at: status === 'Live' ? 100 : Date.now(), remaining: status === 'Filled' ? '0' : '1' }), id, 'replaces-order-id': from, 'price-effect': 'Debit' })
  const fails = (): never => {
    throw new Error('HTTP 503')
  }
  /** what an app shows as working */
  const working = (b: Brokerage) => workingOrders({ orders: b.snapshot('A1').orders, intents: [] }).map((o) => `${o.id} ${orderStatusText(o)}`)
  /** the orders that hold back what is sent in their symbol */
  const held = (b: Brokerage) => b.store('A1').uncertainIn('AAPL').map((o) => o.id)
  const settled = (b: Brokerage) => until(() => !held(b).length, 'the answers')
  /** 11 works, as the stream told, and with `to` was changed to 12. Nothing is answered about either yet. */
  const told = async (to = true) => {
    const x = await synced()
    x.socket().order(at('Live', 11))
    if (to) x.socket().order(at('Live', 12, 11))
    await tick(10)
    expect(working(x.b)).toEqual([to ? '12 Live' : '11 Live'])
    x.ctl.others = { 11: fails, 12: fails }
    x.ctl.live = to ? [at('Live', 11)] : []
    return x
  }

  for (const [what, answer, shown] of [
    ['works', () => at('Live', 11), ['11 Live']],
    ['filled', () => at('Filled', 11), []],
    ['was cancelled', () => at('Cancelled', 11), []],
    ['is unknown to tastytrade', gone, []]
  ] as const)
    it(`has that order asked for: it ${what}`, async () => {
      const { b, ctl } = await told(false)
      await b.store('A1').resync()
      // however often it fails, and whatever the next lists say
      await until(() => ctl.asked.length > 2, 'more reads')
      await b.store('A1').resync()
      expect(working(b)).toEqual(['11 Live, unconfirmed'])
      expect(held(b)).toEqual(['11'])
      ctl.others[11] = answer
      await settled(b)
      expect(working(b)).toEqual([...shown])
      const n = ctl.asked.length
      await tick(40)
      expect(ctl.asked).toHaveLength(n)
      // One that ended or is gone is asked for no more.
      if (!shown.length) await b.store('A1').resync()
      await tick(20)
      expect(ctl.asked).toHaveLength(n)
    })

  for (const [what, answer, shown] of [
    ['works', () => at('Live', 12, 11), ['12 Live']],
    ['filled', () => at('Filled', 12, 11), []],
    ['was rejected while nobody heard it', () => at('Rejected', 12, 11), ['11 Live']],
    ['is unknown to tastytrade', gone, ['11 Live']]
  ] as const)
    it(`although it took the place of one that the list has: it ${what}. Both are shown until then, that one as unconfirmed`, async () => {
      const { b, ctl } = await told()
      const seen = new Set<string>()
      const watch = () => seen.add(working(b).join())
      const off = vi.spyOn(b.store('A1') as any, 'emit').mockImplementation(watch)
      await b.store('A1').resync()
      await until(() => ctl.asked.length > 1, 'more reads')
      expect(working(b)).toEqual(['12 Live, unconfirmed', '11 Live'])
      expect(held(b)).toEqual(['12'])
      ctl.others[12] = answer
      await settled(b)
      off.mockRestore()
      expect(working(b)).toEqual([...shown])
      expect([...seen]).toEqual([...new Set(['12 Live, unconfirmed,11 Live', shown.join()])])
      expect(new Set(ctl.asked)).toEqual(new Set(['12']))
      // The next such list has it asked for again, and changes nothing.
      await b.store('A1').resync()
      await settled(b)
      expect(working(b)).toEqual([...shown])
    })

  it('is not made certain by a history, and what such a one or a newer list says of it counts', async () => {
    const { b, ctl } = await told()
    await b.store('A1').resync()
    // asked for before the list was there
    const early = b.store('A1').readMark
    await b.store('A1').resync()
    b.store('A1').observeOrder(mapOrder(at('Live', 12, 11)), early)
    expect(working(b)).toEqual(['12 Live, unconfirmed', '11 Live'])
    // both are left out
    ctl.live = []
    await b.store('A1').resync()
    expect(working(b)).toEqual(['12 Live, unconfirmed', '11 Live, unconfirmed'])
    expect(held(b)).toEqual(['11', '12'])
    // both are there
    ctl.live = [at('Live', 11), at('Live', 12, 11)]
    await b.store('A1').resync()
    expect(working(b)).toEqual(['12 Live'])
    expect(held(b)).toEqual([])
  })

  it('may be from a scan, unless its history has the end of that order', async () => {
    const { b, ctl } = await told()
    ctl.history = []
    await b.scanOrders('A1', '2026-12-22')
    expect(held(b)).toEqual(['12'])
    expect(working(b)).toEqual(['12 Live, unconfirmed', '11 Live'])
    ctl.others[12] = () => at('Live', 12, 11)
    await settled(b)
    const n = ctl.asked.length
    ctl.history = [at('Rejected', 12, 11)]
    await b.scanOrders('A1', '2026-12-22')
    expect(held(b)).toEqual([])
    expect(working(b)).toEqual(['11 Live'])
    expect(ctl.asked).toHaveLength(n)
  })

  it('after several changes: the last one is asked for', async () => {
    const { b, ctl, socket } = await told()
    socket().order(at('Cancelled', 12, 11))
    socket().order(at('Live', 13, 12))
    await tick(10)
    ctl.others[13] = fails
    await b.store('A1').resync()
    expect(working(b)).toEqual(['13 Live, unconfirmed'])
    ctl.others[13] = () => at('Live', 13, 12)
    await settled(b)
    expect(working(b)).toEqual(['13 Live'])
    expect(new Set(ctl.asked)).toEqual(new Set(['13']))
  })

  it('after a reconnect: an order that ended meanwhile goes after one read', async () => {
    const { b, ctl, reconnect } = await told(false)
    ctl.others[11] = () => at('Cancelled', 11)
    await reconnect()
    await until(() => ctl.asked.length > 0, 'a read')
    await settled(b)
    expect(working(b)).toEqual([])
    expect(b.store('A1').order('11')?.status).toBe('Cancelled')
    await tick(20)
    expect(ctl.asked).toEqual(['11'])
  })

  it('has a waiting exit of a bracket asked for as well', async () => {
    const { b, ctl, socket } = await told(false)
    const exit = { ...at('Live', 21), status: 'Contingent', 'complex-order-id': 5, 'complex-order-tag': 'OTOCO::stop-loss-order' }
    socket().order(exit)
    await tick(10)
    ctl.live = [at('Live', 11)]
    ctl.others[21] = fails
    await b.store('A1').resync()
    expect(working(b)).toEqual(['21 Contingent, unconfirmed', '11 Live'])
    ctl.others[21] = () => exit
    await settled(b)
    expect(working(b)).toEqual(['21 Contingent', '11 Live'])
  })

  it('of which many ended at once has four asked for at a time', async () => {
    const { b, ctl, socket } = await told(false)
    const ids = Array.from({ length: 30 }, (_, i) => 100 + i)
    for (const id of ids) socket().order(at('Live', id))
    await tick(20)
    let most = 0
    const api = (b as any).api as TastyApi
    const read = api.order.bind(api)
    let out = 0
    api.order = async (...a) => {
      most = Math.max(most, ++out)
      return read(...a).finally(() => out--)
    }
    ctl.live = [at('Live', 11)]
    for (const id of ids) ctl.others[id] = () => at('Filled', id)
    await b.store('A1').resync()
    expect(held(b)).toHaveLength(ids.length)
    await settled(b)
    expect(working(b)).toEqual(['11 Live'])
    expect(most).toBe(4)
    expect(ctl.asked.sort()).toEqual(ids.map(String))
  })

  it('is not settled by any row of the history that says it works, but by the stream, and by its end from anywhere', async () => {
    for (const settles of ['the stream', 'its end']) {
      const { b, ctl, socket } = await told()
      const store = b.store('A1')
      await store.resync()
      const held12 = () => (expect(working(b)).toEqual(['12 Live, unconfirmed', '11 Live']), expect(held(b)).toEqual(['12']))
      const ends = settles === 'its end'
      // twice: the first may differ from what was known, which only a read settles, and the second agrees with it
      for (const price of ends ? ['1.50', '1.50'] : [undefined, undefined]) {
        ctl.history = [at('Live', 11), { ...at('Live', 12, 11), ...(price && { price }) }]
        await b.todayOrders('A1')
        held12()
        await b.scanOrders('A1', '2026-12-22')
        for (const o of ctl.history) store.observeOrder(mapOrder(o), store.readMark, true)
        held12()
      }
      const n = ctl.asked.length
      await until(() => ctl.asked.length > n, 'another read')
      if (ends) ctl.history = [at('Rejected', 12, 11)]
      if (ends) await b.todayOrders('A1')
      else socket().order({ ...at('Live', 12, 11), 'updated-at': 200 })
      await settled(b)
      expect(working(b)).toEqual([ends ? '11 Live' : '12 Live'])
    }
  })

  it('is not settled by a report without a status, nor by the history after it', async () => {
    const { b, ctl, socket } = await told()
    const store = b.store('A1')
    await store.resync()
    socket().order({ ...at('Live', 12, 11), status: 'Unrecognized', 'updated-at': 200 })
    await until(() => store.order('12')?.updatedAt === 200, 'the report')
    for (const updated of [200, 300]) {
      store.observeOrder(mapOrder({ ...at('Live', 12, 11), 'updated-at': updated }), store.readMark, true)
      expect(held(b)).toEqual(['12'])
    }
    ctl.others[12] = () => ({ ...at('Live', 12, 11), 'updated-at': 300 })
    await settled(b)
    expect(working(b)).toEqual(['12 Live'])
  })

  it('does not outrank what is heard while that order is asked for', async () => {
    const { b, ctl, socket } = await told(false)
    let n = 0
    ctl.others[11] = () => {
      if (++n === 1) socket().order({ ...at('Live', 11), price: '2', 'updated-at': 200 })
      return gone()
    }
    await b.store('A1').resync()
    await until(() => n === 1 && b.store('A1').order('11')?.price === 2, 'the change')
    // that is what settles it, and no answer that was on its way
    await tick(20)
    expect(working(b)).toEqual(['11 Live'])
    expect(held(b)).toEqual([])
    expect(n).toBe(1)
  })

  it('counts for nothing when it leaves none out, or is older than the report of that order', async () => {
    const { b, ctl, socket } = await told()
    const store = b.store('A1')
    // the old one's end is late
    ctl.live = [at('Live', 11), at('Live', 12, 11)]
    await store.resync()
    expect(working(b)).toEqual(['12 Live'])
    // the change is heard while the list is on its way
    ctl.hold = true
    const p = store.resync()
    socket().order(at('Live', 13, 12))
    ctl.lives.at(-1)!.ok(ctl.live)
    await p
    expect(working(b)).toEqual(['13 Live'])
    expect(held(b)).toEqual([])
    expect(ctl.asked).toEqual([])
  })

  it('leaves another doubt about an order as it is, and one that was replaced stays so', async () => {
    const { b, ctl, socket } = await told()
    socket().order({ ...at('Live', 11), editable: true })
    await tick(10)
    ctl.live = [at('Live', 12, 11)]
    ctl.others[11] = gone
    await b.store('A1').resync()
    await until(() => ctl.asked.length > 1, 'more reads')
    expect(held(b)).toEqual(['11'])
    expect(working(b)).toEqual(['12 Live'])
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

describe('an order whose reports disagree is uncertain until a full read asked for since', () => {
  const OPTION = 'AAPL  300118C00100000'
  const leg = (symbol: string, over = {}) => ({ 'instrument-type': symbol === 'AAPL' ? 'Equity' : 'Equity Option', symbol, action: 'Buy to Open', quantity: '1', 'remaining-quantity': '1', fills: [], ...over })
  const both = (over = {}) => ({ ...raw('Live', { at: 100 }), 'price-effect': 'Debit', legs: [leg('AAPL'), leg(OPTION)], ...over })
  const store = () => {
    const asked: string[] = []
    const s = new AccountStore('A1', new TastyApi({} as Transport), {} as never, () => [], () => {})
    s.onUnclear = (id) => asked.push(id)
    return {
      s,
      asked,
      tell: (o: unknown) => s.apply({ type: 'Order', data: o }),
      read: (o: unknown, asOf = s.readMark) => s.observeOrder(mapOrder(o), asOf),
      why: () => s.order('7')!.uncertain
    }
  }

  it('asks once for a previously read order whose last stream report omitted its status', () => {
    const { s, asked, tell, read } = store()
    read(both())
    const end = both({ status: undefined, 'updated-at': 200, legs: [leg('AAPL', { 'remaining-quantity': '0' }), leg(OPTION, { 'remaining-quantity': '0' })] })
    tell({ ...end, 'updated-at': 99 })
    expect(asked).toEqual([])
    expect(s.unclear('7')).toBe(false)
    tell(end)
    tell(end)
    const [pending] = JSON.parse(JSON.stringify(s.snapshot().orders))
    expect(pending.status).toBeUndefined()
    expect(orderStatusText(pending)).toBe('Status unknown, unconfirmed')
    expect(executedOf(pending)).toBe(0)
    expect(asked).toEqual(['7'])
    read({ ...end, status: 'Cancelled' })
    expect(s.unclear('7')).toBe(false)
    expect(s.order('7')?.status).toBe('Cancelled')
    s.dispose()
  })

  it.each([
    ['leaves out a leg', { 'updated-at': 200, legs: [leg('AAPL')] }, `one leaves out Buy to Open ${OPTION}`],
    ['is for less of a leg', { 'updated-at': 200, legs: [leg('AAPL', { quantity: '0.5', 'remaining-quantity': '0.5' }), leg(OPTION)] }, 'Buy to Open AAPL is for 0.5 in one and 1 in another'],
    ['has another type of a leg', { 'updated-at': 200, legs: [leg('AAPL', { 'instrument-type': 'Future' }), leg(OPTION)] }, 'Buy to Open AAPL is Equity in one and Future in another'],
    ['is dated before and leaves out a leg', { 'updated-at': 50, legs: [leg('AAPL')] }, `one leaves out Buy to Open ${OPTION}`],
    ['is dated before and is for less of a leg', { 'updated-at': 50, legs: [leg('AAPL', { quantity: '0.5', 'remaining-quantity': '0.5' }), leg(OPTION)] }, 'Buy to Open AAPL is for 0.5 in one and 1 in another'],
    ['has another price at the same moment', { price: '2' }, 'they differ in the price'],
    ['can no longer be changed, at the same moment', { editable: true }, 'they differ in whether it can be changed']
  ])('a report that %s', (_name, over, why) => {
    const { s, asked, tell, read, why: now } = store()
    tell(both())
    const early = s.readMark
    tell(both(over))
    expect(now()).toBe(why)
    expect(s.unclear('7')).toBe(true)
    expect(asked).toEqual(['7'])
    expect(s.uncertainIn(OPTION).map((o) => o.id)).toEqual(['7'])
    // Neither the stream nor an answer to an earlier request ends it.
    tell(both({ 'updated-at': 300 }))
    read(both({ 'updated-at': 300 }), early)
    expect(now()).toBeTruthy()
    read(both({ 'updated-at': 300 }))
    expect(now()).toBeUndefined()
    expect(s.unclear('7')).toBe(false)
    expect(s.uncertainIn(OPTION)).toEqual([])
    s.dispose()
  })

  it('a report without a leg takes nothing back of what that leg filled', () => {
    const { s, tell } = store()
    const ten = (over: object) => leg('AAPL', { quantity: '10', ...over })
    tell(both({ legs: [ten({ 'remaining-quantity': '6', fills: [{ 'fill-price': '1', quantity: '4' }] })] }))
    tell(both({ status: 'Cancelled', 'updated-at': 200, legs: [] }))
    expect(s.order('7')).toMatchObject({ status: 'Cancelled', legs: [], uncertain: expect.any(String), missingLegs: [{ symbol: 'AAPL', quantity: 10, filled: 4 }] })
    expect(executedOf(wholeOrder(s.order('7')!))).toBe(4)
    s.dispose()
  })

  it.each([
    ['under the action tastytrade reported', [['Sell to Close', 2]], 2],
    ['under both names of the same leg, once', [['Sell', 2], ['Sell to Close', 2]], 2],
    ['under both names of the same leg, the most of them', [['Sell', 1], ['Sell to Close', 2]], 2],
    ['of another leg not at all', [['Buy to Close', 2]], 0]
  ] as const)('what a left-out leg sent as Sell filled is found %s', (_name, record, filled) => {
    const o = { ...mapOrder(raw('Cancel Requested')), legs: [], uncertain: 'one leaves out Sell /ESH7', missingLegs: [{ action: 'Sell', symbol: '/ESH7', instrumentType: 'Future', quantity: 5 }] } as Order
    const whole = wholeOrder(withFills(o, record.map(([action, n]) => ({ leg: `${action} /ESH7`, filled: n }))))
    expect(executedOf(whole)).toBe(filled)
    expect(orderWords(whole)).toBe(`SELL ${5 - filled} /ESH7`)
  })

  it('stays uncertain while reports have less of a leg than one of any date did', () => {
    const { s, tell, read, why } = store()
    const of3 = (at: number) => both({ 'updated-at': at, legs: [leg('AAPL', { quantity: '3', 'remaining-quantity': '3' }), leg(OPTION)] })
    tell(both())
    tell(of3(50))
    read(both({ 'updated-at': 200 }))
    expect(why()).toBe('Buy to Open AAPL is for 1 in one and 3 in another')
    read(of3(300))
    expect(why()).toBeUndefined()
    s.dispose()
  })

  it('may be of each type its leg was reported with', () => {
    const { s, tell, read } = store()
    const types = () => [...s.order('7')!.legs, ...(s.order('7')!.missingLegs ?? [])].map((l) => l.instrumentType).sort()
    tell(both())
    tell(both({ 'updated-at': 200, legs: [leg('AAPL', { 'instrument-type': 'Future' }), leg(OPTION)] }))
    expect(types()).toEqual(['Equity', 'Equity Option', 'Future'])
    tell(both({ 'updated-at': 300 }))
    expect(types()).toEqual(['Equity', 'Equity Option', 'Future'])
    read(both({ 'updated-at': 400 }))
    expect(types()).toEqual(['Equity', 'Equity Option'])
    s.dispose()
  })

  it('does not go back to a status of the same moment as a later report that left out a leg', () => {
    const { s, tell } = store()
    const at = (when: number, status: string, over = {}) => both({ 'updated-at': when, status, ...over })
    tell(at(100, 'Replace Requested'))
    tell(at(200, 'Replace Requested', { legs: [leg('AAPL')] }))
    tell(at(200, 'Live'))
    expect(s.order('7')!.status).toBe('Replace Requested')
    tell(at(300, 'Live'))
    expect(s.order('7')!.status).toBe('Live')
    s.dispose()
  })

  it('stays in the group it was ever in, and in that of the order it replaced', () => {
    const { s, tell } = store()
    const child = (over = {}) => both({ id: 8, 'updated-at': 200, ...over })
    tell(both({ 'complex-order-id': 5 }))
    tell(child({ 'replaces-order-id': 7 }))
    tell(child({ 'updated-at': 300 }))
    expect([s.groupIdOf('8'), [...s.lineage('8').keys()], s.recordOf('8')?.complexOrderId]).toEqual(['5', ['8', '7'], undefined])
    s.dispose()
  })

  it('keeps the latest report that names every leg, and never fills one in', () => {
    const { s, tell } = store()
    tell({ ...both(), legs: [leg('AAPL')] })
    tell(both({ 'updated-at': 200 }))
    expect(s.order('7')!.legs.map((l) => l.symbol)).toEqual(['AAPL', OPTION])
    tell({ ...both({ status: 'Filled', 'updated-at': 300 }), legs: [leg('AAPL', { 'remaining-quantity': '0', fills: [{ 'fill-price': '1', quantity: '1' }] })] })
    // It says the order ended, so that is what is kept: with what it leaves out, and holding what the leg is in.
    expect(s.order('7')).toMatchObject({ status: 'Filled', uncertain: `one leaves out Buy to Open ${OPTION}`, legs: [{ symbol: 'AAPL' }], missingLegs: [{ symbol: OPTION, quantity: 1 }] })
    expect(s.order('7')!.legs).toHaveLength(1)
    expect([s.openOrders(), s.uncertainIn(OPTION).map((o) => o.id)]).toEqual([[], ['7']])
    s.dispose()
  })

  it.each([
    ['says the same', {}, undefined],
    ['is from before it was cancelled', { status: 'Live' }, undefined, { status: 'Cancel Requested' }],
    ['has another price', { price: '2' }, 'they differ in the price'],
    ['is further along', { status: 'Cancel Requested' }, 'the last answer, dated before another report, says it is now Cancel Requested'],
    ["can't be read", { status: undefined }, "the last answer can't be read (status)"]
  ])('an answer asked for now, but dated before the last report, that %s', (_name, over, why, record: { status?: string } = {}) => {
    const { s, asked, tell, read, why: now } = store()
    tell(both({ ...record, 'updated-at': 200 }))
    const before = s.order('7')!
    read(both(over))
    expect([now(), asked]).toEqual([why, why ? ['7'] : []])
    // Its own version replaces nothing.
    expect({ ...s.order('7')!, localAt: 0 }).toEqual({ ...before, uncertain: why, missingLegs: undefined, localAt: 0 })
    // A dated answer that says it all ends the doubt; the stream says nothing about that.
    tell(both({ ...record, 'updated-at': 200 }))
    expect(now()).toBe(why)
    read(both({ ...record, 'updated-at': 200 }))
    expect(now()).toBeUndefined()
    s.dispose()
  })

  it('has ended once one said so, and is not clear until a full read asked for since', () => {
    const { s, tell, read, why } = store()
    const ended = { status: 'Filled', 'updated-at': 200, legs: [leg('AAPL', { 'remaining-quantity': '0' }), leg(OPTION, { 'remaining-quantity': '0' })] }
    tell(both())
    tell(both({ ...ended, legs: ended.legs.slice(0, 1) }))
    // A slow part of tastytrade can still say Live, without saying as of when, or as of later.
    for (const at of [undefined, 200, 300]) read(both({ 'updated-at': at }))
    expect([s.order('7')!.status, s.openOrders()]).toEqual(['Filled', []])
    expect(why()).toBe(`one leaves out Buy to Open ${OPTION}`)
    read(both(ended))
    expect([why(), s.order('7')!.status, s.openOrders()]).toEqual([undefined, 'Filled', []])
    tell(both({ ...ended, price: '2' }))
    expect(why()).toBe('they differ in the price')
    expect([s.openOrders(), s.uncertainIn('AAPL').map((o) => o.id)]).toEqual([[], ['7']])
    s.dispose()
  })

  it('is still listed, to be cancelled, when a list lacks it', async () => {
    const { b, ctl, socket } = await synced()
    const store = b.store('A1')
    socket().order(both())
    await tick(10)
    socket().order(both({ 'updated-at': 200, legs: [leg('AAPL')] }))
    await tick(10)
    const before = store.readMark
    await store.resync() // the live list has no orders
    expect(b.snapshot('A1').orders.map((o) => o.id)).toEqual(['7'])
    // Only a read asked for since that list says what it is.
    store.observeOrder(mapOrder(both({ 'updated-at': 300 })), before)
    expect(store.order('7')!.uncertain).toBeTruthy()
    store.observeOrder(mapOrder(both({ 'updated-at': 300 })), store.readMark)
    expect(store.order('7')!.uncertain).toBeUndefined()
    ctl.single = gone
    await store.resync()
    await until(() => !store.order('7'), 'the removal')
    expect(b.snapshot('A1').orders).toEqual([])
  })

  it('an answer asked for before a later status does not undo it, also when only the answer names every leg', () => {
    const { s, tell, read, why } = store()
    tell(both())
    const early = s.readMark
    tell(both({ status: 'Cancel Requested', legs: [leg('AAPL')] }))
    read(both(), early)
    expect([s.order('7')!.status, why()]).toEqual(['Cancel Requested', `one leaves out Buy to Open ${OPTION}`])
    // Asked for since, and Live again: a conflict, which takes two more that agree.
    for (let i = 0; i < 2; i++) {
      read(both())
      expect([s.order('7')!.status, s.unclear('7')]).toEqual(['Cancel Requested', true])
    }
    read(both())
    expect([s.order('7')!.status, s.unclear('7')]).toEqual(['Live', false])
    s.dispose()
  })

  it('a read asked for earlier does not replace one asked for since with the same version of it', () => {
    const { s, read } = store()
    const [first, second] = [s.readMark, s.readMark]
    const { 'time-in-force': _, ...without } = both()
    read(without, first)
    expect(s.order('7')!.timeInForce).toBeUndefined()
    read(both(), second)
    read(without, first) // a scan merges the answers it had once more when it is complete
    expect(s.order('7')!.timeInForce).toBe('Day')
    // Asked for since, it is what tastytrade says now.
    read(without)
    expect(s.order('7')!.timeInForce).toBeUndefined()
    s.dispose()
  })

  it('Live with nothing left to fill is Filled once a read asked for since says so, or tastytrade itself does', () => {
    const all = { legs: [leg('AAPL', { 'remaining-quantity': '0' })] }
    for (const [how, over] of [['read', {}], ['tell', { status: 'Filled' }]] as const) {
      const { s, asked, tell, read, ...is } = store()
      const early = s.readMark
      tell(both(all))
      read(both(all), early)
      expect([orderStatus(s.order('7')!), is.why(), asked, s.openOrders().length]).toEqual(['Live', 'one says Live with nothing left to fill', ['7'], 1])
      how === 'read' ? read(both({ ...all, ...over })) : tell(both({ ...all, ...over }))
      expect([orderStatus(s.order('7')!), s.openOrders()]).toEqual(['Filled', []])
      s.dispose()
    }
  })

  it('a later report with another price is news, and one that leaves out the group is not', () => {
    const { s, asked, tell, why } = store()
    tell(both({ 'complex-order-id': 5 }))
    tell(both({ 'updated-at': 200, price: '2' }))
    expect([why(), asked, s.order('7')!.price, s.order('7')!.complexOrderId]).toEqual([undefined, [], 2, '5'])
    s.dispose()
  })
})

describe.each(['with a date', 'without one'])('a position is not current after a fill until a newer report or a read (%s) has it', (reads) => {
  const T0 = Date.parse('2026-12-23T15:00:00Z')
  const iso = (s: number) => new Date(T0 + s * 1000).toISOString()
  const position = (symbol: string, quantity: unknown, at: number, over = {}) => ({ 'account-number': 'A1', symbol, 'instrument-type': 'Equity', quantity, 'quantity-direction': 'Long', multiplier: 1, 'close-price': '10', 'updated-at': iso(at), ...over })
  /** Sells to close, `filled` as [quantity, seconds], of 100 of each symbol. */
  const sale = (filled: [number, number][], symbols = ['AAPL'], id = 7) => {
    const left = 100 - filled.reduce((a, [q]) => a + q, 0)
    const fills = filled.map(([q, at]) => ({ 'fill-price': '10', quantity: String(q), 'filled-at': iso(at) }))
    return {
      ...raw(left ? 'Live' : 'Filled', { at: T0 + (filled.at(-1)?.[1] ?? 0) * 1000 }),
      id,
      legs: symbols.map((symbol) => ({ 'instrument-type': 'Equity', symbol, quantity: '100', 'remaining-quantity': String(left), action: 'Sell to Close', fills }))
    }
  }

  /** 100 AAPL and 100 MSFT, read ten seconds before any fill. `broker.items` is what a read answers. */
  async function holding(fills?: OrderBook) {
    vi.useFakeTimers({ now: T0 - 10_000 })
    const broker = { items: [position('AAPL', '100', -60), position('MSFT', '100', -60)] as unknown[], orders: [] as unknown[], reads: 0, read: undefined as undefined | (() => Promise<unknown>) }
    const t = {
      async request(_m: string, path: string, opts?: { query?: Record<string, unknown> }) {
        if (path.endsWith('/orders/live')) return { data: { items: broker.orders } }
        if (opts?.query?.['include-closed-positions']) return { data: { items: [] } }
        if (!path.endsWith('/positions')) return { data: {} }
        broker.reads++
        const answer = (await (broker.read ? broker.read() : { data: { items: broker.items } })) as { data: { items?: Record<string, unknown>[] } }
        return reads === 'with a date' ? answer : { data: { items: answer.data.items?.map((p) => ({ ...p, 'updated-at': undefined })) } }
      }
    } as unknown as Transport
    const published: string[] = []
    const says = (s: { positions: { symbol: string; quantity: number; stale?: boolean }[] }) => s.positions.map((p) => `${p.quantity} ${p.symbol}${p.stale ? ' stale' : ''}`).join(', ')
    const store = new AccountStore('A1', new TastyApi(t), { resolveTyped: async (s: string) => ({ streamerSymbol: s }) } as any, () => [], (s) => published.push(says(s)))
    if (fills) store.fills = fills
    await store.resync()
    await vi.advanceTimersByTimeAsync(10_000)
    broker.reads = 0
    const order = (o: unknown) => store.apply({ type: 'Order', data: o as any })
    const reports = (p: unknown) => store.apply({ type: 'CurrentPosition', data: p as any })
    return { store, broker, order, reports, published, shows: () => says(store.snapshot()) }
  }
  afterEach(() => vi.useRealTimers())

  it('goes away when the report that it closed is missed', async () => {
    const { broker, order, published, shows } = await holding()
    broker.items = [position('MSFT', '100', -60)]
    order(sale([[100, 0]]))
    expect(shows()).toBe('100 AAPL stale, 100 MSFT')
    await vi.advanceTimersByTimeAsync(2000)
    expect(published).toEqual(['100 AAPL, 100 MSFT', '100 AAPL stale, 100 MSFT', '100 MSFT'])
    await vi.advanceTimersByTimeAsync(600_000)
    expect(broker.reads).toBe(1)
  })

  it('is not read again when its report comes, before the fill or after it', async () => {
    for (const first of ['position', 'order']) for (const [quantity, left] of [['0', '100 MSFT'], ['40', '40 AAPL, 100 MSFT']]) {
      const { broker, order, reports, shows } = await holding()
      const both = [() => reports(position('AAPL', quantity, 0)), () => order(sale([[quantity === '0' ? 100 : 60, 0]]))]
      for (const f of first === 'order' ? both.reverse() : both) f()
      expect(shows()).toBe(left)
      await vi.advanceTimersByTimeAsync(600_000)
      expect([shows(), broker.reads]).toEqual([left, 0])
    }
  })

  it('a read that is behind the report that it closed does not bring it back', async () => {
    const { broker, order, reports, shows } = await holding()
    order(sale([[60, 0], [40, 0.01]]))
    reports(position('AAPL', '40', 0.02))
    reports(position('AAPL', '0', 0.03))
    expect(shows()).toBe('100 MSFT')
    broker.items = [position('AAPL', '40', 0.02), position('MSFT', '100', -60)] // the first read is behind
    await vi.advanceTimersByTimeAsync(1500)
    expect([shows(), broker.reads]).toEqual(['100 MSFT', 1])
    broker.items = [position('MSFT', '100', -60)]
    await vi.advanceTimersByTimeAsync(600_000)
    expect([shows(), broker.reads]).toEqual(['100 MSFT', 2])
  })

  it.each([
    [40, '100 MSFT', '100 MSFT'],
    [20, '20 AAPL stale, 100 MSFT', '20 AAPL, 100 MSFT']
  ])('nor does one that has the first of two fills of one moment undo the second, of %i', async (last, first, then) => {
    const { broker, order, reports, shows } = await holding()
    const left = String(40 - last)
    order(sale([[60, 0], [last, 0]]))
    reports(position('AAPL', '40', 0))
    reports(position('AAPL', left, 0))
    broker.items = [position('AAPL', '40', 0), position('MSFT', '100', -60)]
    await vi.advanceTimersByTimeAsync(1500)
    expect([shows(), broker.reads]).toEqual([first, 1])
    broker.items = [...(last === 40 ? [] : [position('AAPL', left, 0)]), position('MSFT', '100', -60)]
    await vi.advanceTimersByTimeAsync(600_000)
    expect([shows(), broker.reads]).toEqual([then, 2])
  })

  it.each([
    [40, '100 MSFT', ''],
    [20, '20 AAPL, 100 MSFT', '20 AAPL']
  ])('nor does the first read to do so more than a minute after the report, of %i', async (last, first, then) => {
    const { broker, order, reports, shows } = await holding()
    const left = last === 40 ? [] : [position('AAPL', '20', 0)]
    order(sale([[60, 0], [last, 0]]))
    reports(position('AAPL', '40', 0))
    reports(position('AAPL', String(40 - last), 0))
    broker.items = [...left, position('MSFT', '100', -60)]
    await vi.advanceTimersByTimeAsync(60_000)
    expect([shows(), broker.reads]).toEqual([first, 1])
    order(sale([[60, 60], [40, 60]], ['MSFT'], 8))
    reports(position('MSFT', '40', 60))
    reports(position('MSFT', '0', 60))
    broker.items = [position('AAPL', '40', 0)]
    await vi.advanceTimersByTimeAsync(1500)
    expect([shows(), broker.reads]).toEqual([then && `${then} stale`, 2])
    broker.items = left
    await vi.advanceTimersByTimeAsync(600_000)
    expect([shows(), broker.reads]).toEqual([then, 3])
  })

  it('one just opened in two fills stays when the first read does not have it yet', async () => {
    const { broker, order, reports, shows } = await holding()
    order(sale([[60, 0], [40, 0]], ['TSLA']))
    reports(position('TSLA', '60', 0))
    reports(position('TSLA', '100', 0))
    await vi.advanceTimersByTimeAsync(1500)
    expect([shows(), broker.reads]).toEqual(['100 TSLA stale, 100 AAPL, 100 MSFT', 1])
    broker.items = [...broker.items, position('TSLA', '100', 0)]
    await vi.advanceTimersByTimeAsync(600_000)
    expect([shows(), broker.reads]).toEqual(['100 AAPL, 100 MSFT, 100 TSLA', 2])
  })

  it('nor does one for a fill in another symbol', async () => {
    const { broker, order, reports, shows } = await holding()
    order(sale([[100, 0]]))
    reports(position('AAPL', '0', 0.02))
    order(sale([[60, 0.1]], ['MSFT'], 8)) // its report is missed
    broker.items = [position('AAPL', '100', -60), position('MSFT', '40', 0.1)]
    await vi.advanceTimersByTimeAsync(1500)
    expect([shows(), broker.reads]).toEqual(['40 MSFT', 1])
    broker.items = [position('MSFT', '40', 0.1)]
    await vi.advanceTimersByTimeAsync(600_000)
    expect([shows(), broker.reads]).toEqual(['40 MSFT', 2])
  })

  it.each([
    ['held', position('AAPL', '40', 0.95), '40 AAPL stale, 100 MSFT', '40 AAPL, 100 MSFT'],
    ['closed', position('AAPL', '0', 0.95), '100 MSFT', '100 MSFT'],
    ['just opened', position('TSLA', '100', 0.95), '100 AAPL, 100 MSFT, 100 TSLA stale', '100 AAPL, 100 MSFT, 100 TSLA']
  ])('stays %s as reported right before a read for another symbol that does not have it yet', async (_name, report, first, then) => {
    const { broker, order, reports, shows } = await holding()
    const sorted = () => shows().split(', ').sort((a, b) => a.split(' ')[1]!.localeCompare(b.split(' ')[1]!)).join(', ')
    order(sale([[60, 0]], ['MSFT'], 8))
    await vi.advanceTimersByTimeAsync(950)
    reports(report)
    // The one before, dated as the report: only when it was heard tells them apart.
    broker.items = [position('AAPL', '100', 0.95), position('MSFT', '100', 0.1)]
    await vi.advanceTimersByTimeAsync(100)
    expect([sorted(), broker.reads]).toEqual([first, 1])
    broker.items = [...(report.symbol === 'AAPL' ? [] : [position('AAPL', '100', -60)]), ...(report.quantity === '0' ? [] : [report]), position('MSFT', '100', 0.1)]
    await vi.advanceTimersByTimeAsync(600_000)
    expect([sorted(), broker.reads]).toEqual([then, 2])
  })

  it('whose report can not be read is what the first read of that same version says', async () => {
    for (const over of [{ quantity: undefined }, { 'quantity-direction': undefined }]) {
      const { store, broker, reports, shows } = await holding()
      broker.items = [position('AAPL', '40', 0), position('MSFT', '100', -60)]
      reports(position('AAPL', '100', -1)) // also with a readable one right before it
      reports(position('AAPL', '40', 0, over))
      await vi.advanceTimersByTimeAsync(500)
      expect([shows(), store.positionClaims('AAPL'), broker.reads]).toEqual(['40 AAPL, 100 MSFT', [40], 1])
    }
  })

  /**
   * 100 were held when the last report of them came. What a read then does, by one rule: when it contradicts the last
   * readable report (another quantity, or the position left out with no later fill known) and isn't dated later, what was
   * reported stays, not current, and is read again; what the reads still say a minute after the first that did is believed.
   * How soon after the report it was asked for makes no difference. A read without a date is as one dated the same.
   * An unreadable report is never the one compared with: the first full read settles it. Chosen, both as before this rule:
   * A. a read dated before a held one never replaces it, as the later date is the better word: after the minute only the mark goes;
   * B. a read dated before an unreadable report does not settle it: that would let a send through on an older position.
   */
  it.each(
    `report     | asked for | dated  | says | at once   | 30 s on   | 10 min on
     40         | within 1s | before | 40   | 40        | 40        | 40
     40         | within 1s | before | 100  | 40 stale  | 40 stale  | 40          (A)
     40         | within 1s | same   | 40   | 40        | 40        | 40
     40         | within 1s | same   | 100  | 40 stale  | 40 stale  | 100
     40         | within 1s | after  | 40   | 40        | 40        | 40
     40         | within 1s | after  | 100  | 100       | 100       | 100
     40         | within 1s | -      | none | 40 stale  | 40 stale  | none
     40         | later     | before | 40   | 40        | 40        | 40
     40         | later     | before | 100  | 40 stale  | 40 stale  | 40          (A)
     40         | later     | same   | 40   | 40        | 40        | 40
     40         | later     | same   | 100  | 40 stale  | 40 stale  | 100
     40         | later     | after  | 40   | 40        | 40        | 40
     40         | later     | after  | 100  | 100       | 100       | 100
     40         | later     | -      | none | 40 stale  | 40 stale  | none
     closed     | within 1s | before | 100  | none      | none      | 100
     closed     | within 1s | same   | 100  | none      | none      | 100
     closed     | within 1s | after  | 100  | 100       | 100       | 100
     closed     | within 1s | -      | none | none      | none      | none
     closed     | later     | before | 100  | none      | none      | 100
     closed     | later     | same   | 100  | none      | none      | 100
     closed     | later     | after  | 100  | 100       | 100       | 100
     closed     | later     | -      | none | none      | none      | none
     unreadable | within 1s | before | 100  | 100 stale | 100 stale | 100 stale   (B)
     unreadable | within 1s | before | 40   | 100 stale | 100 stale | 100 stale   (B)
     unreadable | within 1s | same   | 100  | 100       | 100       | 100
     unreadable | within 1s | same   | 40   | 40        | 40        | 40
     unreadable | within 1s | after  | 100  | 100       | 100       | 100
     unreadable | within 1s | after  | 40   | 40        | 40        | 40
     unreadable | within 1s | -      | none | none      | none      | none
     unreadable | later     | before | 100  | 100 stale | 100 stale | 100 stale   (B)
     unreadable | later     | before | 40   | 100 stale | 100 stale | 100 stale   (B)
     unreadable | later     | same   | 100  | 100       | 100       | 100
     unreadable | later     | same   | 40   | 40        | 40        | 40
     unreadable | later     | after  | 100  | 100       | 100       | 100
     unreadable | later     | after  | 40   | 40        | 40        | 40
     unreadable | later     | -      | none | none      | none      | none`
      .split('\n')
      .slice(1)
      .map((row) => row.replace(/\(.\)/, '').split('|').map((c) => c.trim()))
      .filter(([, , dated]) => reads === 'with a date' || (dated !== 'before' && dated !== 'after'))
  )('last report %s, read asked for %s, dated %s, says %s: shows %s, then %s, then %s', async (report, asked, dated, says, ...expected) => {
    const { store, broker, reports, shows } = await holding()
    const aapl = () => (shows().includes('AAPL') ? shows().split(' AAPL')[0] + (shows().includes('AAPL stale') ? ' stale' : '') : 'none')
    broker.read = async () => Promise.reject(new Error('HTTP 503')) // until the read of this row
    reports(position('AAPL', report === 'closed' ? '0' : report === 'unreadable' ? undefined : report, 0))
    await vi.advanceTimersByTimeAsync(asked === 'later' ? 1200 : 500)
    broker.read = undefined
    broker.items = [...(says === 'none' ? [] : [position('AAPL', says, { before: -1, same: 0, after: 1 }[dated!]!)]), position('MSFT', '100', -60)]
    await store.resync()
    broker.reads = 0
    const seen = [aapl()]
    await vi.advanceTimersByTimeAsync(30_000)
    seen.push(aapl())
    await vi.advanceTimersByTimeAsync(570_000)
    seen.push(aapl())
    expect(seen).toEqual(expected)
    // Settled at once: nothing more to ask.
    if (new Set(expected).size === 1 && !expected[0]!.includes('stale')) expect(broker.reads).toBe(0)
  })

  it('shows once it is opened again, by its report or, when that is missed, by a read', async () => {
    for (const missed of [false, true]) {
      const { broker, order, reports, shows } = await holding()
      order(sale([[100, 0]]))
      reports(position('AAPL', '0', 0.02))
      await vi.advanceTimersByTimeAsync(300)
      broker.items = [position('AAPL', '50', 0.32), position('MSFT', '100', -60)]
      order(sale([[50, 0.3]], ['AAPL'], 8))
      if (!missed) reports(position('AAPL', '50', 0.32))
      await vi.advanceTimersByTimeAsync(1000)
      // Without a date the read may be from before it was closed: that takes the minute.
      const waits = missed && reads === 'without one'
      expect(shows().includes('50 AAPL')).toBe(!waits)
      await vi.advanceTimersByTimeAsync(600_000)
      expect([shows().split(', ').sort(), broker.reads]).toEqual([['100 MSFT', '50 AAPL'], waits ? 6 : 1])
    }
  })

  it('is settled while another symbol keeps filling, and that one once it stops', async () => {
    const { broker, order, reports, shows } = await holding()
    order(sale([[100, 0]], ['MSFT'], 8)) // its report is missed
    const fills: [number, number][] = []
    for (let i = 0; i < 20; i++) {
      fills.push([2, i * 0.3])
      order(sale(fills))
      reports(position('AAPL', String(98 - 2 * i), i * 0.3))
      broker.items = [position('AAPL', String(98 - 2 * i), i * 0.3)]
      await vi.advanceTimersByTimeAsync(300)
      if (i === 3) expect([shows(), broker.reads]).toEqual(['92 AAPL', 1])
    }
    // Once a second at most, for 20 fills in six seconds.
    await vi.advanceTimersByTimeAsync(600_000)
    expect([shows(), broker.reads]).toEqual(['60 AAPL', 5])
  })

  it('comes back when the reads still list it a minute after the report that it closed', async () => {
    const { broker, order, reports, shows } = await holding()
    order(sale([[60, 0], [40, 0.01]]))
    reports(position('AAPL', '0', 0.03))
    broker.items = [position('AAPL', '40', 0.02), position('MSFT', '100', -60)]
    await vi.advanceTimersByTimeAsync(50_000)
    expect(shows()).toBe('100 MSFT')
    await vi.advanceTimersByTimeAsync(600_000)
    expect(shows()).toBe('40 AAPL, 100 MSFT')
  })

  it('is not settled by a report from before the fill, nor by one of the moment of two fills', async () => {
    const { broker, order, reports, shows } = await holding()
    broker.items = []
    order(sale([[60, 0], [40, 0]]))
    reports(position('AAPL', '100', -1))
    expect(shows()).toBe('100 AAPL stale, 100 MSFT')
    reports(position('AAPL', '40', 0))
    expect(shows()).toBe('40 AAPL stale, 100 MSFT')
    // That report may be the later word: the reads have to say so for a minute.
    await vi.advanceTimersByTimeAsync(60_000)
    expect(shows()).toBe('40 AAPL stale')
    await vi.advanceTimersByTimeAsync(10_000)
    expect(shows()).toBe('')
  })

  it('is not settled by a report of the first of two fills made just after the second', async () => {
    // One order that fills twice 10 ms apart, or two orders that fill in the same millisecond; the report that it closed is missed.
    for (const [second, later, id] of [[[[60, 0], [40, 0.01]], 0.02, 7], [[[40, 0]], 0, 8]] as [[number, number][], number, number][]) {
      const { broker, order, reports, shows } = await holding()
      broker.items = [position('MSFT', '100', -60)]
      order(sale([[60, 0]]))
      reports(position('AAPL', '40', later))
      expect(shows()).toBe('40 AAPL, 100 MSFT')
      order(sale(second, ['AAPL'], id))
      expect(shows()).toBe('40 AAPL stale, 100 MSFT')
      await vi.advanceTimersByTimeAsync(60_000)
      expect(shows()).toBe('40 AAPL stale, 100 MSFT')
      await vi.advanceTimersByTimeAsync(3600_000)
      expect([shows(), broker.reads]).toEqual(['100 MSFT', 6])
    }
  })

  it('is settled by the report of the last fill when the one before was well earlier', async () => {
    const { broker, order, reports, shows } = await holding()
    order(sale([[60, 0]]))
    reports(position('AAPL', '40', 0.02))
    order(sale([[60, 0], [40, 5]]))
    expect(shows()).toBe('40 AAPL stale, 100 MSFT')
    reports(position('AAPL', '0', 5.02))
    await vi.advanceTimersByTimeAsync(600_000)
    expect([shows(), broker.reads]).toEqual(['100 MSFT', 0])
  })

  it('is not settled by a read asked for before the fill, and that one does not bring it back later', async () => {
    const { store, broker, order, shows } = await holding()
    let answer!: (d: unknown) => void
    broker.read = () => new Promise((r) => (answer = r))
    const before = broker.items
    const resync = store.resync()
    order(sale([[100, 0]]))
    broker.read = undefined
    broker.items = [position('MSFT', '100', -60)]
    const late = answer
    await vi.advanceTimersByTimeAsync(1000)
    expect(shows()).toBe('100 MSFT')
    late({ data: { items: before } })
    await resync
    expect(shows()).toBe('100 MSFT')

    const b = await holding()
    b.broker.read = () => new Promise((r) => (answer = r))
    const read = b.store.resync()
    b.order(sale([[100, 0]]))
    answer({ data: { items: b.broker.items } })
    await read
    expect(b.shows()).toBe('100 AAPL stale, 100 MSFT')
  })

  it.each([[60, '40 AAPL', '40'], [100, '', undefined]])('of which only the reports have a date, not the reads, is what the reads say after a minute (%s of 100 sold, its report missed)', async (sold, left, read) => {
    const { broker, order, reports, shows } = await holding()
    reports(position('AAPL', '100', -5))
    broker.items = read ? [position('AAPL', read, 0, { 'updated-at': undefined })] : []
    // The close is later than the report by its fill, so the read without it is the news.
    order(sale([[sold, 0]]))
    await vi.advanceTimersByTimeAsync(1500)
    expect(shows()).toBe(read ? '100 AAPL stale' : '')
    if (read) await vi.advanceTimersByTimeAsync(58_000)
    expect(shows()).toBe(read ? '100 AAPL stale' : '')
    await vi.advanceTimersByTimeAsync(600_000)
    expect([shows(), broker.reads]).toEqual([left, read ? 6 : 1])
  })

  it('is not what an older report says that comes after a read', async () => {
    const { store, broker, order, reports, shows } = await holding()
    broker.items = [position('AAPL', '40', 0.1)]
    order(sale([[60, 0]]))
    reports(position('AAPL', '40', 0.1))
    await store.resync()
    reports(position('AAPL', '100', -5))
    await vi.advanceTimersByTimeAsync(600_000)
    expect(shows()).toBe('40 AAPL')
  })

  it('nor what the first report of two close fills says, that late', async () => {
    const { broker, order, reports, shows } = await holding()
    broker.items = [position('AAPL', '40', 0.6)]
    order(sale([[30, 0], [30, 0.5]]))
    reports(position('AAPL', '40', 0.6))
    await vi.advanceTimersByTimeAsync(1500)
    expect(shows()).toBe('40 AAPL')
    reports(position('AAPL', '70', 0.1))
    await vi.advanceTimersByTimeAsync(600_000)
    expect([shows(), broker.reads]).toEqual(['40 AAPL', 1])
  })

  it('nor what that one says when it is repeated', async () => {
    const { broker, order, reports, shows } = await holding()
    reports(position('AAPL', '100', -5))
    order(sale([[20, -0.3], [40, -0.1]]))
    reports(position('AAPL', '80', -0.2))
    reports(position('AAPL', '40', 0))
    broker.items = [position('AAPL', '40', 0)]
    await vi.advanceTimersByTimeAsync(2000)
    expect([shows(), broker.reads]).toEqual(['40 AAPL', 1])
    reports(position('AAPL', '80', -0.2))
    await vi.advanceTimersByTimeAsync(600_000)
    expect([shows(), broker.reads]).toEqual(['40 AAPL', 1])
  })

  it('is what the reads without a date say after a minute, also when it filled again meanwhile', async () => {
    const { broker, order, reports, shows } = await holding()
    reports(position('AAPL', '100', -5))
    order(sale([[60, 0]]))
    broker.items = [position('AAPL', '40', 0, { 'updated-at': undefined })]
    await vi.advanceTimersByTimeAsync(40_000)
    order(sale([[60, 0], [20, 40]]))
    broker.items = [position('AAPL', '20', 40, { 'updated-at': undefined })]
    await vi.advanceTimersByTimeAsync(20_000)
    expect(shows()).toBe('100 AAPL stale')
    await vi.advanceTimersByTimeAsync(15_000)
    expect(shows()).toBe('20 AAPL')
  })

  it('one reported without its contract size while a read is out gets the size from that read', async () => {
    const { store, broker, reports } = await holding()
    const call = (over = {}) => position('SPY   270115C00670000', '2', 0, { 'instrument-type': 'Equity Option', multiplier: undefined, ...over })
    let answer!: (d: unknown) => void
    broker.read = () => new Promise((r) => (answer = r))
    const resync = store.resync()
    reports(call())
    answer({ data: { items: [...broker.items, call({ multiplier: 100 })] } })
    await resync
    expect(store.snapshot().positions.map((p) => [p.quantity, p.multiplier])).toContainEqual([2, 100])
  })

  it('is read again, ever more slowly, while a read fails or dates it before the fill, which never clears it', async () => {
    const { broker, order, shows } = await holding()
    const bad: (() => Promise<unknown>)[] = [async () => Promise.reject(new Error('HTTP 503')), async () => ({ data: {} }), async () => ({ data: { items: [{ ...position('AAPL', '5', 9), 'account-number': 'B2' }] } }), async () => ({ data: { items: [position('AAPL', '100', -60), position('MSFT', '100', -60)] } })]
    order(sale([[60, 0]]))
    if (reads === 'without one') bad[3] = bad[0]! // it can't say it is from before
    for (const [i, wait] of [1000, 2000, 4000, 8000].entries()) {
      broker.read = bad[i]
      await vi.advanceTimersByTimeAsync(wait)
      expect([shows(), broker.reads]).toEqual(['100 AAPL stale, 100 MSFT', i + 1])
    }
    broker.read = undefined
    broker.items = [position('AAPL', '40', 0)]
    await vi.advanceTimersByTimeAsync(16_000)
    expect([shows(), broker.reads]).toEqual(['40 AAPL', 5])
  })

  it('is taken as read a minute after the fill, also when tastytrade never dates it later', async () => {
    const { broker, order, shows } = await holding()
    broker.items = [position('AAPL', '40', -60)]
    order(sale([[60, 0]]))
    await vi.advanceTimersByTimeAsync(600_000)
    expect([shows(), broker.reads]).toEqual(['40 AAPL', reads === 'with a date' ? 6 : 1])
  })

  it('takes one read for several fills, also of the legs of a spread and of the orders of a bracket', async () => {
    const { broker, order, shows } = await holding()
    broker.items = []
    order(sale([[30, 0]]))
    await vi.advanceTimersByTimeAsync(300)
    order(sale([[30, 0], [70, 0.3]]))
    order({ ...sale([[50, 0.3]], ['MSFT', 'AAPL'], 8), 'complex-order-id': 9 })
    order({ ...sale([[50, 0.3]], ['MSFT'], 10), 'complex-order-id': 9 })
    expect(shows()).toBe('100 AAPL stale, 100 MSFT stale')
    await vi.advanceTimersByTimeAsync(600_000)
    expect([shows(), broker.reads]).toEqual(['', 1])
  })

  it('counts a fill first seen in the answer to our own send, in a read of the order or in a list', async () => {
    for (const how of ['ack', 'read', 'list']) {
      const { store, broker, shows } = await holding()
      const o = mapOrder(sale([[100, 0]]))
      if (how === 'ack') store.upsertOrder(o)
      else if (how === 'read') store.observeOrder(o, store.readMark)
      else {
        broker.orders = [sale([[100, 0]])]
        await store.resync()
      }
      expect([how, shows()]).toEqual([how, '100 AAPL stale, 100 MSFT'])
      broker.items = [position('MSFT', '100', -60)]
      await vi.advanceTimersByTimeAsync(1000)
      expect([how, shows()]).toEqual([how, '100 MSFT'])
    }
  })

  it('after a restart: a fill from while the server was down counts, one it knew of is in the first read', async () => {
    const { store, order } = await holding()
    order(sale([[60, 0]]))
    const again = async (orders: unknown[]) => {
      const x = await holding(store.fills)
      x.broker.orders = orders
      await x.store.resync()
      x.broker.reads = 0
      return x
    }
    const known = await again([sale([[60, 0]])])
    expect(known.shows()).toBe('100 AAPL, 100 MSFT')
    const missed = await again([sale([[60, 0], [40, 5]])])
    expect(missed.shows()).toBe('100 AAPL stale, 100 MSFT')
    missed.broker.items = []
    await vi.advanceTimersByTimeAsync(1000)
    expect([missed.shows(), missed.broker.reads]).toEqual(['', 1])
  })

  it('says so of one whose report has no readable quantity or direction, and reads until it knows', async () => {
    for (const over of [{ quantity: undefined }, { quantity: 'n/a' }, { 'quantity-direction': undefined }]) {
      const { broker, reports, shows } = await holding()
      broker.read = async () => Promise.reject(new Error('HTTP 503'))
      reports(position('AAPL', '40', 0, over))
      expect(shows()).toBe('100 AAPL stale, 100 MSFT')
      await vi.advanceTimersByTimeAsync(1000)
      expect(shows()).toBe('100 AAPL stale, 100 MSFT')
      broker.read = undefined
      broker.items = [position('AAPL', undefined, 0)]
      await vi.advanceTimersByTimeAsync(2000)
      expect(shows()).toBe('100 AAPL stale')
      broker.items = []
      await vi.advanceTimersByTimeAsync(4000)
      expect(shows()).toBe('')
    }
    const { reports, shows } = await holding()
    reports(position('AAPL', 'n/a', 0))
    reports(position('AAPL', '40', 1))
    expect(shows()).toBe('40 AAPL, 100 MSFT')
  })

  it('stops reading once the session ends', async () => {
    const { store, broker, order } = await holding()
    order(sale([[100, 0]]))
    store.dispose()
    await vi.advanceTimersByTimeAsync(600_000)
    expect(broker.reads).toBe(0)
  })
})
