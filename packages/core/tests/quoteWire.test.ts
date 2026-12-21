import { describe, expect, it } from 'vitest'
import {
  QF_ASK,
  QF_BID,
  QF_DELTA,
  QF_MAX_FLOATS_PER_QUOTE,
  QF_TS,
  QF_VOLUME,
  applyQuoteMask,
  encodeQuote,
  quoteFieldMask,
  skipQuoteMask
} from '../src/shared/ipc'
import type { Quote } from '../src/shared/types'

describe('packed quote wire codec', () => {
  it('round-trips a full 22-field Quote snapshot', () => {
    const q: Quote = {
      bid: 100.25,
      ask: 100.5,
      bidSize: 12,
      askSize: 34,
      last: 100.3,
      lastSize: 5,
      change: 1.75,
      volume: 1_234_567,
      open: 99.0,
      high: 101.2,
      low: 98.5,
      prevClose: 98.55,
      dayClose: 100.3,
      openInterest: 45_000,
      iv: 0.3125,
      delta: -0.42,
      gamma: 0.015,
      theta: -0.08,
      vega: 0.19,
      rho: -0.03,
      theo: 100.38,
      ts: 1_700_000_000_123
    }
    const mask = quoteFieldMask(q)
    const buf = new Float64Array(QF_MAX_FLOATS_PER_QUOTE)
    const end = encodeQuote(buf, 0, 7, mask, q)
    expect(end).toBe(23)
    expect(buf[0]).toBe(7)
    expect(buf[1]).toBe(mask)

    const out: Quote = {}
    const readEnd = applyQuoteMask(out, buf, 2, mask, q.ts!)
    expect(readEnd).toBe(23)
    expect(out).toEqual(q)
  })

  it('round-trips sparse partial patches and preserves untouched fields', () => {
    const q: Quote = { bid: 10, ask: 11, volume: 500, delta: 0.5, ts: 999 }
    const buf = new Float64Array(16)
    let pos = 0
    pos = encodeQuote(buf, pos, 0, QF_BID | QF_VOLUME | QF_TS, q)
    pos = encodeQuote(buf, pos, 1, QF_ASK | QF_DELTA, q)
    expect(pos).toBe(8)

    const dst0: Quote = { ask: 9, open: 8 }
    let i = 2
    i = applyQuoteMask(dst0, buf, i, buf[1], 1234)
    expect(dst0).toEqual({ ask: 9, open: 8, bid: 10, volume: 500, ts: 1234 })
    expect(i).toBe(4)

    const dst1: Quote = { ts: 77 }
    i = applyQuoteMask(dst1, buf, i + 2, buf[i + 1], 1234)
    expect(dst1).toEqual({ ts: 77, ask: 11, delta: 0.5 })
    expect(i).toBe(8)
  })

  it('handles zero values and skipQuoteMask correctly', () => {
    const q: Quote = { bid: 0, ask: 0 }
    const mask = quoteFieldMask(q)
    const buf = new Float64Array(8)
    const end = encodeQuote(buf, 0, 3, mask, q)
    expect(end).toBe(4)
    expect(skipQuoteMask(2, mask | QF_TS)).toBe(4)
    expect(quoteFieldMask({})).toBe(0)
    expect(skipQuoteMask(2, 0)).toBe(2)
  })
})
