import { beforeEach, describe, expect, it, vi } from 'vitest'
import { QF_ASK, QF_BID, QF_IV, QF_LAST, encodeQuote } from '@shared/ipc'
import type { Quote, QuoteBatch } from '@shared/types'
import { strictMid } from '@tasty-desk/core/pricing'

// Finding 9 (order safety, round 3): only a bid or ask that arrived on the
// current connection prices an order; everything else is display only.

let push: (b: QuoteBatch) => void
vi.mock('../src/renderer/src/api', () => ({
  tasty: {
    on: (_evt: string, cb: (b: QuoteBatch) => void) => void (push = cb),
    mark: () => {},
    subscribeQuotes: () => {},
    unsubscribeQuotes: () => {}
  }
}))

let store: typeof import('../src/renderer/src/store/quotes')
beforeEach(async () => {
  vi.resetModules()
  store = await import('../src/renderer/src/store/quotes')
})

function batch(q: Quote, reset = false): QuoteBatch {
  const buf = new Float64Array(16)
  const mask = ('bid' in q ? QF_BID : 0) | ('ask' in q ? QF_ASK : 0) | ('last' in q ? QF_LAST : 0) | ('iv' in q ? QF_IV : 0)
  const n = encodeQuote(buf, 0, 1, mask, q)
  return { reset, defs: [[1, 'AAPL']], ts: 1, data: buf.slice(0, n) }
}

describe('quotes that may price an order', () => {
  it('a last trade does not make a cached bid and ask live', () => {
    store.retain(['AAPL'])
    store.seedQuotes([['AAPL', { bid: 10, ask: 12 }]])
    expect(store.getLiveQuote('AAPL')).toBeUndefined()
    push(batch({ last: 20 }, true))
    expect(store.getLiveQuote('AAPL')?.last).toBe(20)
    expect(store.getLiveQuote('AAPL')?.bid).toBeUndefined()
    expect(store.getLiveQuote('AAPL')?.ask).toBeUndefined()
    expect(strictMid(store.getLiveQuote('AAPL'))).toBeUndefined()
    // still shown on screen
    expect(store.getQuote('AAPL')).toMatchObject({ bid: 10, ask: 12, last: 20 })
  })

  it('each side is live only once it arrived itself', () => {
    store.retain(['AAPL'])
    store.seedQuotes([['AAPL', { bid: 10, ask: 12 }]])
    push(batch({ bid: 19.9 }, true))
    expect(store.getLiveQuote('AAPL')?.bid).toBe(19.9)
    expect(store.getLiveQuote('AAPL')?.ask).toBeUndefined()
    expect(strictMid(store.getLiveQuote('AAPL'))).toBeUndefined()
    push(batch({ ask: 20.1 }))
    expect(strictMid(store.getLiveQuote('AAPL'))).toBe(20)
    // the side disappears again
    push(batch({ bid: undefined }))
    expect(store.getLiveQuote('AAPL')?.bid).toBeUndefined()
  })

  it('sides from before a new session, or from an earlier look at the symbol, are not live', async () => {
    store.retain(['AAPL'])
    push(batch({ bid: 19.9, ask: 20.1 }, true))
    expect(strictMid(store.getLiveQuote('AAPL'))).toBe(20)
    store.resubscribeAll()
    push(batch({ last: 25 }))
    expect(strictMid(store.getLiveQuote('AAPL'))).toBeUndefined()

    push(batch({ bid: 24.9, ask: 25.1 }))
    expect(strictMid(store.getLiveQuote('AAPL'))).toBe(25)
    await Promise.resolve()
    store.release(['AAPL'])
    await Promise.resolve()
    // nobody watches it: it stops updating, and a late batch does not revive it
    push(batch({ bid: 24.9, ask: 25.1 }))
    store.retain(['AAPL'])
    await Promise.resolve()
    expect(strictMid(store.getLiveQuote('AAPL'))).toBeUndefined()
  })

  it('a volatility sent again on a new look at the contract is old until its bid or ask arrives', () => {
    store.retain(['AAPL'])
    push(batch({ iv: 0.2 }, true))
    expect(store.getQuote('AAPL')?.iv).toBe(0.2)
    expect(store.getLiveIv('AAPL')).toBeUndefined()
    push(batch({ ask: 20.1, iv: 0.3 }))
    expect(store.getLiveIv('AAPL')).toBe(0.3)
    store.resubscribeAll()
    expect(store.getLiveIv('AAPL')).toBeUndefined()
  })
})

it('bounds inactive snapshots after browsing many chains without evicting live quotes', async () => {
  store.retain(['AAPL'])
  push(batch({ bid: 10, ask: 12 }, true))
  const symbols = Array.from({ length: 6000 }, (_, i) => 'OPT' + i)
  store.seedQuotes(symbols.map((s) => [s, { last: 1 }]))
  store.retain(symbols)
  await Promise.resolve()
  store.release(symbols)
  await Promise.resolve()
  expect(store.getQuote(symbols[0])).toBeUndefined()
  expect(store.getLiveQuote('AAPL')).toMatchObject({ bid: 10, ask: 12 })
})
