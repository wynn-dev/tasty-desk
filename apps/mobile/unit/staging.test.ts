import { TastyApi } from '@tasty-desk/core'
import type { Instrument } from '@tasty-desk/core/types'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { FUTURE_PRODUCTS } from '../../server/src/sim/market'
import { MockTransport } from '../../server/src/sim/transport'
import { aside, setAside, stagedBar, stagedWords, stageOn, stageStrategy, tapStrike, underlyingsOf, undoNewOrder, waiting } from '../lib/staging'
import { ticket } from '../lib/state'
import { draftOf, type TicketLeg } from '../lib/ticket'

vi.mock('../lib/conn', () => ({ call: async () => undefined, conn: { get: () => ({}), subscribe: () => () => {} }, onServer: () => {}, getClient: () => undefined, signingClient: () => undefined }))
vi.mock('../lib/persist', () => ({ readJson: () => undefined, writeJson: () => {}, stored: (k: string) => k }))
vi.mock('../lib/quotes', () => ({ getQuote: () => undefined, isFresh: () => false }))
vi.mock('../lib/device', () => ({ confirmTrade: async () => {} }))

const option = (symbol: string): Instrument => ({ symbol, streamerSymbol: `.${symbol.replace(/\s/g, '')}`, instrumentType: 'Equity Option', multiplier: 100 })
const spy660 = option('SPY   261229C00660000')
const spy665 = option('SPY   261229C00665000')
const meta = option('META  270108C00700000')
const symbols = () => ticket.get().legs.map((l) => l.instrument.symbol)

beforeEach(() => {
  ticket.set(draftOf([]))
  aside.set(null)
})

describe('a staged order has one underlying', () => {
  it('a strike of another one starts a new order, also while adding legs', () => {
    const d = stageOn(stageOn(draftOf([]), spy660, 'buy', false), spy665, 'sell', true)
    expect(d.legs).toHaveLength(2)
    const other = stageOn(d, meta, 'buy', true)
    expect(other.legs.map((l) => l.instrument.symbol)).toEqual([meta.symbol])
    expect(underlyingsOf(other.legs)).toEqual(['META'])
  })

  it('the order it took the place of comes back whole, also after more legs', () => {
    tapStrike(spy660, 'buy', false)
    tapStrike(spy665, 'sell', true)
    const before = ticket.get()
    expect(waiting(aside.get(), before)).toBeUndefined()
    tapStrike(meta, 'buy', true)
    expect(symbols()).toEqual([meta.symbol])
    expect(waiting(aside.get(), ticket.get())).toBe(before)
    tapStrike(option('META  270108C00710000'), 'sell', true)
    expect(symbols()).toHaveLength(2)
    undoNewOrder()
    expect(symbols()).toEqual([spy660.symbol, spy665.symbol])
    expect(aside.get()).toBeNull()
  })

  it('a strategy of another underlying is a new order too', () => {
    tapStrike(spy660, 'buy', false)
    stageStrategy([{ instrument: meta, side: 'buy', ratio: 1 }])
    expect(symbols()).toEqual([meta.symbol])
    undoNewOrder()
    expect(symbols()).toEqual([spy660.symbol])
  })

  it('nothing waits once the order was cleared, sent, or changed elsewhere', () => {
    const spy = stageOn(draftOf([]), spy660, 'buy', false)
    const other = stageOn(spy, meta, 'buy', false)
    const a = setAside(null, spy, other)
    expect(waiting(a, other)).toBe(spy)
    expect(setAside(a, other, draftOf([]))).toBeNull()
    expect(waiting(a, draftOf([{ instrument: meta, side: 'buy', ratio: 1 }]))).toBeUndefined()
    // a leg swapped for one of the same underlying keeps nothing
    expect(setAside(null, spy, stageOn(spy, spy665, 'buy', false))).toBeNull()
  })
})

describe('the staged bar names its own legs', () => {
  const legs = (...l: Instrument[]) => l.map((instrument, i) => ({ instrument, side: i % 2 ? ('sell' as const) : ('buy' as const), ratio: 1 }))
  const future = (symbol: string): Instrument => ({ symbol, streamerSymbol: symbol, instrumentType: 'Future Option', multiplier: 50 })

  it('in the words of the contract names, whatever symbol is followed', () => {
    expect(stagedWords(legs(meta))).toEqual({ name: 'META 01/08/27', legs: ['+1 700C'] })
    expect(stagedWords(legs(spy660, spy665))).toEqual({ name: 'SPY 12/29/26', legs: ['+1 660C', '−1 665C'] })
    expect(stagedWords([{ instrument: spy660, side: 'sell', ratio: 2 }]).legs).toEqual(['−2 660C'])
    expect(stagedWords(legs(future('./ESH7 ESW 270108P6325')))).toEqual({ name: 'ESH7 01/08/27 (ESW)', legs: ['+1 6325P'] })
  })

  it('a leg says itself what the legs do not share', () => {
    expect(stagedWords(legs(spy660, option('SPY   270219C00660000')))).toEqual({ name: 'SPY', legs: ['+1 12/29/26 660C', '−1 02/19/27 660C'] })
    expect(stagedWords(legs(option('SPX   270115C06025000'), option('SPXW  270115C06025000')))).toEqual({ name: 'SPX 01/15/27', legs: ['+1 SPX 6025C', '−1 SPXW 6025C'] })
    expect(stagedWords(legs(future('./ESH7 ESW 270108P6325'), future('./ESH7 ES 270115P6325')))).toEqual({ name: 'ESH7', legs: ['+1 01/08/27 6325P (ESW)', '−1 01/15/27 6325P (ES)'] })
    expect(stagedWords(legs({ symbol: 'SPY', streamerSymbol: 'SPY', instrumentType: 'Equity' }, spy660))).toEqual({ name: 'SPY 12/29/26', legs: ['+1 SPY', '−1 660C'] })
  })

  // letter widths of the phone's own font, per point of size, measured on a Mac; the page's allowance is the app's
  const WIDTHS: Record<string, number> = Object.fromEntries('0.68 1.51 2.64 3.67 4.68 5.66 6.68 7.62 8.69 9.68 /.34 A.72 B.69 C.74 D.75 E.62 F.6 G.77 H.78 I.31 J.59 K.7 L.6 M.91 N.77 O.79 P.67 Q.79 R.69 S.67 T.66 U.76 V.72 W1.01 X.72 Y.7 Z.68 ·.34 +.67 −.67 (.42 ).42 ..34'.split(' ').map((w) => [w[0], Number(w.slice(1))]))
  const measure = (t: string, size: number) => [...t].reduce((w, c) => w + (c === ' ' ? 0.28 : (WIDTHS[c] ?? 0.6)), 0) * size * 1.15
  const bar = (l: TicketLeg[], width: number, k = 1, isNew = false) => stagedBar(l, 'CR mid 1.25', { width, k, slim: false, isNew }, measure)
  const leg = (symbol: string, side: 'buy' | 'sell') => ({ instrument: option(symbol), side, ratio: 1 })
  const condor = (last = 'SPXW  270108C07000000') => [leg('SPXW  270108P06700000', 'buy'), leg('SPXW  270108P06800000', 'sell'), leg('SPXW  270108C06900000', 'sell'), leg(last, 'buy')]
  const four = [leg('SPXW  270108C06850000', 'sell'), leg('SPXW  270108P06850000', 'sell'), leg('SPX   270115C06850000', 'buy'), leg('SPX   270115P06850000', 'buy')]
  const two = legs(spy660, option('SPY   270219C00660000'))

  it('legs too long for their line start beside the name', () => {
    expect(bar(two, 420)).toMatchObject({ name: 'SPY', first: '', rest: '+1 12/29/26 660C  −1 02/19/27 660C', count: false })
    expect(bar(two, 300)).toMatchObject({ name: 'SPY', first: '+1 12/29/26 660C', rest: '−1 02/19/27 660C', count: false, price: false })
  })

  it('counts the legs where they do not stand whole, in the narrowest pane, at every text size and beside Undo', () => {
    for (const k of [0.9, 1, 1.3]) {
      expect(bar(condor(), 300, k)).toMatchObject({ name: 'SPX · 4 legs', first: '', rest: '1 expiration', count: true })
      expect(bar(four, 300, k)).toMatchObject({ name: 'SPX · 4 legs', first: '', rest: '2 expirations', count: true })
      expect(bar(four, 300, k, true)).toMatchObject({ first: '', mark: '', count: true })
    }
    // beside Undo at the largest text not even the count has room for both
    expect(bar(four, 300, 1.3, true)).toMatchObject({ name: 'SPX', rest: '4 legs' })
    // and with the room for them, every leg is there
    expect(bar(condor(), 440)).toMatchObject({ name: 'SPXW 01/08/27', rest: '+1 6700P  −1 6800P  −1 6900C  +1 7000C', count: false })
  })

  it('what it says is never wider than its room, nor smaller than standard size', () => {
    const single = legs(future('./ESH7 ESW 270108P6325'))
    for (const l of [legs(spy660), single, two, condor(), four])
      for (const k of [0.9, 1, 1.15, 1.3])
        for (const isNew of [false, true])
          for (let width = 300; width <= 700; width += 5) {
            const b = bar(l, width, k, isNew)
            const buttons = ['RISK', 'TRADE', ...(isNew ? ['UNDO'] : [])]
            const room = width - 20 - buttons.reduce((w, t) => w + measure(t, 11.5) * k + (b.tight ? 18 : 30), 0)
            const name = b.first ? `${b.name} ${b.first}` : b.price ? `${b.name} · CR mid 1.25` : b.name
            const size = k * b.drawn
            const at = `${name} | ${b.mark}${b.rest} @${width} ×${k}${isNew ? ' undo' : ''}`
            expect((measure(name.toUpperCase(), 10) + name.length * 0.8) * size, at).toBeLessThanOrEqual(room + 0.01)
            expect(measure(b.mark + b.rest, 11.5) * size, at).toBeLessThanOrEqual(room + 0.01)
            expect(size, at).toBeGreaterThanOrEqual(Math.min(1, k) - 1e-9)
            if (!b.count) expect([b.first, b.rest].filter(Boolean).join('  '), at).toBe(stagedWords(l).legs.join('  '))
          }
  })

  it("no two contracts of the simulator's chains read alike, alone or beside another leg", async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-12-22T14:00:00Z') })
    const api = new TastyApi(new MockTransport())
    const chains = await Promise.all([...['SPX', 'SPY', 'QQQ', 'IWM', 'NVDA', 'AAPL', 'TSLA'].map((s) => api.equityChain(s)), ...FUTURE_PRODUCTS.map((p) => api.futuresChain(p.code))]).finally(() => vi.useRealTimers())
    const contracts = [...new Set(chains.flatMap((c) => c.expirations.flatMap((e) => e.strikes.flatMap((k) => [k.call, k.put]))))].map((s) => (s.startsWith('.') ? future(s) : option(s)))
    const text = (l: Instrument[]) => {
      const w = stagedWords(legs(...l))
      return `${w.name} ${w.legs.join('  ')}`
    }
    expect(contracts.length).toBeGreaterThan(1000)
    expect(contracts.some((c) => c.symbol.startsWith('SPXW')) && contracts.some((c) => c.instrumentType === 'Future Option')).toBe(true)
    expect(new Set(contracts.map((c) => text([c]))).size).toBe(contracts.length)
    const spx = contracts.filter((c) => underlyingsOf(legs(c))[0] === 'SPX')
    expect(new Set(spx.map((c) => text([spx[0], c]))).size).toBe(spx.length)
  })
})
