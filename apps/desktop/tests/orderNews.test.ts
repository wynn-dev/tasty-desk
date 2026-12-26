import { describe, expect, it } from 'vitest'
import { AccountStore, mapOrder, type SymbolResolver, type TastyApi } from '@tasty-desk/core'
import type { Order, OrderIntent, OrderLeg } from '@shared/types'
import { EXPLAIN_MS, follow, fullText, inOrder, isLate, lookForNews, newBook, noticeOf, ofFirst, type NewsBook } from '@shared/orderNews'

const ACCT = '5WT00001'
const T0 = Date.parse('2026-12-28T15:00:00Z')

const leg = (action: OrderLeg['action'], symbol: string, quantity: number, fills: [number, number][] = [], instrumentType: OrderLeg['instrumentType'] = 'Equity'): OrderLeg => ({
  action, symbol, quantity, instrumentType, fills: fills.map(([q, price]) => ({ quantity: q, price, time: new Date(T0 + 1000).toISOString() })), remainingQuantity: quantity - fills.reduce((a, [q]) => a + q, 0)
})
const order = (id: string, patch: Partial<Order> = {}): Order => ({
  id, accountNumber: ACCT, status: 'Live', orderType: 'Limit', price: 480, priceEffect: 'Debit', timeInForce: 'Day', underlying: 'MSFT', legs: [leg('Buy to Open', 'MSFT', 100)],
  cancellable: true, editable: true, receivedAt: new Date(T0 - 60_000).toISOString(), updatedAt: T0 + 1000, ...patch
})
const intent = (patch: Partial<OrderIntent>) => ({ id: 'i', accountNumber: ACCT, outcome: 'accepted', principal: { kind: 'device', id: 'd' }, summary: ['x'], warnings: [], createdAt: T0, updatedAt: T0, expiresAt: T0, ...patch }) as OrderIntent

const SPY = (type: string, strike: number) => `SPY   261219${type}00${strike}000`

/** One desk: looks at the orders again and again, and says what it told. */
function desk(book: NewsBook = newBook('s')) {
  const held = new Map<string, number>()
  let now = T0
  const at = (orders: Order[], intents: OrderIntent[] = [], later = 10) => {
    now += later
    const n = lookForNews(book, { accounts: [{ accountNumber: ACCT, accounts: [], positions: [], orders }], intents }, held, now)
    return { calls: n.calls.map(fullText), wait: n.wait, changed: n.changed }
  }
  return { book, at, line: () => inOrder(book.line).map(fullText) }
}
/** One that has seen `orders` working. */
function following(orders: Order[]) {
  const d = desk()
  expect(d.at(orders).calls).toEqual([])
  return d
}

const stop = (fills: [number, number][], patch: Partial<Order> = {}) => order('7', { orderType: 'Stop', price: undefined, priceEffect: undefined, stopTrigger: 492.5, legs: [leg('Sell to Close', 'MSFT', 100, fills)], ...patch })

describe('order news', () => {
  it('says nothing of what was there when the account is first seen, and each later fill once', () => {
    const d = desk()
    expect(d.at([order('1', { status: 'Filled', legs: [leg('Buy to Open', 'MSFT', 100, [[100, 480]])] }), stop([])])).toMatchObject({ calls: [], changed: true })
    const filled = [stop([[100, 492.1]], { status: 'Filled' })]
    expect(d.at(filled).calls).toEqual(['Sold 100 MSFT at 492.10 · stop'])
    expect(d.at(filled)).toEqual({ calls: [], wait: 0, changed: false })
    // the same after a restart, from what was saved
    const again = desk(JSON.parse(JSON.stringify(d.book)))
    expect(again.at(filled)).toEqual({ calls: [], wait: 0, changed: false })
    expect(again.line()).toEqual(['Sold 100 MSFT at 492.10 · stop'])
  })

  // The broker's times come in whole seconds, and this Mac's clock can be ahead of them.
  for (const ahead of [0, 999, 8000, -8000])
    it(`tells of every order that was not in the first report, and of none that was, with a clock ${ahead} ms ahead`, () => {
      const bought = (id: string, time: number) => order(id, { status: 'Filled', updatedAt: time, legs: [{ ...leg('Buy to Open', 'MSFT', 5), fills: [{ quantity: 5, price: 480, time: new Date(time).toISOString() }] }] })
      const lost = (id: string, time: number) => order(id, { status: 'Rejected', updatedAt: time, terminalAt: new Date(time).toISOString() })
      const there = [bought('1', T0 - ahead), lost('2', T0 - ahead)]
      const d = following(there)
      expect(d.at(there).calls).toEqual([])
      const all = [...there, bought('3', T0 - ahead), lost('4', T0 - ahead)]
      expect(d.at(all).calls).toEqual(['Bought 5 MSFT at 480.00', 'Rejected: Buy 100 MSFT · limit 480.00'])
      expect(d.at(all)).toEqual({ calls: [], wait: 0, changed: false })
    })

  it('follows an account from its first report, so what comes before the actions are read is news', () => {
    const book = newBook('s')
    const report = (accountNumber: string, orders: Order[]) => ({ accountNumber, accounts: [], positions: [], orders })
    const done = order('1', { status: 'Filled', legs: [leg('Buy to Open', 'MSFT', 100, [[100, 480]])] })
    expect(follow(book, report(ACCT, [done, stop([])]), T0)).toBe(true)
    // only the first one: a reconnect does not take what happened since for old
    const filled = stop([[100, 492.1]], { status: 'Filled' })
    expect(follow(book, report(ACCT, [done, filled]), T0 + 10)).toBe(false)
    expect(desk(book).at([done, filled]).calls).toEqual(['Sold 100 MSFT at 492.10 · stop'])
    // an account that is new later brings no old news
    expect(follow(book, report('5WT00002', [{ ...done, accountNumber: '5WT00002' }]), T0 + 20)).toBe(true)
    expect(lookForNews(book, { accounts: [report('5WT00002', [{ ...done, accountNumber: '5WT00002' }])], intents: [] }, new Map(), T0 + 30).calls).toEqual([])
  })

  it('does not tell later what the first report had without being sure of it', () => {
    const was = (patch: Partial<Order> = {}) => stop([[100, 492.1]], { status: 'Filled', ...patch })
    expect(following([was({ uncertain: 'quantity' })]).at([was()]).calls).toEqual([])
  })

  it('calls for the first part and for the end; fills in between only bring the line up to date', () => {
    const d = following([stop([])])
    expect(d.at([stop([[10, 492]])]).calls).toEqual(['Sold 10 of 100 MSFT at 492.00 · stop'])
    expect(d.at([stop([[10, 492], [30, 491]])]).calls).toEqual([])
    expect(d.line()).toEqual(['Sold 40 of 100 MSFT at 491.25 avg · stop'])
    d.book.line = []
    // clicked away: the next part does not bring it back
    expect(d.at([stop([[10, 492], [40, 491]])]).calls).toEqual([])
    expect(d.line()).toEqual([])
    expect(d.at([stop([[10, 492], [90, 491]], { status: 'Filled' })]).calls).toEqual(['Sold 100 MSFT at 491.10 avg · stop'])
  })

  it('says what became of the rest', () => {
    const part = (status: Order['status'], patch: Partial<Order> = {}) => stop([[40, 492.1]], { status, ...patch })
    const d = following([stop([])])
    d.at([part('Live')])
    // held back a moment, in case a change or a cancel of the owner explains it
    expect(d.at([part('Cancelled')])).toMatchObject({ calls: [], wait: EXPLAIN_MS })
    expect(d.at([part('Cancelled')], [], EXPLAIN_MS).calls).toEqual(['Sold 40 of 100 MSFT at 492.10 · stop · rest cancelled'])
    expect(d.at([part('Cancelled')], [], EXPLAIN_MS).calls).toEqual([])
    // cancelled by the owner: known to them, so only the open line says it
    const own = following([stop([])])
    own.at([part('Live')])
    expect(own.at([part('Cancelled')], [intent({ operation: 'cancel', targetOrderId: '7' })]).calls).toEqual([])
    expect(own.line()).toEqual(['Sold 40 of 100 MSFT at 492.10 · stop · rest cancelled'])
    // a last fill reported after the end is news
    expect(own.at([stop([[100, 492.1]], { status: 'Filled' })]).calls).toEqual(['Sold 100 MSFT at 492.10 · stop'])
  })

  it('says a rejection with its reason, an expiry without a call, and no market price as a limit', () => {
    const d = following([order('1'), order('2'), order('3')])
    const now = d.at([order('1', { status: 'Rejected', rejectReason: 'Insufficient buying power' }), order('2', { status: 'Expired' }), order('3', { orderType: 'Market', price: undefined, priceEffect: undefined, status: 'Rejected' })])
    expect(now.calls).toEqual(['Rejected: Buy 100 MSFT · limit 480.00 · Insufficient buying power', 'Rejected: Buy 100 MSFT · market'])
    expect(d.line()[2]).toBe('Expired: Buy 100 MSFT · limit 480.00')
  })

  it("is silent about the owner's own cancel from any device, not about an agent's or someone else's", () => {
    const gone = [order('1', { status: 'Cancelled' })]
    for (const [i, told] of [
      [intent({ operation: 'cancel', targetOrderId: '1' }), false],
      [intent({ operation: 'cancel', targetOrderId: '1', principal: { kind: 'agent', id: 'a' } }), true],
      [intent({ operation: 'cancel', targetOrderId: '1', outcome: 'refused' }), true],
      [intent({ operation: 'cancel', targetOrderId: '2' }), true]
    ] as const) {
      const d = following([order('1')])
      d.at(gone, [i])
      expect(d.at(gone, [i], EXPLAIN_MS).calls).toEqual(told ? ['Cancelled: Buy 100 MSFT · limit 480.00'] : [])
    }
  })

  it('is silent when an order was changed for another, unless that one was rejected', () => {
    const gone = order('1', { status: 'Cancelled' })
    const d = following([order('1')])
    expect(d.at([gone]).wait).toBe(EXPLAIN_MS)
    d.at([gone, order('2', { replacesOrderId: '1', price: 481 })])
    expect(d.at([gone, order('2', { replacesOrderId: '1', price: 481 })], [], EXPLAIN_MS)).toMatchObject({ calls: [], wait: 0 })
    const lost = following([order('1')])
    const both = [gone, order('2', { replacesOrderId: '1', price: 481, status: 'Rejected' })]
    lost.at(both)
    lost.at(both, [], EXPLAIN_MS)
    expect(lost.line()).toEqual(['Cancelled: Buy 100 MSFT · limit 480.00', 'Rejected: Buy 100 MSFT · limit 481.00'])
  })

  it('tells a bracket by what filled, not by the exits that ended with it', () => {
    const part = (id: string, tag: string, patch: Partial<Order>) => order(id, { complexOrderId: '88', complexOrderTag: `OTOCO::${tag}`, ...patch })
    const entry = (patch: Partial<Order> = {}) => part('1', 'trigger-order', patch)
    const profit = (patch: Partial<Order> = {}) => part('2', '1', { price: 500, priceEffect: 'Credit', legs: [leg('Sell to Close', 'MSFT', 100)], ...patch })
    const loss = (patch: Partial<Order> = {}) => part('3', '2', { orderType: 'Stop', stopTrigger: 470, price: undefined, legs: [leg('Sell to Close', 'MSFT', 100)], ...patch })
    const bought = entry({ status: 'Filled', legs: [leg('Buy to Open', 'MSFT', 100, [[100, 480]])] })
    const d = following([entry(), profit(), loss()])
    expect(d.at([bought, profit(), loss()]).calls).toEqual(['Bought 100 MSFT at 480.00'])
    const won = [bought, profit({ status: 'Filled', legs: [leg('Sell to Close', 'MSFT', 100, [[100, 500.25]])] }), loss({ status: 'Cancelled' })]
    expect(d.at(won).calls).toEqual(['Sold 100 MSFT at 500.25 · take profit'])
    expect(d.at(won, [], EXPLAIN_MS).calls).toEqual([])
    // the entry never filled: one line, not three
    const never = following([entry(), profit(), loss()])
    const ended = [entry({ status: 'Expired' }), profit({ status: 'Cancelled' }), loss({ status: 'Cancelled' })]
    never.at(ended)
    never.at(ended, [], EXPLAIN_MS)
    expect(never.line()).toEqual(['Expired: Buy 100 MSFT · limit 480.00'])
    // an exit cancelled while the position is open is news: it is not protected any more
    const bare = following([bought, profit(), loss()])
    bare.at([bought, profit(), loss({ status: 'Cancelled' })])
    expect(bare.at([bought, profit(), loss({ status: 'Cancelled' })], [], EXPLAIN_MS).calls).toEqual(['Cancelled: Sell 100 MSFT · stop 470.00'])
  })

  it('tells of an exit cancelled elsewhere whenever its bracket still needs it', () => {
    const part = (id: string, tag: string | undefined, patch: Partial<Order>) => order(id, { complexOrderId: '88', complexOrderTag: tag, ...patch })
    const bought = (tag?: string, patch: Partial<Order> = {}) => part('1', tag, { status: 'Filled', legs: [leg('Buy to Open', 'MSFT', 100, [[100, 480]])], ...patch })
    const profit = (fills: [number, number][] = [], patch: Partial<Order> = {}) => part('2', 'OTOCO::order', { price: 500, priceEffect: 'Credit', legs: [leg('Sell to Close', 'MSFT', 100, fills)], ...patch })
    const loss = (patch: Partial<Order> = {}) => part('3', 'OTOCO::order', { orderType: 'Stop', stopTrigger: 470, price: undefined, legs: [leg('Sell to Close', 'MSFT', 100)], ...patch })
    const after = (was: Order[], is: Order[]) => {
      const d = following(was)
      d.at(is)
      d.at(is, [], EXPLAIN_MS)
      return d.line()
    }
    const gone = 'Cancelled: Sell 100 MSFT · stop 470.00'
    const off = { status: 'Cancelled' } as const
    // the other exit filled in part: the rest has no stop any more
    expect(after([bought('OTOCO::trigger-order'), profit(), loss()], [bought('OTOCO::trigger-order'), profit([[30, 500]]), loss(off)])).toEqual(expect.arrayContaining([gone, 'Sold 30 of 100 MSFT at 500.00 · take profit']))
    // the entry's own fill explains nothing, whatever it is tagged, also when only its side tells
    for (const tag of ['OTOCO::order', 'OTOCO', undefined]) expect(after([bought(tag), profit(), loss()], [bought(tag), profit(), loss(off)])).toEqual([gone])
    const future = (o: Order, action: OrderLeg['action']) => ({ ...o, complexOrderTag: undefined, legs: o.legs.map((l) => ({ ...l, action })) })
    expect(after([future(bought(), 'Buy'), future(loss(), 'Sell')], [future(bought(), 'Buy'), future(loss(off), 'Sell')])).toEqual([gone])
    // nor does an entry that was changed for the one that filled
    const changed = [part('1', 'OTOCO::trigger-order', off), bought('OTOCO::trigger-order', { id: '4', replacesOrderId: '1' }), profit()]
    expect(after([...changed, loss()], [...changed, loss(off)])).toEqual([gone])
    // of two that cancel each other without an entry, either's fill says it, whichever way they trade
    const either = [order('5', { complexOrderId: '9', complexOrderTag: 'OCO::order' }), order('6', { complexOrderId: '9', complexOrderTag: 'OCO::order', legs: [leg('Sell to Open', 'MSFT', 100)] })]
    expect(after(either, [{ ...either[0], status: 'Filled', legs: [leg('Buy to Open', 'MSFT', 100, [[100, 480]])] }, { ...either[1], ...off }])).toEqual(['Bought 100 MSFT at 480.00'])
  })

  it('opens the order the line names first, with the others of its account only', () => {
    const other = '5WT00002'
    const of = (accountNumber: string, id: string, patch: Partial<Order> = {}) => order(id, { accountNumber, ...patch })
    const filled = { status: 'Filled', legs: [leg('Buy to Open', 'MSFT', 100, [[100, 480]])] } as const
    const book = newBook('s')
    const look = (mine: Order[], theirs: Order[], now: number) => lookForNews(book, { accounts: [[ACCT, mine] as const, [other, theirs] as const].map(([accountNumber, orders]) => ({ accountNumber, accounts: [], positions: [], orders })), intents: [] }, new Map(), now)
    look([of(ACCT, '1'), of(ACCT, '3')], [of(other, '2')], T0)
    look([of(ACCT, '1', { status: 'Rejected' }), of(ACCT, '3', { ...filled, legs: [...filled.legs] })], [of(other, '2', { ...filled, legs: [...filled.legs] })], T0 + 10)
    expect(inOrder(book.line)[0].id).toBe(`${ACCT}:1`)
    expect(ofFirst(book.line).map((n) => n.id)).toEqual([`${ACCT}:1`, `${ACCT}:3`])
  })

  it('names a spread with its net price, part of it too, and every leg of one without a name', () => {
    const vertical = (n: number, status: Order['status'] = 'Live') => order('1', { underlying: 'SPY', price: 1.2, priceEffect: 'Credit', status, legs: [
      leg('Sell to Open', SPY('P', 600), 2, n ? [[n, 3.3]] : [], 'Equity Option'), leg('Buy to Open', SPY('P', 590), 2, n ? [[n, 2.05]] : [], 'Equity Option')
    ] })
    const d = following([vertical(0)])
    expect(d.at([vertical(1)]).calls).toEqual(['Sold 1 of 2 SPY 12/19/26 590/600P vertical at 1.25 CR'])
    expect(d.at([vertical(2, 'Filled')]).calls).toEqual(['Sold 2 SPY 12/19/26 590/600P vertical at 1.25 CR'])
    // legs that filled unevenly have no net price
    const uneven = vertical(0)
    uneven.legs[0] = leg('Sell to Open', SPY('P', 600), 2, [[1, 3.3]], 'Equity Option')
    expect(following([vertical(0)]).at([uneven]).calls).toEqual(['Sold 1 of 2 SPY 12/19/26 600P / Bought 0 of 2 SPY 12/19/26 590P'])
    const off = following([vertical(0)])
    expect(off.at([vertical(0, 'Rejected')]).calls).toEqual(['Rejected: Sell 2 SPY 12/19/26 590/600P vertical · limit 1.20 CR'])
  })

  it('says a corrected price in the line only, and never takes a known one back', () => {
    const at = (price?: number) => [stop([], { status: 'Filled', legs: [{ ...leg('Sell to Close', 'MSFT', 100), fills: price ? [{ quantity: 100, price }] : [{ quantity: 100 }] }] })]
    const d = following([stop([])])
    expect(d.at(at()).calls).toEqual(['Sold 100 MSFT · stop'])
    expect(d.at(at(492.1)).calls).toEqual([])
    expect(d.line()).toEqual(['Sold 100 MSFT at 492.10 · stop'])
    d.at(at())
    expect(d.at(at(492.1)).changed).toBe(false)
    d.book.line = []
    expect(d.at(at(492.15)).calls).toEqual([])
    expect(d.line()).toEqual(['Sold 100 MSFT at 492.15 · stop · price corrected, was 492.10'])
  })

  it('waits for tastytrade to agree with itself', () => {
    const d = following([stop([])])
    expect(d.at([stop([[100, 492.1]], { status: 'Filled', uncertain: 'quantity' })]).calls).toEqual([])
    expect(d.at([stop([[100, 492.1]], { status: 'Filled' })]).calls).toEqual(['Sold 100 MSFT at 492.10 · stop'])
  })

  it('tells what ended over a weekend from the action that sent it, without a price nobody knows', () => {
    const sent = (status: string, filledQuantity: number) => intent({ operation: 'place', broker: { orderId: '7', orders: [{ id: '7', status, filledQuantity, quantity: 100, updatedAt: T0 + 5000 }] } })
    const d = following([stop([])])
    expect(d.at([], [sent('Live', 0)]).calls).toEqual([])
    expect(d.at([], [sent('Filled', 100)]).calls).toEqual(['Sold 100 MSFT · stop'])
    expect(d.at([], [sent('Filled', 100)])).toMatchObject({ calls: [], changed: false })
    // sent elsewhere: nothing is known, so nothing is said
    expect(following([stop([])]).at([]).calls).toEqual([])
    // and it is forgotten after a week
    d.at([], [], 8 * 86_400_000)
    expect(d.book.orders).toEqual({})
  })

  it('takes the action that saw the order get furthest, whichever comes first', () => {
    const saw = (status: string, filledQuantity: number, updatedAt = T0 + 5000) => intent({ operation: 'place', broker: { orderId: '7', orders: [{ id: '7', status, filledQuantity, quantity: 100, updatedAt }] } })
    const told = (...seen: OrderIntent[]) => {
      const d = following([stop([])])
      d.at([], seen)
      d.at([], seen, EXPLAIN_MS)
      return d.line()
    }
    for (const seen of [[saw('Cancelled', 0, T0 + 9000), saw('Filled', 100)], [saw('Filled', 100), saw('Cancelled', 0, T0 + 9000)]]) expect(told(...seen)).toEqual(['Sold 100 MSFT · stop'])
    expect(told(saw('Cancelled', 0), saw('Cancelled', 40))).toEqual(['Sold 40 of 100 MSFT · stop · rest cancelled'])
    // as much filled in both: the newer one
    for (const seen of [[saw('Cancelled', 0), saw('Expired', 0, T0 + 9000)], [saw('Expired', 0, T0 + 9000), saw('Cancelled', 0)]]) expect(told(...seen)).toEqual(['Expired: Sell 100 MSFT · stop 492.50'])
  })

  it('tells the fill of an order it had as cancelled, once, also when both reports come long after it left the list', () => {
    const own = intent({ id: 'c', operation: 'cancel', targetOrderId: '7' })
    const saw = (status: string, filledQuantity: number, patch: Partial<OrderIntent> = {}) => intent({ operation: 'place', broker: { orderId: '7', orders: [{ id: '7', status, filledQuantity, quantity: 100, updatedAt: T0 + 5000 }] }, ...patch })
    const restart = (d: ReturnType<typeof desk>) => desk(JSON.parse(JSON.stringify(d.book)))
    const off = stop([], { status: 'Cancelled' })
    for (const cancelled of [
      // while it was listed, the owner's own or anyone's, and after
      (d: ReturnType<typeof desk>) => (d.at([off], [own]), d.at([], [own])),
      (d: ReturnType<typeof desk>) => (d.at([off]), d.at([off], [], EXPLAIN_MS), d.at([])),
      (d: ReturnType<typeof desk>) => d.at([], [own, saw('Cancelled', 0)])
    ])
      for (const between of [(d: ReturnType<typeof desk>) => d, restart]) {
        let d = following([stop([])])
        cancelled(d)
        d = between(d)
        expect(d.at([], [own, saw('Cancelled', 0)]).calls).toEqual([])
        expect(d.at([], [own, saw('Filled', 100)]).calls).toEqual(['Sold 100 MSFT · stop'])
        expect(d.line()).toEqual(['Sold 100 MSFT · stop'])
        // no older or weaker report takes it back, from the action or from the list, and it is not said again
        d = between(d)
        for (const [orders, seen] of [[[], [saw('Filled', 100)]], [[], [saw('Cancelled', 0)]], [[off], [own]], [[stop([])], [own]], [[], [saw('Filled', 100)]]] as const) {
          expect(d.at([...orders], [...seen]).calls).toEqual([])
          expect(d.at([...orders], [...seen], EXPLAIN_MS).calls).toEqual([])
          expect(d.line()).toEqual(['Sold 100 MSFT · stop'])
        }
        // forgotten a week after it left the list, as before
        d.at([], [], 1)
        d.at([], [], 8 * 86_400_000)
        expect(d.book.orders).toEqual({})
        expect(d.at([], [saw('Filled', 100)]).calls).toEqual([])
      }
  })

  it('keeps the part that filled when a later report knows of none, and tells the rest once', () => {
    const saw = (status: string, filledQuantity?: number) => intent({ operation: 'place', broker: { orderId: '7', orders: [{ id: '7', status, filledQuantity, quantity: 100, updatedAt: T0 + 5000 }] } })
    const d = following([stop([])])
    expect(d.at([stop([[40, 492.1]])]).calls).toEqual(['Sold 40 of 100 MSFT at 492.10 · stop'])
    d.at([], [saw('Cancelled')])
    expect(d.at([], [saw('Cancelled')], EXPLAIN_MS).calls).toEqual(['Sold 40 of 100 MSFT at 492.10 · stop · rest cancelled'])
    d.at([], [saw('Cancelled', 0)], EXPLAIN_MS)
    expect(d.at([], [saw('Cancelled', 40)], EXPLAIN_MS).calls).toEqual([])
    expect(d.at([], [saw('Filled', 100)]).calls).toEqual(['Sold 100 MSFT · stop'])
    expect(d.at([], [saw('Filled', 100)])).toMatchObject({ calls: [], changed: false })
  })

  it('takes no end back for a report that only has more of the fill, and nothing back from an order that filled', () => {
    const d = following([stop([])])
    d.at([stop([], { status: 'Cancelled' })])
    expect(d.at([stop([], { status: 'Cancelled' })], [], EXPLAIN_MS).calls).toEqual(['Cancelled: Sell 100 MSFT · stop 492.50'])
    // from before the cancel, and late
    expect(d.at([stop([[60, 492.1]], { updatedAt: T0 })]).calls).toEqual(['Sold 60 of 100 MSFT at 492.10 · stop · rest cancelled'])
    const ended = stop([[60, 492.1]], { status: 'Cancelled' })
    d.at([ended])
    expect(d.at([ended], [], EXPLAIN_MS).calls).toEqual([])

    // filled, by a report without its legs: the one that has them says how many, and is no other fill
    const f = following([stop([])])
    expect(f.at([stop([], { status: 'Filled', legs: [] })]).calls).toHaveLength(1)
    for (const late of [stop([[60, 492.1]]), ended, stop([], { status: 'Cancelled' })]) {
      f.at([late])
      expect(f.at([late], [], EXPLAIN_MS).calls).toEqual([])
    }
    expect(f.at([stop([[100, 492.1]], { status: 'Filled' })]).calls).toEqual([])
    expect(f.line()).toEqual(['Sold 100 MSFT at 492.10 · stop'])
  })

  it('corrects how an order ended by a newer report, and by no older one, listed or not', () => {
    const end = (status: Order['status'], updatedAt?: number, fills: [number, number][] = []) => stop(fills, { status, updatedAt, rejectReason: status === 'Rejected' ? 'Exchange closed' : undefined })
    const saw = (status: string, updatedAt?: number) => intent({ operation: 'place', broker: { orderId: '7', orders: [{ id: '7', status, filledQuantity: 0, quantity: 100, updatedAt, rejectReason: status === 'Rejected' ? 'Exchange closed' : undefined }] } })
    const rejected = 'Rejected: Sell 100 MSFT · stop 492.50 · Exchange closed'
    for (const listed of [true, false]) for (const settled of [T0 + 5000, T0 + 6000, undefined]) {
      const say = (d: ReturnType<typeof desk>, status: Order['status'], at?: number) => {
        const see = () => (listed ? d.at([end(status, at)], [], EXPLAIN_MS) : d.at([], [saw(status!, at)], EXPLAIN_MS)).calls
        return [...see(), ...see()]
      }
      const d = following([stop([])])
      expect(say(d, 'Cancelled', T0 + 5000)).toEqual(['Cancelled: Sell 100 MSFT · stop 492.50'])
      // settled as rejected, with the same time, a later one or none
      expect(say(d, 'Rejected', settled)).toEqual([rejected])
      expect(say(d, 'Cancelled', T0 + 4000)).toEqual([])
      expect(d.line()).toEqual([rejected])
    }
    // what filled stays, whatever the end is corrected to
    const part = following([stop([])])
    part.at([end('Cancelled', T0 + 5000, [[40, 492.1]])])
    expect(part.at([end('Rejected', T0 + 6000, [[40, 492.1]])]).calls).toEqual(['Sold 40 of 100 MSFT at 492.10 · stop · rest rejected · Exchange closed'])
    part.at([end('Cancelled', T0 + 7000)])
    expect(part.at([end('Cancelled', T0 + 7000)], [], EXPLAIN_MS).calls).toEqual(['Sold 40 of 100 MSFT at 492.10 · stop · rest cancelled'])
    expect(part.line()).toEqual(['Sold 40 of 100 MSFT at 492.10 · stop · rest cancelled'])
    // it works after all
    const back = following([stop([])])
    back.at([end('Cancelled', T0 + 5000)])
    back.at([end('Cancelled', T0 + 5000)], [], EXPLAIN_MS)
    back.at([end('Live', T0 + 6000)])
    expect(back.line()).toEqual(['Live: Sell 100 MSFT · stop 492.50'])
  })

  it('tells once that a spread it had as cancelled filled in part, without guessing which legs', () => {
    const vertical = (status: Order['status']) => order('7', { underlying: 'SPY', price: 1.2, priceEffect: 'Credit', status, legs: [leg('Sell to Open', SPY('P', 600), 2, [], 'Equity Option'), leg('Buy to Open', SPY('P', 590), 2, [], 'Equity Option')] })
    const own = (status: string, filledQuantity: number, patch: object = {}) => intent({ operation: 'cancel', targetOrderId: '7', outcome: 'settled', broker: { orders: [{ id: '7', status, filledQuantity, quantity: 4, updatedAt: T0 + 5000, ...patch }] } })
    let d = following([vertical('Live')])
    d.at([vertical('Cancelled')], [own('Cancelled', 0)])
    expect(d.at([], [own('Cancelled', 0)], EXPLAIN_MS).calls).toEqual([])
    expect(d.at([], [own('Cancelled', 2)]).calls).toEqual(['Order #7 partly filled · rest cancelled'])
    d = desk(JSON.parse(JSON.stringify(d.book)))
    for (const filled of [2, 0, 2]) expect(d.at([], [own('Cancelled', filled)], EXPLAIN_MS)).toMatchObject({ calls: [], changed: false })
    expect(d.line()).toEqual(['Order #7 partly filled · rest cancelled'])
    expect(d.at([], [own('Rejected', 2, { rejectReason: 'Exchange closed', updatedAt: T0 + 6000 })]).calls).toEqual(['Order #7 partly filled · rest rejected · Exchange closed'])
    expect(d.at([], [own('Filled', 4)]).calls).toEqual(['Sold 2 SPY 12/19/26 590/600P vertical'])
    expect(d.at([], [own('Filled', 4)])).toMatchObject({ calls: [], changed: false })
  })

  // What an action has of order 7, a buy of MSFT.
  const saw7 = (id: string, quantity: number, status: string, filledQuantity?: number, at?: number) =>
    intent({ id, operation: id === 'cancel' ? 'cancel' : 'place', principal: { kind: 'agent', id: 'a' }, broker: { orderId: '7', orders: [{ id: '7', quantity, status, filledQuantity, updatedAt: at, rejectReason: status === 'Rejected' ? 'Exchange closed' : undefined }] } })
  const buy7 = (quantity: number, patch: Partial<Order> = {}, fills: [number, number][] = []) => order('7', { legs: [leg('Buy to Open', 'MSFT', quantity, fills)], ...patch })
  const restarted = (d: ReturnType<typeof desk>) => desk(JSON.parse(JSON.stringify(d.book)))

  it('puts all reports of an order together: no old one hides a rejection, a fill or how the rest ended', () => {
    // a rejection without a time, with the cancel still on file, in either order
    for (const turn of [false, true]) {
      let d = following([buy7(1)])
      const cancel = saw7('cancel', 1, 'Cancelled', 0, T0 + 5000)
      d.at([], [cancel])
      expect(d.at([], [cancel], EXPLAIN_MS).calls).toEqual(['Cancelled: Buy 1 MSFT · limit 480.00'])
      d = restarted(d)
      const both = [cancel, saw7('place', 1, 'Rejected', 0)]
      if (turn) both.reverse()
      expect(d.at([], both).calls).toEqual(['Rejected: Buy 1 MSFT · limit 480.00 · Exchange closed'])
      // nor does it go back when only the cancel is left
      for (const seen of [both, [cancel], []]) expect(d.at([], seen, EXPLAIN_MS).calls).toEqual([])
      expect(d.line()).toEqual(['Rejected: Buy 1 MSFT · limit 480.00 · Exchange closed'])
    }
    // a partial fill in a report from before the cancel that still says Live
    const part = following([buy7(2)])
    const cancel = saw7('cancel', 2, 'Cancelled', 0, T0 + 5000)
    part.at([], [cancel])
    expect(part.at([], [cancel, saw7('place', 2, 'Live', 1, T0 + 3000)]).calls).toEqual(['Bought 1 of 2 MSFT · rest cancelled'])
    // an older report has more fills: the rest was rejected all the same
    const rest = following([buy7(2)])
    rest.at([buy7(2, { status: 'Rejected', updatedAt: T0 + 5000, rejectReason: 'Exchange closed' })])
    expect(rest.at([buy7(2, { status: 'Cancelled', updatedAt: T0 + 3000 }, [[1, 480]])]).calls).toEqual(['Bought 1 of 2 MSFT at 480.00 · rest rejected · Exchange closed'])
  })

  it('waits a moment for the price of a fill that an action knows of before the list does, also over a restart', () => {
    for (const between of [(d: ReturnType<typeof desk>) => d, restarted]) {
      let d = following([buy7(2)])
      const filled = [saw7('place', 2, 'Filled', 2, T0 + 5000)]
      expect(d.at([buy7(2)], filled)).toMatchObject({ calls: [], wait: EXPLAIN_MS })
      d = between(d)
      expect(d.at([buy7(2, { status: 'Filled', updatedAt: T0 + 5000 }, [[2, 480]])], filled).calls).toEqual(['Bought 2 MSFT at 480.00'])
      // the list never says it: told without a price
      d = following([buy7(2)])
      d.at([buy7(2)], filled)
      d = between(d)
      d.at([buy7(2)])
      expect(d.at([buy7(2)], [], EXPLAIN_MS).calls).toEqual(['Bought 2 MSFT'])
    }
  })

  const raw7 = (status: string, at: number | undefined, filled = 0) => ({
    id: 7, 'account-number': ACCT, status, 'order-type': 'Limit', 'time-in-force': 'Day', price: '480', 'updated-at': at,
    legs: [{ 'instrument-type': 'Equity', symbol: 'MSFT', quantity: '2', 'remaining-quantity': `${2 - filled}`, action: 'Buy to Open', fills: filled ? [{ quantity: `${filled}`, 'fill-price': '480' }] : [] }]
  })

  it('has the end that Orders shows, whatever the times of the reports are and however the server settles them', () => {
    const steps = ['Live', 'Rejected', 'Cancelled', 'Expired', 'Filled'].flatMap((status) => [undefined, T0 + 3000, T0 + 5000].map((at) => ({ status, at })))
    for (const a of steps) for (const b of steps) for (const c of steps) {
      const store = new AccountStore(ACCT, {} as TastyApi, {} as SymbolResolver, () => [], () => {})
      const d = desk()
      const shown: string[] = []
      const look = () => {
        const [o] = store.snapshot().orders
        if (!o || o.uncertain) return
        for (const later of [0, EXPLAIN_MS]) d.at([o], [], later)
        const { end } = d.book.orders[`${ACCT}:7`]
        shown.push(o.status!)
        if (end !== (o.status === 'Live' ? undefined : o.status)) expect.fail(`${JSON.stringify([a, b, c])}: Orders shows ${shown}, the news has ${end}`)
      }
      for (const { status, at } of [{ status: 'Live', at: T0 + 4000 }, a, b, c]) {
        store.apply({ type: 'Order', data: raw7(status, at, status === 'Filled' ? 2 : 0) })
        look()
      }
      // read again twice, as the server does when reports disagree
      for (let i = 0; i < 2; i++) {
        store.observeOrder(mapOrder(raw7(c.status, c.at, c.status === 'Filled' ? 2 : 0)), store.readMark)
        look()
      }
      store.dispose()
    }
  })

  it('tells an end dated before the last report that it works, and how the rest ended once the server settled it', () => {
    const cancelled = buy7(2, { status: 'Cancelled', updatedAt: T0 + 5000 })
    const rejected = buy7(2, { status: 'Rejected', updatedAt: T0 + 5000, rejectReason: 'Exchange closed' })
    let d = following([buy7(2, { updatedAt: T0 + 6000 })])
    expect(d.at([rejected]).calls).toEqual(['Rejected: Buy 2 MSFT · limit 480.00 · Exchange closed'])
    // settled as cancelled at the same time, also when an action followed only after the list
    for (const place of [[], [saw7('place', 2, 'Rejected', 0, T0 + 5000)]]) {
      d = following([buy7(2)])
      d.at([rejected], place)
      d.at([cancelled], place)
      d = restarted(d)
      const now = place.map(() => saw7('place', 2, 'Cancelled', 0, T0 + 5000))
      d.at([cancelled], now)
      expect(d.at([cancelled], now, EXPLAIN_MS).calls).toEqual(['Cancelled: Buy 2 MSFT · limit 480.00'])
      expect(d.at([buy7(2, { status: 'Cancelled', updatedAt: T0 + 5000 }, [[1, 480]])], now).calls).toEqual(['Bought 1 of 2 MSFT at 480.00 · rest cancelled'])
    }
  })

  it('has the end that an action corrected itself, and that the list has once no action says another', () => {
    const says = (id: string, status: string, filled = 0) => saw7(id, 2, status, filled, T0 + 5000)
    const cancelled = (fills: [number, number][] = []) => buy7(2, { status: 'Cancelled', updatedAt: T0 + 5000 }, fills)
    // the list never had the rejection
    let d = following([buy7(2)])
    expect(d.at([buy7(2)], [says('place', 'Rejected')]).calls).toEqual(['Rejected: Buy 2 MSFT · limit 480.00 · Exchange closed'])
    d = restarted(d)
    d.at([cancelled()], [says('place', 'Cancelled')])
    expect(d.at([cancelled()], [says('place', 'Cancelled')], EXPLAIN_MS).calls).toEqual(['Cancelled: Buy 2 MSFT · limit 480.00'])
    expect(d.at([cancelled([[1, 480]])], [says('place', 'Cancelled', 1)]).calls).toEqual(['Bought 1 of 2 MSFT at 480.00 · rest cancelled'])
    // two actions disagree: a rejection stays, also when its action is gone, until the list has another end
    const rejected = 'Rejected: Buy 2 MSFT · limit 480.00 · Exchange closed'
    d = following([buy7(2)])
    d.at([], [says('place', 'Rejected'), says('cancel', 'Rejected')])
    for (const seen of [[says('place', 'Rejected'), says('cancel', 'Cancelled')], [says('cancel', 'Cancelled')]]) expect(d.at([], seen, EXPLAIN_MS).calls).toEqual([])
    expect(d.line()).toEqual([rejected])
    // an old action that still says it is not there after a restart, whether the list had the rejection too or not
    for (const list of [buy7(2), buy7(2, { status: 'Rejected', updatedAt: T0 + 5000, rejectReason: 'Exchange closed' })]) {
      d = following([buy7(2)])
      expect(d.at([list], [says('place', 'Rejected')]).calls).toEqual([rejected])
      expect(d.at([cancelled()], [says('place', 'Rejected')], EXPLAIN_MS).calls).toEqual([])
      d = restarted(d)
      expect(d.at([cancelled([[1, 480]])]).calls).toEqual(['Bought 1 of 2 MSFT at 480.00 · rest cancelled'])
    }
  })

  it('adds the reason to the line when the list has it after the action, and does not call again', () => {
    const d = following([buy7(2, {}, [[1, 480]])])
    const place = saw7('place', 2, 'Rejected', 1, T0 + 5000)
    place.broker!.orders![0].rejectReason = undefined
    expect(d.at([buy7(2, {}, [[1, 480]])], [place]).calls).toEqual(['Bought 1 of 2 MSFT at 480.00 · rest rejected'])
    expect(d.at([buy7(2, { status: 'Rejected', updatedAt: T0 + 5000, rejectReason: 'Exchange closed' }, [[1, 480]])], [place]).calls).toEqual([])
    expect(d.line()).toEqual(['Bought 1 of 2 MSFT at 480.00 · rest rejected · Exchange closed'])
  })

  // Sequences of three reports, each from the list or an action, with every end, fill and time, and with a restart between any two.
  for (const size of [1, 2])
    it(`says what is true of an order for ${size}, whatever is reported in whatever order`, () => {
      type Report = { from: 'list' | 'place' | 'cancel'; status: 'Live' | 'Cancelled' | 'Rejected' | 'Filled'; filled: number; at?: number }
      const reports: Report[] = []
      for (const from of ['list', 'place', 'cancel'] as const)
        for (const status of ['Live', 'Cancelled', 'Rejected', 'Filled'] as const)
          for (const at of [undefined, T0 + 3000, T0 + 5000])
            for (const filled of status === 'Filled' ? [size] : size === 2 ? [0, 1] : [0]) reports.push({ from, status, filled, at })
      /** The rules, said another way: what must be known of the order once all of `all` was seen. */
      const truth = (all: Report[]) => {
        const filled = Math.max(...all.map((r) => r.filled))
        if (filled === size) return { filled, end: 'Filled' }
        const older = (a: Report, b: Report) => !!a.at && !!b.at && a.at < b.at
        let ends: Report[] = []
        const said: Record<string, Set<string>> = { Cancelled: new Set(), Rejected: new Set() }
        for (const [i, r] of all.entries()) {
          // who said an end takes it back, and the list any by another end, unless another action still says it or it had a later one itself
          const over = (status: string) => said[status].has(r.from) || (r.from === 'list' && r.status !== 'Live')
          if (!ends.some((e) => over(e.status) && older(r, e)))
            for (const status of ['Cancelled', 'Rejected']) {
              const last = ends.filter((e) => e.status === status)
              if (status === r.status || !over(status) || !last.length || !(r.status === 'Live' ? last.every((e) => older(e, r)) : status === 'Rejected' || last.every((e) => older(e, r)))) continue
              const still = ['cancel', 'place'].filter((from) => from !== r.from).flatMap((from) => all.slice(0, i).filter((x) => x.from === from).slice(-1)).filter((x) => x.status === status)
              ends = [...ends.filter((e) => e.status !== status), ...still]
              said[status] = new Set(still.map((x) => x.from))
            }
          if (r.status === 'Live') continue
          said[r.status]?.add(r.from)
          ends.push(r)
        }
        const cancelled = ends.filter((r) => r.status === 'Cancelled')
        const rejected = ends.filter((r) => r.status === 'Rejected')
        const past = rejected.length && rejected.every((r) => cancelled.some((c) => older(r, c)))
        return { filled, end: rejected.length && !past ? 'Rejected' : cancelled.length ? 'Cancelled' : undefined }
      }
      const words = ({ filled, end }: ReturnType<typeof truth>) =>
        end === 'Filled' ? `Bought ${size} MSFT` : filled ? `Bought ${filled} of ${size} MSFT${end ? ` · rest ${end.toLowerCase()}` : ''}` : end && `${end}: Buy ${size} MSFT`
      let seen = 0
      for (const a of reports) for (const b of reports) for (const c of reports) {
        // One in 25 or 101, evenly, to stay far from the time limit: all of them pass too (% 1), in a minute and a half.
        if ((reports.indexOf(a) * 7 + reports.indexOf(b) * 3 + reports.indexOf(c)) % (size === 1 ? 25 : 101)) continue
        for (const restarts of [0, 1, 2, 3]) {
          seen++
          let d = following([buy7(size)])
          const name = () => JSON.stringify({ a, b, c, restarts })
          const all: Report[] = [{ from: 'list', status: 'Live', filled: 0, at: T0 + 1000 }]
          let calls: string[] = []
          let was = truth(all)
          for (const [n, now] of [a, b, c].entries()) {
            all.push(now)
            // the actions keep what they last saw; the list has the order only while it reports it
            const kept = (['cancel', 'place'] as const).flatMap((from) => all.filter((r) => r.from === from).slice(-1))
            const actions = kept.map((r) => saw7(r.from, size, r.status, r.filled, r.at))
            if (n % 2) actions.reverse()
            const list = now.from === 'list' ? [buy7(size, { status: now.status, updatedAt: now.at, rejectReason: now.status === 'Rejected' ? 'Exchange closed' : undefined }, now.filled ? [[now.filled, 480]] : [])] : []
            calls = d.at(list, actions).calls
            if (restarts & (1 << n)) d = restarted(d)
            calls.push(...d.at(list, actions, 1).calls, ...d.at(list, actions, EXPLAIN_MS).calls)
            const is = truth(all)
            const book = d.book.orders[`${ACCT}:7`]
            const changed = is.filled > was.filled || (is.end !== undefined && is.end !== was.end)
            // each event once, with the words of what is known, and nothing else
            if (calls.length !== (changed ? 1 : 0)) expect.fail(`${name()} after ${n}: ${JSON.stringify({ calls, was, is })}`)
            const plain = (x: string) => x.replace(/ at 480\.00| · limit 480\.00| · Exchange closed/g, '')
            if (changed && plain(calls[0]) !== words(is)) expect.fail(`${name()} after ${n}: ${calls[0]}, not ${words(is)}`)
            if (changed && is.end === 'Rejected' && !calls[0].endsWith('Exchange closed')) expect.fail(`${name()}: no reason in ${calls[0]}`)
            if (book.end !== is.end || (is.end !== 'Filled' && book.filled !== is.filled)) expect.fail(`${name()} after ${n}: ${JSON.stringify({ book, is })}`)
            was = is
          }
          // nothing is told twice or goes back when the reports go
          d = restarted(d)
          for (let i = 0; i < 2; i++) if (d.at([], [], EXPLAIN_MS).calls.length) expect.fail(`${name()}: told again`)
          const line = d.line()
          if (line.length > 1 || (was.end && line[0]?.replace(/ at 480\.00| · limit 480\.00| · Exchange closed/g, '') !== words(was))) expect.fail(`${name()}: the line says ${line}`)
        }
      }
      expect(seen).toBeGreaterThan(5000)
    })

  it('takes an order number given out again for another order', () => {
    const d = following([stop([[100, 492.1]], { status: 'Filled' })])
    const again = (patch: Partial<Order> = {}) => stop([], { receivedAt: new Date(T0 + 3_600_000).toISOString(), ...patch })
    d.at([again()])
    expect(d.at([again({ status: 'Filled', legs: [leg('Sell to Close', 'MSFT', 100, [[100, 480]])] })]).calls).toEqual(['Sold 100 MSFT at 480.00 · stop'])
  })

  it('calls an order it cannot name by its number', () => {
    const d = following([order('1'), order('2')])
    expect(d.at([order('1', { status: 'Filled', legs: [{ ...leg('Buy to Open', 'MSFT', 1), action: undefined }] }), order('2', { status: 'Rejected', legs: [] })]).calls).toEqual(['Order #1 filled', 'Rejected: order #2'])
  })

  it('puts no account and no reason in a notification, and one title over several', () => {
    const d = following(['1', '2', '3', '4', '5', '6'].map((id) => order(id)))
    d.at([
      order('1', { status: 'Rejected', rejectReason: `Account ${ACCT} is restricted` }),
      ...['2', '3', '4', '5'].map((id) => order(id, { status: 'Filled', legs: [leg('Buy to Open', 'MSFT', 100, [[100, 480]])] })),
      stop([[100, 492.1]], { status: 'Filled', id: '6' })
    ])
    const n = noticeOf(d.book.line)
    expect(n).toEqual({ title: 'Rejected: Buy 100 MSFT · limit 480.00', body: 'Sold 100 MSFT at 492.10 · stop\nBought 100 MSFT at 480.00\nBought 100 MSFT at 480.00\nand 2 more' })
    expect(JSON.stringify(n)).not.toContain(ACCT)
    expect(noticeOf([d.book.line.find((x) => x.orderId === '6')!])).toEqual({ title: 'Sold 100 MSFT at 492.10', body: 'Stop' })
    expect(isLate(d.book.line[0])).toBe(false)
    expect(isLate({ ...d.book.line[0], told: T0 + 3_600_000 })).toBe(true)
  })
})
