// What is held, in the ticket: how much, whether all of it can be closed from
// there, and that the button only fills in the order for it.
import type { AccountSnapshot, Instrument, Order, OrderIntent, Position } from '@tasty-desk/core/types'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { applyAccounts, chooseAccount, markAccountsStale } from '../lib/data'
import { accountFor } from '../lib/draftAccount'
import { closeHeld, heldOf, type HeldFacts } from '../lib/held'
import { intents, intentsListed } from '../lib/intents'
import { editTicket, review, ticketPhase } from '../lib/orders'
import { aside, startOrder, undoNewOrder } from '../lib/staging'
import { ticket, ui } from '../lib/state'
import { draftOf, emptyDraft, flipLeg, stageLeg, typeExit, typePrice, type TicketDraft } from '../lib/ticket'
import { intentOf } from './intents'

const at = vi.hoisted(() => ({ calls: [] as string[], asked: [] as unknown[], quotes: {} as Record<string, { bid: number; ask: number }> }))
vi.mock('../lib/conn', () => ({
  call: async (method: string, params: unknown) => {
    at.calls.push(method)
    at.asked.push(params)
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

describe('the review of what Close filled in', () => {
  const FUT: Instrument = { symbol: '/ESH7', instrumentType: 'Future', streamerSymbol: '/ESH27:XCME', multiplier: 50, tickSize: 0.25 }
  const holds = (quantity: number, i = CALL, x: Partial<Position> = {}) =>
    applyAccounts([snap(quantity ? [held({ symbol: i.symbol, instrumentType: i.instrumentType, streamerSymbol: i.streamerSymbol, quantity, ...x })] : [])], 'SIM0001')
  /** Close what is held of it, as the ticket's button does. */
  const close = (quantity = -2, i = CALL) => {
    holds(quantity, i)
    ui.set((s) => ({ ...s, contract: i }))
    ticket.set(emptyDraft())
    closeHeld()
    expect(ticket.get()).toMatchObject({ quantity: Math.abs(quantity), closes: true })
  }
  const refused = async (words: string | RegExp) => {
    await review()
    expect(ticketPhase.get()).toMatchObject({ kind: 'failed', messages: [typeof words === 'string' ? words : expect.stringMatching(words)] })
    expect(at.calls).toEqual([])
  }
  const asks = (action: string, quantity: number) => {
    void review()
    expect(at.calls).toEqual(['orders.preview'])
    expect(at.asked[0]).toMatchObject({ order: { legs: [{ action, quantity }] } })
    // the mark is the phone's own
    expect(at.asked[0]).not.toHaveProperty('order.closes')
  }

  beforeEach(() => {
    at.calls = []
    at.asked = []
    at.quotes = Object.fromEntries([CALL, QQQ, FUT].map((i) => [i.streamerSymbol, { bid: 4, ask: 4.5 }]))
    ticketPhase.set({ kind: 'editing' })
    intents.set([])
    intentsListed.set(true)
    aside.set(null)
    chooseAccount('SIM0001')
    ui.set((s) => ({ ...s, symbol: QQQ, contract: CALL }))
  })

  describe.each<[string, Instrument, string, string]>([
    ['an option', CALL, 'Buy to Close', 'Sell to Close'],
    ['a stock', QQQ, 'Buy to Close', 'Sell to Close'],
    ['a future', FUT, 'Buy', 'Sell']
  ])('of %s', (_, i, buy, sell) => {
    it('goes on while it is held short', () => {
      close(-2, i)
      asks(buy, 2)
    })
    it('or long', () => {
      close(3, i)
      asks(sell, 3)
    })
    it('stops once the position is gone, and never opens one', async () => {
      close(-2, i)
      holds(0)
      await refused('You no longer hold this')
      close(2, i)
      holds(0)
      await refused('You no longer hold this')
    })
    it('stops once less of it is held', async () => {
      close(-2, i)
      holds(-1, i)
      await refused('You now hold 1, not 2')
    })
    it('stops once it is held the other way', async () => {
      close(-2, i)
      holds(3, i)
      await refused('You now hold 3 long')
      close(2, i)
      holds(-3, i)
      await refused('You now hold 3 short')
    })
    it('a future says to the server that it closes', () => {
      close(-2, i)
      void review()
      expect((at.asked[0] as { closes?: boolean }).closes).toBe(i === FUT ? true : undefined)
    })
  })

  it('stops while what is held is not known', async () => {
    close()
    markAccountsStale()
    await refused(/^Still loading the account/)
    holds(-2, CALL, { stale: true })
    await refused(/not known yet/)
  })
  it('is for fewer of them too, but not for more, nor once they are gone', async () => {
    close(-5)
    editTicket((d) => ({ ...typePrice(d, 'limit', '4', 4), quantity: 2 }))
    holds(-1)
    await refused('You now hold 1, not 2')
    holds(0)
    await refused('You no longer hold this')
    holds(-3)
    asks('Buy to Close', 2)
  })
  it('stays a close while it waits behind another order', async () => {
    close()
    startOrder(QQQ, 'buy')
    expect(ticket.get().closes).toBeUndefined()
    undoNewOrder()
    holds(0)
    await refused('You no longer hold this')
  })
  it('can be done with what is held by then', async () => {
    close()
    holds(-1)
    await refused('You now hold 1, not 2')
    closeHeld()
    asks('Buy to Close', 1)
  })
  it('is no close any more on the other side, or with another leg', () => {
    close()
    expect(flipLeg(ticket.get(), 0, 'buy').closes).toBe(true)
    expect(flipLeg(ticket.get(), 0, 'sell').closes).toBeUndefined()
    expect(stageLeg(ticket.get(), QQQ, 'buy', true).closes).toBeUndefined()
    expect(stageLeg(ticket.get(), CALL, 'buy', false).closes).toBeUndefined()
  })
  it('an order somebody wrote opens as before', () => {
    holds(0)
    ticket.set(draft('buy', 2))
    editTicket((d) => typePrice(d, 'limit', '4', 4))
    asks('Buy to Open', 2)
  })
})
