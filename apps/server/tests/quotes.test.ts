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
    const onRow = (hub as unknown as { onRow: (t: string, r: unknown[], o: number, c: Record<string, number>) => void }).onRow
    onRow('Quote', ['Quote', 'SPY', 'NaN', 101, 5, 5, Date.now(), Date.now()], 0, { eventType: 0, eventSymbol: 1, bidPrice: 2, askPrice: 3, bidSize: 4, askSize: 5, bidTime: 6, askTime: 7 })
    expect(hub.executable('SPY', 'bid').reason).toBe('missing')
    await waitFor(() => quotes.get('SPY')?.bid === undefined && quotes.get('SPY')?.ask === 101)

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
