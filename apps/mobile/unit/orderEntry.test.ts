import type { Instrument, Order, Position } from '@tasty-desk/core/types'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { orderToShow, ticketOpen } from '../lib/nav'
import { cancelBracket, cancelOrder, changePrice, openLegs, openPosition, openTrade, ordersOn, positionOffer } from '../lib/orderEntry'
import { ticketPhase } from '../lib/orders'
import { orderSheet } from '../lib/orderSheet'
import { aside, tapStrike, undoNewOrder, waiting } from '../lib/staging'
import { ticket, ui } from '../lib/state'
import { draftOf, typePrice } from '../lib/ticket'
import { intentOf } from './intents'

const calls = vi.hoisted(() => [] as string[])
vi.mock('../lib/conn', () => ({
  call: async (method: string) => {
    calls.push(method)
    return new Promise(() => {})
  },
  conn: { get: () => ({}), subscribe: () => () => {} },
  onServer: () => {},
  getClient: () => undefined,
  signingClient: () => undefined
}))
vi.mock('one', () => ({ One: { AppState: { current: () => 'active' } } }))
vi.mock('../lib/persist', () => ({ readJson: () => undefined, writeJson: () => {}, stored: (k: string) => k }))
vi.mock('../lib/quotes', () => ({ getQuote: () => ({ bid: 185.88, ask: 185.92 }), isFresh: () => true }))
vi.mock('../lib/device', () => ({ confirmTrade: () => calls.push('SIGNED') }))
vi.mock('../lib/lock', () => ({ lock: { get: () => ({ locked: false }), subscribe: () => () => {} } }))

const NVDA: Instrument = { symbol: 'NVDA', instrumentType: 'Equity', streamerSymbol: 'NVDA', tickSize: 0.05 }
const SPY: Instrument = { symbol: 'SPY', instrumentType: 'Equity', streamerSymbol: 'SPY', tickSize: 0.01 }
const CALL: Instrument = { symbol: 'SPY   270115C00660000', instrumentType: 'Equity Option', streamerSymbol: '.SPY270115C660', multiplier: 100 }
const held = (x: Partial<Position> = {}) => ({ key: 'k', accountNumber: 'SIM0001', symbol: 'NVDA', instrumentType: 'Equity', underlying: 'NVDA', quantity: 100, streamerSymbol: 'NVDA', ...x }) as Position
const order = (x: Partial<Order> = {}) => ({ id: '31', accountNumber: 'SIM0001', status: 'Live', underlying: 'NVDA', legs: [{ symbol: 'NVDA', instrumentType: 'Equity', quantity: 100, action: 'Sell to Close' }], cancellable: true, editable: true, ...x }) as Order

beforeEach(() => {
  calls.length = 0
  ticketPhase.set({ kind: 'editing' })
  ticket.set(draftOf([]))
  aside.set(null)
  orderSheet.set(null)
  ticketOpen.set(false)
  ui.set((s) => ({ ...s, tab: 'portfolio', symbol: SPY, contract: undefined }))
})

/** Only the person's own presses in the ticket and its sheets go further than a look. */
const nothingSent = () => expect(calls.filter((c) => !['symbols.resolve', 'orders.prepareCancel'].includes(c))).toEqual([])

describe('the ticket for one instrument', () => {
  it('without a side offers both and chooses none, over the tab that is up', () => {
    openTrade(NVDA)
    expect(ticket.get().legs).toEqual([])
    expect(ui.get()).toMatchObject({ symbol: NVDA, contract: undefined, tab: 'portfolio' })
    expect([ticketOpen.get(), ticketPhase.get().kind]).toEqual([true, 'editing'])
    nothingSent()
  })

  it('for an option offers that contract, never its underlying in its place', () => {
    openTrade(CALL)
    expect(ticket.get().legs).toEqual([])
    expect(ui.get()).toMatchObject({ symbol: { symbol: 'SPY' }, contract: { symbol: CALL.symbol, streamerSymbol: CALL.streamerSymbol }, tab: 'portfolio' })
  })

  it('with a side is a new limit order for one, at the price given on a valid step, or at mid', () => {
    openTrade(NVDA, { side: 'sell', price: 187.312 })
    expect(ticket.get()).toMatchObject({ legs: [{ instrument: NVDA, side: 'sell', ratio: 1 }], quantity: 1, orderType: 'Limit', tif: 'Day', limit: 187.3 })
    openTrade(SPY, { side: 'buy' })
    expect(ticket.get()).toMatchObject({ legs: [{ instrument: SPY, side: 'buy' }], limit: 185.9 })
    expect(ticketPhase.get().kind).toBe('editing')
    nothingSent()
  })

  it('a price of nothing is no price', () => {
    openTrade(SPY, { side: 'buy', price: 0 })
    expect(ticket.get().limit).toBe(185.9)
    openTrade(SPY, { side: 'sell', price: Number.NaN })
    expect(ticket.get().limit).toBe(185.9)
  })

  it('an order that was being written waits behind the new one, whole, whether a side is chosen yet or not', () => {
    openTrade(SPY, { side: 'buy', price: 180 })
    ticket.set((d) => ({ ...d, quantity: 7 }))
    const mine = ticket.get()
    openTrade(NVDA)
    expect(ticket.get().legs).toEqual([])
    expect(waiting(aside.get(), ticket.get())).toBe(mine)
    openTrade(NVDA, { side: 'buy' })
    expect(waiting(aside.get(), ticket.get())).toBe(mine)
    undoNewOrder()
    expect(ticket.get()).toEqual(mine)
  })

  it('opening the same order again keeps what was typed in it', () => {
    openTrade(SPY, { side: 'buy' })
    ticket.set((d) => typePrice({ ...d, quantity: 7 }, 'limit', '180', 180))
    openTrade(SPY, { side: 'buy' })
    expect(ticket.get()).toMatchObject({ quantity: 7, limit: 180 })
  })

  it('an order that was sent never comes back; one being sent stays', () => {
    openTrade(SPY, { side: 'buy' })
    ticketPhase.set({ kind: 'sent', intent: intentOf({ outcome: 'accepted' }), label: '' })
    openTrade(NVDA)
    expect([ticket.get().legs, aside.get()]).toEqual([[], null])
    openTrade(SPY, { side: 'buy' })
    const going = ticket.get()
    ticketPhase.set({ kind: 'sending', intent: intentOf({ outcome: 'reviewed' }), label: '' })
    openTrade(NVDA)
    openTrade(NVDA, { side: 'sell', price: 1 })
    openLegs([{ instrument: CALL, side: 'buy', ratio: 1 }], { price: 1, effect: 'Debit' })
    expect(ticket.get()).toBe(going)
  })
})

describe('the ticket for picked strikes', () => {
  it('opens with them, at a price when one is given', () => {
    tapStrike(CALL, 'buy', false)
    openLegs()
    expect([ticketOpen.get(), ticket.get().legs.length]).toEqual([true, 1])
    openLegs(undefined, { price: 2.5, effect: 'Debit' })
    expect(ticket.get().limit).toBe(2.5)
    nothingSent()
  })

  it('a spread keeps whether its price is paid or received', () => {
    const other = { ...CALL, symbol: 'SPY   270115C00665000', streamerSymbol: '.SPY270115C665' }
    openLegs(
      [
        { instrument: CALL, side: 'sell', ratio: 1 },
        { instrument: other, side: 'buy', ratio: 1 }
      ],
      { price: 1.58, effect: 'Credit' }
    )
    expect(ticket.get()).toMatchObject({ limit: 1.58, priceEffect: 'Credit', quantity: 1 })
  })
})

describe('a working order', () => {
  it('opens its own sheet, for exactly that order or its bracket', () => {
    const o = order({ complexOrderId: 'c9' })
    changePrice(o)
    expect(orderSheet.get()).toEqual({ kind: 'change', order: o, price: undefined })
    cancelOrder(o)
    expect(orderSheet.get()).toEqual({ kind: 'cancel', target: { accountNumber: 'SIM0001', orderId: '31' } })
    cancelBracket(o)
    expect(orderSheet.get()).toEqual({ kind: 'cancel', target: { accountNumber: 'SIM0001', complexOrderId: 'c9' } })
    nothingSent()
  })
})

describe('a position', () => {
  it('with working orders leads to them, and starts nothing beside them', () => {
    const stop = order()
    expect(positionOffer(held({ stale: true }), [stop])).toEqual({ kind: 'orders', orders: [stop] })
    openPosition(held(), [stop])
    expect(ui.get()).toMatchObject({ tab: 'portfolio', portfolio: 'orders' })
    expect(orderToShow.get()).toEqual({ account: 'SIM0001', id: '31' })
    expect([ticketOpen.get(), ticket.get().legs]).toEqual([false, []])
  })

  it('counts an order whose report does not name its legs, and none of another contract or account', () => {
    const p = held()
    const nameless = order({ id: '1', legs: [] })
    const half = order({ id: '2', legs: [{ quantity: 1, instrumentType: '' }] })
    const left = order({ id: '3', legs: [{ quantity: 1, instrumentType: 'Equity Option', symbol: 'NVDA  270115C00200000' }], missingLegs: [{ symbol: 'NVDA', action: 'Sell to Close', instrumentType: 'Equity', quantity: 1 }] })
    const option = order({ id: '4', legs: [{ quantity: 1, instrumentType: 'Equity Option', symbol: 'NVDA  270115C00200000' }] })
    const elsewhere = order({ id: '5', accountNumber: 'SIM0002' })
    expect(ordersOn(p, [nameless, half, left, option, elsewhere]).map((o) => o.id)).toEqual(['1', '2', '3'])
  })

  it('offers nothing while a fill in it is not read yet', () => {
    expect(positionOffer(held({ stale: true }), [])).toEqual({ kind: 'updating' })
    openPosition(held({ stale: true }), [])
    expect(ticketOpen.get()).toBe(false)
  })

  it('without any opens the ordinary ticket: no side, no size, nothing reviewed', () => {
    openPosition(held({ quantity: -40 }), [])
    expect(ticketOpen.get()).toBe(true)
    expect(ticket.get()).toMatchObject({ legs: [], quantity: 1 })
    expect(ui.get().symbol.symbol).toBe('NVDA')
    nothingSent()
  })

  it('a future whose quotes have no name yet can be offered, not staged', () => {
    openPosition(held({ symbol: '/ESH7', underlying: '/ESH7', instrumentType: 'Future', streamerSymbol: undefined }), [])
    expect(ui.get().contract).toMatchObject({ symbol: '/ESH7', streamerSymbol: '' })
    openTrade(ui.get().contract!, { side: 'sell' })
    expect(ticket.get().legs).toEqual([])
  })
})
