// A notice leads with what was just done and what it traded at. One that went
// as asked leaves by itself; one that did not, and one of another account, wait.
import type { AccountSnapshot, Order, OrderIntent } from '@tasty-desk/core/types'
import { createRequire } from 'node:module'
import { createElement } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useResults } from '../app/Answers'
import { answerLeaves, keepAnswer, unseen } from '../lib/answers'
import { applyAccounts, chooseAccount, everyOrder } from '../lib/data'
import { clearIntents, intents, putIntents } from '../lib/intents'
import { resultWords } from '../lib/resultWords'
import { intentOf } from './intents'
import { mount, type El } from './hooks'

vi.mock('react', async (real) => ({ ...(await real<object>()), ...(await import('./hooks')).hooks }))
vi.mock('one', () => ({ One: { AppState: { current: () => 'active', subscribe: () => () => {} } } }))
vi.mock('../lib/persist', () => ({ readJson: () => undefined, writeJson: () => {}, stored: (k: string) => k }))
vi.mock('../lib/conn', () => ({ conn: { get: () => ({ pairing: { serverId: 'home' }, status: { env: 'mock' }, device: { id: 'dev_1' } }) } }))
vi.mock('../lib/store', async (real) => ({ ...(await real<object>()), useStore: (s: { get(): unknown }, pick = (x: unknown) => x) => pick(s.get()) }))
vi.mock('../lib/orders', () => ({ ticketPhase: { get: () => ({ kind: 'editing' }) }, noRecord: { get: () => [] }, recheck: async () => {} }))
vi.mock('../lib/orderSheet', () => ({ orderSheet: { get: () => null } }))
vi.mock('../lib/state', () => ({ showOrder: () => {} }))
vi.mock('../app/IntentNotice', () => ({ sentWords: () => '', UnansweredOutcome: () => null }))
vi.mock('../app/NoticeStrip', () => ({ NoticeStrip: () => null }))
const world = vi.hoisted(() => ({ visible: true }))
vi.mock('../app/visible', () => ({ useVisible: () => world.visible }))

const { renderToStaticMarkup } = createRequire(new URL('../../desktop/package.json', import.meta.url))('react-dom/server')

const order = (id: string, x: Partial<Order> = {}): Order => ({
  id, accountNumber: 'SIM0001', status: 'Live', editable: true, cancellable: true, orderType: 'Limit', timeInForce: 'Day', price: 619.5, priceEffect: 'Debit', underlying: 'QQQ',
  legs: [{ instrumentType: 'Equity', symbol: 'QQQ', action: 'Buy to Open', quantity: 1, remainingQuantity: 1 }], ...x
})
const filled = (id: string, price: number, x: Partial<Order> = {}) => {
  const o = order(id, x)
  return { ...o, status: 'Filled', legs: o.legs.map((l) => ({ ...l, remainingQuantity: 0, fills: [{ quantity: l.quantity, price }] })) } as Order
}
const stop = (id: string, at: number, x: Partial<Order> = {}) =>
  order(id, { orderType: 'Stop', price: undefined, priceEffect: undefined, stopTrigger: at, timeInForce: 'GTC', legs: [{ instrumentType: 'Equity', symbol: 'QQQ', action: 'Sell to Close', quantity: 1, remainingQuantity: 1 }], ...x })
const list = (...orders: Order[]) => {
  applyAccounts(['SIM0001', 'SIM0002'].map((accountNumber) => ({ accountNumber, accounts: [], positions: [], orders: orders.filter((o) => o.accountNumber === accountNumber) }) as unknown as AccountSnapshot), undefined)
}
const accepted = (id: string, orderId: string, x: Partial<OrderIntent> = {}) =>
  intentOf({ id, outcome: 'accepted', broker: { orderId, orders: [{ id: orderId, status: 'Live', quantity: 1 }] }, ...x })
const change = (id: string, from: string, to: string, x: Partial<OrderIntent> = {}) =>
  accepted(id, to, { operation: 'replace', targetOrderId: from, broker: { orderId: to, originalOrderId: from, orders: [{ id: to, status: 'Live', quantity: 1 }] }, ...x })
const cancel = (id: string, target: string, cancelResult = 'cancelled') =>
  intentOf({ id, operation: 'cancel', outcome: 'accepted', targetOrderId: target, broker: { cancelResult: cancelResult as never, orders: [{ id: target, status: 'Cancelled', quantity: 1 }] } })
const tell = (i: OrderIntent) => {
  putIntents(i)
  keepAnswer({ label: `order ${i.id}`, intent: i }, { kind: 'sent', intent: i, label: `order ${i.id}` })
}
/** The notices that are up, the first one first. */
const up = () => mount(() => (useResults().map((n) => n.node)), {})
const keys = () => {
  let got: string[] = []
  mount(() => void (got = useResults().map((n) => n.key)), {}).render()
  return got
}
/** One notice as it stands on the screen. */
function strip(id: string) {
  const s = up()
  s.render()
  const answer = s.shown.find((e: El) => e.props.answer?.intent.id === id)!
  const outer = mount(answer.type as (p: object) => unknown, answer.props as object)
  outer.render()
  const result = outer.shown[0]
  const inner = mount(result.type as (p: object) => unknown, result.props as object)
  inner.render()
  const { title, children } = inner.shown[0].props
  return { title, says: renderToStaticMarkup(createElement('p', null, children)).replace(/<[^>]*>/g, ''), again: () => inner.render(), end: inner.unmount }
}
const seen = () => ({ orders: everyOrder.get(), intents: intents.get() })

beforeEach(() => {
  vi.useFakeTimers()
  world.visible = true
  clearIntents()
  unseen.set([])
  list()
  chooseAccount('SIM0001')
})

describe('the words it leads with', () => {
  it.each<[string, OrderIntent, Order[], string, string | undefined]>([
    ['a fill, at its price', accepted('a', '5'), [filled('5', 619.41)], 'Bought 1 QQQ at 619.41', 'limit 619.50'],
    ['a stop that filled', accepted('a', '5'), [filled('5', 583.3, stop('5', 583.38))], 'Sold to close 1 QQQ at 583.30', 'stop 583.38'],
    ['a fill whose price is not listed yet', accepted('a', '5'), [{ ...filled('5', 1), legs: [{ ...order('5').legs[0], remainingQuantity: 0 }] } as Order], 'Bought 1 QQQ', 'limit 619.50'],
    ['a stop that was moved', change('b', '5', '6'), [stop('5', 580, { status: 'Cancelled' }), stop('6', 583.38, { replacesOrderId: '5' })], 'Stop moved to 583.38', 'sell to close 1 QQQ'],
    ['a limit', change('b', '5', '6'), [order('6', { price: 618, replacesOrderId: '5' })], 'Limit moved to 618.00', 'buy 1 QQQ'],
    ['a take profit', change('b', '5', '6'), [stop('6', 0, { orderType: 'Limit', price: 640, stopTrigger: undefined, complexOrderId: '9', complexOrderTag: 'OTOCO::exit', replacesOrderId: '5' })], 'Take profit moved to 640.00', 'sell to close 1 QQQ'],
    ['a moved order that filled since', change('b', '5', '6'), [filled('6', 617.9, { price: 618, replacesOrderId: '5' })], 'Bought 1 QQQ at 617.90', 'limit 618.00'],
    ['a cancel', cancel('c', '5'), [stop('5', 580, { status: 'Cancelled' })], 'Stop cancelled', 'sell to close 1 QQQ']
  ])('%s', (_, i, orders, title, more) => {
    putIntents(i)
    expect(resultWords(i, { orders, intents: intents.get() })).toMatchObject({ title, more })
  })

  it.each<[string, OrderIntent, Order[]]>([
    ['an order that only works', accepted('a', '5'), [order('5')]],
    ['one that filled in part', accepted('a', '5'), [order('5', { legs: [{ ...order('5').legs[0], quantity: 3, remainingQuantity: 2 }] })]],
    ['a change that was refused', change('b', '5', '6', { outcome: 'rejected' }), [stop('5', 580)]],
    ['a change with an unknown outcome', change('b', '5', '6', { outcome: 'unknown' }), [stop('5', 580)]],
    ['a change whose new order ended', change('b', '5', '6'), [stop('5', 580, { status: 'Cancelled' }), stop('6', 583, { status: 'Rejected', replacesOrderId: '5' })]],
    ['a cancel that is only asked for', cancel('c', '5', 'requested'), [order('5')]],
    ['a cancel that came too late', cancel('c', '5', 'filled'), [filled('5', 619)]]
  ])('nothing but the order itself: %s', (_, i, orders) => {
    putIntents(i)
    expect(resultWords(i, { orders, intents: intents.get() })).toBeUndefined()
  })
})

describe('the notices that are up', () => {
  it('a moved stop is what the notice says, before the buy that filled', () => {
    list(filled('1', 619.41), stop('5', 580))
    tell(accepted('buy', '1'))
    expect(strip('buy')).toMatchObject({ title: 'Bought 1 QQQ at 619.41', says: 'Filled, order 1, limit 619.50, account …0001' })
    list(filled('1', 619.41), stop('5', 580, { status: 'Cancelled' }), stop('6', 583.38, { replacesOrderId: '5' }))
    tell(change('move', '5', '6'))
    expect(keys()).toEqual(['move', 'buy'])
    expect(strip('move')).toMatchObject({ title: 'Stop moved to 583.38', says: 'Working, order 6, changed from 5, sell to close 1 QQQ, account …0001' })
  })

  it('the last of several changes speaks for the order, also for the one that placed it', () => {
    list(order('5'))
    tell(accepted('buy', '5'))
    list(order('5', { status: 'Cancelled' }), order('6', { price: 618, replacesOrderId: '5' }))
    tell(change('one', '5', '6'))
    list(order('5', { status: 'Cancelled' }), order('6', { status: 'Cancelled', replacesOrderId: '5' }), order('7', { price: 617, replacesOrderId: '6' }))
    tell(change('two', '6', '7'))
    expect(keys()).toEqual(['two'])
    list(order('7', { status: 'Cancelled', price: 617, replacesOrderId: '6' }))
    tell(cancel('end', '7'))
    expect(keys()).toEqual(['end'])
    expect(strip('end')).toMatchObject({ title: 'Order cancelled', says: 'Order 7, buy 1 QQQ, account …0001' })
  })

  it('a change that failed stays when a later one goes through', () => {
    list(order('5'))
    tell(change('no', '5', '6', { outcome: 'rejected', broker: undefined }))
    list(order('5', { status: 'Cancelled' }), order('7', { price: 617, replacesOrderId: '5' }))
    tell(change('yes', '5', '7'))
    expect(keys()).toEqual(['yes', 'no'])
  })

  it('one of another account waits until that account is shown', () => {
    list(order('5'))
    tell(accepted('buy', '5'))
    tell(intentOf({ id: 'no', outcome: 'rejected' }))
    chooseAccount('SIM0002')
    expect(keys()).toEqual([])
    chooseAccount('SIM0001')
    expect(keys()).toEqual(['no', 'buy'])
  })
})

describe('leaving by itself', () => {
  it('one that went as asked, after six seconds in view, and it is back when more becomes of it', () => {
    list(order('5'))
    tell(accepted('buy', '5'))
    const s = strip('buy')
    vi.advanceTimersByTime(5999)
    expect(keys()).toEqual(['buy'])
    vi.advanceTimersByTime(1)
    expect(keys()).toEqual([])
    s.end()
    putIntents(accepted('buy', '5', { updatedAt: 2000, broker: { orderId: '5', orders: [{ id: '5', status: 'Filled', quantity: 1, filledQuantity: 1 }] } }))
    list(filled('5', 619.41))
    expect(keys()).toEqual(['buy'])
    expect(strip('buy').title).toBe('Bought 1 QQQ at 619.41')
    vi.advanceTimersByTime(6000)
    expect(keys()).toEqual([])
  })

  it('not under a sheet, nor while the app is locked or away', () => {
    tell(accepted('buy', '5'))
    world.visible = false
    const s = strip('buy')
    vi.advanceTimersByTime(60_000)
    expect(keys()).toEqual(['buy'])
    world.visible = true
    s.again()
    vi.advanceTimersByTime(6000)
    expect(keys()).toEqual([])
  })

  it.each<[string, Partial<OrderIntent>]>([
    ['refused', { outcome: 'refused' }],
    ['rejected', { outcome: 'rejected' }],
    ['unknown', { outcome: 'unknown' }],
    ['partly filled', { broker: { orderId: '5', orders: [{ id: '5', status: 'Live', quantity: 3, filledQuantity: 1 }] } }],
    ['cancelled by tastytrade', { broker: { orderId: '5', orders: [{ id: '5', status: 'Cancelled', quantity: 1 }] } }]
  ])('never one that was %s', (_, x) => {
    tell(accepted('buy', '5', x))
    strip('buy')
    vi.advanceTimersByTime(600_000)
    expect(keys()).toEqual(['buy'])
  })

  it('a late report of the order before it does not bring it back', () => {
    const late = (status: Order['status']) => list(order('5', { status }), order('6', { price: 618, replacesOrderId: '5' }))
    late('Live')
    const i = change('move', '5', '6')
    tell(i)
    answerLeaves(i, seen())
    expect(keys()).toEqual([])
    late('Cancelled')
    expect(keys()).toEqual([])
  })

  const part = (id: string, x: Partial<Order> = {}) => order(id, { legs: [{ ...order(id).legs[0], quantity: 10, remainingQuantity: 6, fills: [{ quantity: 4, price: 619.4 }] }], ...x })
  const rest = order('6', { price: 618, replacesOrderId: '5', legs: [{ ...order('6').legs[0], quantity: 6, remainingQuantity: 6 }] })

  it('not when the rest of an order that filled in part was moved: that is still said', () => {
    list(part('5'))
    tell(accepted('buy', '5'))
    list(part('5', { status: 'Cancelled' }), rest)
    tell(change('move', '5', '6'))
    expect(keys()).toEqual(['move'])
    expect(strip('move').says).toMatch(/changed from 5 \(.*4 of 10 filled\)/)
    vi.advanceTimersByTime(600_000)
    expect(keys()).toEqual(['move'])
  })

  it('nor while the rest of one is only asked to be cancelled', () => {
    list(part('5'))
    tell(intentOf({ id: 'c', operation: 'cancel', outcome: 'accepted', targetOrderId: '5', broker: { cancelResult: 'requested', orders: [{ id: '5', status: 'Cancel Requested', quantity: 10, filledQuantity: 4 }] } }))
    expect(strip('c').says).toContain('#5 filled 4 of 10')
    vi.advanceTimersByTime(600_000)
    expect(keys()).toEqual(['c'])
  })

  it('it is back when fills of the order before it are only told later', () => {
    list(order('5', { status: 'Cancelled' }), rest)
    tell(change('move', '5', '6'))
    strip('move')
    vi.advanceTimersByTime(6000)
    expect(keys()).toEqual([])
    list(part('5', { status: 'Cancelled' }), rest)
    expect(keys()).toEqual(['move'])
    strip('move')
    vi.advanceTimersByTime(600_000)
    expect(keys()).toEqual(['move'])
  })
})
