import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DxLinkClient } from '../src/main/stream/dxlink'
import { MockMarket } from '../src/main/mock/market'
import { MockStreamServer } from '../src/main/mock/server'

const server = new MockStreamServer(new MockMarket())
beforeAll(() => server.start())
afterAll(() => server.stop())

const waitFor = async (cond: () => boolean, ms = 4000) => {
  const t0 = Date.now()
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error('timeout')
    await new Promise((r) => setTimeout(r, 20))
  }
}

describe('DXLink client against the protocol mock', () => {
  it('handshakes, subscribes, receives quotes and candle history', async () => {
    const quotes = new Map<string, number>()
    let candles = 0
    let snapshotEnd = false
    const states: string[] = []
    const c = new DxLinkClient(
      async () => ({ token: 't', url: `ws://127.0.0.1:${server.port}/dxlink`, level: 'test' }),
      (type, row, o, col) => {
        if (type === 'Quote') quotes.set(row[o + col.eventSymbol] as string, row[o + col.bidPrice] as number)
        if (type === 'Candle') {
          candles++
          if (Number(row[o + col.eventFlags]) & 0x08) snapshotEnd = true
        }
      },
      (s) => states.push(s)
    )
    c.start()
    c.add([
      { type: 'Quote', symbol: 'SPY' },
      { type: 'Quote', symbol: '.SPY260116C700' },
      { type: 'Candle', symbol: 'SPY{=5m}', fromTime: Date.now() - 86400_000 }
    ])
    await waitFor(() => states.includes('connected') && quotes.has('SPY') && quotes.has('.SPY260116C700') && snapshotEnd)
    expect(candles).toBeGreaterThan(100)
    expect(quotes.get('SPY')).toBeGreaterThan(0)
    c.stop()
  })
})
