import { QF_ASK, QF_BID, QF_CHANGE, QF_DELTA, QF_LAST, QF_OLD_LAST, QF_OPEN, QF_PREV_CLOSE, QF_TS } from '@tasty-desk/core/quoteCodec'
import type { Position } from '@tasty-desk/core/types'
import { viewOf } from '../lib/pnl'
import { TastyDeskClient } from '@tasty-desk/protocol'
import { expect, it, vi } from 'vitest'
import { applyBatch, getQuote, isFresh, markAllStale, releaseQuotes, seedQuotes, subscribeSymbol } from '../lib/quotes'
import { noCanvas } from '../lib/testing'

vi.mock('one/values', () => ({ Values: { value: () => ({ get: () => 0, set() {} }) } }))

const symbol = '/ESH27:XCME'
const tick = () => applyBatch({ defs: [[1, symbol]], ts: Date.now(), data: Float64Array.of(1, QF_LAST | QF_TS, 6800) })

it('shows cached P/L on the first frame and keeps the last live figure dimmed on disconnect', () => {
  const p = { quantity: 1, multiplier: 50, averageOpenPrice: 6830, closePrice: 6820, realizedDayGain: 0, createdAt: '2020-01-02' } as Position
  const view = () => viewOf(p, getQuote(symbol), isFresh(symbol))
  seedQuotes({ [symbol]: { bid: 6809, ask: 6811 } })
  expect(view()).toMatchObject({ mark: 6810, day: -500, open: -1000, stale: true })
  tick()
  expect(view()).toMatchObject({ mark: 6800, day: -1000, open: -1500, stale: false })
  markAllStale()
  expect(view()).toMatchObject({ mark: 6800, day: -1000, open: -1500, stale: true })
})

it('keeps the mark while the header still needs it, then ignores late ticks until subscribed again', () => {
  const c = new TastyDeskClient({ url: 'http://desk.test', client: { name: 'test', version: '1', platform: 'ios' }, signer: { publicKey: '', sign: async () => new Uint8Array() } })
  c.on('quotesReleased', releaseQuotes)
  c.subscribeQuotes([symbol])
  c.subscribeQuotes([symbol])
  tick()
  c.unsubscribeQuotes([symbol])
  expect(isFresh(symbol)).toBe(true)
  c.unsubscribeQuotes([symbol])
  applyBatch({ ts: Date.now(), data: Float64Array.of(1, QF_LAST | QF_TS, 6810) })
  expect(isFresh(symbol)).toBe(false)
  expect(getQuote(symbol)?.last).toBe(6800)
  c.subscribeQuotes([symbol])
  tick()
  expect(isFresh(symbol)).toBe(true)
})

it('a greek alone after reconnect does not revive the cached last trade', () => {
  tick()
  markAllStale()
  applyBatch({ reset: true, defs: [[1, symbol]], ts: Date.now(), data: Float64Array.of(1, QF_DELTA, 0.4) })
  expect(isFresh(symbol)).toBe(false)
  expect(getQuote(symbol)?.last).toBe(6800)
  applyBatch({ ts: Date.now(), data: Float64Array.of(1, QF_BID | QF_ASK | QF_TS, 6801, 6802) })
  expect(getQuote(symbol)).toMatchObject({ bid: 6801, ask: 6802, delta: 0.4 })
})

it('keeps the previous close and unchanged fields when only the market feed reconnects', () => {
  const update = (mask: number, ...values: number[]) =>
    applyBatch({ ts: Date.now(), data: Float64Array.of(2, mask, ...values) })
  applyBatch({ defs: [[2, 'SPY']], ts: Date.now(), data: Float64Array.of(2, QF_BID | QF_ASK | QF_LAST | QF_CHANGE | QF_OPEN | QF_PREV_CLOSE | QF_DELTA, 684, 686, 685, 5, 681, 680, 0.4) })
  markAllStale()
  update(QF_BID | QF_ASK, NaN, NaN)
  expect(isFresh('SPY')).toBe(false)
  expect(getQuote('SPY')).toMatchObject({ last: 685, change: 5, prevClose: 680 })
  // The phone stayed connected. The server sends only fields that changed.
  update(QF_LAST | QF_CHANGE, 686, 6)
  expect(isFresh('SPY')).toBe(true)
  expect(getQuote('SPY')).toMatchObject({ last: 686, change: 6, open: 681, prevClose: 680, delta: 0.4 })
  expect(getQuote('SPY')?.bid).toBeUndefined()
  expect(getQuote('SPY')?.ask).toBeUndefined()
})

it('dims a last trade from before a feed drop or resubscription, even after a live spread goes away', () => {
  const update = (mask: number, ...values: number[]) =>
    applyBatch({ ts: Date.now(), data: Float64Array.of(3, mask, ...values) })
  const subscribe = (mask: number) =>
    applyBatch({ defs: [[3, 'AAPL']], ts: Date.now(), data: Float64Array.of(3, mask, 105) })
  subscribe(QF_LAST)
  expect(isFresh('AAPL')).toBe(true)
  update(QF_OLD_LAST)
  expect(getQuote('AAPL')?.last).toBe(105)
  expect(isFresh('AAPL')).toBe(false)
  update(QF_LAST, 105)
  expect(isFresh('AAPL')).toBe(true)
  releaseQuotes(['AAPL'])
  subscribe(QF_LAST | QF_OLD_LAST)
  expect(isFresh('AAPL')).toBe(false)
  update(QF_BID | QF_ASK, 109, 111)
  expect(isFresh('AAPL')).toBe(true)
  update(QF_BID | QF_ASK, NaN, NaN)
  expect(isFresh('AAPL')).toBe(false)
  update(QF_LAST, 105)
  expect(isFresh('AAPL')).toBe(true)
})

it('leaves a simulator suite a quiet moment between two prices, and loses none', async () => {
  // the tests above leave one on its way
  await new Promise((r) => setTimeout(r, 50))
  vi.useFakeTimers()
  noCanvas.set(true)
  const seen: (number | undefined)[] = []
  const off = subscribeSymbol('QQQ', () => seen.push(getQuote('QQQ')?.last))
  try {
    const last = (v: number, defs?: [number, string][]) => applyBatch({ defs, ts: Date.now(), data: Float64Array.of(4, QF_LAST, v) })
    vi.advanceTimersByTime(5000)
    last(500, [[4, 'QQQ']])
    vi.advanceTimersByTime(20)
    expect(seen).toEqual([500])
    for (let i = 1; i <= 10; i++) {
      last(500 + i)
      vi.advanceTimersByTime(100)
    }
    expect(seen).toEqual([500])
    vi.advanceTimersByTime(600)
    expect(seen).toEqual([500, 510])
  } finally {
    off()
    noCanvas.set(false)
    vi.useRealTimers()
  }
})
