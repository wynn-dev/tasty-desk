import { beforeEach, describe, expect, it, vi } from 'vitest'
import { QF_ASK, QF_BID, QF_IV, QF_LAST, QF_OLD_LAST, encodeQuote } from '@shared/ipc'
import type { Position, Quote, QuoteBatch } from '@shared/types'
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

function batch(q: Quote, reset = false, old = 0): QuoteBatch {
  const buf = new Float64Array(16)
  const mask = ('bid' in q ? QF_BID : 0) | ('ask' in q ? QF_ASK : 0) | ('last' in q ? QF_LAST : 0) | ('iv' in q ? QF_IV : 0)
  const n = encodeQuote(buf, 0, 1, mask | old, q)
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

describe('the sum of the positions', () => {
  it('dims partial sums and leaves a dash when no cost is known, even with live quotes', async () => {
    const { positionTotals } = await import('../src/renderer/src/store/positionTotals')
    const p = { symbol: 'AAPL', streamerSymbol: 'AAPL', instrumentType: 'Equity', quantity: 10, multiplier: 1, realizedDayGain: 0, createdAt: new Date().toISOString() } as Position
    store.retain(['AAPL'])
    push(batch({ bid: 109, ask: 111 }, true))
    const waiting = 'Not current: waiting for the price of AAPL (average cost)'
    expect(positionTotals([p])).toEqual({ day: undefined, open: undefined, waiting })
    expect(positionTotals([{ ...p, closePrice: 100, createdAt: '2020-01-02' }])).toEqual({ day: 100, open: undefined, waiting })
    expect(positionTotals([p, { ...p, averageOpenPrice: 90 }])).toEqual({ day: 200, open: 200, waiting })
    expect(positionTotals([{ ...p, averageOpenPrice: 0 }])).toEqual({ day: 1100, open: 1100, waiting: undefined })
  })

  it('keeps what a position closed today realized, and marks the sum while that is not known', async () => {
    const { positionTotals } = await import('../src/renderer/src/store/positionTotals')
    const held = { symbol: 'AAPL', streamerSymbol: 'AAPL', instrumentType: 'Equity', quantity: 10, multiplier: 1, averageOpenPrice: 90, closePrice: 100, realizedDayGain: 0, createdAt: '2020-01-02' } as Position
    store.retain(['AAPL'])
    push(batch({ bid: 109, ask: 111 }, true))
    const gains = [{ symbol: 'MSFT', realizedDayGain: 40 }]
    const waiting = 'Not current: waiting for the price of positions closed today (day P/L)'
    expect(positionTotals([held], { gains, complete: true })).toEqual({ day: 140, open: 200, waiting: undefined })
    expect(positionTotals([], { gains, complete: true })).toEqual({ day: 40, open: 0, waiting: undefined })
    expect(positionTotals([held], { gains: [], complete: false })).toEqual({ day: 100, open: 200, waiting })
    expect(positionTotals([], { gains: [], complete: false })).toEqual({ day: undefined, open: 0, waiting })
  })

  it('is not called current until every price in it is live, and again once one is not', async () => {
    const { positionTotals } = await import('../src/renderer/src/store/positionTotals')
    const p = (symbol: string) => ({ key: symbol, accountNumber: 'SIM', symbol, streamerSymbol: symbol, instrumentType: 'Equity', underlying: symbol, quantity: 10, multiplier: 1, averageOpenPrice: 90, closePrice: 100, realizedDayGain: 0, createdAt: '2020-01-02' }) as unknown as Position
    const both = [p('AAPL'), p('MSFT')]
    store.retain(['AAPL', 'MSFT'])
    store.seedQuotes([['AAPL', { bid: 104, ask: 106 }]])
    // a remembered price and a closing price: a number to show, not a current one
    expect(positionTotals(both)).toMatchObject({ day: 50, open: 250, waiting: 'Not current: waiting for the price of AAPL, MSFT' })
    push(batch({ bid: 109, ask: 111 }, true))
    expect(positionTotals([both[0]!])).toEqual({ day: 100, open: 200, waiting: undefined })
    expect(positionTotals(both).waiting).toBe('Not current: waiting for the price of MSFT')
    // the server says that the position itself is not current
    expect(positionTotals([{ ...both[0]!, stale: true }])).toEqual({ day: 100, open: 200, waiting: 'Not current: waiting for the price of AAPL (position)' })
    // the stream was lost: main takes back both sides
    push(batch({ bid: undefined, ask: undefined }))
    expect(positionTotals([both[0]!]).waiting).toBe('Not current: waiting for the price of AAPL')
  })

  it('is not current on a last trade from before the feed was lost or the symbol was let go, until the feed says it again', async () => {
    const { positionTotals } = await import('../src/renderer/src/store/positionTotals')
    const held = [{ key: 'AAPL', symbol: 'AAPL', streamerSymbol: 'AAPL', instrumentType: 'Equity', quantity: 10, multiplier: 1, averageOpenPrice: 90, closePrice: 100, realizedDayGain: 0, createdAt: '2020-01-02' } as unknown as Position]
    const waiting = 'Not current: waiting for the price of AAPL'
    store.retain(['AAPL'])
    push(batch({ bid: 109, ask: 111, last: 105 }, true))
    expect(positionTotals(held)).toEqual({ day: 100, open: 200, waiting: undefined })
    push(batch({ bid: undefined, ask: undefined }, false, QF_OLD_LAST))
    expect(positionTotals(held).waiting).toBe(waiting)
    push(batch({ last: 105 }))
    expect(positionTotals(held).waiting).toBeUndefined()
    await Promise.resolve()
    store.release(['AAPL'])
    await Promise.resolve()
    store.retain(['AAPL'])
    await Promise.resolve()
    push(batch({ last: 105 }, false, QF_OLD_LAST))
    expect(positionTotals(held).waiting).toBe(waiting)
    push(batch({ bid: 109, ask: 111 }))
    expect(positionTotals(held)).toEqual({ day: 100, open: 200, waiting: undefined })
  })

  it('stays current however long the market is quiet, also with only a last trade', async () => {
    const { positionTotals } = await import('../src/renderer/src/store/positionTotals')
    const held = [{ key: 'AAPL', symbol: 'AAPL', streamerSymbol: 'AAPL', instrumentType: 'Equity', quantity: 10, multiplier: 1, averageOpenPrice: 90, closePrice: 100, realizedDayGain: 0, createdAt: '2020-01-02' } as unknown as Position]
    vi.useFakeTimers()
    try {
      store.retain(['AAPL'])
      push(batch({ bid: 109, ask: 111, last: 105 }, true))
      vi.advanceTimersByTime(60 * 3600_000)
      expect(positionTotals(held)).toEqual({ day: 100, open: 200, waiting: undefined })
      // an option after the close: nobody bids, then nobody offers either
      push(batch({ bid: 0 }))
      expect(positionTotals(held)).toEqual({ day: 50, open: 150, waiting: undefined })
      push(batch({ bid: undefined, ask: undefined }))
      expect(positionTotals(held)).toEqual({ day: 50, open: 150, waiting: undefined })
    } finally {
      vi.useRealTimers()
    }
  })
})
