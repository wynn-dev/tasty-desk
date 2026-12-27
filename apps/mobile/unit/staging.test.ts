import type { Instrument } from '@tasty-desk/core/types'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { aside, setAside, stageOn, stageStrategy, tapStrike, underlyingsOf, undoNewOrder, waiting } from '../lib/staging'
import { editTicket, newTicket, ticketPhase } from '../lib/orders'
import { multiLeg, ticket } from '../lib/state'
import { draftOf } from '../lib/ticket'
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
