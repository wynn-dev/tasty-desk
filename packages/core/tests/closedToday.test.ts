import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AccountStore } from '../src/account'
import { TastyApi } from '../src/api/tasty'
import type { Transport } from '../src/api/http'
import { Brokerage } from '../src/brokerage'
import { closedToday } from '../src/pnl'

// What a position closed today realized stays in the account's day, and never makes it a position.

const NOW = Date.parse('2026-12-22T18:00:00Z')
const pos = (quantity: number, at: number, over: Record<string, unknown> = {}) => ({
  'account-number': 'A1', symbol: 'MSFT', 'instrument-type': 'Equity', quantity: String(quantity), 'quantity-direction': quantity ? 'Long' : 'Zero', multiplier: 1,
  'average-open-price': '410', 'close-price': '410', 'created-at': '2026-12-01T15:00:00Z', 'updated-at': NOW + at, 'realized-day-gain': '40', 'realized-day-gain-effect': 'Credit', 'realized-day-gain-date': '2026-12-22', ...over
})

let open: unknown[]
/** the rows that only the read of closed positions has; undefined: it fails */
let closed: unknown[] | undefined
let reads: number
const stores: AccountStore[] = []
async function started() {
  const t = {
    async request(_: string, path: string, opts: { query?: Record<string, unknown> } = {}) {
      if (path.endsWith('/balances')) return { data: {} }
      if (!path.endsWith('/positions')) return { data: { items: [] } }
      if (!opts.query?.['include-closed-positions']) return { data: { items: open } }
      reads++
      if (!closed) throw new Error('HTTP 503')
      return { data: { items: [...open, ...closed] } }
    },
    accessToken: async () => 't',
    close() {}
  } as unknown as Transport
  const store = new AccountStore('A1', new TastyApi(t), { resolveTyped: async (symbol: string) => ({ symbol, streamerSymbol: symbol }) } as never, () => [], () => {})
  stores.push(store)
  await store.resync()
  await vi.advanceTimersByTimeAsync(0)
  return store
}
const day = (s: AccountStore) => closedToday(s.snapshot().closedToday)
const flat = (s: AccountStore) => {
  expect(s.snapshot().positions).toEqual([])
  expect(s.positionList()).toEqual([])
  expect(new Set(s.positionClaims('MSFT'))).toEqual(new Set([0]))
  expect(s.unavailable).toBeUndefined()
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOW })
  open = []
  closed = []
  reads = 0
})
afterEach(() => {
  for (const s of stores.splice(0)) s.dispose()
  vi.useRealTimers()
})

describe('a position closed today', () => {
  it('keeps its gain once after the report, a full reload and a restart, and is no position', async () => {
    open = [pos(1, 0, { 'realized-day-gain': '30' })]
    const s = await started()
    expect(day(s)).toEqual({ gain: 0, known: true })
    open = []
    closed = [pos(0, 1000)]
    s.apply({ type: 'CurrentPosition', data: pos(0, 1000) } as never)
    expect(day(s)).toEqual({ gain: 40, known: true })
    flat(s)
    await s.resync()
    await vi.advanceTimersByTimeAsync(0)
    expect(day(s)).toEqual({ gain: 40, known: true })
    flat(s)
    const again = await started()
    expect(day(again)).toEqual({ gain: 40, known: true })
    flat(again)
  })

  it('keeps it when no report of the close came and only a read has it gone', async () => {
    open = [pos(1, 0)]
    const s = await started()
    open = []
    closed = [pos(0, 1000, { 'realized-day-gain-effect': 'Debit' })]
    vi.setSystemTime(NOW + 120_000)
    for (let i = 0; i < 2; i++) {
      await s.resync()
      await vi.advanceTimersByTimeAsync(0)
    }
    expect(day(s)).toEqual({ gain: -40, known: true })
    flat(s)
  })

  it('keeps it when it was opened and closed between two reads and neither report came', async () => {
    const s = await started()
    expect(day(s)).toEqual({ gain: 0, known: true })
    closed = [pos(0, 1000)]
    for (const [i, action] of ['Buy to Open', 'Sell to Close'].entries())
      s.apply({
        type: 'Order',
        data: {
          id: i + 1, 'account-number': 'A1', status: 'Filled', 'order-type': 'Market', 'time-in-force': 'Day',
          legs: [{ symbol: 'MSFT', 'instrument-type': 'Equity', quantity: 1, action, 'remaining-quantity': 0, fills: [{ quantity: 1, 'fill-price': 100 + i * 40, 'filled-at': new Date(NOW).toISOString() }] }]
        }
      } as never)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(day(s)).toEqual({ gain: 40, known: true })
    flat(s)
  })

  it('a read that is behind the report does not take its place', async () => {
    open = [pos(1, 0)]
    const s = await started()
    open = []
    closed = [pos(0, 500, { 'realized-day-gain': '5' })]
    s.apply({ type: 'CurrentPosition', data: pos(0, 1000) } as never)
    await vi.advanceTimersByTimeAsync(0)
    expect(day(s).gain).toBe(40)
    closed = []
    await s.resync()
    await vi.advanceTimersByTimeAsync(0)
    expect(day(s).gain).toBe(40)
  })

  it('counts in the position alone once it is held again', async () => {
    open = [pos(1, 0)]
    const s = await started()
    s.apply({ type: 'CurrentPosition', data: pos(0, 1000) } as never)
    s.apply({ type: 'CurrentPosition', data: pos(1, 2000) } as never)
    expect(day(s)).toEqual({ gain: 0, known: true })
    expect(s.snapshot().positions).toMatchObject([{ quantity: 1, realizedDayGain: 40 }])
    s.apply({ type: 'CurrentPosition', data: pos(0, 3000, { 'realized-day-gain': '55' }) } as never)
    expect(day(s).gain).toBe(55)
  })

  it("is over at New York's midnight, also when it was closed on an earlier day", async () => {
    closed = [pos(0, 1000), pos(0, 0, { symbol: 'AMD', 'realized-day-gain': '9', 'realized-day-gain-date': '2026-12-21' })]
    const s = await started()
    expect(day(s).gain).toBe(40)
    vi.setSystemTime(Date.parse('2026-12-23T04:59:00Z'))
    expect(day(s).gain).toBe(40)
    vi.setSystemTime(Date.parse('2026-12-23T05:01:00Z'))
    expect(day(s)).toEqual({ gain: 0, known: true })
  })

  it('is unknown, not 0, while its amount is missing or cannot be read', async () => {
    closed = [pos(0, 1000, { 'realized-day-gain': 'bad' })]
    expect(day(await started())).toEqual({ gain: undefined, known: false })
  })

  it('a failed read of it holds nothing: the account loads, and it is read again until it works', async () => {
    open = [pos(1, 0, { symbol: 'AMD' })]
    closed = undefined
    const s = await started()
    expect(s.loaded).toBe(true)
    expect(s.unavailable).toBeUndefined()
    expect(s.snapshot().positions).toMatchObject([{ symbol: 'AMD', quantity: 1 }])
    expect(s.snapshot().positions[0].stale).toBeUndefined()
    expect(s.positionClaims('AMD')).toEqual([1])
    expect(day(s)).toEqual({ gain: undefined, known: false })
    expect(reads).toBe(1)
    closed = [pos(0, 1000)]
    await vi.advanceTimersByTimeAsync(2000)
    expect(reads).toBe(2)
    expect(day(s)).toEqual({ gain: 40, known: true })
  })

  it('is not read again before the wait tastytrade asked for is over', async () => {
    const at: number[] = []
    const transport = {
      retryAt: 0,
      async request(_: string, path: string, opts: { query?: Record<string, unknown> } = {}) {
        if (!opts.query?.['include-closed-positions']) return { data: path.endsWith('/balances') ? {} : { items: [] } }
        at.push(Date.now() - NOW)
        if (at.length > 1) return { data: { items: [pos(0, 1000)] } }
        transport.retryAt = NOW + 60_000
        throw new Error('HTTP 429')
      },
      accessToken: async () => 't',
      close() {}
    }
    const b = new Brokerage({ env: 'mock', transport, onStatus() {}, onAccount() {} } as never)
    const s = (b as unknown as { newStore(acct: string): AccountStore }).newStore('A1')
    stores.push(s)
    await s.resync()
    await vi.advanceTimersByTimeAsync(10_000)
    // Neither its own next try nor a new reason to read it goes out in that wait.
    await s.resync()
    await vi.advanceTimersByTimeAsync(49_000)
    expect(at).toEqual([0])
    await vi.advanceTimersByTimeAsync(1000)
    expect(at).toEqual([0, 60_000])
    expect(day(s)).toEqual({ gain: 40, known: true })
  })

  it('its read never reaches what the order checks know, whatever it says is open', async () => {
    const request = async (_: string, _path: string, opts: { query?: Record<string, unknown> } = {}) => ({ data: { items: [pos(opts.query?.['include-closed-positions'] ? 2 : 1, 0)] } })
    const b = new Brokerage({ env: 'mock', transport: { request, accessToken: async () => 't', close() {} }, onStatus() {}, onAccount() {} } as never)
    const internal = b as unknown as { newStore(acct: string): AccountStore; stores: Map<string, AccountStore> }
    const s = internal.newStore('A1')
    stores.push(s)
    internal.stores.set('A1', s)
    await b.api.positions('A1')
    expect(s.positionClaims('MSFT')).toEqual([0, 1])
    expect(await b.api.closedPositions('A1')).toEqual([])
    expect(s.positionClaims('MSFT')).toEqual([0, 1])
  })

  it('a closed row that cannot be read leaves the positions as they are', async () => {
    open = [pos(1, 0, { symbol: 'AMD' })]
    closed = [{ 'account-number': 'A1', symbol: 'MSFT' }]
    const s = await started()
    expect(day(s).known).toBe(false)
    expect(s.snapshot().positions).toMatchObject([{ symbol: 'AMD', quantity: 1 }])
    expect(s.positionClaims('MSFT')).toEqual([0])
    expect(s.positionClaims('AMD')).toEqual([1])
  })
})
