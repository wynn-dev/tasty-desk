// A working order's line that was dragged asks for nothing until Review, and is
// dropped by whatever else the person does and by any change of the order.
import type { Order } from '@tasty-desk/core/types'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { barTakes } from '../lib/barTakes'
import { account } from '../lib/data'
import { dragged, dropDragged, dragOrder, reviewDragged } from '../lib/draggedOrder'
import { lock } from '../lib/lock'
import { ticketOpen } from '../lib/nav'
import { cancelOrder, changePrice } from '../lib/orderEntry'
import { closeOrderSheet, orderSheet } from '../lib/orderSheet'
import { ui } from '../lib/state'

const world = vi.hoisted(() => ({ calls: [] as [string, Record<string, unknown>][], left: [] as (() => void)[] }))
vi.mock('../lib/conn', () => ({
  call: async (method: string, params: Record<string, unknown>) => {
    world.calls.push([method, params])
    return new Promise(() => {})
  },
  conn: { get: () => ({ pairing: {}, state: 'ready', tradeKey: 'ready', device: { id: 'd', permissions: ['read', 'preview', 'trade', 'modify'] }, status: { env: 'mock', api: 'connected', hasCredentials: true } }), subscribe: () => () => {} },
  onServer: (name: string, f: () => void) => name === 'left' && world.left.push(f),
  getClient: () => undefined,
  signingClient: () => undefined
}))
vi.mock('one', () => ({ One: { AppState: { current: () => 'active' } } }))
vi.mock('../lib/persist', () => ({ readJson: () => undefined, writeJson: () => {}, stored: (k: string) => k }))
vi.mock('../lib/quotes', () => ({ getQuote: () => undefined, isFresh: () => true }))
vi.mock('../lib/device', () => ({ confirmTrade: () => world.calls.push(['SIGNED', {}]) }))
vi.mock('../lib/lock', async () => ({ lock: (await import('../lib/store')).createStore({ locked: false }), assertUnlocked() {} }))

const order = { id: '31', accountNumber: 'SIM0001', status: 'Live', underlying: 'NVDA', orderType: 'Limit', price: 185.9, priceEffect: 'Debit', timeInForce: 'Day', editable: true, cancellable: true, legs: [{ symbol: 'NVDA', instrumentType: 'Equity', quantity: 100, action: 'Buy to Open' }] } as unknown as Order
const settled = () => new Promise<void>((r) => setTimeout(r))
const report = (...orders: Order[]) => account.set({ accountNumber: 'SIM0001', accounts: [], positions: [], orders } as never)

beforeEach(async () => {
  closeOrderSheet()
  dropDragged()
  ticketOpen.set(false)
  barTakes.set({})
  lock.set({ locked: false } as never)
  ui.set((s) => ({ ...s, tab: 'chart', chartFullscreen: false }))
  report(order)
  await settled()
  world.calls.length = 0
})

it('let go, it asks the server for nothing; Review asks for exactly that order at that price, unsigned', async () => {
  changePrice(order, 185.2)
  await settled()
  expect([dragged.get(), orderSheet.get(), world.calls]).toEqual([{ order, price: 185.2 }, null, []])
  changePrice(order, 184)
  expect(world.calls).toEqual([])
  reviewDragged()
  await settled()
  expect(orderSheet.get()).toEqual({ kind: 'change', order, price: 184 })
  expect(world.calls).toHaveLength(1)
  expect(world.calls[0]).toEqual(['orders.preview', expect.objectContaining({ operation: 'replace', accountNumber: 'SIM0001', orderId: '31', changes: expect.objectContaining({ price: 184, orderType: 'Limit', timeInForce: 'Day' }) })])
  // the line stays there while the sheet is open, and no longer
  expect(dragged.get()).toEqual({ order, price: 184 })
  closeOrderSheet()
  await settled()
  expect(dragged.get()).toBeNull()
  expect(world.calls).toHaveLength(1)
})

it('back at its own price there is nothing to review', () => {
  changePrice(order, 185.2)
  changePrice(order, 185.9)
  expect(dragged.get()).toBeNull()
  reviewDragged()
  expect([orderSheet.get(), world.calls]).toEqual([null, []])
})

describe('is dropped by', () => {
  it.each<[string, () => void]>([
    ['a tap elsewhere', dropDragged],
    ['another tab', () => ui.set((s) => ({ ...s, tab: 'lists' }))],
    ['another symbol', () => ui.set((s) => ({ ...s, symbol: { symbol: 'AMD', instrumentType: 'Equity', streamerSymbol: 'AMD' } }))],
    ['the ticket', () => ticketOpen.set(true)],
    ['the sheet of a cancel', () => cancelOrder(order)],
    ['its change opened to type a price', () => changePrice(order)],
    ['the lock', () => lock.set({ locked: true } as never)],
    ['leaving the server', () => world.left.forEach((f) => f())],
    ['another price on the server', () => report({ ...order, price: 186 })],
    ['its end', () => report()],
    ['a report that it cannot be changed', () => report({ ...order, editable: false })]
  ])('%s', async (_, what) => {
    dragOrder(order, 185.2)
    await settled()
    expect(dragged.get()).not.toBeNull()
    what()
    await settled()
    expect(dragged.get()).toBeNull()
  })

  it('no report that leaves the order as it was', async () => {
    dragOrder(order, 185.2)
    report({ ...order, updatedAt: 5 } as Order, { ...order, id: '32' })
    await settled()
    expect(dragged.get()).toEqual({ order, price: 185.2 })
  })
})

it.each<[string, () => void]>([
  ['in full screen', () => ui.set((s) => ({ ...s, chartFullscreen: true }))],
  ['under the ticket', () => ticketOpen.set(true)],
  ['while drawing', () => barTakes.set({ drawing: 'tools' })]
])('%s there is no bar to see, and its sheet opens at once', (_, there) => {
  there()
  changePrice(order, 185.2)
  expect(orderSheet.get()).toEqual({ kind: 'change', order, price: 185.2 })
  expect(dragged.get()).toBeNull()
})
