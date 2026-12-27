// What is held, in the ticket: how much, whether all of it can be closed from
// there, and that the button only fills in the order for it.
import type { AccountSnapshot, Instrument, Order, OrderIntent, Position } from '@tasty-desk/core/types'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { applyAccounts, chooseAccount } from '../lib/data'
import { accountFor } from '../lib/draftAccount'
import { closeHeld, heldOf, type HeldFacts } from '../lib/held'
import { intents, intentsListed } from '../lib/intents'
import { ticketPhase } from '../lib/orders'
import { ticket, ui } from '../lib/state'
import { draftOf, emptyDraft, typeExit, typePrice, type TicketDraft } from '../lib/ticket'
import { intentOf } from './intents'

const at = vi.hoisted(() => ({ calls: [] as string[], quotes: {} as Record<string, { bid: number; ask: number }> }))
vi.mock('../lib/conn', () => ({
  call: async (method: string) => {
    at.calls.push(method)
    return new Promise(() => {})
  },
  conn: { get: () => ({ status: { env: 'mock' }, features: [] }), subscribe: () => () => {} },
  onServer: () => {},
  getClient: () => undefined,
  signingClient: () => undefined
}))
vi.mock('one', () => ({ One: { AppState: { current: () => 'active' } } }))
vi.mock('../lib/persist', () => ({ readJson: () => undefined, writeJson: () => {}, stored: (k: string) => k }))
vi.mock('../lib/quotes', async () => {
  const { createStore } = await import('../lib/store')
  return { getQuote: (s: string) => at.quotes[s], isFresh: (s: string) => !!at.quotes[s], quoteTick: createStore(0), freshTick: createStore(0) }
})
vi.mock('../lib/device', () => ({ confirmTrade: () => {} }))
vi.mock('../lib/lock', () => ({ lock: { get: () => ({ locked: false }), subscribe: () => () => {} } }))

const CALL: Instrument = { symbol: 'QQQ   270115C00620000', instrumentType: 'Equity Option', streamerSymbol: '.QQQ270115C620', multiplier: 100, tickSize: 0.01 }
const QQQ: Instrument = { symbol: 'QQQ', instrumentType: 'Equity', streamerSymbol: 'QQQ', tickSize: 0.01 }
const NOW = Date.parse('2026-12-28T15:00:00Z')

const held = (x: Partial<Position> = {}) => ({ key: 'k', accountNumber: 'SIM0001', symbol: CALL.symbol, instrumentType: 'Equity Option', underlying: 'QQQ', quantity: -2, streamerSymbol: CALL.streamerSymbol, ...x }) as Position
const order = (action = 'Buy to Close', quantity = 1, x: object = {}) => ({ id: '31', accountNumber: 'SIM0001', status: 'Live', underlying: 'QQQ', legs: [{ symbol: CALL.symbol, instrumentType: 'Equity Option', quantity, action }], ...x }) as Order
const snap = (positions: Position[], orders: Order[] = [], accountNumber = 'SIM0001') => ({ accountNumber, accounts: [{ accountNumber: 'SIM0001' }, { accountNumber: 'SIM0002' }], positions, orders }) as unknown as AccountSnapshot
const facts = (x: Partial<HeldFacts> = {}): HeldFacts => ({ account: snap([held()]), live: true, intents: [], unanswered: false, now: NOW, ...x })
const draft = (side: 'buy' | 'sell' = 'buy', quantity = 1): TicketDraft => ({ ...draftOf([{ instrument: CALL, side, ratio: 1 }]), quantity })
const intent = (x: Partial<OrderIntent>) => intentOf({ dispatchedAt: NOW - 1000, request: { legs: [{ 'instrument-type': 'Equity Option', symbol: CALL.symbol, quantity: 2, action: 'Buy to Close' }] }, ...x })

describe('what the ticket says of it', () => {
  it('how much, long or short, and one button for all of it', () => {
    expect(heldOf(draft(), undefined, facts())).toMatchObject({ words: '2 short', close: 'Close 2' })
    expect(heldOf(draft(), undefined, facts({ account: snap([held({ quantity: 3 })]) }))).toMatchObject({ words: '3 long', close: 'Close 3' })
  })
  it('also before a side is chosen, for what the ticket offers', () => {
    expect(heldOf(emptyDraft(), CALL, facts())).toMatchObject({ close: 'Close 2' })
    expect(heldOf(emptyDraft(), undefined, facts())).toBeUndefined()
  })
  it('nothing of another contract, of a stock whose option is held, or of several legs', () => {
    expect(heldOf(emptyDraft(), QQQ, facts())).toBeUndefined()
    expect(heldOf(draft(), undefined, facts({ account: snap([]) }))).toBeUndefined()
    expect(heldOf(draftOf([{ instrument: CALL, side: 'buy', ratio: 1 }, { instrument: QQQ, side: 'buy', ratio: 1 }]), undefined, facts())).toBeUndefined()
  })
  it('that this order is it already', () => {
    const now = heldOf(draft('buy', 2), undefined, facts())
    expect(now).toMatchObject({ words: '2 short', says: 'This order closes it' })
    expect(now?.close).toBeUndefined()
    expect(heldOf(draft('sell', 2), undefined, facts())?.close).toBe('Close 2')
  })
})

describe('no button', () => {
  it.each<[string, Partial<HeldFacts>, string | undefined]>([
    ['while an order closes part of it', { account: snap([held()], [order()]) }, 'An order to close 1 is working'],
    ['by what is left of a part that filled', { account: snap([held()], [order('Buy to Close', 5, { legs: [{ symbol: CALL.symbol, quantity: 5, remainingQuantity: 2, action: 'Buy to Close' }] })]) }, 'An order to close 2 is working'],
    ['while its two exits work', { account: snap([held()], [order('Buy to Close', 2), order('Buy to Close', 2, { id: '32' })]) }, '2 orders to close it are working'],
    ['while an order in it cannot be read', { account: snap([held()], [order('', 1, { legs: [] })]) }, 'An order in it is not known yet'],
    ['while an order ended in doubt', { account: snap([held()], [order('Buy to Close', 1, { status: 'Cancelled', uncertain: 'two reports' })]) }, 'An order in it is not known yet'],
    ['while a fill is being read', { account: snap([held({ stale: true })]) }, 'Updating'],
    ['before the account is here', { live: false }, 'Updating'],
    ['for a part of one', { account: snap([held({ quantity: 1.5 })]) }, undefined],
    ['while a send is unknown', { intents: [intent({ outcome: 'unknown' })] }, 'An earlier order is not known yet'],
    ['while a send has no answer', { unanswered: true }, 'An earlier order is not known yet'],
    ['until what was just sent is listed', { intents: [intent({ outcome: 'accepted', broker: { orderId: '40', orders: [] } })] }, 'An order was just sent']
  ])('%s', (_, x, says) => {
    const now = heldOf(draft(), undefined, facts(x))
    expect(now?.words).toBeTruthy()
    expect(now?.close).toBeUndefined()
    expect(now?.says).toBe(says)
  })
  it('but beside an order that adds to it, one that ended, and one of another account', () => {
    expect(heldOf(draft(), undefined, facts({ account: snap([held()], [order('Sell to Open')]) }))?.close).toBe('Close 2')
    expect(heldOf(draft(), undefined, facts({ account: snap([held()], [order('Buy to Close', 1, { status: 'Cancelled' })]) }))?.close).toBe('Close 2')
    expect(heldOf(draft(), undefined, facts({ intents: [intent({ outcome: 'unknown', accountNumber: 'SIM0002' })] }))?.close).toBe('Close 2')
  })
})

describe('Close in the ticket', () => {
  beforeEach(() => {
    at.calls = []
    at.quotes = { [CALL.streamerSymbol]: { bid: 4, ask: 4.1 } }
    ticketPhase.set({ kind: 'editing' })
    intents.set([])
    intentsListed.set(true)
    applyAccounts([snap([held()]), snap([held({ quantity: 5 })], [], 'SIM0002')], 'SIM0001')
    chooseAccount('SIM0001')
    ui.set((s) => ({ ...s, symbol: QQQ, contract: CALL }))
    ticket.set(emptyDraft())
  })
  it('fills in the other side and the whole size at mid, and asks for no review', () => {
    closeHeld()
    expect(ticket.get()).toMatchObject({ legs: [{ instrument: { symbol: CALL.symbol }, side: 'buy', ratio: 1 }], quantity: 2, orderType: 'Limit', limit: 4.05 })
    expect(ticketPhase.get().kind).toBe('editing')
    expect(at.calls).toEqual([])
  })
  it('turns a draft of the other side round, at a price of its own and without exits', () => {
    ticket.set(typeExit(typePrice(draft('sell', 7), 'limit', '9', 9), 'stopLoss', '10', 10))
    closeHeld()
    expect(ticket.get()).toMatchObject({ legs: [{ side: 'buy' }], quantity: 2, limit: 4.05, bracket: undefined })
  })
  it('keeps the price somebody set on that side', () => {
    ticket.set({ ...typePrice(draft('buy', 1), 'limit', '3.9', 3.9), tif: 'GTC' })
    closeHeld()
    expect(ticket.get()).toMatchObject({ quantity: 2, limit: 3.9, tif: 'GTC' })
  })
  it('is for the account that is shown, and what that holds', () => {
    ticket.set(draft())
    chooseAccount('SIM0002')
    closeHeld()
    expect(ticket.get()).toMatchObject({ legs: [{ side: 'sell' }], quantity: 5 })
    expect(accountFor(ticket.get())).toBe('SIM0002')
  })
  it('does nothing once part of it is being closed', () => {
    applyAccounts([snap([held()], [order()])], 'SIM0001')
    closeHeld()
    expect(ticket.get().legs).toEqual([])
  })
  it('does nothing while a review is being sent', () => {
    ticketPhase.set({ kind: 'sending', intent: intentOf({}) } as never)
    closeHeld()
    expect(ticket.get().legs).toEqual([])
  })
})
