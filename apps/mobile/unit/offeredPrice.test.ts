// The limit nobody has set yet: it is there as soon as it can be, goes along
// with the mid, and stands still from the first touch and from Review on.
import type { AccountSnapshot, Instrument } from '@tasty-desk/core/types'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { applyAccounts } from '../lib/data'
import { accountFor } from '../lib/draftAccount'
import { moveDraftLine } from '../lib/draftLines'
import '../lib/followSymbol'
import { closeTicket, openTicket } from '../lib/nav'
import { openLegs, openTrade } from '../lib/orderEntry'
import { editTicket, review, ticketPhase } from '../lib/orders'
import { atPrice, withMid } from '../lib/pricing'
import { freshTick, quoteTick } from '../lib/quotes'
import { startedDraft } from '../lib/startDraft'
import { stageClose } from '../lib/staging'
import { ticket, ui } from '../lib/state'
import { draftOf, flipLeg, standStill, typeExit, typePrice } from '../lib/ticket'
import { clearTicks, ticks } from '../lib/ticks'

const at = vi.hoisted(() => ({ asked: [] as { order?: { price?: number; legs: unknown[] } }[], quotes: {} as Record<string, { bid: number; ask: number }>, kept: {} as Record<string, unknown> }))
vi.mock('../lib/conn', () => ({
  call: async (method: string, p: never) => {
    if (method === 'orders.preview') at.asked.push(p)
    return new Promise(() => {})
  },
  conn: { get: () => ({ status: { env: 'sim' } }), subscribe: () => () => {} },
  onServer: () => {},
  getClient: () => undefined,
  signingClient: () => undefined
}))
vi.mock('one', () => ({ One: { AppState: { current: () => 'active' } } }))
vi.mock('../lib/persist', () => ({ readJson: (k: string) => at.kept[k], writeJson: (k: string, v: unknown) => void (at.kept[k] = v), stored: (k: string) => k }))
vi.mock('../lib/quotes', async () => {
  const { createStore } = await import('../lib/store')
  return { getQuote: (s: string) => at.quotes[s], isFresh: (s: string) => !!at.quotes[s], quoteTick: createStore(0), freshTick: createStore(0) }
})
vi.mock('../lib/device', () => ({ confirmTrade: () => {} }))
vi.mock('../lib/lock', () => ({ lock: { get: () => ({ locked: false }), subscribe: () => () => {} } }))

const SPY: Instrument = { symbol: 'SPY', instrumentType: 'Equity', streamerSymbol: 'SPY', tickSize: 0.01 }
// as a position or a tapped strike names it: without its price step
const CALL: Instrument = { symbol: 'SPY   270115C00660000', instrumentType: 'Equity Option', streamerSymbol: '.SPY270115C660', multiplier: 100 }
const PUT: Instrument = { symbol: 'SPY   270115P00600000', instrumentType: 'Equity Option', streamerSymbol: '.SPY270115P600', multiplier: 100, tickSize: 0.01 }

let n = 0
/** The market is there now, and what it says has been heard. */
const market = async (symbol: string, bid?: number, ask?: number) => {
  if (bid === undefined || ask === undefined) delete at.quotes[symbol]
  else at.quotes[symbol] = { bid, ask }
  quoteTick.set(++n as never)
  await vi.advanceTimersByTimeAsync(0)
}
const limit = () => ticket.get().limit
const buy = async (i: Instrument) => {
  editTicket(() => withMid(draftOf([{ instrument: i, side: 'buy', ratio: 1 }])))
  await vi.advanceTimersByTimeAsync(0)
}

beforeAll(() => void vi.useFakeTimers())
afterAll(() => void vi.useRealTimers())
beforeEach(async () => {
  closeTicket()
  await vi.advanceTimersByTimeAsync(0)
  ticketPhase.set({ kind: 'editing' })
  ticket.set(draftOf([]))
  startedDraft.set(null)
  clearTicks()
  at.asked = []
  at.kept = {}
  at.quotes = { SPY: { bid: 505.2, ask: 505.24 }, [CALL.streamerSymbol]: { bid: 4, ask: 4.1 }, [PUT.streamerSymbol]: { bid: 2, ask: 2.1 } }
  applyAccounts([{ accountNumber: 'SIM0001', accounts: [{ accountNumber: 'SIM0001' }, { accountNumber: 'SIM0002' }], positions: [], orders: [] } as unknown as AccountSnapshot], undefined)
  ui.set((s) => ({ ...s, symbol: SPY, contract: undefined }))
})

describe('an option whose price step is not known yet', () => {
  it('has its price as soon as the step is learnt, though its side was chosen before', async () => {
    openTrade(CALL)
    await buy(CALL)
    expect(limit()).toBeUndefined()
    ticks.set(new Map([[CALL.symbol, { symbol: CALL.symbol, tickSize: 0.05 }]]))
    await vi.advanceTimersByTimeAsync(0)
    expect(limit()).toBe(4.05)
  })

  it('cannot be reviewed without a price, nor at nothing', async () => {
    openTrade(CALL)
    await buy(CALL)
    for (const price of [undefined, 0]) {
      ticketPhase.set({ kind: 'editing' })
      editTicket((d) => typePrice(d, 'limit', '', price))
      await review()
      expect(ticketPhase.get()).toEqual({ kind: 'failed', messages: ['Enter a limit price'] })
    }
    expect(at.asked).toEqual([])
  })
})

describe('the offered price', () => {
  it('goes along with the mid, whoever put the order there, until the ticket is reviewed', async () => {
    openTicket()
    await vi.advanceTimersByTimeAsync(0)
    expect(limit()).toBe(505.22)
    await market('SPY', 505.3, 505.35)
    expect(limit()).toBe(505.33)
    // still nobody's: it goes when the ticket is closed
    expect(ticket.get()).toBe(startedDraft.get())
    expect(accountFor(ticket.get())).toBeUndefined()

    editTicket((d) => ({ ...d, quantity: 7, tif: 'GTC' }))
    await market('SPY', 505.4, 505.44)
    expect(ticket.get()).toMatchObject({ limit: 505.42, quantity: 7, tif: 'GTC' })
    expect(accountFor(ticket.get())).toBe('SIM0001')

    applyAccounts([{ accountNumber: 'SIM0001', accounts: [{ accountNumber: 'SIM0001' }], positions: [], orders: [] } as unknown as AccountSnapshot], undefined)
    void review()
    await market('SPY', 510, 510.04)
    expect(limit()).toBe(505.42)
    // back to the fields: it is what was reviewed, and somebody's
    ticketPhase.set({ kind: 'editing' })
    await market('SPY', 511, 511.04)
    expect(limit()).toBe(505.42)
  })

  it.each<[string, () => void]>([
    ['typed', () => editTicket((d) => typePrice(d, 'limit', '505', 505))],
    ['Bid, Mid or Ask', () => editTicket((d) => atPrice(d, { price: 505, effect: 'Debit' }))],
    ['its line dragged', () => moveDraftLine('entry', 505)],
    ['its line put back where it was', () => (moveDraftLine('entry', 505.22), editTicket((d) => ({ ...d, limit: 505 })))],
    ['a stop typed for it', () => editTicket((d) => typeExit({ ...d, limit: 505 }, 'stopLoss', '500', 500))],
    ['the field touched', () => editTicket((d) => standStill({ ...d, limit: 505 }))],
    ['a price tapped on the chart', () => openTrade(SPY, { side: 'sell', price: 505 })],
    ['a price given with the legs', () => openLegs([{ instrument: SPY, side: 'sell', ratio: 1 }], { price: 505, effect: 'Credit' })]
  ])('stands still once somebody set one: %s', async (_, set) => {
    openTicket()
    await vi.advanceTimersByTimeAsync(0)
    set()
    await market('SPY', 520, 520.04)
    expect(limit()).toBe(505)
  })

  it('follows again for the other side or other legs, which are another order', async () => {
    await buy(SPY)
    editTicket((d) => typePrice(d, 'limit', '505', 505))
    editTicket((d) => withMid(flipLeg(d, 0, 'sell')))
    expect(limit()).toBe(505.22)
    await market('SPY', 505.3, 505.34)
    expect(limit()).toBe(505.32)
  })

  it('stays as it is without a live quote', async () => {
    await buy(SPY)
    await market('SPY')
    freshTick.set(++n as never)
    await vi.advanceTimersByTimeAsync(0)
    expect(limit()).toBe(505.22)
    await market('SPY', 505.3, 505.34)
    expect(limit()).toBe(505.32)
  })

  it('goes away when the market gives nothing for it', async () => {
    await buy(PUT)
    expect(limit()).toBe(2.05)
    await market(PUT.streamerSymbol, 0, 0)
    expect(limit()).toBeUndefined()
    await market(PUT.streamerSymbol, 0.02, 0.04)
    expect(limit()).toBe(0.03)
  })

  it('takes the exits of the last order along, as far away', async () => {
    at.kept['td.lastOrders'] = { 'sim SPY': { quantity: 2, target: 0.1, stop: 0.1 } }
    at.quotes.SPY = { bid: 100, ask: 100 }
    openTicket()
    await vi.advanceTimersByTimeAsync(0)
    expect(ticket.get()).toMatchObject({ limit: 100, bracket: { takeProfit: 110, stopLoss: 90 } })
    await market('SPY', 200, 200)
    expect(ticket.get()).toMatchObject({ limit: 200, bracket: { takeProfit: 220, stopLoss: 180 } })
  })

  it('is the mid of the quote beside it at every quote, never an older one', async () => {
    await buy(SPY)
    for (let i = 1; i <= 50; i++) {
      await market('SPY', 506 + i / 100, 506 + i / 100)
      expect(limit()).toBe(Number((506 + i / 100).toFixed(2)))
    }
  })
})

it('a close stays one while the ticket is put away, goes along with the mid and is opened again', async () => {
  const holds = (quantity: number) =>
    applyAccounts([{ accountNumber: 'SIM0001', accounts: [{ accountNumber: 'SIM0001' }], positions: quantity ? [{ key: 'k', accountNumber: 'SIM0001', symbol: 'SPY', instrumentType: 'Equity', underlying: 'SPY', quantity }] : [], orders: [] } as unknown as AccountSnapshot], undefined)
  holds(-2)
  openTicket()
  await vi.advanceTimersByTimeAsync(0)
  stageClose(SPY, -2)
  closeTicket()
  await market('SPY', 505.4, 505.44)
  openTicket()
  await vi.advanceTimersByTimeAsync(0)
  expect(ticket.get()).toMatchObject({ legs: [{ side: 'buy' }], quantity: 2, limit: 505.42, closes: true })
  holds(0)
  await review()
  expect(ticketPhase.get()).toMatchObject({ kind: 'failed', messages: ['You no longer hold this'] })
  expect(at.asked).toEqual([])
})
