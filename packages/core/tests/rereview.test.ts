import { describe, expect, it } from 'vitest'
import { AccountStore } from '../src/account'
import type { Transport } from '../src/api/http'
import { TastyApi } from '../src/api/tasty'

// Regression tests for the order-safety re-review (core): position
// tombstones (H12) and pagination consistency (M3).

const rawOrder = (id: number) => ({
  id,
  'account-number': 'A1',
  status: 'Filled',
  'order-type': 'Limit',
  'time-in-force': 'Day',
  'updated-at': id,
  legs: [{ 'instrument-type': 'Equity', symbol: 'AAPL', quantity: '1', action: 'Buy to Open', fills: [] }]
})
const rawPos = (symbol: string, qty: number, updated?: string) => ({
  'account-number': 'A1',
  symbol,
  'instrument-type': 'Equity',
  'underlying-symbol': symbol,
  quantity: String(Math.abs(qty)),
  'quantity-direction': qty < 0 ? 'Short' : 'Long',
  'average-open-price': '1',
  'close-price': '1',
  multiplier: 1,
  'updated-at': updated
})

function routes(r: Record<string, (q: any) => unknown | Promise<unknown>>): Transport & { calls: string[] } {
  const calls: string[] = []
  return {
    calls,
    async request(method: string, path: string, opts: { query?: any } = {}) {
      calls.push(`${method} ${path}`)
      const h = r[`${method} ${path}`]
      if (!h) throw new Error(`no route ${method} ${path}`)
      return h(opts.query ?? {})
    },
    async accessToken() {
      return 't'
    },
    close() {}
  } as Transport & { calls: string[] }
}

const resolver = { resolveTyped: async (s: string) => ({ streamerSymbol: s }) } as never
const until = async (f: () => boolean, ms = 2000) => {
  const t0 = Date.now()
  while (!f()) {
    if (Date.now() - t0 > ms) throw new Error('timeout')
    await new Promise((r) => setTimeout(r, 5))
  }
}

describe('H12: an ambiguous reopening after a deletion is a conflict, resolved by REST at once', () => {
  it('zero quantity, then a 7-share reopening without timestamps: resync, account unavailable meanwhile, 7 after', async () => {
    let restQty = 0
    let release!: () => void
    let gate: Promise<void> = Promise.resolve()
    const t = routes({
      'GET /accounts/A1/balances': () => ({ data: { 'net-liquidating-value': '1' } }),
      'GET /accounts/A1/positions': async () => {
        await gate
        return { data: { items: restQty ? [rawPos('AAPL', restQty)] : [] } }
      },
      'GET /accounts/A1/orders/live': () => ({ data: { items: [] } })
    })
    const store = new AccountStore('A1', new TastyApi(t), resolver, () => [], () => {})
    restQty = 10
    await store.resync()
    expect(store.quantityOf('AAPL')).toBe(10)
    // closed...
    store.apply({ type: 'CurrentPosition', data: rawPos('AAPL', 0) })
    expect(store.quantityOf('AAPL')).toBe(0)
    // ...and reopened, with no timestamps to order the two
    restQty = 7
    gate = new Promise((r) => (release = r))
    const before = t.calls.filter((c) => c.endsWith('/positions')).length
    store.apply({ type: 'CurrentPosition', data: rawPos('AAPL', 7) })
    expect(store.unavailable).toMatch(/ambiguous|resync/i)
    expect(t.calls.filter((c) => c.endsWith('/positions')).length).toBe(before + 1)
    release()
    await until(() => store.unavailable === undefined)
    expect(store.quantityOf('AAPL')).toBe(7)
  })

  it('a reopening with a newer timestamp than the deletion is taken directly', async () => {
    const t = routes({
      'GET /accounts/A1/balances': () => ({ data: {} }),
      'GET /accounts/A1/positions': () => ({ data: { items: [rawPos('AAPL', 10, '2026-12-21T15:00:00Z')] } }),
      'GET /accounts/A1/orders/live': () => ({ data: { items: [] } })
    })
    const store = new AccountStore('A1', new TastyApi(t), resolver, () => [], () => {})
    await store.resync()
    store.apply({ type: 'CurrentPosition', data: rawPos('AAPL', 0, '2026-12-21T15:00:01Z') })
    store.apply({ type: 'CurrentPosition', data: rawPos('AAPL', 7, '2026-12-21T15:00:02Z') })
    expect(store.quantityOf('AAPL')).toBe(7)
    expect(store.unavailable).toBeUndefined()
  })
})

describe('M3: pagination is validated, not trusted', () => {
  it('the same page served for every offset is incomplete, not complete', async () => {
    const t = routes({
      'GET /accounts/A1/orders': () => ({ data: { items: [rawOrder(1), rawOrder(2)] }, pagination: { 'per-page': 200, 'page-offset': 0, 'item-offset': 0, 'total-items': 4, 'total-pages': 2 } })
    })
    const r = await new TastyApi(t).ordersSince('A1', '2026-12-20')
    expect(r.complete).toBe(false)
    expect(r.error).toMatch(/page/i)
  })

  it('duplicate items across pages are incomplete', async () => {
    const t = routes({
      'GET /accounts/A1/orders': (q) => ({
        data: { items: [rawOrder(1)] },
        pagination: { 'per-page': 1, 'page-offset': q['page-offset'], 'item-offset': q['page-offset'], 'total-items': 2, 'total-pages': 2 }
      })
    })
    expect((await new TastyApi(t).ordersSince('A1', '2026-12-20')).complete).toBe(false)
  })

  it('a total that changes between pages, or does not match what arrived, is incomplete', async () => {
    const shifting = routes({
      'GET /accounts/A1/orders': (q) => ({
        data: { items: [rawOrder(10 + q['page-offset'])] },
        pagination: { 'per-page': 1, 'page-offset': q['page-offset'], 'item-offset': q['page-offset'], 'total-items': 2 + q['page-offset'], 'total-pages': 2 }
      })
    })
    expect((await new TastyApi(shifting).ordersSince('A1', '2026-12-20')).complete).toBe(false)
    const short = routes({
      'GET /accounts/A1/orders': (q) => ({
        data: { items: q['page-offset'] === 0 ? [rawOrder(1)] : [] },
        pagination: { 'per-page': 1, 'page-offset': q['page-offset'], 'item-offset': q['page-offset'], 'total-items': 2, 'total-pages': 2 }
      })
    })
    expect((await new TastyApi(short).ordersSince('A1', '2026-12-20')).complete).toBe(false)
  })

  it('consistent pages are complete', async () => {
    const t = routes({
      'GET /accounts/A1/orders': (q) => ({
        data: { items: [rawOrder(20 + q['page-offset'])] },
        pagination: { 'per-page': 1, 'page-offset': q['page-offset'], 'item-offset': q['page-offset'], 'total-items': 2, 'total-pages': 2 }
      })
    })
    const r = await new TastyApi(t).ordersSince('A1', '2026-12-20')
    expect(r.complete).toBe(true)
    expect(r.orders.map((o) => o.id)).toEqual(['20', '21'])
  })
})
