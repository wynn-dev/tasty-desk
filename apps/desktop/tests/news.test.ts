import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { NewsBook, NewsItem } from '../src/shared/orderNews'
import type { AccountSnapshot, Order } from '../src/shared/types'

// What the app does with order news: when it is heard, and when a notification says it.

vi.mock('electron', () => ({
  Notification: class {
    on() {}
    show() {}
    close() {}
  }
}))
vi.mock('../src/main/lock', () => ({ testHooksEnabled: () => true }))
const store = vi.hoisted(() => ({
  news: undefined as NewsBook | undefined,
  server: { serverId: 's' },
  muted: false,
  setNews(book: NewsBook) {
    store.news = book
  }
}))
vi.mock('../src/main/settings', () => ({ store }))

const { OrderNews } = await import('../src/main/news')

const ACCT = '5WT00001'
const order = (id: string, status: Order['status']): Order => ({
  id, accountNumber: ACCT, status, orderType: 'Limit', price: 480, priceEffect: 'Debit', timeInForce: 'Day', underlying: 'MSFT', cancellable: true, editable: true, updatedAt: Date.now(),
  legs: [{ action: 'Buy to Open', symbol: 'MSFT', instrumentType: 'Equity', quantity: 100, fills: status === 'Filled' ? [{ quantity: 100, price: 480, time: new Date().toISOString() }] : [] }]
})
const report = (orders: Order[]): AccountSnapshot => ({ accountNumber: ACCT, accounts: [], positions: [], orders })

function start() {
  const d = { listed: true, orders: [] as Order[], reported: (_: NewsItem) => false }
  const news = new OrderNews({
    seen: () => (d.listed ? { accounts: [report(d.orders)], intents: [] } : undefined),
    reported: (n) => d.reported(n),
    env: () => 'mock',
    away: () => true,
    changed: () => {},
    sound: () => {},
    open: () => {}
  })
  const comes = async (orders: Order[], ms = 1000) => {
    d.orders = orders
    news.follow(report(orders))
    news.look()
    await vi.advanceTimersByTimeAsync(ms)
    return { line: news.state().items.map((n) => n.words), sounds: news.log.sounds, notices: news.log.notices.map((n) => n.title) }
  }
  return { d, comes }
}

beforeEach(() => {
  vi.useFakeTimers()
  store.news = undefined
})
afterEach(() => vi.useRealTimers())

describe('order news in the app', () => {
  it('says a fill that comes after the first account report and before the actions are read', async () => {
    const { d, comes } = start()
    d.listed = false
    await comes([order('1', 'Filled'), order('2', 'Live')])
    expect(await comes([order('1', 'Filled'), order('2', 'Filled')])).toEqual({ line: [], sounds: 0, notices: [] })
    d.listed = true
    const told = { line: ['Bought 100 MSFT'], sounds: 1, notices: ['Bought 100 MSFT at 480.00'] }
    expect(await comes([order('1', 'Filled'), order('2', 'Filled')])).toEqual(told)
    // connected again: not twice
    expect(await comes([order('1', 'Filled'), order('2', 'Filled')])).toEqual(told)
  })

  it('neither rings nor notifies for a rejection that a result says already', async () => {
    const { d, comes } = start()
    await comes([order('1', 'Live'), order('2', 'Live')])
    d.reported = (n) => n.orderId === '1'
    expect(await comes([order('1', 'Rejected'), order('2', 'Live')])).toEqual({ line: [], sounds: 0, notices: [] })
    // another one still does, by itself
    expect(await comes([order('1', 'Rejected'), order('2', 'Rejected')])).toEqual({ line: ['Rejected: Buy 100 MSFT'], sounds: 1, notices: ['Rejected: Buy 100 MSFT · limit 480.00'] })
  })

  it('sends no notification when the result comes just before it', async () => {
    const { d, comes } = start()
    await comes([order('1', 'Live')])
    await comes([order('1', 'Rejected')], 100)
    d.reported = () => true
    expect(await comes([order('1', 'Rejected')])).toMatchObject({ line: [], notices: [] })
  })
})
