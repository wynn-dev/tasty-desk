import type { AccountSnapshot, Order, Quote } from '@tasty-desk/core/types'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { account, accountLive, applyAccount, applyAccounts, chooseAccount, clearAccounts, hasAccount, markAccountsStale, positionQty, seedAccount } from '../lib/data'
import { cancelOf, clearIntents, intents, isOpen, outcomeOf, putIntents, putLost } from '../lib/intents'
import { atPrice, effectOf, netPrices, pinEffect, withMid } from '../lib/pricing'
import { emptyDraft, nudgePrice, type TicketDraft } from '../lib/ticket'
import { clearTicks, learnTick, tickAt } from '../lib/ticks'
import { intentOf } from './intents'

const market = vi.hoisted(() => ({ quotes: new Map<string, Quote>(), fresh: new Set<string>() }))
vi.mock('../lib/quotes', () => ({ getQuote: (s: string) => market.quotes.get(s), isFresh: (s: string) => market.fresh.has(s) }))

const snap = (accountNumber: string, x: Partial<AccountSnapshot> = {}): AccountSnapshot => ({ accountNumber, accounts: [], positions: [], orders: [], epoch: 'e1', seq: 1, loaded: true, ...x })
const holding = (symbol: string, quantity: number) => [{ symbol, quantity }] as AccountSnapshot['positions']

describe('accounts', () => {
  beforeEach(clearAccounts)

  it('shows the chosen account only; events about another one never replace it', () => {
    applyAccounts([snap('A', { positions: holding('SPY', 5) }), snap('B', { positions: holding('SPY', -3) })], 'B')
    expect(account.get()?.accountNumber).toBe('B')
    expect(positionQty('SPY')).toBe(-3)
    applyAccount(snap('A', { seq: 2 }))
    expect(account.get()?.accountNumber).toBe('B')
    chooseAccount('A')
    expect(account.get()).toMatchObject({ accountNumber: 'A', seq: 2 })
  })

  it('is live only once the server sent it on this connection', () => {
    seedAccount(snap('A', { epoch: 'old', seq: 99 }))
    expect(hasAccount()).toBe(true)
    expect(accountLive.get()).toBe(false)
    // a cached high seq from another epoch does not outrank the server
    applyAccount(snap('A'))
    expect(account.get()?.epoch).toBe('e1')
    expect(accountLive.get()).toBe(true)
    markAccountsStale()
    expect(accountLive.get()).toBe(false)
    applyAccount(snap('A', { seq: 2, loaded: false }))
    expect(accountLive.get()).toBe(false)
  })

  it('never goes back to an older snapshot', () => {
    applyAccounts([snap('A', { seq: 5 })], 'A')
    applyAccount(snap('A', { seq: 4 }))
    expect(account.get()?.seq).toBe(5)
  })

  it('leaves an account that is no longer on the login', () => {
    seedAccount(snap('GONE'))
    applyAccounts([snap('A')], 'A')
    expect(account.get()?.accountNumber).toBe('A')
    chooseAccount('GONE')
    expect(account.get()).toBeNull()
  })
})

describe('intents', () => {
  beforeEach(clearIntents)

  it('keeps the newest state of each, and a lost send unknown until the server knows', () => {
    putLost(intentOf())
    expect(intents.get()[0].outcome).toBe('unknown')
    putIntents(intentOf())
    expect(intents.get()[0].outcome).toBe('unknown')
    putIntents(intentOf({ outcome: 'accepted', updatedAt: 3000 }))
    putIntents(intentOf({ outcome: 'pending', updatedAt: 2000 }))
    expect(intents.get()).toHaveLength(1)
    expect(intents.get()[0].outcome).toBe('accepted')
  })

  it('stays open until it is resolved, or hidden on this device', () => {
    const unknown = intentOf({ outcome: 'unknown' })
    expect(isOpen(unknown, 'dev_1')).toBe(true)
    expect(isOpen({ ...unknown, acknowledgements: [{ by: 'dev_2', at: 1 }] }, 'dev_1')).toBe(true)
    expect(isOpen({ ...unknown, acknowledgements: [{ by: 'dev_1', at: 1 }] }, 'dev_1')).toBe(false)
    expect(isOpen(intentOf({ outcome: 'accepted' }), 'dev_1')).toBe(false)
  })

  it('drops old settled ones, never an unknown one', () => {
    putIntents(intentOf({ id: 'old', outcome: 'unknown', createdAt: 1 }), ...Array.from({ length: 250 }, (_, n) => intentOf({ id: `n${n}`, outcome: 'accepted', createdAt: 100 + n })))
    expect(intents.get()).toHaveLength(201)
    expect(intents.get().some((i) => i.id === 'old')).toBe(true)
  })

  it('finds the latest cancel of an order in its own account', () => {
    const o = { id: '7', accountNumber: 'SIM0001', complexOrderId: 'c1' } as Order
    const cancel = (x: object) => intentOf({ operation: 'cancel', outcome: 'accepted', ...x })
    putIntents(
      cancel({ id: 'a', targetOrderId: '7', createdAt: 1 }),
      cancel({ id: 'b', targetComplexOrderId: 'c1', createdAt: 2 }),
      cancel({ id: 'c', targetOrderId: '7', accountNumber: 'SIM0002', createdAt: 3 }),
      cancel({ id: 'd', targetOrderId: '8', createdAt: 4 })
    )
    expect(cancelOf(intents.get(), o)?.id).toBe('b')
    expect(cancelOf(intents.get(), { ...o, complexOrderId: undefined })?.id).toBe('a')
  })

  it('says what a cancel came to, with what was filled', () => {
    const cancel = (cancelResult: string, filledQuantity = 0) =>
      outcomeOf(intentOf({ operation: 'cancel', outcome: 'accepted', broker: { cancelResult, orders: [{ id: '7', quantity: 10, filledQuantity }] } as never }))
    expect(cancel('requested')).toEqual({ text: 'Cancel requested', tone: 'ok' })
    expect(cancel('partial', 4)).toEqual({ text: 'Cancel: partly filled, rest cancelled (#7 filled 4 of 10)', tone: 'bad' })
    expect(cancel('filled', 10).text).toMatch(/FILLED/)
    expect(outcomeOf(intentOf({ outcome: 'refused', error: 'Another cancel of this order is under way' }))).toEqual({ text: 'Not sent: Another cancel of this order is under way', tone: 'bad' })
    expect(outcomeOf(intentOf({ outcome: 'unknown' })).tone).toBe('wait')
    // sent, and the answer was lost
    expect(outcomeOf(intentOf({ outcome: 'reviewed' })).text).toMatch(/unknown/)
  })
})

describe('prices', () => {
  const leg = (symbol: string, side: 'buy' | 'sell') => ({ instrument: { symbol, instrumentType: 'Equity Option' as const, streamerSymbol: symbol, tickSize: 0.01 }, side, ratio: 1 })
  const spread: TicketDraft = { ...emptyDraft(), legs: [leg('A', 'buy'), leg('B', 'sell')] }
  beforeEach(() => {
    market.quotes = new Map([
      ['A', { bid: 1, ask: 1.1 }],
      ['B', { bid: 2, ask: 2.1 }]
    ])
    market.fresh = new Set(['A', 'B'])
  })

  it('never prices an order from cached quotes', () => {
    expect(withMid(spread).limit).toBe(1)
    market.fresh.delete('B')
    expect(netPrices(spread)).toBeNull()
    expect(withMid(spread).limit).toBeUndefined()
  })

  it('gives bid, mid and ask each their own debit or credit', () => {
    // the market of this spread crosses zero: sold it pays 0.06, bought it costs 0.12
    market.quotes = new Map([
      ['A', { bid: 1, ask: 1.1 }],
      ['B', { bid: 0.98, ask: 1.06 }]
    ])
    const n = netPrices(spread)!
    expect(n).toEqual({ bid: { price: 0.06, effect: 'Credit' }, mid: { price: 0.03, effect: 'Debit' }, ask: { price: 0.12, effect: 'Debit' }, onTick: true })
    // tapping one takes both, whatever was chosen before
    expect(atPrice({ ...spread, priceEffect: 'Debit' }, n.bid)).toMatchObject({ limit: 0.06, priceEffect: 'Credit' })
    expect(pinEffect(atPrice(spread, n.bid)).priceEffect).toBe('Credit')
    expect(atPrice({ ...spread, priceEffect: 'Credit' }, n.ask)).toMatchObject({ limit: 0.12, priceEffect: 'Debit' })
    expect(withMid(spread)).toMatchObject({ limit: 0.03, priceEffect: 'Debit' })
    // the other way round, and a spread wholly on one side of zero
    const other: TicketDraft = { ...spread, legs: [leg('A', 'sell'), leg('B', 'buy')] }
    expect(netPrices(other)).toEqual({ bid: { price: 0.06, effect: 'Debit' }, mid: { price: 0.03, effect: 'Credit' }, ask: { price: 0.12, effect: 'Credit' }, onTick: true })
    market.quotes.set('B', { bid: 2, ask: 2.1 })
    expect(netPrices(spread)).toEqual({ bid: { price: 0.9, effect: 'Credit' }, mid: { price: 1, effect: 'Credit' }, ask: { price: 1.1, effect: 'Credit' }, onTick: true })
  })

  it('reviews the debit or credit that was shown, whatever the market does next', () => {
    expect(effectOf(spread)).toBe('Credit')
    const pinned = pinEffect(spread)
    expect(pinned.priceEffect).toBe('Credit')
    market.quotes.set('A', { bid: 5, ask: 5.1 })
    expect(effectOf(spread)).toBe('Debit')
    expect(effectOf(pinned)).toBe('Credit')
    // no live quotes: the first leg decides, as the ticket shows
    market.fresh.clear()
    expect(pinEffect(spread).priceEffect).toBe('Debit')
    // a single leg's effect follows its side, and is not pinned
    expect(pinEffect({ ...emptyDraft(), legs: [leg('A', 'buy')] }).priceEffect).toBeUndefined()
  })
})

describe('price steps', () => {
  // a watchlist item, an order or a position comes without its tick
  const call = { symbol: 'SPY   261224C00600000', instrumentType: 'Equity Option' as const, streamerSymbol: 'C' }
  const tickSizes = [{ threshold: 3, value: 0.01 }, { value: 0.05 }]
  const buy: TicketDraft = { ...emptyDraft(), legs: [{ instrument: call, side: 'buy', ratio: 1 }] }
  beforeEach(() => {
    clearTicks()
    market.quotes = new Map([['C', { bid: 4, ask: 4.15 }]])
    market.fresh = new Set(['C'])
  })

  it('steps a price by what the server says, and never by a guess', async () => {
    expect(tickAt(call, 4)).toBeUndefined()
    expect(nudgePrice(call, 4, 1)).toBeUndefined()
    expect(nudgePrice(call, 4, -1)).toBeUndefined()
    await learnTick(call, async () => ({ ...call, tickSizes }))
    expect(nudgePrice(call, 4, 1)).toBe(4.05)
    expect(nudgePrice(call, 4, -1)).toBe(3.95)
    expect(nudgePrice(call, 3, -1)).toBe(2.99)
    // a server this phone has left says nothing about the next one's
    clearTicks()
    expect(tickAt(call, 4)).toBeUndefined()
  })

  it('leaves it unknown when the server does not know, and asks again', async () => {
    let asked = 0
    const answer = (x: object) => async () => (asked++, { ...call, ...x })
    await learnTick(call, answer({}))
    await learnTick(call, answer({ tickSizes: [] }))
    // the answer is for another contract
    await learnTick(call, answer({ symbol: 'SPY', tickSize: 0.01 }))
    expect(tickAt(call, 4)).toBeUndefined()
    await learnTick(call, answer({ tickSizes }))
    expect(tickAt(call, 4)).toBe(0.05)
    expect(asked).toBe(4)
    // known now, or from the start: nothing to ask
    await learnTick(call, answer({}))
    await learnTick({ symbol: '/ES', tickSize: 0.25 }, answer({}))
    expect(asked).toBe(4)
  })

  it('fills in a mid only on a known tick, and shows quotes as they came until then', async () => {
    const n = netPrices(buy)!
    expect(n).toMatchObject({ bid: { price: 4 }, mid: { price: 4.075 }, ask: { price: 4.15 }, onTick: false })
    expect(withMid(buy).limit).toBeUndefined()
    // a quoted price is an order's price as it is
    market.quotes.set('C', { bid: 117.53125, ask: 117.5625 })
    expect(atPrice(buy, netPrices(buy)!.bid).limit).toBe(117.53125)

    market.quotes.set('C', { bid: 4, ask: 4.15 })
    await learnTick(call, async () => ({ ...call, tickSizes }))
    expect(netPrices(buy)).toMatchObject({ mid: { price: 4.1 }, onTick: true })
    expect(withMid(buy).limit).toBe(4.1)
  })
})
