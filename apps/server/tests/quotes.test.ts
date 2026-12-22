import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { MarketDataHub, type MarketSink } from '@tasty-desk/core'
import { applyQuoteMask } from '@tasty-desk/core/quoteCodec'
import type { Quote, QuoteBatch } from '@tasty-desk/core/types'
import { MockMarket } from '../src/sim/market'
import { MockStreamServer } from '../src/sim/streamServer'

// Finding #9: executable quotes must be fresh, from the live connection, and
// cleared (not kept) when DXLink says a side is gone or the link drops.

const server = new MockStreamServer(new MockMarket())
beforeAll(() => server.start())
afterAll(() => server.stop())

const waitFor = async (cond: () => boolean, ms = 5000) => {
  const t0 = Date.now()
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error('timeout')
    await new Promise((r) => setTimeout(r, 20))
  }
}

function book() {
  let ids = new Map<number, string>()
  const quotes = new Map<string, Quote>()
  const sink: MarketSink = {
    quotes(b: QuoteBatch) {
      if (b.reset) ids = new Map()
      for (const [id, s] of b.defs ?? []) ids.set(id, s)
      let i = 0
      while (i < b.data.length) {
        const sym = ids.get(b.data[i++])!
        const mask = b.data[i++]
        const q = quotes.get(sym) ?? {}
        i = applyQuoteMask(q, b.data, i, mask, b.ts)
        quotes.set(sym, q)
      }
    },
    candles() {},
    timesales() {}
  }
  return { sink, quotes }
}

describe('executable quotes', () => {
  it('prices from the live side, refuses stale, missing and disconnected', async () => {
    const states: string[] = []
    const hub = new MarketDataHub(async () => ({ token: 't', url: `ws://127.0.0.1:${server.port}/dxlink`, level: 'test' }), (s) => states.push(s), 10)
    const { sink, quotes } = book()
    hub.start()
    hub.subscribeQuotes(sink, ['SPY'])
    await waitFor(() => hub.executable('SPY', 'ask').price !== undefined)
    const ask = hub.executable('SPY', 'ask')
    expect(ask.price).toBeGreaterThan(0)
    expect(hub.executable('SPY', 'ask', 5000, Date.now() + 60_000).reason).toBe('stale')
    expect(hub.executable('QQQ', 'bid').reason).toBe('missing')

    // A side going away (DXLink NaN) clears it rather than keeping the old price.
    // Ticks pause meanwhile: the next one would quote both sides again.
    const { rate } = server
    server.rate = 0
    server.pushQuote({ eventSymbol: 'SPY', bidPrice: 'NaN', askPrice: 101, bidSize: 5, askSize: 5, bidTime: Date.now(), askTime: Date.now() })
    await waitFor(() => quotes.get('SPY')?.bid === undefined && quotes.get('SPY')?.ask === 101)
    expect(hub.executable('SPY', 'bid').reason).toBe('missing')
    expect(hub.executable('SPY', 'ask').price).toBe(101)
    server.rate = rate

    // Disconnect: nothing is executable and the clear reaches the sink.
    await waitFor(() => (quotes.get('SPY')?.bid ?? 0) > 0)
    const gen = hub.generation
    server.dropConnections()
    await waitFor(() => hub.generation > gen)
    expect(hub.executable('SPY', 'ask').reason).toBe('disconnected')
    await waitFor(() => quotes.get('SPY')?.bid === undefined && quotes.get('SPY')?.ask === undefined)
    // ...and a cached snapshot is not "fresh" while disconnected.
    // Reconnect brings fresh sides back.
    await waitFor(() => hub.executable('SPY', 'ask').price !== undefined, 8000)
    hub.stop()
  })
})
