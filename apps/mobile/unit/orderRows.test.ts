import type { Order, OrderIntent } from '@tasty-desk/core/types'
import { describe, expect, it, vi } from 'vitest'
import { cancelOf } from '../lib/intents'
import { donePrice, doneStatus, lineLabel, linePrice, orderActions, priceHeld, priceName, priceOf } from '../lib/orderRows'
import { orderWords, rowWords } from '../lib/ticket'
import { intentOf } from './intents'

vi.mock('../lib/persist', () => ({ readJson: () => undefined, writeJson: () => {}, stored: (k: string) => k }))

const leg = (x: Partial<Order['legs'][0]> = {}): Order['legs'][0] => ({ instrumentType: 'Equity', symbol: 'JPM', quantity: 1, action: 'Buy to Open', ...x })
const order = (x: Partial<Order> = {}): Order => ({ id: '77', accountNumber: 'SIM0001', status: 'Live', orderType: 'Limit', timeInForce: 'Day', price: 315.83, priceEffect: 'Debit', underlying: 'JPM', legs: [leg()], cancellable: true, editable: true, ...x })

describe('order rows', () => {
  it('names a filled order by what filled, not by what remains', () => {
    const o = order({ status: 'Filled', legs: [leg({ remainingQuantity: 0, fills: [{ price: 315.8, quantity: 1 } as never] })] })
    expect([orderWords(o), doneStatus(o), donePrice(o)]).toEqual(['BUY OPEN 1 JPM', 'Filled', '315.80'])
  })

  it('says how much of a cancelled order filled, and at what average', () => {
    const o = order({ status: 'Cancelled', legs: [leg({ quantity: 3, remainingQuantity: 0, fills: [{ price: 10, quantity: 1 } as never, { price: 11, quantity: 1 } as never] })] })
    expect([orderWords(o), doneStatus(o), donePrice(o)]).toEqual(['BUY OPEN 3 JPM', 'Cancelled, 2 of 3 filled', '10.50'])
    expect(donePrice(order({ status: 'Cancelled' }))).toBe('315.83')
    expect(donePrice(order({ status: 'Cancelled', orderType: 'Market', price: undefined, priceEffect: undefined }))).toBe('MKT')
  })

  it('shows the price of a fill exactly, and rounds an average to its ticks', () => {
    const zb = (...prices: number[]) => order({ status: 'Filled', legs: [leg({ symbol: '/ZBH7', instrumentType: 'Future', quantity: prices.length, fills: prices.map((price) => ({ price, quantity: 1 }) as never) })] })
    expect(donePrice(zb(117.53125))).toBe('117.53125')
    expect(donePrice(zb(117.53125, 117.5625, 117.5625))).toBe('117.55208')
    expect(donePrice(zb(680.1, 680.2, 680.2))).toBe('680.1667')
  })

  it('an unfilled stop shows its trigger; a fill the server has no price for shows a dash', () => {
    expect(donePrice(order({ status: 'Cancelled', orderType: 'Stop', price: undefined, stopTrigger: 290 }))).toBe('290.00')
    expect(donePrice(order({ status: 'Filled', legs: [leg({ quantity: 2, fills: [{ price: 10, quantity: 1 } as never] })] }))).toBe('—')
  })

  it.each<[string, Partial<Order>, string, number | undefined, string]>([
    ['Limit', { price: undefined }, 'limit unknown', undefined, 'LMT, limit unknown'],
    ['Stop', { price: undefined }, 'stop unknown', undefined, 'STP, stop unknown'],
    ['Stop Limit', { price: undefined, stopTrigger: 95 }, '95.00/limit unknown', 95, 'STP LMT, limit unknown'],
    ['Stop Limit', { price: 94.5 }, 'stop unknown/94.50', 94.5, 'STP LMT, stop unknown'],
    ['Stop Limit', { price: 94.5, stopTrigger: 95 }, '95.00/94.50', 94.5, 'STP LMT'],
    ['Market', { price: undefined }, 'MKT', undefined, 'MKT'],
    ['Trailing Stop', { price: undefined }, 'price unknown', undefined, 'Trailing Stop, price unknown']
  ])('a price that the report of a %s order lacks is said to be unknown, never 0 or MKT: %o', (orderType, x, row, line, label) => {
    const o = order({ orderType: orderType as never, ...x })
    expect([priceOf(o), linePrice(o), lineLabel(o)]).toEqual([row, line, label])
    // on the chart too, one whose reports disagree is not shown as certain
    expect(lineLabel({ ...o, notFound: true })).toBe(`${label}, unconfirmed`)
    expect(lineLabel({ ...o, uncertain: 'x' })).toBe(`${label}, unconfirmed`)
  })

  it('nets what a spread traded at', () => {
    const at = (price: number, quantity: number) => [{ price, quantity } as never]
    const o = order({ status: 'Filled', price: 1.2, legs: [leg({ quantity: 2, fills: at(3, 2) }), leg({ quantity: 2, action: 'Sell to Open', fills: at(1.75, 2) })] })
    expect(donePrice(o)).toBe('1.25 DB')
  })

  it('a spread whose report leaves out a leg keeps both strikes, and has no price of the other leg alone', () => {
    const at = (price: number) => ({ quantity: 2, remainingQuantity: 0, fills: [{ price, quantity: 2 } as never] })
    const strike = (k: number, action: 'Buy to Open' | 'Sell to Open') => ({ instrumentType: 'Equity Option' as const, symbol: `SPY   270115C00${k}000`, action, quantity: 2 })
    const [sell, buy] = [strike(660, 'Sell to Open'), strike(665, 'Buy to Open')]
    const row = (x: Partial<Order>) => {
      const o = order({ status: 'Filled', price: 2.95, priceEffect: 'Credit', ...x })
      return [orderWords(o), doneStatus(o), donePrice(o)]
    }
    const words = 'SELL OPEN 2 SPY 01/15/27 660C / BUY OPEN 2 SPY 01/15/27 665C'
    const uncertain = 'one leaves out a leg'
    const doubt = "Tastytrade's reports of it disagree: one leaves out a leg"
    expect(row({ legs: [{ ...sell, ...at(8) }, { ...buy, ...at(5) }] })).toEqual([words, 'Filled', '3.00 CR'])
    expect(row({ legs: [{ ...sell, ...at(8) }], missingLegs: [buy], uncertain })).toEqual([words, `Filled, unconfirmed · ${doubt}`, '—'])
    expect(row({ legs: [], missingLegs: [sell, buy], uncertain })).toEqual([words, `Filled, unconfirmed · ${doubt}`, '—'])
    // while it works, its price is still that of a spread
    expect(priceOf(order({ price: 2.95, priceEffect: undefined, legs: [sell], missingLegs: [buy], uncertain }))).toBe(priceOf(order({ price: 2.95, priceEffect: undefined, legs: [sell, buy] })))
  })

  it('a row says in what the reports of its order disagree, and only then', () => {
    const uncertain = 'the order type is Limit in the last one'
    const doubt = "Tastytrade's reports of it disagree: the order type is Limit in the last one"
    const stop = { id: '77', orderType: 'Stop', stopTrigger: 95, price: undefined } as const
    expect(rowWords(order(stop))).toBe('#77 · STOP · DAY · Working')
    expect(rowWords(order({ ...stop, uncertain }))).toBe(`#77 · STOP · DAY · Working, unconfirmed · ${doubt}`)
    expect(rowWords(order({ ...stop, uncertain }), 'May be replaced')).toBe(`#77 · STOP · DAY · May be replaced · ${doubt}`)
    const over = { status: 'Rejected', rejectReason: 'Exchange closed' } as const
    expect(doneStatus(order(over))).toBe('Rejected · Exchange closed')
    expect(doneStatus(order({ ...over, uncertain }))).toBe(`Rejected, unconfirmed · Exchange closed · ${doubt}`)
    expect(doneStatus(order({ status: 'Cancelled', uncertain }), 'Filled · order 8')).toBe(`Filled · order 8 · ${doubt}`)
  })

  it('says no CR of a held stock\'s exit, but does of a held spread\'s, which can go either way', () => {
    const target = order({ price: 700, priceEffect: 'Credit', legs: [leg({ action: 'Sell to Close' })] })
    expect([priceHeld(target), priceOf(target)]).toEqual(['700.00', '700.00 CR'])
    const option = (action: string, symbol: string) => leg({ instrumentType: 'Equity Option', action, symbol } as Partial<Order['legs'][0]>)
    const spread = order({ price: 1.2, priceEffect: 'Credit', legs: [option('Sell to Close', 'JPM   270115C00300000'), option('Buy to Close', 'JPM   270115C00310000')] })
    expect(priceHeld(spread)).toBe(priceOf(spread))
    expect(priceHeld(spread)).toContain('CR')
  })

  it('gives both exits of a bracket names that differ, with side, size, symbol, type and price', () => {
    const exit = { legs: [leg({ quantity: 4, remainingQuantity: 3, action: 'Sell to Close' })], timeInForce: 'GTC', priceEffect: 'Credit' as const }
    expect(priceName(order({ ...exit, orderType: 'Stop', price: undefined, stopTrigger: 290 }))).toBe('Change price, SELL CLOSE 3 JPM, Stop 290.00 CR, GTC')
    expect(priceName(order({ ...exit, price: 340 }))).toBe('Change price, SELL CLOSE 3 JPM, Limit 340.00 CR, GTC')
    expect(priceOf(order({ orderType: 'Stop Limit', stopTrigger: 117.53125, price: 117.5 }))).toBe('117.53125/117.50')
  })
})

describe('whose cancel it is', () => {
  const entry = order({ id: '77', status: 'Filled', complexOrderId: '9' })
  const stop = order({ id: '79', status: 'Cancelled', complexOrderId: '9' })
  const cancel = (x: Partial<OrderIntent>) => [intentOf({ operation: 'cancel', targetComplexOrderId: '9', outcome: 'accepted', ...x })]

  it('a bracket cancel is about the exits it ended, not the entry that had filled', () => {
    const list = cancel({ broker: { orders: [{ id: '78', status: 'Cancelled' }, { id: '79', status: 'Cancelled' }], cancelResult: 'cancelled' } })
    expect(cancelOf(list, entry)).toBeUndefined()
    expect(cancelOf(list, stop)).toBe(list[0])
  })

  it('before the server lists them it is about what still works', () => {
    const list = cancel({ outcome: 'pending' })
    expect(cancelOf(list, entry)).toBeUndefined()
    expect(cancelOf(list, { ...stop, status: 'Live' })).toBe(list[0])
  })

  it('an entry that filled while its own cancel was on the way still says so', () => {
    const list = [intentOf({ operation: 'cancel', targetOrderId: '77', outcome: 'accepted', broker: { orders: [{ id: '77', status: 'Filled' }], cancelResult: 'filled' } })]
    expect(cancelOf(list, entry)).toBe(list[0])
  })

  it('an opened order offers its reviews only where they can be had', () => {
    expect(orderActions(order(), true)).toEqual({ change: true, cancel: true, bracket: undefined })
    expect(orderActions(order({ complexOrderId: '88' }), true).bracket).toBe('on')
    // this phone may not trade now, whatever tastytrade allows
    expect(orderActions(order({ complexOrderId: '88' }), false)).toEqual({ change: false, cancel: false, bracket: 'off' })
    expect(orderActions(order({ editable: false }), true)).toMatchObject({ change: false, cancel: true })
    expect(orderActions(order({ cancellable: false }), true)).toMatchObject({ change: true, cancel: false })
    // a market order has no price to change
    expect(orderActions(order({ orderType: 'Market', price: undefined }), true).change).toBe(false)
  })
})
