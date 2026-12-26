import { afterEach, describe, expect, it } from 'bun:test'
import type { LiveTrade } from '@tasty-desk/core'
import type { InstrumentType, PriceAlerts } from '@tasty-desk/core/types'
import { AlertService } from '../src/alerts'
import { newClient, pairClient, startServer, waitFor, type Harness } from './helpers'

/** A feed that says exactly what a test tells it to. */
function setup(saved?: PriceAlerts) {
  const watchers = new Map<string, Set<(t: LiveTrade) => void>>()
  const last = new Map<string, LiveTrade>()
  const told: PriceAlerts[] = []
  const feed = {
    isConnected: true,
    isRealtime: true,
    liveTrade: (s: string) => (feed.isRealtime ? last.get(s) : undefined),
    watchTrades(s: string, on: (t: LiveTrade) => void) {
      const set = watchers.get(s) ?? new Set()
      watchers.set(s, set.add(on))
      return () => void (set.delete(on), set.size || watchers.delete(s))
    }
  }
  let disk = saved && JSON.stringify(saved)
  let full = false
  const open = () => {
    const s = new AlertService({
      feed,
      waitMs: 20,
      load: () => disk && JSON.parse(disk),
      save: (l) => {
        if (full) throw new Error('disk is full')
        disk = JSON.stringify(l)
      },
      changed: (l) => told.push(structuredClone(l)),
      log: () => {}
    })
    s.start()
    return s
  }
  return {
    feed,
    open,
    told,
    watched: () => [...watchers.keys()],
    disk: () => JSON.parse(disk ?? '{"alerts":[]}') as PriceAlerts,
    fill: (v: boolean) => (full = v),
    trade(s: string, price: number, at = Date.now()) {
      last.set(s, { price, at })
      watchers.get(s)?.forEach((on) => on({ price, at }))
    }
  }
}
const msft = (price: number, symbol = 'MSFT', instrumentType: InstrumentType = 'Equity') => ({ symbol, streamerSymbol: symbol, instrumentType, price })

describe('when an alert is reached', () => {
  it('by the first trade at the price, above and below, and only once', async () => {
    const t = setup()
    const s = t.open()
    t.trade('MSFT', 490, 1000)
    const down = await s.add(msft(480))
    const up = await s.add(msft(500))
    expect([down.side, up.side]).toEqual(['below', 'above'])
    expect(down.from).toEqual({ price: 490, at: 1000 })
    t.told.length = 0
    t.trade('MSFT', 480.01, 2000)
    t.trade('MSFT', 499.99, 3000)
    expect(t.told).toEqual([])
    t.trade('MSFT', 480, 4000)
    expect(t.told).toHaveLength(1)
    expect(s.list().alerts.map((a) => a.reached)).toEqual([{ price: 480, at: 4000 }, undefined])
    // back and through again, and further
    for (const p of [481, 480, 479, 470]) t.trade('MSFT', p, 5000)
    expect(t.told).toHaveLength(1)
    expect(s.list().alerts[0].reached).toEqual({ price: 480, at: 4000 })
    t.trade('MSFT', 500, 6000)
    expect(t.told).toHaveLength(2)
    expect(t.watched()).toEqual([])
  })

  it('by a jump across it', async () => {
    const t = setup()
    const s = t.open()
    t.trade('MSFT', 490)
    await s.add(msft(480))
    t.trade('MSFT', 455.5)
    expect(s.list().alerts[0].reached?.price).toBe(455.5)
  })

  it('to the exact tick: options in cents, futures in 1/32 and below zero', async () => {
    const t = setup()
    const s = t.open()
    const opt = '.SPY261218C700'
    t.trade(opt, 0.1)
    await s.add(msft(0.3, opt, 'Equity Option'))
    t.trade(opt, 0.29)
    expect(s.list().alerts[0].reached).toBeUndefined()
    // as sums of ticks come out: 0.30000000000000004 and 0.29999999999999999
    t.trade(opt, 0.1 + 0.2)
    expect(s.list().alerts[0].reached?.price).toBe(0.3)
    t.trade('/ZB', 118.03125)
    await s.add(msft(118, '/ZB', 'Future'))
    t.trade('/ZB', 118.015625)
    expect(s.list().alerts[1].reached).toBeUndefined()
    t.trade('/ZB', 118)
    expect(s.list().alerts[1].reached).toBeDefined()
    t.trade('/CL', 2)
    await s.add(msft(-5, '/CL', 'Future'))
    t.trade('/CL', -37.63)
    expect(s.list().alerts[2].reached?.price).toBe(-37.63)
  })

  it('never by a trade from before it was set, nor by no price at all', async () => {
    const t = setup()
    const s = t.open()
    t.trade('MSFT', 490, 5000)
    await s.add(msft(480))
    t.trade('MSFT', 479, 4000)
    t.trade('MSFT', 0, 6000)
    t.trade('MSFT', NaN, 6000)
    expect(s.list().alerts[0].reached).toBeUndefined()
  })

  it('once also when it cannot be saved, and saved before it is told', async () => {
    const t = setup()
    const s = t.open()
    t.trade('MSFT', 490)
    await s.add(msft(480))
    t.fill(true)
    t.trade('MSFT', 480)
    t.trade('MSFT', 479)
    expect(t.told.filter((l) => l.alerts[0].reached)).toHaveLength(1)
    // but a change that cannot be saved is refused
    expect(s.add(msft(470))).rejects.toThrow('disk is full')
    expect(s.list().alerts).toHaveLength(1)
  })
})

describe('across a restart', () => {
  it('goes on watching, and the first trade it hears counts, with its own time', async () => {
    const t = setup()
    let s = t.open()
    t.trade('MSFT', 490, 1000)
    await s.add(msft(480))
    s.stop()
    expect(t.watched()).toEqual([])
    t.trade('MSFT', 470, 2000)
    s = t.open()
    expect(t.watched()).toEqual(['MSFT'])
    expect(s.list().alerts[0].reached).toBeUndefined()
    t.trade('MSFT', 471, 3000)
    expect(s.list().alerts[0].reached).toEqual({ price: 471, at: 3000 })
    s.stop()
    t.told.length = 0
    s = t.open()
    t.trade('MSFT', 470, 4000)
    expect(t.told).toEqual([])
    expect(t.disk().alerts[0].reached).toEqual({ price: 471, at: 3000 })
  })
})

describe('setting one', () => {
  it('is refused with the reason when there is no live last trade, or it is there already', async () => {
    const t = setup()
    const s = t.open()
    await expect(s.add(msft(480))).rejects.toThrow('no last trade')
    expect(t.watched()).toEqual([])
    t.trade('MSFT', 480)
    await expect(s.add(msft(480))).rejects.toThrow('at 480.00 already')
    for (const bad of [0, -1, NaN, '480' as any]) await expect(s.add(msft(bad))).rejects.toThrow('not a price')
    t.feed.isRealtime = false
    await expect(s.add(msft(470))).rejects.toThrow('delayed')
    t.feed.isConnected = false
    await expect(s.add(msft(470))).rejects.toThrow('no live prices')
    expect(s.list().alerts).toEqual([])
  })

  it('waits for the feed to say the last trade of a symbol nobody streams', async () => {
    const t = setup()
    const s = t.open()
    const add = s.add(msft(480))
    t.trade('MSFT', 490)
    expect((await add).side).toBe('below')
    expect(t.watched()).toEqual(['MSFT'])
  })

  it('twice at one price is one alert', async () => {
    const t = setup()
    const s = t.open()
    t.trade('MSFT', 490)
    const [a, b] = await Promise.all([s.add(msft(480)), s.add(msft(480))])
    expect(b.id).toBe(a.id)
    expect(s.list().alerts).toHaveLength(1)
  })

  it('stops at 100 that wait, and keeps the last 50 that were reached', async () => {
    const t = setup()
    const s = t.open()
    t.trade('MSFT', 490, 1)
    for (let n = 0; n < 100; n++) await s.add(msft(300 + n))
    await expect(s.add(msft(200))).rejects.toThrow('100 alerts already')
    for (let n = 0; n < 100; n++) t.trade('MSFT', 399 - n, 10 + n)
    const { alerts } = s.list()
    expect(alerts).toHaveLength(50)
    expect(Math.min(...alerts.map((a) => a.reached!.at))).toBe(60)
    expect(t.disk().alerts).toHaveLength(50)
  })
})

describe('moving and removing', () => {
  it('works out above or below again, and never moves one that was reached', async () => {
    const t = setup()
    const s = t.open()
    t.trade('MSFT', 490)
    const { id } = await s.add(msft(480))
    expect(await s.move(id, 495)).toMatchObject({ id, price: 495, side: 'above' })
    t.trade('MSFT', 480)
    expect(s.list().alerts[0].reached).toBeUndefined()
    t.trade('MSFT', 495)
    await expect(s.move(id, 500)).rejects.toThrow('reached already, at 495.00')
    s.remove([id, 'gone'])
    expect(s.list().alerts).toEqual([])
    await expect(s.move(id, 500)).rejects.toThrow('removed')
  })
})

// ------------------------------------------------------------ the real server and stream, against the simulator

describe('on the server', () => {
  let h: Harness
  afterEach(() => h?.close())
  const stream = () => h.server.session.sim!.server

  it('is watched with no app connected, by trades and never by quotes, and told on the next connect', async () => {
    h = await startServer({}, { forceReadOnly: true })
    const { client, signer, deviceId } = await pairClient(h, ['read'])
    expect(client.features.includes('alerts')).toBe(true)
    await waitFor(() => h.server.session.hub.isRealtime)
    const events: PriceAlerts[] = []
    client.on('alerts', (l) => events.push(l))
    const last = (await client.call('alerts.add', msft(1))).from.price
    await waitFor(() => events.length === 1)
    const { id } = events[0].alerts[0]
    await client.call('alerts.move', { id, price: Math.floor(last / 2) })
    client.close()

    // far through the price, wide and crossed: still nothing
    const quote = (bidPrice: number, askPrice: number) => stream().pushQuote({ eventSymbol: 'MSFT', bidPrice, askPrice, bidSize: 1, askSize: 1, bidTime: Date.now(), askTime: Date.now() })
    quote(1, 2)
    quote(1, 9999)
    quote(300, 1)
    await waitFor(() => h.server.session.hub.peek('MSFT')?.bid !== undefined)
    await new Promise((r) => setTimeout(r, 100))
    expect(h.server.alerts.list().alerts[0].reached).toBeUndefined()

    const at = Date.now() + 5
    stream().pushTrade({ eventSymbol: 'MSFT', price: 7.5, time: at })
    await waitFor(() => h.server.alerts.list().alerts[0].reached)
    await h.restart()
    const again = newClient(h.url, signer, deviceId)
    again.connect()
    await waitFor(() => again.state === 'ready')
    expect((await again.call('alerts.list')).alerts).toMatchObject([{ id, symbol: 'MSFT', reached: { price: 7.5, at } }])
    again.close()
  })

  it('goes on after the stream drops', async () => {
    h = await startServer()
    const { client } = await pairClient(h, ['read'])
    await waitFor(() => h.server.session.hub.isRealtime)
    await client.call('alerts.add', msft(1))
    const { generation } = h.server.session.hub
    stream().dropConnections()
    await waitFor(() => h.server.session.hub.generation > generation && h.server.session.hub.liveTrade('MSFT'), 15_000)
    expect(h.server.alerts.list().alerts[0].reached).toBeUndefined()
    stream().pushTrade({ eventSymbol: 'MSFT', price: 0.5, time: Date.now() + 1000 })
    await waitFor(() => h.server.alerts.list().alerts[0].reached)
    client.close()
  }, 20_000)
})
