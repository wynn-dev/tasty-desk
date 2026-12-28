// The result of an order that was changed after it was sent: it follows every
// change of it, and never says more than is known.
import { orderNow } from '@tasty-desk/core/changed'
import type { AccountSnapshot, Order, OrderIntent, OrderRequest } from '@tasty-desk/core/types'
import { describe, expect, it, vi } from 'vitest'

vi.mock('../lib/persist', () => ({ readJson: () => undefined, writeJson: () => {}, load: () => undefined, save: () => {} }))

import { account, applyAccount, chooseAccount, clearAccounts } from '../lib/data'
import { outcomeOf, replacementOf } from '../lib/intents'
import { asChanged, describeChanged, describeIntent, draftOf, wordsNow } from '../lib/ticket'
import { toApiOrder } from '@tasty-desk/core/orders'
import { donePrice, priceOf } from '../lib/orderRows'
import { intentOf } from './intents'

const order = (id: string, status: string, x: Partial<Order> & { quantity?: number; filled?: number } = {}): Order => {
  const { quantity = 1, filled = 0, ...rest } = x
  return {
    id,
    accountNumber: 'SIM0001',
    status,
    orderType: 'Limit',
    timeInForce: 'Day',
    price: 200,
    legs: [{ symbol: 'AAPL', instrumentType: 'Equity', quantity, filled, action: 'Buy to Open' }],
    editable: true,
    cancellable: true,
    ...rest
  } as unknown as Order
}
/** The ticket's own send, as the server reported it: order 1000002, live. */
const sent = (x: Partial<OrderIntent> = {}) => intentOf({ outcome: 'accepted', broker: { orderId: '1000002', status: 'Live', orders: [] }, ...x } as Partial<OrderIntent>)
const change = (id: string, target: string, x: Partial<OrderIntent> = {}) => intentOf({ id, operation: 'replace', targetOrderId: target, outcome: 'accepted', ...x })
const became = (orderId: string, originalOrderId: string) => ({ orderId, originalOrderId, status: 'Live', orders: [] }) as unknown as OrderIntent['broker']
const text = (orders: Order[], intents: OrderIntent[] = [], i = sent()) => outcomeOf(i, { orders, intents }).text

describe('the result of an order that was changed', () => {
  it('is the order alone while nobody changed it', () => {
    expect(text([order('1000002', 'Live')])).toBe('Sent · order 1000002')
  })

  it('follows one change', () => {
    const orders = [order('1000002', 'Cancelled'), order('1000005', 'Live', { replacesOrderId: '1000002' })]
    expect(text(orders)).toBe('Working · order 1000005 · changed from 1000002')
    expect(outcomeOf(sent(), { orders, intents: [] }).tone).toBe('ok')
  })

  it('follows a chain of two changes, whichever way each is known', () => {
    const list = [order('1000002', 'Cancelled'), order('1000005', 'Cancelled', { replacesOrderId: '1000002' }), order('1000009', 'Live', { replacesOrderId: '1000005' })]
    const words = 'Working · order 1000009 · changed from 1000005, 1000002'
    expect(text(list)).toBe(words)
    // the first change is known only from its intent, the second only from the order
    const intents = [change('c1', '1000002', { broker: became('1000005', '1000002') })]
    expect(text([order('1000002', 'Cancelled'), order('1000009', 'Live', { replacesOrderId: '1000005' })], intents)).toBe(words)
  })

  it('says it was changed while the newer order is not known, never that it was cancelled', () => {
    const cancelled = [order('1000002', 'Cancelled')]
    const accepted = text(cancelled, [change('c1', '1000002')])
    expect(accepted).toBe('Changed · order 1000002 · the new order is not known yet')
    // the new number is known, how it is doing is not
    expect(text(cancelled, [change('c1', '1000002', { broker: became('1000005', '1000002') })])).toBe('Changed · order 1000005 · changed from 1000002')
  })

  it('says a change was sent while its answer is not here', () => {
    for (const outcome of ['pending', 'unknown'] as const) {
      const r = outcomeOf(sent(), { orders: [order('1000002', 'Cancelled')], intents: [change('c1', '1000002', { outcome })] })
      expect(r).toEqual({ text: 'Change sent, result not known yet · order 1000002', tone: 'wait' })
    }
  })

  it('waits for the second change of a chain the same way', () => {
    const orders = [order('1000002', 'Cancelled'), order('1000005', 'Cancelled', { replacesOrderId: '1000002' })]
    expect(text(orders, [change('c2', '1000005', { outcome: 'unknown' })])).toBe('Change sent, result not known yet · order 1000005 · changed from 1000002')
  })

  it('says what filled of each order, and never adds it up', () => {
    const orders = [order('1000002', 'Cancelled', { quantity: 3, filled: 1 }), order('1000005', 'Live', { quantity: 2, replacesOrderId: '1000002' })]
    expect(text(orders)).toBe('Working · order 1000005 · changed from 1000002 (1 of 3 filled)')
    orders[1] = order('1000005', 'Live', { quantity: 2, filled: 1, replacesOrderId: '1000002' })
    expect(text(orders)).toBe('Working, 1 of 2 filled · order 1000005 · changed from 1000002 (1 of 3 filled)')
    expect(outcomeOf(sent(), { orders, intents: [] }).tone).toBe('wait')
  })

  it('says all of it filled only when it did', () => {
    const [quantity, filled] = [1.0000004, 1]
    const reported = { orderId: '1000002', status: 'Live', orders: [{ id: '1000002', status: 'Live', quantity, filledQuantity: filled }] } as unknown as OrderIntent['broker']
    expect(outcomeOf(sent({ broker: reported })).text).toBe('1 of 1.0000004 filled · order 1000002')
    const changed = [order('1000002', 'Cancelled', { quantity, filled }), order('1000005', 'Live', { quantity, filled, replacesOrderId: '1000002' })]
    expect(text(changed)).toBe('Working, 1 of 1.0000004 filled · order 1000005 · changed from 1000002 (1 of 1.0000004 filled)')
  })

  it('says cancelled only once nothing of it works', () => {
    const last = (status: string, filled = 0) => outcomeOf(sent(), { orders: [order('1000002', 'Cancelled'), order('1000005', status, { filled, replacesOrderId: '1000002' })], intents: [] })
    expect(last('Cancelled')).toEqual({ text: 'Cancelled · order 1000005 · changed from 1000002', tone: 'bad' })
    expect(last('Filled', 1)).toEqual({ text: 'Filled · order 1000005 · changed from 1000002', tone: 'ok' })
  })

  it('keeps the order that works when its change was rejected', () => {
    expect(text([order('1000002', 'Live'), order('1000005', 'Rejected', { replacesOrderId: '1000002' })])).toBe('Working · order 1000002 · change 1000005 Rejected')
    // refused before it reached the market: nothing changed
    expect(text([order('1000002', 'Live')], [change('c1', '1000002', { outcome: 'rejected' })])).toBe('Sent · order 1000002')
  })

  it('says filled when it filled before the change reached it', () => {
    const filled = sent({ broker: { orderId: '1000002', status: 'Filled', orders: [{ id: '1000002', status: 'Filled', quantity: 1, filledQuantity: 1 }] } } as unknown as Partial<OrderIntent>)
    expect(text([], [change('c1', '1000002', { outcome: 'unknown' })], filled)).toBe('Filled · order 1000002')
  })

  it('leads with the fill when the order filled and its change was rejected', () => {
    const orders = [order('1000002', 'Filled', { filled: 1 }), order('1000005', 'Rejected', { replacesOrderId: '1000002' })]
    expect(outcomeOf(sent(), { orders, intents: [] })).toEqual({ text: 'Filled · order 1000002 · change 1000005 Rejected', tone: 'ok' })
    // after an earlier change too, and when the late change reads cancelled
    const chain = [order('1000002', 'Cancelled'), order('1000005', 'Filled', { filled: 1, replacesOrderId: '1000002' }), order('1000009', 'Cancelled', { replacesOrderId: '1000005' })]
    expect(text(chain)).toBe('Filled · order 1000005 · changed from 1000002 · change 1000009 Cancelled')
  })

  it('leads with what filled in part when its change was rejected', () => {
    const orders = [order('1000002', 'Cancelled', { quantity: 3, filled: 1 }), order('1000005', 'Rejected', { quantity: 2, replacesOrderId: '1000002' })]
    expect(outcomeOf(sent(), { orders, intents: [] })).toEqual({ text: 'Cancelled, 1 of 3 filled · order 1000002 · change 1000005 Rejected', tone: 'bad' })
  })

  it('says so when a change beside the shown one is not known', () => {
    const orders = [order('1000002', 'Live'), order('1000006', 'Rejected', { replacesOrderId: '1000002' })]
    expect(text(orders, [change('c1', '1000002', { broker: became('1000005', '1000002') })])).toBe('Working · order 1000002 · change 1000005 not known yet · change 1000006 Rejected')
  })

  it("never follows another account's order of the same number", () => {
    expect(text([order('1000005', 'Live', { replacesOrderId: '1000002', accountNumber: 'SIM0002' })])).toBe('Sent · order 1000002')
  })

  it('ends on orders that name each other', () => {
    expect(text([order('1000002', 'Cancelled', { replacesOrderId: '1000005' }), order('1000005', 'Live', { replacesOrderId: '1000002' })])).toBe('Working · order 1000005 · changed from 1000002')
  })
})

describe('an order whose end is reported late', () => {
  // the account lists only how each order is now: that the new one worked is remembered by the phone
  const reports = (...lists: Order[][]) => {
    clearAccounts()
    chooseAccount('SIM0001')
    for (const [n, orders] of lists.entries()) applyAccount({ accountNumber: 'SIM0001', accounts: [], positions: [], orders, epoch: 'e', seq: n } as unknown as AccountSnapshot)
    return account.get()!.orders
  }
  const next = (status: string, filled = 0) => order('1000005', status, { filled, replacesOrderId: '1000002' })

  it('never works again once the new one did', () => {
    const orders = reports([order('1000002', 'Live'), next('Live')], [order('1000002', 'Live'), next('Cancelled')])
    expect(text(orders)).toBe('Cancelled · order 1000005 · changed from 1000002 (end not reported yet)')
    expect(replacementOf(orders[0], { orders, intents: [] })?.text).toBe('Cancelled · order 1000005 · changed from 1000002 (end not reported yet)')
  })

  it('never works again once the new one filled', () => {
    const orders = reports([order('1000002', 'Live'), next('Filled', 1)])
    expect(text(orders)).toBe('Filled · order 1000005 · changed from 1000002 (end not reported yet)')
  })

  it('is not said to work when the new one ended and nobody saw that one work', () => {
    const orders = reports([order('1000002', 'Live'), next('Cancelled')])
    expect(outcomeOf(sent(), { orders, intents: [] })).toEqual({ text: 'Not known whether it still works · order 1000002 · change 1000005 Cancelled', tone: 'wait' })
  })

  it('works on after a change that was rejected, and its row names no other order', () => {
    const orders = reports([order('1000002', 'Live'), next('Rejected')])
    expect(text(orders)).toBe('Working · order 1000002 · change 1000005 Rejected')
    expect(replacementOf(orders[0], { orders, intents: [] })).toBeUndefined()
  })
})

describe('the ticket of an order that was changed', () => {
  const [CALL, PUT] = ['SPY   261230C00700000', 'SPY   261230P00680000']
  const legs = [CALL, PUT].map((symbol) => ({ symbol, instrumentType: 'Equity Option' as const, quantity: 2, action: 'Sell to Open' as const }))
  const request = {
    'order-type': 'Limit',
    'time-in-force': 'Day',
    price: '4.10',
    'price-effect': 'Credit',
    legs: legs.map((l) => ({ 'instrument-type': l.instrumentType, symbol: l.symbol, quantity: l.quantity, action: l.action }))
  }
  const strangle = sent({ request })
  const works = (id: string, price: number, x: Partial<Order> = {}) => order(id, 'Live', { price, priceEffect: 'Credit', legs: legs as Order['legs'], ...x })
  const said = (orders: Order[], intents: OrderIntent[] = []) => {
    const now = orderNow(strangle, { orders, intents })
    return now ? describeChanged(strangle, now) : describeIntent(strangle)
  }
  const old = works('1000002', 4.1, { status: 'Cancelled' })

  it('credit spread with one omitted price effect after a fill', () => {
    const legs: OrderRequest['legs'] = [
      { symbol: 'SPY   270115C00660000', instrumentType: 'Equity Option', quantity: 2, action: 'Sell to Open' },
      { symbol: 'SPY   270115C00665000', instrumentType: 'Equity Option', quantity: 2, action: 'Buy to Open' }
    ]
    const request = toApiOrder({ orderType: 'Limit', timeInForce: 'Day', priceEffect: 'Credit', price: 4.99, legs })
    const placed = sent({ request })
    const replacement = change('i2', '1000002', {
      broker: became('1000005', '1000002'),
      request: { 'order-type': 'Limit', 'time-in-force': 'Day', 'price-effect': 'Credit', price: '4.95' }
    })
    const filled = legs.map((l, n) => ({ ...l, remainingQuantity: 1, fills: [{ quantity: 1, price: n ? 1 : 5.95 }] }))
    const o = order('1000005', 'Live', { underlying: 'SPY', replacesOrderId: '1000002', price: 4.95, legs: filled })
    const seen = { orders: [o], intents: [replacement, placed] }
    const ticket = () => describeChanged(placed, orderNow(placed, seen)!)
    expect(outcomeOf(placed, seen).text).toContain('2 of 4 filled')
    expect([priceOf(o, seen.intents), ticket()]).toEqual(['4.95 CR', 'SELL TO OPEN 2 SPY 01/15/27 660/665C VERTICAL · LMT 4.95 CR · DAY · SIM'])
    expect(donePrice({ ...o, status: 'Cancelled' }, seen.intents)).toBe('4.95 CR')

    // The order it replaced cannot tell us whether this one is a credit.
    seen.intents = [placed]
    expect(priceOf(o, seen.intents)).toBe('4.95 credit or debit unknown')
    expect(ticket()).toContain('LMT 4.95 credit or debit unknown')
  })

  it('says the price it works at now, from the record Orders shows, whoever changed it', () => {
    expect(said([works('1000002', 4.1)])).toBe('SELL TO OPEN 2 SPY 12/30/26 680/700CP STRANGLE · LMT 4.10 CR · DAY · SIM')
    // another device's change: only the order says so
    expect(said([old, works('1000005', 4.2, { replacesOrderId: '1000002' })])).toBe('SELL TO OPEN 2 SPY 12/30/26 680/700CP STRANGLE · LMT 4.20 CR · DAY · SIM')
    // and once more, to another time in force
    expect(said([old, works('1000005', 4.2, { status: 'Cancelled', replacesOrderId: '1000002' }), works('1000009', 4.35, { timeInForce: 'GTC', replacesOrderId: '1000005' })])).toBe('SELL TO OPEN 2 SPY 12/30/26 680/700CP STRANGLE · LMT 4.35 CR · GTC · SIM')
  })

  it('its notice says it too, and the words that were sent only while they stand', () => {
    const notice = (i: OrderIntent, orders: Order[]) => wordsNow(i, 'as it was sent', { orders, intents: [] })
    expect(notice(strangle, [works('1000002', 4)])).toBe('as it was sent')
    expect(notice(strangle, [old, works('1000005', 4.2, { replacesOrderId: '1000002' })])).toBe('SELL TO OPEN 2 SPY 12/30/26 680/700CP STRANGLE · LMT 4.20 CR · DAY · SIM')
    // a change and a cancel are named by what was asked
    expect(notice(change('i2', '1000002', { broker: became('1000005', '1000002') }), [works('1000005', 4.2, { replacesOrderId: '1000002' })])).toBe('as it was sent')
  })

  it('its notice keeps the words that were sent while no order is known, and while a change is on its way or was refused', () => {
    const notice = (i: OrderIntent, orders: Order[], intents: OrderIntent[] = []) => wordsNow(i, 'as it was sent', { orders, intents })
    expect(notice(strangle, [])).toBe('as it was sent')
    const lost = sent({ request, outcome: 'unknown', broker: undefined })
    expect(notice(lost, [])).toBe('as it was sent')
    expect(notice(lost, [works('1000002', 4)])).toBe('as it was sent')

    const to420 = { 'order-type': 'Limit', 'time-in-force': 'Day', price: '4.20', 'price-effect': 'Credit' }
    for (const outcome of ['reviewed', 'pending', 'unknown', 'refused', 'expired', 'denied', 'rejected'] as const)
      for (const status of ['Live', 'Replace Requested'] as const) expect([outcome, status, notice(strangle, [works('1000002', 4, { status })], [change('i2', '1000002', { outcome, request: to420 })])]).toEqual([outcome, status, 'as it was sent'])
    // tastytrade took the change and then rejected its order: the first one works on
    expect(notice(strangle, [works('1000002', 4), works('1000005', 4.2, { status: 'Rejected', replacesOrderId: '1000002' })])).toBe('as it was sent')
  })

  it('has it from the change while the new order is not in the list yet', () => {
    const intents = [change('i2', '1000002', { broker: became('1000005', '1000002'), request: { 'order-type': 'Limit', 'time-in-force': 'Day', price: '4.20', 'price-effect': 'Credit' } })]
    expect(said([old], intents)).toContain('LMT 4.20 CR')
  })

  it('keeps the price of the order that stands when the change was rejected', () => {
    expect(said([works('1000002', 4.1), works('1000005', 4.2, { status: 'Rejected', replacesOrderId: '1000002' })])).toContain('LMT 4.10 CR')
  })

  it('has it in its price field too, with the same legs', () => {
    const d = { ...draftOf(legs.map((l) => ({ instrument: { symbol: l.symbol, instrumentType: l.instrumentType, streamerSymbol: '' }, side: 'sell' as const, ratio: 1 }))), quantity: 2, limit: 4.1, priceEffect: 'Credit' as const }
    const now = asChanged(d, orderNow(strangle, { orders: [old, works('1000005', 4.2, { replacesOrderId: '1000002' })], intents: [] })!)
    expect(now).toEqual({ ...d, limit: 4.2 })
    expect(now.legs).toBe(d.legs)
    expect(asChanged(now, { order: works('1000005', 4.2) })).toBe(now)
  })

  it('a bracket keeps its exits beside the new entry', () => {
    const buy = { 'instrument-type': 'Equity', symbol: 'AAPL', quantity: 1 }
    const entry = { 'order-type': 'Limit', 'time-in-force': 'Day', price: '200', 'price-effect': 'Debit', legs: [{ ...buy, action: 'Buy to Open' }] }
    const exit = { 'order-type': 'Limit', 'time-in-force': 'GTC', price: '220', 'price-effect': 'Credit', legs: [{ ...buy, action: 'Sell to Close' }] }
    const i = sent({ operation: 'bracket', request: { 'trigger-order': entry, orders: [exit] } })
    const now = orderNow(i, { orders: [order('1000002', 'Cancelled'), order('1000005', 'Live', { price: 201.5, replacesOrderId: '1000002' })], intents: [] })!
    expect(describeChanged(i, now)).toBe('BUY 1 AAPL · LMT 201.50 · DAY · TP 220.00 GTC · SIM')
  })

  describe('of a bracket whose exits were changed', () => {
    const buy = { 'instrument-type': 'Equity', symbol: 'AAPL', quantity: 1 }
    const close = [{ ...buy, action: 'Sell to Close' }]
    const request = {
      'trigger-order': { 'order-type': 'Limit', 'time-in-force': 'Day', price: '200', 'price-effect': 'Debit', legs: [{ ...buy, action: 'Buy to Open' }] },
      orders: [
        { 'order-type': 'Limit', 'time-in-force': 'GTC', price: '220', 'price-effect': 'Credit', legs: close },
        { 'order-type': 'Stop', 'time-in-force': 'GTC', 'stop-trigger': '190', legs: close }
      ]
    }
    const i = sent({ operation: 'bracket', request, broker: { orderId: '1000002', complexOrderId: '77', status: 'Filled', orders: [] } as unknown as OrderIntent['broker'] })
    const part = (id: string, status: string, x: Partial<Order>) => order(id, status, { complexOrderId: '77', complexOrderTag: 'OTOCO::part', ...x })
    const exit = (id: string, status: string, x: Partial<Order>) =>
      part(id, status, { timeInForce: 'GTC', legs: [{ symbol: 'AAPL', instrumentType: 'Equity', quantity: 1, remainingQuantity: 1, action: 'Sell to Close' }], ...x })
    const entry = part('1000002', 'Cancelled', { complexOrderTag: 'OTOCO::trigger-order' })
    const filled = part('1000005', 'Filled', { price: 201.5, replacesOrderId: '1000002', complexOrderTag: 'OTOCO::trigger-order', filled: 1 } as Partial<Order>)
    const tp = exit('1000003', 'Live', { price: 220 })
    const sl = exit('1000004', 'Live', { orderType: 'Stop', price: undefined, stopTrigger: 190 })
    const ended = (o: Order): Order => ({ ...o, status: 'Cancelled' })
    const words = (orders: Order[], intents: OrderIntent[] = []) => {
      const now = orderNow(i, { orders, intents })
      return now && describeChanged(i, now)
    }
    const higher = exit('1000006', 'Live', { price: 230, replacesOrderId: '1000003' })
    const closer = exit('1000007', 'Live', { orderType: 'Stop', price: undefined, stopTrigger: 195, replacesOrderId: '1000004' })

    it('says each exit at the price it works at now, beside the entry as it filled', () => {
      expect(words([entry, filled, tp, sl])).toBe('BUY 1 AAPL · LMT 201.50 · DAY · TP 220.00 GTC / SL 190.00 GTC · SIM')
      expect(words([entry, filled, ended(tp), sl, higher])).toBe('BUY 1 AAPL · LMT 201.50 · DAY · TP 230.00 GTC / SL 190.00 GTC · SIM')
      expect(words([entry, filled, ended(tp), ended(sl), higher, closer])).toBe('BUY 1 AAPL · LMT 201.50 · DAY · TP 230.00 GTC / SL 195.00 GTC · SIM')
    })

    it('also when only an exit was changed, or the change is all there is of it yet', () => {
      const stands = part('1000002', 'Filled', { complexOrderTag: 'OTOCO::trigger-order' })
      expect(words([stands, tp, sl])).toBeUndefined()
      expect(words([stands, tp, ended(sl), closer])).toBe('BUY 1 AAPL · LMT 200.00 · DAY · TP 220.00 GTC / SL 195.00 GTC · SIM')
      // the exit it replaced is not listed any more
      expect(words([stands, higher, sl])).toContain('TP 230.00 GTC / SL 190.00 GTC')
      const moved = change('i2', '1000003', { broker: became('1000006', '1000003'), request: { 'order-type': 'Limit', 'time-in-force': 'GTC', price: '230', 'price-effect': 'Credit' } })
      expect(words([stands, ended(tp), sl], [moved])).toContain('TP 230.00 GTC / SL 190.00 GTC')
    })

    it('has them in its exit fields too', () => {
      const d = { ...draftOf([{ instrument: { symbol: 'AAPL', instrumentType: 'Equity', streamerSymbol: 'AAPL' }, side: 'buy', ratio: 1 }]), limit: 200, bracket: { takeProfit: 220, stopLoss: 190 } }
      const now = asChanged(d, orderNow(i, { orders: [entry, filled, ended(tp), ended(sl), higher, closer], intents: [] })!)
      expect(now).toMatchObject({ limit: 201.5, bracket: { takeProfit: 230, stopLoss: 195 } })
      expect(asChanged(now, orderNow(i, { orders: [entry, filled, ended(tp), ended(sl), higher, closer], intents: [] })!)).toBe(now)
    })

    describe('to another type', () => {
      const ticketOf = (bracket: { takeProfit?: number; stopLoss?: number }) => ({ ...draftOf([{ instrument: { symbol: 'AAPL', instrumentType: 'Equity', streamerSymbol: 'AAPL' }, side: 'buy', ratio: 1 }]), limit: 200, bracket })
      const stands = part('1000002', 'Filled', { complexOrderTag: 'OTOCO::trigger-order' })
      const limit = exit('1000008', 'Live', { price: 230, replacesOrderId: '1000007' })

      it('shows no stop loss once the only stop became a limit, and none of the limit once that is a stop again', () => {
        const only = { ...i, request: { ...request, orders: request.orders.slice(1) } }
        let d: ReturnType<typeof ticketOf> = ticketOf({ stopLoss: 190 })
        const after = (orders: Order[]) => {
          const now = orderNow(only, { orders: [stands, ...orders], intents: [] })!
          d = asChanged(d, now) as typeof d
          return [d.bracket, describeChanged(only, now)]
        }
        expect(after([ended(sl), closer])).toEqual([{ stopLoss: 195 }, 'BUY 1 AAPL · LMT 200.00 · DAY · SL 195.00 GTC · SIM'])
        expect(after([ended(sl), ended(closer), limit])).toEqual([{ takeProfit: 230 }, 'BUY 1 AAPL · LMT 200.00 · DAY · TP 230.00 GTC · SIM'])
        // the same when the stops before it are not listed any more
        d = ticketOf({ stopLoss: 190 })
        expect(after([limit])).toEqual([{ takeProfit: 230 }, 'BUY 1 AAPL · LMT 200.00 · DAY · TP 230.00 GTC · SIM'])
        const again = exit('1000009', 'Live', { orderType: 'Stop', price: undefined, stopTrigger: 185, replacesOrderId: '1000008' })
        expect(after([ended(sl), ended(closer), ended(limit), again])).toEqual([{ stopLoss: 185 }, 'BUY 1 AAPL · LMT 200.00 · DAY · SL 185.00 GTC · SIM'])
      })

      it('keeps the take profit in its field beside a stop that became a limit, and names both', () => {
        const now = orderNow(i, { orders: [stands, tp, ended(sl), ended(closer), limit], intents: [] })!
        expect(asChanged(ticketOf({ takeProfit: 220, stopLoss: 190 }), now).bracket).toEqual({ takeProfit: 220 })
        expect(describeChanged(i, now)).toContain('TP 220.00 GTC / TP 230.00 GTC')
      })
    })
  })
})
