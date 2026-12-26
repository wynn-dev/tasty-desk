import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { AccountStore } from '../src/account'
import type { Transport } from '../src/api/http'
import { TastyApi } from '../src/api/tasty'
import { positionPnl } from '../src/pnl'

// A held contract that can't be looked up has no price until it can be, and is asked for again until then.

const held = (symbol: string, type: string, over: Record<string, unknown> = {}) => ({
  'account-number': 'A1', symbol, 'instrument-type': type, quantity: '1', 'quantity-direction': 'Long', 'average-open-price': '10', 'close-price': '12', ...over
})
const MONTH = held('/ESM7', 'Future')
const PUT = held('./ESH7 ESH7 270319P6000', 'Future Option', { multiplier: 50 })

let items: unknown[]
let fails: (symbol: string) => boolean
let asked: string[]
let retryAt: number
let emitted: number
let store: AccountStore
beforeEach(() => {
  vi.useFakeTimers()
  items = [MONTH, PUT, held('AMD', 'Equity', { multiplier: 1 })]
  fails = () => true
  asked = []
  retryAt = 0
  emitted = 0
  const t = {
    get retryAt() {
      return retryAt
    },
    request: async (_: string, path: string) => ({ data: path.endsWith('/balances') ? {} : { items: path.endsWith('/positions') ? items : [] } })
  } as unknown as Transport
  const resolveTyped = async (symbol: string, instrumentType: string) => {
    asked.push(symbol)
    if (fails(symbol)) throw new Error('HTTP 503')
    return { symbol, instrumentType, streamerSymbol: `${symbol}:XCME`, multiplier: 50 }
  }
  store = new AccountStore('A1', new TastyApi(t), { resolveTyped } as never, () => [], () => emitted++)
})
afterEach(() => {
  store.dispose()
  vi.useRealTimers()
})
const known = () => store.snapshot().positions.map((p) => [p.symbol, p.streamerSymbol, p.multiplier])

it('has no price until a later lookup knows it, with longer and longer pauses', async () => {
  await store.resync()
  // never the order symbol: nothing is quoted under it. A stock is.
  expect(known()).toEqual([['/ESM7', undefined, undefined], [PUT.symbol, undefined, 50], ['AMD', 'AMD', 1]])
  // the previous close would pass for a price
  for (const p of store.snapshot().positions.slice(0, 2)) expect(positionPnl({ ...p, multiplier: 50 }, undefined)).toMatchObject({ mark: undefined, open: undefined, day: undefined, value: undefined })

  asked = []
  await vi.advanceTimersByTimeAsync(1_900)
  expect(asked).toEqual([])
  await vi.advanceTimersByTimeAsync(200)
  expect(asked).toEqual(['/ESM7', PUT.symbol])
  await vi.advanceTimersByTimeAsync(600_000)
  // 4, 8, 16 and 32 seconds, then once a minute
  expect(asked.length / 2).toBe(14)

  fails = (symbol) => symbol === PUT.symbol
  await vi.advanceTimersByTimeAsync(60_000)
  emitted = 0
  fails = () => false
  await vi.advanceTimersByTimeAsync(60_000)
  expect(emitted).toBe(1)
  expect(known()).toEqual([['/ESM7', '/ESM7:XCME', 50], [PUT.symbol, `${PUT.symbol}:XCME`, 50], ['AMD', 'AMD', 1]])
  asked = []
  await vi.advanceTimersByTimeAsync(600_000)
  expect(asked).toEqual([])
})

it('asks again only after its pause: not with every report or reload, nor before tastytrade said it may', async () => {
  await store.resync()
  asked = []
  retryAt = Date.now() + 30_000
  await store.resync()
  store.apply({ type: 'CurrentPosition', data: { ...MONTH, quantity: '3' } })
  await vi.advanceTimersByTimeAsync(1_000)
  expect(asked).toEqual([])
  // One closed meanwhile is not asked for again, and the one reported anew is found.
  store.apply({ type: 'CurrentPosition', data: { ...PUT, quantity: '0' } })
  fails = () => false
  await store.resync().catch(() => {})
  items = [{ ...MONTH, quantity: '3' }]
  await store.resync()
  await vi.advanceTimersByTimeAsync(600_000)
  expect(asked).toEqual(['/ESM7'])
  expect(known()).toEqual([['/ESM7', '/ESM7:XCME', 50]])
})

it('finds the contract of a position that was reported again while it was looked up', async () => {
  await store.resync()
  fails = () => {
    store.apply({ type: 'CurrentPosition', data: { ...MONTH, quantity: '3' } })
    return (fails = () => false)()
  }
  await vi.advanceTimersByTimeAsync(10_000)
  expect(known()).toContainEqual(['/ESM7', '/ESM7:XCME', 50])
  expect(store.quantityOf('/ESM7')).toBe(3)
})
