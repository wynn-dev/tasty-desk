import { describe, expect, it } from 'vitest'
import { MarketDataHub } from '../src/stream/marketData'

// H6: a quote only values a market order when it is real-time, carries a
// valid exchange timestamp within the max age, and the book is not crossed.

const col = { eventSymbol: 0, bidPrice: 1, askPrice: 2, bidSize: 3, askSize: 4, bidTime: 5, askTime: 6 }

function hub(level: string | undefined) {
  const h = new MarketDataHub(async () => ({ token: 't', url: 'ws://127.0.0.1:1', level: level ?? '' }), () => {}, 10) as any
  h.onConnState('connected', { level })
  return {
    hub: h as MarketDataHub,
    quote: (sym: string, bid: number, ask: number, bidTime: number, askTime = bidTime) => h.onRow('Quote', [sym, bid, ask, 1, 1, bidTime, askTime], 0, col)
  }
}

describe('guarded market valuation (H6)', () => {
  it('prices a fresh, real-time, exchange-timestamped, uncrossed side', () => {
    const { hub: h, quote } = hub('api')
    quote('SPY', 100, 100.1, Date.now())
    expect(h.executable('SPY', 'ask')).toMatchObject({ price: 100.1 })
    expect(h.executable('SPY', 'bid')).toMatchObject({ price: 100 })
  })

  it('refuses a quote without exchange timestamps (no fallback to arrival time)', () => {
    const { hub: h, quote } = hub('api')
    quote('QQQ', 100, 100.1, Number.NaN)
    expect(h.executable('QQQ', 'ask')).toMatchObject({ reason: 'no_timestamp' })
    quote('QQQ', 100, 100.1, 0)
    expect(h.executable('QQQ', 'ask').price).toBeUndefined()
  })

  it('says what arrived when the feed gave no exchange time, for a caller that may settle for that', () => {
    const { hub: h, quote } = hub('api')
    quote('QQQ', 100, 100.1, 0)
    expect(h.executable('QQQ', 'ask')).toMatchObject({ reason: 'no_timestamp', arrived: { price: 100.1 } })
    expect(h.executable('QQQ', 'bid')).toMatchObject({ reason: 'no_timestamp', arrived: { price: 100 } })
    // not once it arrived longer ago than the max age, from a crossed book, or with a time in the future
    expect(h.executable('QQQ', 'bid', 5000, Date.now() + 6000)).toEqual({ reason: 'no_timestamp' })
    quote('QQQ', 101, 100, 0)
    expect(h.executable('QQQ', 'bid')).toEqual({ reason: 'no_timestamp' })
    quote('QQQ', 100, 100.1, Date.now() + 60_000)
    expect(h.executable('QQQ', 'bid')).toEqual({ reason: 'no_timestamp' })
  })

  it('refuses a crossed book on either side', () => {
    const { hub: h, quote } = hub('api')
    quote('IWM', 101, 100, Date.now())
    expect(h.executable('IWM', 'ask')).toMatchObject({ reason: 'crossed' })
    expect(h.executable('IWM', 'bid')).toMatchObject({ reason: 'crossed' })
  })

  it('refuses a delayed (or unknown) entitlement', () => {
    for (const level of ['delayed', 'DELAYED_15', undefined]) {
      const { hub: h, quote } = hub(level)
      quote('SPY', 100, 100.1, Date.now())
      expect(h.executable('SPY', 'ask')).toMatchObject({ reason: 'delayed' })
    }
  })

  it('refuses an exchange time older than the max age, or in the future', () => {
    const { hub: h, quote } = hub('api')
    quote('DIA', 100, 100.1, Date.now() - 10_000)
    expect(h.executable('DIA', 'ask', 5000)).toMatchObject({ reason: 'stale' })
    quote('DIA', 100, 100.1, Date.now() + 60_000)
    expect(h.executable('DIA', 'ask', 5000)).toMatchObject({ reason: 'no_timestamp' })
  })
})

describe('a symbol nobody was streaming', () => {
  it('starts without the bid and ask from the last time it was watched', () => {
    const { hub: h, quote } = hub('api')
    const got: { bid?: number }[] = []
    const sink = () => ({ quotes: (b: any) => got.push(b), candles: () => {}, timeSales: () => {} }) as any
    const s1 = sink()
    h.subscribeQuotes(s1, ['SPY'])
    quote('SPY', 100, 100.1, Date.now())
    // a second watcher of a streaming symbol gets it at once
    const s2 = sink()
    h.subscribeQuotes(s2, ['SPY'])
    expect(got.length).toBe(1)
    h.unsubscribeQuotes(s1, ['SPY'])
    h.unsubscribeQuotes(s2, ['SPY'])
    got.length = 0
    h.subscribeQuotes(s1, ['SPY'])
    const sent = got.map((b: any) => [...b.data])
    expect(sent.flat()).not.toContain(100)
    expect(sent.flat()).not.toContain(100.1)
  })
})
