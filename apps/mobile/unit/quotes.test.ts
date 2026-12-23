import { QF_ASK, QF_BID, QF_DELTA, QF_LAST, QF_TS } from '@tasty-desk/core/quoteCodec'
import { TastyDeskClient } from '@tasty-desk/protocol'
import { expect, it, vi } from 'vitest'
import { applyBatch, getQuote, isFresh, markAllStale, releaseQuotes } from '../lib/quotes'

vi.mock('one/values', () => ({ Values: { value: () => ({ get: () => 0, set() {} }) } }))

const symbol = '/ESH27:XCME'
const tick = () => applyBatch({ defs: [[1, symbol]], ts: Date.now(), data: Float64Array.of(1, QF_LAST | QF_TS, 6800) })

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
  expect(getQuote(symbol)).toEqual({ delta: 0.4 })
  applyBatch({ ts: Date.now(), data: Float64Array.of(1, QF_BID | QF_ASK | QF_TS, 6801, 6802) })
  expect(getQuote(symbol)).toMatchObject({ bid: 6801, ask: 6802, delta: 0.4 })
})
