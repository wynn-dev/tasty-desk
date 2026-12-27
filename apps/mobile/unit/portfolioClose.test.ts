// The real Close eligibility check, rendered in the open position. No RPCs.
import { createRequire } from 'node:module'
import { createElement } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Order, Position } from '@tasty-desk/core/types'
import { PositionDetail } from '../app/Account'
import { account, accountLive } from '../lib/data'
import { intentsListed } from '../lib/intents'
import { noteServerTime } from '../lib/serverClock'

const { renderToStaticMarkup } = createRequire(new URL('../../desktop/package.json', import.meta.url))('react-dom/server')
const phone = vi.hoisted(() => ({ state: 'ready', readOnly: false }))
vi.mock('one', () => ({ One: { AppState: { current: () => 'active' } } }))
vi.mock('one/ios', () => ({ iOS: {} }))
vi.mock('one/ui', () => ({}))
vi.mock('../lib/conn', () => ({
  onServer: () => {},
  getClient: () => ({ server: { id: 'test' } }),
  conn: {
    get: () => ({
      state: phone.state, pairing: { serverId: 'test' }, features: ['orders.alone'], tradeKey: 'ready',
      device: { id: 'test', permissions: ['read', 'preview', 'trade', 'modify'] },
      status: { env: 'production', api: 'connected', hasCredentials: true, readOnly: phone.readOnly }
    }),
    subscribe: () => () => {}
  }
}))
vi.mock('react', async (real) => ({ ...await real(), useSyncExternalStore: (_subscribe: unknown, snapshot: () => unknown) => snapshot() }))
vi.mock('../lib/persist', () => ({ readJson: () => undefined, writeJson: () => {}, stored: (key: string) => key }))
vi.mock('../lib/lock', () => ({ lock: { get: () => ({ locked: false }), subscribe: () => () => {} } }))
vi.mock('../lib/device', () => ({}))
vi.mock('../lib/quotes', () => ({}))
vi.mock('../lib/subs', () => ({}))
vi.mock('../lib/alerts', () => ({}))
vi.mock('../app/Page', () => ({}))
vi.mock('../app/reserve', () => ({}))
vi.mock('../app/IntentNotice', () => ({}))
vi.mock('../app/IntentView', () => ({}))
vi.mock('../app/SheetBody', () => ({}))

const p: Position = { key: 'p', accountNumber: 'one', symbol: 'ABC', underlying: 'ABC', streamerSymbol: 'ABC', instrumentType: 'Equity', quantity: 10 }
function detail(working: Order[] = []) {
  account.set({ accountNumber: p.accountNumber, accounts: [{ accountNumber: p.accountNumber, canTrade: true }], positions: [p], orders: working })
  noteServerTime(Date.now())
  return renderToStaticMarkup(createElement(PositionDetail, { row: { p, stale: false }, working, exits: [], id: 'held-ABC-0' }))
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-12-28T15:00:00Z'))
  accountLive.set(true)
  intentsListed.set(true)
  Object.assign(phone, { state: 'ready', readOnly: false })
})
afterEach(() => vi.useRealTimers())

it('offers Close in the detail of an eligible position', () => {
  const html = detail()
  expect(html).toContain('>Close ABC</button>')
  expect(html).not.toContain('held-ABC-0-trade')
})

it('offers the working order’s controls in place of both tickets', () => {
  const html = detail([{ id: '12', accountNumber: 'one', underlying: 'ABC', status: 'Live', orderType: 'Limit', price: 99, editable: true, cancellable: true,
    legs: [{ symbol: 'ABC', instrumentType: 'Equity', quantity: 10, action: 'Sell to Close' }] }])
  expect(html).toContain('change-12')
  expect(html).toContain('cancel-order-12')
  expect(html).not.toMatch(/held-ABC-0-(close|trade)/)
})

it.each(['read-only', 'offline', 'outside regular hours'])('omits Close when %s', (reason) => {
  if (reason === 'read-only') phone.readOnly = true
  if (reason === 'offline') phone.state = 'offline'
  if (reason === 'outside regular hours') vi.setSystemTime(new Date('2026-12-28T22:00:00Z'))
  const html = detail()
  expect(html).not.toContain('held-ABC-0-close')
  expect(html).toContain('>Trade ABC</button>')
})
