import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { underlyingSymbol } from '@tasty-desk/core'
import type { ChainExpiration, MarketMetrics, OptionChain, VolSurface } from '@tasty-desk/core/types'
import { PROTOCOL_FEATURES, RpcError } from '@tasty-desk/protocol'
import { MetricsService } from '../src/analytics/metrics'
import { pickExpirations, pickStrikes } from '../src/analytics/surface'
import { newClient, pairClient, startServer, waitFor, type Harness, type TestClient } from './helpers'

// Options analytics end to end against the simulator: market metrics, the
// enriched chain, and live volatility surfaces over the client protocol.

let h: Harness
let t: TestClient
beforeAll(async () => {
  h = await startServer({}, { surface: { intervalMs: 300, lingerMs: 200 } })
  await waitFor(() => h.server.session.status.api === 'connected', 10_000, 'simulator brokerage')
  t = await pairClient(h)
})
afterAll(async () => {
  t?.client.close()
  await h?.close()
})

describe('protocol 2.1 features', () => {
  it('announces the analytics features in ready', () => {
    expect(t.client.features).toEqual([...PROTOCOL_FEATURES])
    expect(t.client.hasFeature('analytics.surface')).toBe(true)
  })
})

describe('market metrics', () => {
  it('maps the simulator metrics', async () => {
    const [aapl, spy] = await t.client.call('market.metrics', { symbols: ['AAPL', 'SPY'] })
    expect(aapl.symbol).toBe('AAPL')
    expect(aapl.ivIndex).toBeGreaterThan(0.05)
    expect(aapl.ivIndex).toBeLessThan(2)
    expect(aapl.ivRank).toBeGreaterThanOrEqual(0)
    expect(aapl.ivRank).toBeLessThanOrEqual(1)
    expect(aapl.hv30).toBeLessThan(2) // percent normalized to decimal
    expect(aapl.earnings?.date).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    expect(aapl.expirationIvs.length).toBeGreaterThan(5)
    expect(spy.earnings?.date).toBeUndefined()
    expect(spy.dividendExDate).toMatch(/^\d{4}-\d{2}-\d{2}$/)
  })

  it('rejects malformed symbols', async () => {
    await expect(t.client.call('market.metrics', { symbols: ['not a symbol'] })).rejects.toBeInstanceOf(RpcError)
  })

  it('subscribers get the current values as events', async () => {
    const got: MarketMetrics[] = []
    const off = t.client.on('metrics', (m) => got.push(m))
    t.client.subscribeMetrics(['MSFT'])
    await waitFor(() => got.find((m) => m.symbol === 'MSFT'), 5000, 'metrics event')
    t.client.unsubscribeMetrics(['MSFT'])
    off()
  })

  it('replays more than one request worth of subscriptions on connect', async () => {
    const paired = await pairClient(h)
    paired.client.close()
    const c = newClient(h.url, paired.signer, paired.deviceId)
    const got = new Set<string>()
    c.on('metrics', (m) => got.add(m.symbol))
    c.subscribeMetrics(Array.from({ length: 100 }, (_, i) => `SYM${i}X`))
    c.subscribeMetrics(['AAPL'])
    c.connect()
    await waitFor(() => got.has('AAPL') && got.has('SYM0X'), 5000, 'metrics of both requests')
    c.close()
  })

  it('answers at once while tastytrade is not connected', async () => {
    const own = await startServer()
    const { client } = await pairClient(own)
    own.server.session.stop()
    await expect(client.call('market.metrics', { symbols: ['AAPL'] })).rejects.toMatchObject({ code: 'not_connected' })
    client.close()
    await own.close()
  })

  it('a fetch that throws at once does not leave the symbol stuck', async () => {
    let ready = false
    const svc = new MetricsService(
      (syms) => {
        if (!ready) throw new Error('not connected')
        return Promise.resolve(syms.map((symbol) => ({ symbol, ivIndex: 0.2, expirationIvs: [], fetchedAt: Date.now() })))
      },
      { batchMs: 1 }
    )
    await expect(svc.get(['AAPL'])).rejects.toThrow(/not connected/)
    ready = true
    expect((await svc.get(['AAPL']))[0].symbol).toBe('AAPL')
    svc.stop()
  })

  it('caches and batches', async () => {
    let calls = 0
    const seen: string[][] = []
    const svc = new MetricsService(
      async (syms) => {
        calls++
        seen.push(syms)
        return syms.map((symbol) => ({ symbol, ivIndex: 0.2, expirationIvs: [], fetchedAt: Date.now() }))
      },
      { ttlMs: 60_000, batchMs: 5 }
    )
    const [a, b] = await Promise.all([svc.get(['AAPL', 'SPY']), svc.get(['SPY', 'QQQ'])])
    expect(a.map((m) => m.symbol)).toEqual(['AAPL', 'SPY'])
    expect(b.map((m) => m.symbol)).toEqual(['SPY', 'QQQ'])
    expect(calls).toBe(1)
    expect(seen[0].sort()).toEqual(['AAPL', 'QQQ', 'SPY'])
    await svc.get(['AAPL'])
    expect(calls).toBe(1)
    svc.stop()
  })

  it('answers with stale values when a refresh fails', async () => {
    let fail = false
    const svc = new MetricsService(
      async (syms) => {
        if (fail) throw new Error('rate limited')
        return syms.map((symbol) => ({ symbol, ivIndex: 0.2, expirationIvs: [], fetchedAt: Date.now() }))
      },
      { ttlMs: 60_000, batchMs: 1 }
    )
    await svc.get(['AAPL'])
    fail = true
    const again = await svc.get(['AAPL'], 0)
    expect(again[0].symbol).toBe('AAPL')
    await expect(svc.get(['NEW'])).rejects.toThrow(/rate limited/)
    svc.stop()
  })
})

describe('enriched chain', () => {
  let spx: OptionChain
  it('classifies expirations, roots and settlement for an index', async () => {
    const inst = await t.client.call('symbols.resolve', { input: 'SPX' })
    spx = await t.client.call('chain.get', { underlying: inst })
    expect(spx.roots?.sort()).toEqual(['SPX', 'SPXO', 'SPXW'])
    const kinds = new Set(spx.expirations.map((e) => e.kind))
    for (const k of ['W', 'M', 'Q', 'EOM']) expect(kinds.has(k as ChainExpiration['kind'])).toBe(true)
    const monthly = spx.expirations.find((e) => e.kind === 'M')!
    expect(monthly.root).toBe('SPX')
    expect(monthly.settlement).toBe('AM')
    expect(spx.expirations.filter((e) => e.root === 'SPXW').every((e) => e.settlement === 'PM')).toBe(true)
    expect(spx.expirations.some((e) => e.root === 'SPXO' && e.settlement === 'AM')).toBe(true)
  })

  it('adds IV, expected moves and event markers', async () => {
    const inst = await t.client.call('symbols.resolve', { input: 'AAPL' })
    const c = await t.client.call('chain.get', { underlying: inst })
    expect(c.metrics?.symbol).toBe('AAPL')
    const e = c.expirations.find((x) => x.dte >= 20)!
    expect(e.t).toBeGreaterThan(0)
    expect(e.iv).toBeGreaterThan(0)
    expect(e.spot).toBeGreaterThan(0)
    expect(e.expectedMove).toBeCloseTo(e.spot! * e.iv! * Math.sqrt(e.t!), 6)
    // the simulator's earnings date sits 6-60 days out: later expirations carry the marker
    const last = c.expirations[c.expirations.length - 1]
    expect(last.earnings).toBe(true)
    expect(c.expirations[0].earnings).toBe(false)
  })

  it('lists a futures expiration once, under the future its options are on', async () => {
    const c = await t.client.call('chain.get', { underlying: await t.client.call('symbols.resolve', { input: '/ES' }) })
    const keys = c.expirations.map((e) => `${e.date}|${e.root}`)
    expect(keys.length).toBeGreaterThan(0)
    expect(new Set(keys).size).toBe(keys.length)
  })

  it('prices each futures expiration off its own future, not the one asked for', async () => {
    const typed = await t.client.call('symbols.resolve', { input: '/GC' })
    const c = await t.client.call('chain.get', { underlying: typed })
    const later = c.expirations.filter((e) => e.underlying !== c.expirations[0].underlying)
    expect(later.length).toBeGreaterThan(0)
    const own = await t.client.call('symbols.resolve', { input: later[0].underlying! })
    expect(later[0].underlyingStreamer).toBe(own.streamerSymbol)
    expect(later[0].underlyingStreamer).not.toBe(c.expirations[0].underlyingStreamer)
    expect(later[0].spot).toBeGreaterThan(0)
  })
})

describe('price steps', () => {
  // a client that has only an order or a position asks for its contract by symbol
  it.each(['SPY', '/ES'])('an option on %s asked by symbol has the steps of its chain', async (input) => {
    const underlying = await t.client.call('symbols.resolve', { input })
    const chain = await t.client.call('chain.get', { underlying })
    const e = chain.expirations.find((x) => x.dte >= 7)!
    const tickSizes = e.tickSizes ?? chain.tickSizes
    expect(tickSizes).toEqual([{ threshold: 3, value: 0.01 }, { value: 0.05 }])
    expect(await t.client.call('symbols.resolve', { input: e.strikes[10].call })).toMatchObject({ symbol: e.strikes[10].call, tickSizes })
  })

  it('a stock and a future have their own', async () => {
    expect((await t.client.call('symbols.resolve', { input: 'SPY' })).tickSizes).toEqual([{ threshold: 1, value: 0.0001 }, { value: 0.01 }])
    expect((await t.client.call('symbols.resolve', { input: '/ES' })).tickSize).toBe(0.25)
  })
})

describe('surface planning', () => {
  it('picks log-spaced expirations, one per date', () => {
    const now = Date.parse('2026-12-21T15:00:00Z')
    const mk = (date: string, type = 'Weekly', settlement = 'PM', n = 10): ChainExpiration => ({
      date,
      dte: 0,
      type,
      settlement,
      strikes: Array.from({ length: n }, (_, i) => ({ strike: 100 + i, call: '', callStreamer: `c${i}`, put: '', putStreamer: `p${i}` }))
    })
    const exps: ChainExpiration[] = []
    for (let d = 0; d < 400; d += 3) exps.push(mk(new Date(now + d * 86_400_000).toISOString().slice(0, 10)))
    exps.push(mk(exps[5].date, 'Regular', 'AM', 5))
    const picked = pickExpirations(exps, 12, now)
    expect(picked).toHaveLength(12)
    expect(new Set(picked.map((e) => e.date)).size).toBe(12)
    expect(picked[0].date).toBe(exps[0].date)
    expect(picked[11].date).toBe(exps[exps.length - 2].date)
    // denser near the front: log spacing
    const gaps = picked.slice(1).map((e, i) => Date.parse(e.date) - Date.parse(picked[i].date))
    expect(gaps[0]).toBeLessThan(gaps[gaps.length - 1])
  })

  it('picks OTM strikes within the σ range and both sides at the money', () => {
    const strikes = Array.from({ length: 201 }, (_, i) => ({ strike: 50 + i, call: '', callStreamer: `C${50 + i}`, put: '', putStreamer: `P${50 + i}` }))
    const e: ChainExpiration = { date: '2027-01-15', dte: 30, type: 'Regular', strikes }
    const p = pickStrikes(e, 150, 0.3, 30 / 365, 1000)
    const lo = 150 * Math.exp(-2.2 * 0.3 * Math.sqrt(30 / 365))
    expect(p[0].strike).toBeGreaterThanOrEqual(lo)
    expect(p.filter((s) => s.call && s.put).map((s) => s.strike)).toEqual([149, 150, 151])
    expect(p.filter((s) => s.strike < 149).every((s) => s.put && !s.call)).toBe(true)
    expect(p.filter((s) => s.strike > 151).every((s) => s.call && !s.put)).toBe(true)
    const thin = pickStrikes(e, 150, 0.3, 30 / 365, 20)
    expect(thin.reduce((n, s) => n + (s.call ? 1 : 0) + (s.put ? 1 : 0), 0)).toBeLessThanOrEqual(20)
    expect(thin.filter((s) => s.call && s.put)).toHaveLength(3)
  })
})

describe('volatility surface', () => {
  it('publishes the first complete sample without waiting for a long refresh interval', async () => {
    const own = await startServer({}, { surface: { intervalMs: 60_000 } })
    try {
      await waitFor(() => own.server.session.status.api === 'connected', 10_000, 'simulator brokerage')
      const { client } = await pairClient(own)
      try {
        // A chain can already be streaming a contract. Its next Greek may
        // arrive later than the initial snapshots of newly added contracts.
        const hub = own.server.session.hub
        const greeksTime = hub.greeksTime.bind(hub)
        let delayed = false
        hub.greeksTime = (symbol) => {
          if (delayed) return greeksTime(symbol)
          delayed = true
          return 0
        }
        const got: VolSurface[] = []
        client.on('surface', (s) => got.push(s))
        client.subscribeSurface('SPY')
        const first = await waitFor(() => got.find((s) => s.state === 'live'), 10_000, 'first sample')
        expect(first.expiries.length).toBeGreaterThanOrEqual(8)
        expect(first.expiries.every((e) => e.quality.live > 0)).toBe(true)
      } finally {
        client.close()
      }
    } finally {
      await own.close()
    }
  })

  it('streams a live surface, then releases its subscriptions', async () => {
    const hub = h.server.session.hub
    const before = hub.subscriptionCount
    const got: VolSurface[] = []
    const off = t.client.on('surface', (s) => s.symbol === 'SPY' && got.push(s))
    t.client.subscribeSurface('SPY')
    const live = await waitFor(() => got.find((s) => s.state === 'live' && s.expiries.length >= 8), 15_000, 'live SPY surface')
    expect(live.subscribed).toBeGreaterThan(100)
    expect(live.subscribed).toBeLessThanOrEqual(1500)
    expect(live.expiries.length).toBeLessThanOrEqual(12)
    expect(live.grid).toHaveLength(live.expiries.length)
    expect(live.gridDeltas).toHaveLength(19)
    // equity-index skew: puts richer than calls, wings above ATM
    const e = live.expiries.find((x) => x.dte >= 20 && x.rr25 !== undefined)!
    expect(e.rr25).toBeLessThan(0)
    expect(e.bf25).toBeGreaterThan(0)
    expect(e.atmIv).toBeGreaterThan(0.05)
    expect(e.metricsIv).toBeGreaterThan(0)
    expect(Math.abs(e.atmIv! - e.metricsIv!)).toBeLessThan(0.03)
    expect(e.straddle).toBeGreaterThan(0)
    expect(e.expectedMove).toBeGreaterThan(0)
    expect(hub.subscriptionCount).toBeGreaterThan(before + live.subscribed)
    const seq = live.seq
    await waitFor(() => got.length && got[got.length - 1].seq > seq, 5000, 'surface update')
    t.client.unsubscribeSurface('SPY')
    off()
    await waitFor(() => h.server.surfaces.stats().length === 0, 5000, 'surface released')
    await waitFor(() => hub.subscriptionCount <= before + 4, 5000, 'subscriptions released')
  })

  it('shares one sampler between clients', async () => {
    const t2 = await pairClient(h)
    const a: VolSurface[] = []
    const b: VolSurface[] = []
    t.client.on('surface', (s) => s.symbol === 'QQQ' && a.push(s))
    t2.client.on('surface', (s) => s.symbol === 'QQQ' && b.push(s))
    t.client.subscribeSurface('QQQ')
    t2.client.subscribeSurface('QQQ')
    await waitFor(() => a.some((s) => s.state === 'live') && b.some((s) => s.state === 'live'), 15_000, 'both clients live')
    expect(h.server.surfaces.stats()).toEqual([expect.objectContaining({ symbol: 'QQQ', subscribers: 2 })])
    t2.client.close()
    await waitFor(() => h.server.surfaces.stats()[0]?.subscribers === 1, 5000, 'one subscriber left')
    t.client.unsubscribeSurface('QQQ')
    await waitFor(() => h.server.surfaces.stats().length === 0, 5000, 'released')
  })

  it.each(['BRK.B 261224C00245000', 'BRKB  261224C00245000', 'BFB   261224C00245000'])('a linked share-class option (%s) gets a live surface of its underlying', async (option) => {
    const symbol = underlyingSymbol(option)
    const chain = await t.client.call('chain.get', { underlying: await t.client.call('symbols.resolve', { input: symbol }) })
    expect(chain.metrics?.ivIndex).toBeGreaterThan(0)
    const got: VolSurface[] = []
    const off = t.client.on('surface', (s) => s.symbol === symbol && got.push(s))
    t.client.subscribeSurface(symbol)
    await waitFor(() => got.some((s) => s.state === 'live' && s.expiries.every((e) => e.atmIv! > 0)), 15_000, `live ${symbol} surface`)
    t.client.unsubscribeSurface(symbol)
    off()
  })

  // every name of a share class is one equity, and MOG/A's root (MOGA) names another: no options
  it.each(['BF/A', 'BRK/A', 'BRKB', 'BFB', 'BRK.B', 'BF/B', 'BRK/B', 'AAPL', 'SPX', 'MOG/A'])('every simulated option on %s is priced on that equity', async (input) => {
    const market = h.server.session.sim!.market
    const underlying = await t.client.call('symbols.resolve', { input })
    const spot = market.underlyingByStreamer(underlying.streamerSymbol)!
    const chain = await t.client.call('chain.get', { underlying })
    const streamers = chain.expirations.flatMap((e) => e.strikes.flatMap((s) => [s.callStreamer, s.putStreamer]))
    expect(streamers.length > 0).toBe(input !== 'MOG/A')
    expect(streamers.filter((s) => market.optionQuote(market.parseOptionStreamer(s)!)?.u !== spot)).toEqual([])
    expect(market.equity(input)).toBe(spot)
  })

  it('says so when the server is older than surfaces, instead of loading forever', async () => {
    const old = await pairClient(h)
    ;(old.client as unknown as { _features: string[] })._features = [] // what a protocol 2.0 `ready` leaves
    const got: VolSurface[] = []
    old.client.on('surface', (s) => got.push(s))
    old.client.subscribeSurface('SPY')
    const s = await waitFor(() => got[0], 2000, 'error state')
    expect(s).toMatchObject({ symbol: 'SPY', state: 'error', error: expect.stringContaining('Update tdsrv') })
    old.client.close()
  })

  it('reports an unknown symbol as an error state', async () => {
    const got: VolSurface[] = []
    t.client.on('surface', (s) => s.symbol === '/ZZ' && got.push(s))
    t.client.subscribeSurface('/ZZ')
    const err = await waitFor(() => got.find((s) => s.state === 'error'), 10_000, 'error state')
    expect(err.error).toBeTruthy()
    t.client.unsubscribeSurface('/ZZ')
  })
})
