import { describe, expect, it } from 'vitest'
import type { Instrument, Order, OrderIntent, OrderLeg, Quote } from '@shared/types'
import { holdOrder } from '../src/renderer/src/components/heldOrder'
import { nextSort, sortRows, type Sort } from '../src/renderer/src/components/sort'
import { averagesOf, cancelsFor, cancelWords, finder, keyOf, marketOf, newestFirst, openQuestions, priceFrom, received, sortValue, type OrderColumn } from '../src/renderer/src/panels/orderList'

const leg = (over: Partial<OrderLeg> = {}): OrderLeg => ({ instrumentType: 'Equity', symbol: 'TSLA', quantity: 100, action: 'Buy to Open', ...over })
const order = (id: number | string, over: Partial<Order> = {}): Order => ({ id: String(id), accountNumber: 'A', status: 'Live', orderType: 'Limit', timeInForce: 'Day', price: 1, underlying: 'TSLA', legs: [leg({ symbol: over.underlying ?? 'TSLA' })], cancellable: true, editable: true, ...over })
const ids = (orders: readonly Order[]) => orders.map((o) => o.id)

describe('sorting by a header', () => {
  it('goes largest, smallest, own order; a name starts at A', () => {
    const one = nextSort<OrderColumn>(undefined, 'price')
    expect(one).toEqual({ by: 'price', dir: 'desc' })
    const two = nextSort(one, 'price')
    expect(two).toEqual({ by: 'price', dir: 'asc' })
    expect(nextSort(two, 'price')).toBeUndefined()
    expect(nextSort(two, 'order', 'asc')).toEqual({ by: 'order', dir: 'asc' })
    expect(nextSort({ by: 'order', dir: 'desc' }, 'order', 'asc')).toBeUndefined()
  })

  it('puts what has no value last both ways and leaves equal rows as they were', () => {
    const rows = newestFirst([order(3), order(5, { price: undefined }), order(10, { price: 9 }), order(4)])
    expect(ids(rows)).toEqual(['10', '5', '4', '3'])
    const by = (sort: Sort<OrderColumn>) => ids(sortRows(rows, sort, (o, c) => sortValue(o, c, () => undefined)))
    expect(by({ by: 'price', dir: 'desc' })).toEqual(['10', '4', '3', '5'])
    expect(by({ by: 'price', dir: 'asc' })).toEqual(['4', '3', '10', '5'])
    expect(by({ by: 'mid', dir: 'desc' })).toEqual(['10', '5', '4', '3'])
  })

  it('sorts a stop by its trigger', () => {
    expect(sortValue(order(1, { orderType: 'Stop', price: undefined, stopTrigger: 95 }), 'price', () => undefined)).toBe(95)
  })
})

describe('a list in use keeps its rows', () => {
  it('keeps what ended where it was, adds new ones below, and puts a changed order where the old one was', () => {
    expect(holdOrder(['a', 'b', 'c'], ['c', 'a', 'b'])).toEqual(['a', 'b', 'c'])
    expect(holdOrder(['a', 'b', 'c'], ['n', 'c', 'a'])).toEqual(['a', 'b', 'c', 'n'])
    expect(holdOrder(['a', 'b', 'c'], ['b2', 'c', 'a'], (k) => (k === 'b2' ? 'b' : undefined))).toEqual(['a', 'b2', 'c'])
    // both are listed: the old one stands, the new one is below
    expect(holdOrder(['a', 'b'], ['b2', 'b', 'a'], (k) => (k === 'b2' ? 'b' : undefined))).toEqual(['a', 'b', 'b2'])
  })
  it('never loses, repeats or moves a row, however fast orders change', () => {
    let was: string[] = []
    let seed = 7
    const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n
    for (let i = 0; i < 500; i++) {
      const now = [...new Set(Array.from({ length: random(12) }, () => String(random(20))))]
      const next = holdOrder(was, now, () => String(random(20)))
      expect(new Set(next).size).toBe(next.length)
      expect(now.filter((k) => !next.includes(k))).toEqual([])
      // a row stays where it is, or is that of the order in its place
      was.forEach((k, n) => next[n] === k || expect(was.includes(next[n]!) || now.includes(k)).toBe(false))
      // the list is left now and then
      was = i % 10 ? next : now
    }
  })
})

describe('finding orders', () => {
  const option = order(1000031, { underlying: 'TSLA', legs: [leg({ instrumentType: 'Equity Option', symbol: 'TSLA  261218C00455000', quantity: 1, action: 'Sell to Open' })] })
  const list = [order(1000001), option, order(1000002, { underlying: 'F', status: 'Filled' }), order(1000003, { underlying: 'AAPL', orderType: 'Stop', timeInForce: 'GTC', status: 'Filled' })]
  const find = (text: string) => ids(list.filter(finder(text, list)))
  it('by symbol, contract, side, type, time in force, status and number', () => {
    expect(find('tsl')).toEqual(['1000001', '1000031'])
    expect(find('tsla sell')).toEqual(['1000031'])
    expect(find('455')).toEqual(['1000031'])
    expect(find('12/18/26')).toEqual(['1000031'])
    expect(find('gtc stop')).toEqual(['1000003'])
    expect(find('fill')).toEqual(['1000002', '1000003'])
    expect(find('#1000002')).toEqual(['1000002'])
    expect(find('031')).toEqual(['1000031'])
    expect(find('zz')).toEqual([])
  })
  it('a listed symbol is that symbol and nothing that starts with it', () => {
    expect(find('f')).toEqual(['1000002'])
  })

  const undecided = openQuestions([
    { accountNumber: 'A', outcome: 'pending', targetOrderId: '1' },
    { accountNumber: 'A', outcome: 'unknown', targetComplexOrderId: '9' },
    { accountNumber: 'A', outcome: 'unknown', acknowledgedAt: 5, targetOrderId: '4' },
    { accountNumber: 'A', outcome: 'accepted', targetOrderId: '5' }
  ] as OrderIntent[])
  it('never leaves out an order on its way or of an unknown outcome', () => {
    expect(undecided(order(1))).toBe(true)
    expect(undecided(order(2, { complexOrderId: '9' }))).toBe(true)
    expect(undecided(order(3))).toBe(false)
    expect(undecided(order(4))).toBe(false)
    expect(undecided(order(5))).toBe(false)
    expect(undecided(order(3), 'Not known whether it still works')).toBe(true)
    for (const over of [{ status: 'In Flight' }, { status: 'Routed' }, { status: 'Cancel Requested' }, { status: undefined }, { uncertain: 'status' }, { notFound: true }] as Partial<Order>[]) expect(undecided(order(3, over))).toBe(true)
  })
})

describe('the cancel button of a search', () => {
  it('takes a bracket as one only when all of it that works is meant', () => {
    const bracket = [order(1, { complexOrderId: '7' }), order(2, { complexOrderId: '7' })]
    const working = [...bracket, order(3)]
    expect(cancelsFor(working, working)).toEqual([{ accountNumber: 'A', complexOrderId: '7' }, { accountNumber: 'A', orderId: '3' }])
    expect(cancelsFor([bracket[0], working[2]], working)).toEqual([{ accountNumber: 'A', orderId: '1' }, { accountNumber: 'A', orderId: '3' }])
    // one that ended does not count
    expect(cancelsFor([bracket[0]], [bracket[0]])).toEqual([{ accountNumber: 'A', complexOrderId: '7' }])
  })
  it('says how many, and of what when it is one symbol', () => {
    expect(cancelWords([order(1), order(2), order(3)])).toBe('Cancel 3 TSLA orders')
    expect(cancelWords([order(1)])).toBe('Cancel 1 TSLA order')
    expect(cancelWords([order(1), order(2, { underlying: 'AAPL' })])).toBe('Cancel 2 orders')
    expect(cancelWords([])).toBe('Cancel 0 orders')
  })
})

describe('the market of an order', () => {
  const inst = (symbol: string): Instrument => ({ symbol, instrumentType: 'Equity Option', streamerSymbol: symbol, tickSizes: [{ threshold: 3, value: 0.05 }, { value: 0.1 }] })
  const quotes: Record<string, Quote> = { C1: { bid: 4, ask: 4.2 }, C2: { bid: 2, ask: 2.1 }, HALF: { bid: 1 } }
  const legs = (a: string, b: string, first: OrderLeg['action'] = 'Buy to Open', second: OrderLeg['action'] = 'Sell to Open') => [leg({ instrumentType: 'Equity Option', symbol: a, action: first, quantity: 2 }), leg({ instrumentType: 'Equity Option', symbol: b, action: second, quantity: 2 })]
  const market = (o: Order) => marketOf(o, inst, (s) => quotes[s])
  it('is the quote for one leg', () => {
    const m = market(order(1, { legs: [leg({ symbol: 'C1' })] }))!
    expect([m.bid?.price, m.mid?.price, m.ask?.price]).toEqual([4, 4.1, 4.2])
  })
  it('is the net price for a spread, the lower one as the bid', () => {
    const debit = market(order(1, { priceEffect: 'Debit', legs: legs('C1', 'C2') }))!
    expect([debit.bid, debit.ask].map((s) => [s!.price.toFixed(2), s!.effect])).toEqual([['1.90', 'Debit'], ['2.20', 'Debit']])
    const credit = market(order(1, { priceEffect: 'Credit', legs: legs('C1', 'C2', 'Sell to Open', 'Buy to Open') }))!
    expect([credit.bid, credit.mid, credit.ask].map((s) => [s!.price.toFixed(2), s!.effect])).toEqual([['1.90', 'Credit'], ['2.05', 'Credit'], ['2.20', 'Credit']])
  })
  it('has no mid when a leg has no current quote, is not known, or is of another kind', () => {
    expect(market(order(1, { priceEffect: 'Debit', legs: legs('C1', 'HALF') }))?.mid).toBeUndefined()
    expect(market(order(1, { priceEffect: 'Debit', legs: legs('C1', 'NONE') }))?.mid).toBeUndefined()
    expect(marketOf(order(1, { legs: legs('C1', 'C2') }), (s) => (s === 'C1' ? inst(s) : undefined), (s) => quotes[s])).toBeUndefined()
    expect(market(order(1, { legs: [leg({ symbol: 'C1' }), ...legs('C1', 'C2').slice(1)] }))).toBeUndefined()
    expect(market(order(1, { legs: [leg({ symbol: undefined })] }))).toBeUndefined()
  })
  it('fills the box on the tick, and never with a price of the other side', () => {
    const o = order(1, { priceEffect: 'Debit', legs: legs('C1', 'C2') })
    const m = market(o)!
    expect(priceFrom(o, m.mid, m.tick)).toBe(2.05)
    expect(priceFrom(o, { price: 0.4, effect: 'Credit' }, m.tick)).toBeUndefined()
    expect(priceFrom(o, { price: 0.01, effect: 'Credit' }, m.tick)).toBe(0)
    expect(priceFrom(o, undefined, m.tick)).toBeUndefined()
  })
})

describe('the time of an order', () => {
  it('is the time today and the date before, in market time', () => {
    const now = Date.parse('2026-12-25T02:00:00Z') // 21:00 on the 24th in New York
    expect(received(order(1, { receivedAt: '2026-12-24T14:31:05Z' }), now)).toEqual({ short: '09:31:05', whole: '12/24/26 09:31:05 ET' })
    expect(received(order(1, { receivedAt: '2026-12-24T04:59:59Z' }), now).short).toBe('12/23/26')
    expect(received(order(1), now)).toEqual({ short: '' })
  })
})

describe('average prices of what filled', () => {
  const filled = (id: number, action: OrderLeg['action'], fills: [number, number][], over: Partial<OrderLeg> = {}) => order(id, { status: 'Filled', legs: [leg({ action, quantity: fills.reduce((a, [q]) => a + q, 0), remainingQuantity: 0, fills: fills.map(([quantity, price]) => ({ quantity, price })), ...over })] })
  it('are by size, each contract by itself, and say what they leave out', () => {
    const call = { instrumentType: 'Equity Option', symbol: 'TSLA  261218C00455000' } as const
    const all = [filled(1, 'Buy to Open', [[100, 455], [100, 455.1]]), filled(2, 'Buy to Open', [[100, 455.2]]), filled(3, 'Sell to Close', [[100, 460]]), filled(4, 'Buy to Open', [[2, 3.1]], call), order(5, { status: 'Filled', legs: [leg(), leg({ symbol: 'X' })] }), order(6, { status: 'Filled', legs: [leg({ quantity: 10, fills: [{ quantity: 4, price: 1 }] })] })]
    expect(averagesOf(all)).toEqual({
      each: [
        { symbol: 'TSLA', name: 'TSLA', bought: { quantity: 300, price: 455.1 }, sold: { quantity: 100, price: 460 } },
        { symbol: call.symbol, name: expect.stringContaining('455C'), bought: { quantity: 2, price: 3.1 }, sold: undefined }
      ],
      spreads: 1,
      unknown: 1
    })
    expect(averagesOf([...all, order(7, { underlying: 'AAPL' })])).toBeUndefined()
    expect(averagesOf([])).toBeUndefined()
  })
  it('keys are by account and number', () => expect(keyOf(order(1))).toBe('A:1'))
})
