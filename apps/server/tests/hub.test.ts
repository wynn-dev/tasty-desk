import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { MarketDataHub, type MarketSink } from '@tasty-desk/core'
import type { CandleUpdate } from '@tasty-desk/core/types'
import { MockMarket } from '../src/sim/market'
import { MockStreamServer } from '../src/sim/streamServer'

const server = new MockStreamServer(new MockMarket())
beforeAll(() => server.start())
afterAll(() => server.stop())

const waitFor = async <T>(fn: () => T | undefined | false, ms = 6000): Promise<T> => {
  const t0 = Date.now()
  for (;;) {
    const v = fn()
    if (v) return v
    if (Date.now() - t0 > ms) throw new Error('timeout')
    await new Promise((r) => setTimeout(r, 20))
  }
}

const sink = (got: CandleUpdate[]): MarketSink => ({ quotes() {}, candles: (u) => got.push(u), timesales() {} })

describe('MarketDataHub', () => {
  it('backfills a shared candle series when a later subscriber wants more history (finding #19)', async () => {
    const hub = new MarketDataHub(async () => ({ token: 't', url: `ws://127.0.0.1:${server.port}/dxlink`, level: 'test' }), () => {}, 10)
    hub.start()
    const a: CandleUpdate[] = []
    const b: CandleUpdate[] = []
    hub.subscribeCandles(sink(a), 'SPY', '1h', Date.now() - 2 * 86400_000, false)
    const first = await waitFor(() => a.find((u) => u.snapshot))
    const oldestA = first.candles[0].time
    hub.subscribeCandles(sink(b), 'SPY', '1h', Date.now() - 20 * 86400_000, false)
    const snapB = await waitFor(() => b.find((u) => u.snapshot))
    expect(snapB.candles[0].time).toBeLessThan(oldestA - 5 * 86400)
    // the first subscriber gets the longer history too, as a replacing snapshot
    await waitFor(() => a.filter((u) => u.snapshot).length >= 2)
    hub.stop()
  })

  it('restart drops the cached quote token (finding #17)', async () => {
    let fetched = 0
    const states: string[] = []
    const hub = new MarketDataHub(
      async () => {
        fetched++
        return { token: `t${fetched}`, url: `ws://127.0.0.1:${server.port}/dxlink`, level: 'test' }
      },
      (s) => states.push(s),
      10
    )
    hub.start()
    await waitFor(() => states.includes('connected'))
    expect(fetched).toBe(1)
    hub.restart()
    await waitFor(() => fetched === 2)
    hub.stop()
  })
})
