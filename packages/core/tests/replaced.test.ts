import { describe, expect, it } from 'vitest'
import { keepTakenOn, replacedText, replacements, unsureText, workingOrders } from '../src/replaced'
import type { Order, OrderIntent } from '../src/types'

const order = (id: string, status: string, from?: string, x: { quantity?: number; filled?: number; accountNumber?: string } = {}): Order => {
  const { quantity = 10, filled = 0, accountNumber = 'SIM0001' } = x
  return { id, accountNumber, status, replacesOrderId: from, orderType: 'Limit', timeInForce: 'Day', legs: [{ symbol: 'AAPL', instrumentType: 'Equity', quantity, filled, action: 'Buy to Open' }] } as unknown as Order
}
const change = (outcome: string, broker?: object) => ({ id: 'c', operation: 'replace', outcome, accountNumber: 'SIM0001', targetOrderId: '1', broker }) as unknown as OrderIntent
/** the orders that work, as an app keeps them that got these lists one after the other */
const working = (...lists: Order[][]) => {
  const seen = new Set<string>()
  const orders = lists.map((list) => keepTakenOn(seen, list)).at(-1)!
  return workingOrders({ orders, intents: [] }).map((o) => o.id)
}
const live = order('1', 'Live')

describe('the orders that work', () => {
  it('are without one whose replacement was taken on, whatever its own last report says', () => {
    for (const status of ['Received', 'Routed', 'In Flight', 'Live', 'Contingent', 'Cancel Requested']) expect(working([live, order('2', status, '1')])).toEqual(['2'])
    expect(working([live, order('2', 'Filled', '1')])).toEqual([])
    for (const status of ['Cancelled', 'Expired', 'Removed']) expect(working([live, order('2', 'Live', '1')], [live, order('2', status, '1')])).toEqual([])
    // a fill says it too
    expect(working([live, order('2', 'Cancelled', '1', { filled: 4 })])).toEqual([])
  })
  it('keep that for good, and drop it when the late report comes', () => {
    const lists = [[live, order('2', 'Live', '1')], [live, order('2', 'Cancelled', '1')], [live, order('2', 'Cancelled', '1')]]
    expect(working(...lists)).toEqual([])
    expect(working(...lists, [order('1', 'Cancelled'), order('2', 'Cancelled', '1')])).toEqual([])
  })
  it('keep the original until a change with an unreadable status is confirmed', () => {
    const next = order('2', 'Unrecognized', '1')
    expect(working([live, next])).toEqual(['1', '2'])
    expect(working([live, next], [live, order('2', 'Cancelled', '1')])).toEqual(['1'])
    expect(working([live, next], [live, order('2', 'Live', '1')])).toEqual(['2'])
    expect(working([live, order('2', 'Unrecognized', '1', { filled: 1 })])).toEqual(['2'])
  })
  it('keep it while nothing is loaded, and when the app starts again with the orders it had', () => {
    const ended = [live, order('2', 'Cancelled', '1')]
    expect(working([live, order('2', 'Live', '1')], [], ended)).toEqual([])
    const saved = keepTakenOn(new Set(['SIM0001:2']), ended)
    expect(working(JSON.parse(JSON.stringify(saved)), ended)).toEqual([])
  })
  it('are with it after a change that was rejected, has no answer, or of which nobody knows whether it was taken on', () => {
    expect(working([live, order('2', 'Rejected', '1')])).toEqual(['1'])
    expect(working([live, order('2', 'Received', '1')], [live, order('2', 'Rejected', '1')])).toEqual(['1'])
    expect(working([live, order('2', 'Cancelled', '1')])).toEqual(['1'])
    for (const x of [change('pending'), change('unknown'), change('rejected', { orderId: '2', orders: [] }), change('accepted', { orderId: '2', orders: [] })])
      expect(workingOrders({ orders: [live], intents: [x] })).toEqual([live])
  })
  it('are told apart from one of which it is not known', () => {
    const maybe = (...orders: Order[]) => replacements({ orders, intents: [] }).maybeReplacedBy(orders[0]!)
    expect(maybe(live, order('2', 'Cancelled', '1'))).toBe('2')
    expect(unsureText('2')).toBe('Not known whether it still works: it was changed to #2, which ended')
    for (const x of [order('2', 'Live', '1'), order('2', 'Filled', '1'), order('2', 'Rejected', '1'), { ...order('2', 'Cancelled', '1'), takenOn: true }]) expect(maybe(live, x)).toBeUndefined()
    expect(maybe(order('1', 'Cancelled'), order('2', 'Cancelled', '1'))).toBeUndefined()
  })
  it('are with one whose new order, known only from our own change, is not known to tastytrade, or in doubt with nothing filled; one in doubt itself is not when its new order works', () => {
    const next = (o: object) => change('accepted', { orderId: '2', orders: [{ id: '2', status: 'Live', ...o }] })
    expect(working([{ ...live, uncertain: 'they differ in the price' }, order('2', 'Live', '1')])).toEqual(['2'])
    for (const [o, works] of [[{}, false], [{ uncertain: 'left out' }, true], [{ notFound: true }, true], [{ uncertain: 'left out', filledQuantity: 1 }, false], [{ notFound: true, filledQuantity: 1 }, true]] as const)
      expect(workingOrders({ orders: [live], intents: [next(o)] })).toEqual(works ? [live] : [])
  })
  it('follow several changes', () => {
    const [two, three] = [order('2', 'Live', '1'), order('3', 'Live', '2')]
    expect(working([live, two, three])).toEqual(['3'])
    expect(working([three, two, live])).toEqual(['3'])
    // an order that was changed had been taken on
    expect(working([live, order('2', 'Cancelled', '1'), order('3', 'Filled', '2')])).toEqual([])
    expect(working([live, two, order('3', 'Rejected', '2')])).toEqual(['2'])
    expect(working([live, order('2', 'Rejected', '1'), order('3', 'Live', '1')])).toEqual(['3'])
  })
  it('take the answer to a change from here as a report of the new order', () => {
    const report = (status: string) => change('accepted', { orderId: '2', orders: [{ id: '2', status, quantity: 10 }] })
    for (const status of ['Live', 'Cancelled', 'Filled']) expect(workingOrders({ orders: [live], intents: [report(status)] })).toEqual([])
    expect(workingOrders({ orders: [live], intents: [report('Rejected')] })).toEqual([live])
  })
  it('keep the original while an accepted change has a new order of which the reports are in doubt', () => {
    const accepted = (row?: object) => change('accepted', { orderId: '2', orders: row ? [{ id: '2', quantity: 10, ...row }] : [] })
    /** what the original reads while the new order is `x` in the account, and `row` in the record of the change */
    const reads = (x?: Partial<Order>, row?: object) => {
      const seen = { orders: x ? [live, { ...order('2', 'Live', '1'), ...x } as Order] : [live], intents: [accepted(row)] }
      const { works, replacedBy, maybeReplacedText } = replacements(seen)
      expect(works(live)).toBe(!replacedBy(live))
      expect(workingOrders(seen).includes(live)).toBe(works(live))
      return replacedBy(live) ? 'replaced' : maybeReplacedText(live)
    }
    const uncertain = 'one has no status'
    const unconfirmed = 'Not known whether it still works · change #2 unconfirmed'
    for (const row of [undefined, { status: undefined, uncertain }, { status: 'Contingent' }]) expect(reads({ status: undefined, uncertain }, row)).toBe(unconfirmed)
    expect(reads(undefined, { status: undefined, uncertain })).toBe(unconfirmed)
    expect(reads({ status: 'Unrecognized' as Order['status'] })).toBe(unconfirmed)
    expect(reads({ status: 'Contingent', uncertain })).toBe(unconfirmed)
    expect(reads({ status: 'Cancelled', uncertain })).toBe(unconfirmed)
    // what a report showed proves it, in doubt or not
    expect(reads({ status: 'Cancelled', uncertain, takenOn: true })).toBe('replaced')
    expect(reads({ status: undefined, uncertain, legs: order('2', 'Live', '1', { filled: 4 }).legs })).toBe('replaced')
    // and so does our change once the new order's state is clear, also when it is not listed
    for (const status of ['Live', 'Cancelled', 'Expired', 'Filled'] as const) for (const seen of [reads({ status }), reads(undefined, { status })]) expect(seen).toBe('replaced')
    for (const seen of [reads({ status: 'Rejected' }), reads(undefined, { status: 'Rejected' }), reads()]) expect(seen).toBeUndefined()
  })
  it('are never judged by another account, nor by orders that name each other', () => {
    expect(working([live, order('2', 'Live', '1', { accountNumber: 'SIM0002' })])).toEqual(['1', '2'])
    expect(working([order('1', 'Cancelled', '2'), order('2', 'Cancelled', '1')])).toEqual([])
  })
})

it('a replaced order says what is not known of it, and nothing when its own end is', () => {
  const part = order('1', 'Live', undefined, { filled: 4 })
  const by = (o: Order) => replacements({ orders: [o, order('2', 'Live', '1')], intents: [] }).replacedBy(o)
  expect(by(part)).toBe('2')
  expect(replacedText(part, '2')).toBe('Replaced by #2, 4 of 10 filled · its end and any last fills not reported yet')
  expect(replacedText(live, '2')).toBe('Replaced by #2 · its end and any last fills not reported yet')
  for (const status of ['Cancelled', 'Filled']) expect(by(order('1', status))).toBeUndefined()
})
