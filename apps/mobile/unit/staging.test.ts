import { TastyApi } from '@tasty-desk/core'
import type { Instrument } from '@tasty-desk/core/types'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { FUTURE_PRODUCTS } from '../../server/src/sim/market'
import { MockTransport } from '../../server/src/sim/transport'
import { aside, barLines, setAside, stagedBar, stagedWords, stageOn, stageStrategy, tapStrike, underlyingsOf, undoNewOrder, waiting } from '../lib/staging'
import { editTicket, newTicket, ticketPhase } from '../lib/orders'
import { multiLeg, ticket } from '../lib/state'
import { draftOf, type TicketLeg } from '../lib/ticket'
import type { Phase } from '../lib/ticketMachine'
import { intentOf } from './intents'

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
  multiLeg.set(false)
  ticketPhase.set({ kind: 'editing' })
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
    const a = setAside(null, spy, other, true)
    expect(waiting(a, other)).toBe(spy)
    expect(setAside(a, other, draftOf([]), false)).toBeNull()
    expect(waiting(a, draftOf([{ instrument: meta, side: 'buy', ratio: 1 }]))).toBeUndefined()
    // the same order again takes nobody's place
    expect(setAside(null, spy, stageOn(spy, spy660, 'buy', false), true)).toBeNull()
  })
})

describe('a tap that replaces the order in the ticket', () => {
  const spread = () => {
    tapStrike(spy660, 'buy', true)
    tapStrike(spy665, 'sell', true)
    editTicket((d) => ({ ...d, quantity: 3, tif: 'GTC', limit: 1.85, priceEffect: 'Debit' }))
    return ticket.get()
  }
  const spy670 = option('SPY   261229C00670000')

  it('keeps it whole behind Undo, also on the same underlying: legs, size and price', () => {
    const before = spread()
    tapStrike(spy670, 'sell', false)
    expect(symbols()).toEqual([spy670.symbol])
    expect(waiting(aside.get(), ticket.get())).toBe(before)
    undoNewOrder()
    expect(ticket.get()).toEqual(before)
    expect(ticket.get()).toMatchObject({ quantity: 3, tif: 'GTC', limit: 1.85 })
    expect(aside.get()).toBeNull()
  })

  it('so does a strategy', () => {
    const before = spread()
    stageStrategy([{ instrument: spy670, side: 'buy', ratio: 1 }])
    undoNewOrder()
    expect(ticket.get()).toEqual(before)
  })

  it('a second one does not lose the first: Undo goes back one order at a time', () => {
    const before = spread()
    tapStrike(spy670, 'sell', false)
    tapStrike(meta, 'buy', false)
    undoNewOrder()
    expect(symbols()).toEqual([spy670.symbol])
    undoNewOrder()
    expect(ticket.get()).toEqual(before)
  })

  it('a leg that joins the order, or leaves it, replaces nothing', () => {
    spread()
    tapStrike(spy670, 'buy', true)
    tapStrike(spy670, 'buy', false)
    expect(symbols()).toEqual([spy660.symbol, spy665.symbol])
    expect(aside.get()).toBeNull()
  })

  it('an order that was sent never comes back to be sent again; one that was refused does', () => {
    const sent = (outcome: 'accepted' | 'refused'): Phase => ({ kind: 'sent', intent: intentOf({ outcome }), label: '' })
    const before = spread()
    ticketPhase.set(sent('refused'))
    tapStrike(spy670, 'sell', false)
    expect(waiting(aside.get(), ticket.get())).toBe(before)
    ticketPhase.set(sent('accepted'))
    tapStrike(meta, 'buy', false)
    expect(aside.get()).toBeNull()
  })
})

describe('the first tap after a send', () => {
  const spy670 = option('SPY   261229C00670000')
  const sendSpread = () => {
    tapStrike(spy660, 'buy', true)
    tapStrike(spy665, 'sell', true)
    editTicket((d) => ({ ...d, quantity: 3, tif: 'GTC' }))
    ticketPhase.set({ kind: 'sent', intent: intentOf({ outcome: 'accepted' }), label: '' })
  }

  it('on a strike of the order that was sent stages that option, on the side tapped', () => {
    sendSpread()
    tapStrike(spy660, 'buy', false)
    expect(ticket.get().legs).toEqual([{ instrument: spy660, side: 'buy', ratio: 1 }])
    expect(ticket.get()).toMatchObject({ quantity: 1, tif: 'Day' })
    expect(aside.get()).toBeNull()
  })

  it('starts a new order with MULTI-LEG on too, and the next tap joins that one', () => {
    sendSpread()
    tapStrike(spy670, 'buy', true)
    expect(symbols()).toEqual([spy670.symbol])
    expect(ticket.get()).toMatchObject({ quantity: 1, tif: 'Day' })
    tapStrike(spy665, 'sell', true)
    expect(symbols()).toEqual([spy670.symbol, spy665.symbol])
    expect(aside.get()).toBeNull()
  })
})

describe('MULTI-LEG belongs to the order', () => {
  const phase = async (p: Phase) => {
    ticketPhase.set(p)
    await Promise.resolve()
  }

  it('stays while the order is built and reviewed, and ends when it is sent', async () => {
    multiLeg.set(true)
    tapStrike(spy660, 'buy', multiLeg.get())
    const intent = intentOf({ outcome: 'reviewed' })
    await phase({ kind: 'reviewed', intent, label: '' })
    await phase({ kind: 'sending', intent, label: '' })
    expect(multiLeg.get()).toBe(true)
    await phase({ kind: 'sent', intent, label: '' })
    expect(multiLeg.get()).toBe(false)
    // turned on for the next one, news of the last leaves it alone
    multiLeg.set(true)
    await phase({ kind: 'sent', intent: { ...intent, outcome: 'accepted' }, label: '' })
    expect(multiLeg.get()).toBe(true)
  })

  it('stays when the order was refused, and ends when it is cleared', async () => {
    multiLeg.set(true)
    await phase({ kind: 'sent', intent: intentOf({ outcome: 'refused' }), label: '' })
    expect(multiLeg.get()).toBe(true)
    newTicket()
    expect(multiLeg.get()).toBe(false)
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
  const bar = (l: TicketLeg[], width: number, k = 1, isNew = false, quantity = 1) => stagedBar({ legs: l, quantity }, 'CR mid 1.25', { width, k, slim: false, isNew }, measure)
  const leg = (symbol: string, side: 'buy' | 'sell') => ({ instrument: option(symbol), side, ratio: 1 })
  const condor = (last = 'SPXW  270108C07000000') => [leg('SPXW  270108P06700000', 'buy'), leg('SPXW  270108P06800000', 'sell'), leg('SPXW  270108C06900000', 'sell'), leg(last, 'buy')]
  const four = [leg('SPXW  270108C06850000', 'sell'), leg('SPXW  270108P06850000', 'sell'), leg('SPX   270115C06850000', 'buy'), leg('SPX   270115P06850000', 'buy')]
  const two = legs(spy660, option('SPY   270219C00660000'))

  it('legs too long for their line start beside the name', () => {
    expect(bar(two, 420)).toMatchObject({ name: 'SPY', first: '', rest: '+1 12/29/26 660C  −1 02/19/27 660C', count: false })
    expect(bar(two, 330)).toMatchObject({ name: 'SPY', first: '+1 12/29/26 660C', rest: '−1 02/19/27 660C', count: false, price: 'CR 1.25' })
  })

  it('counts the legs where they do not stand whole, in the narrowest pane, at every text size and beside Undo', () => {
    for (const k of [0.9, 1, 1.3]) {
      expect(bar(condor(), 300, k)).toMatchObject({ name: 'SPX · 4 legs', first: '', count: true, price: 'CR mid 1.25' })
      expect(bar(four, 300, k)).toMatchObject({ name: 'SPX · 4 legs', first: '', count: true, price: 'CR mid 1.25' })
      expect(bar(four, 300, k, true)).toMatchObject({ first: '', mark: '', count: true })
    }
    // beside Undo at the largest text not even the count has room for both
    expect(bar(four, 300, 1.3, true)).toMatchObject({ name: 'SPX', count: true })
    // the dates come before the count alone where there is room for both
    expect(bar(four, 360)).toMatchObject({ name: 'SPX · 4 legs', rest: '2 expirations', count: true })
    // and with the room for them, every leg is there
    expect(bar(condor(), 440)).toMatchObject({ name: 'SPXW 01/08/27', rest: '+1 6700P  −1 6800P  −1 6900C  +1 7000C', count: false })
  })

  it('says the price in every pane: beside the name, else after the legs', () => {
    const iron = [leg('SPY   261230P00680000', 'sell'), leg('SPY   261230C00700000', 'sell'), leg('SPY   261230C00705000', 'buy'), leg('SPY   261230P00675000', 'buy')]
    expect(barLines(bar(iron, 600))).toEqual(['SPY 12/30/26 · CR mid 1.25', '−1 680P  −1 700C  +1 705C  +1 675P'])
    expect(barLines(bar(iron, 370))).toEqual(['SPY 12/30/26 −1 680P  −1 700C', '+1 705C  +1 675P · CR mid 1.25'])
    expect(barLines(bar(iron.slice(0, 1), 310))).toEqual(['SPY 12/30/26', '−1 680P · CR mid 1.25'])
  })

  it('says the size that goes out: the total of one leg, how many spreads of several', () => {
    const iron = [leg('SPY   261230P00680000', 'sell'), leg('SPY   261230C00700000', 'sell'), leg('SPY   261230C00705000', 'buy'), leg('SPY   261230P00675000', 'buy')]
    const sized = (l: TicketLeg[], width: number, quantity: number, k = 1, isNew = false) => barLines(bar(l, width, k, isNew, quantity))
    expect(sized(iron.slice(3), 600, 2)).toEqual(['SPY 12/30/26 · CR mid 1.25', '+2 675P'])
    expect(sized(iron, 600, 2)).toEqual(['2 × SPY 12/30/26 · CR mid 1.25', '−1 680P  −1 700C  +1 705C  +1 675P'])
    expect(sized([{ ...iron[0], ratio: 2 }, iron[3]], 600, 3)).toEqual(['3 × SPY 12/30/26 · CR mid 1.25', '−2 680P  +1 675P'])
    // it is there in every pane, also where the legs are only counted
    for (const l of [iron.slice(3), iron, condor(), four])
      for (const k of [0.9, 1, 1.3])
        for (const isNew of [false, true]) for (let width = 300; width <= 1000; width += 10) expect(sized(l, width, 12, k, isNew).join(' | '), `@${width} ×${k}`).toMatch(l.length > 1 ? /^12 × / : /^12 × |\+12 /)
  })

  it('what it says is never wider than its room, nor smaller than standard size', () => {
    const single = legs(future('./ESH7 ESW 270108P6325'))
    for (const l of [legs(spy660), single, two, condor(), four])
      for (const k of [0.9, 1, 1.15, 1.3])
        for (const isNew of [false, true])
          for (let width = 300; width <= 700; width += 5) {
            const b = bar(l, width, k, isNew, 12)
            const buttons = ['RISK', 'TRADE', ...(isNew ? ['UNDO'] : [])]
            const room = width - 20 - buttons.reduce((w, t) => w + measure(t, 11.5) * k + (b.tight ? 18 : 30), 0)
            const [name, under] = barLines(b)
            const size = k * b.drawn
            const at = `${name} | ${under} @${width} ×${k}${isNew ? ' undo' : ''}`
            expect((measure(name.toUpperCase(), 10) + name.length * 0.8) * size, at).toBeLessThanOrEqual(room + 0.01)
            expect(measure(under, 11.5) * size, at).toBeLessThanOrEqual(room + 0.01)
            // the price is never what makes room
            expect(`${name} ${under}`, at).toMatch(/CR (mid )?1\.25/)
            expect(size, at).toBeGreaterThanOrEqual(Math.min(1, k) - 1e-9)
            if (!b.count) expect([b.first, b.rest].filter(Boolean).join('  '), at).toBe(stagedWords(l, 12).legs.join('  '))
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
