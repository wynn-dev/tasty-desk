// The app opens again after it was killed mid-send: the strip over every screen,
// from nothing but what is saved of the send.
import { createRequire } from 'node:module'
import { createElement } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { toApiBracket, toApiOrder } from '@tasty-desk/core/orders'
import type { OrderIntent, OrderRequest } from '@tasty-desk/core/types'
import { Answers, useTold } from '../app/Answers'
import { Shell } from '../app/Shell'
import { conn } from '../lib/conn'
import { intents, putIntents } from '../lib/intents'
import { noRecord } from '../lib/orders'
import { sent } from '../lib/sent'
import { DUO_POSES } from '../lib/testing'
import { intentOf } from './intents'

const { act, create } = createRequire(new URL('../../desktop/package.json', import.meta.url))('react-test-renderer')
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, IS_REACT_NATIVE_TEST_ENVIRONMENT: true })

const SENT = vi.hoisted(() => [{ id: 'i1', serverId: 'home', env: 'production', deviceId: 'dev_1', sentAt: 1_800_000_000_000 }])
vi.mock('one', () => ({ One: { AppState: { current: () => 'active' } }, useWindowSize: () => ({ width: 0, height: 0 }) }))
vi.mock('one/gestures', () => ({ Gestures: 'div', useGesture: () => ({}) }))
vi.mock('../lib/persist', () => ({ readJson: (k: string) => (k === 'td.sent' ? SENT : undefined), writeJson() {}, stored: (k: string) => k }))
vi.mock('../lib/device', () => ({ biometry: () => ({ name: 'Face ID' }) }))
vi.mock('../lib/haptics', () => ({ haptic: {} }))
vi.mock('../lib/lock', async () => ({ lock: (await import('../lib/store')).createStore({ locked: false }) }))
vi.mock('../lib/quotes', () => ({ getQuote: () => undefined, isFresh: () => false, useQuote: () => undefined, useFresh: () => false }))
vi.mock('../lib/subs', () => ({ useQuoteSubs() {} }))
// what the notices stand over
vi.mock('../app/reserve', async () => ({ useWindowShape: (shape: unknown) => shape, windowShape: (await import('../lib/store')).createStore(null) }))
vi.mock('../app/Account', () => ({ AccountLine: () => null, AccountPicker: () => null, AccountScreen: () => null, Orders: () => null, Positions: () => null }))
vi.mock('../app/Chain', () => ({ Chain: () => null }))
vi.mock('../app/ChartPanel', () => ({ ChartPanel: () => null }))
vi.mock('../app/Settings', () => ({ SettingsSheet: () => null }))
vi.mock('../app/Ticket', () => ({ Ticket: () => null }))
vi.mock('../app/Watchlist', () => ({ Watchlist: () => null }))
vi.mock('../lib/conn', async () => ({
  // as saved: this phone is paired and not connected yet
  conn: (await import('../lib/store')).createStore({ pairing: { serverId: 'home' }, state: 'connecting', device: { id: 'dev_1', permissions: [] }, status: { env: 'production' }, features: [] }),
  getClient: () => null,
  onServer() {}
}))

let screen: any
const Screen = () => createElement('main', { told: useTold() }, createElement(Answers))
const text = (n: any): string => (typeof n === 'string' ? n : n.children.map(text).join(''))
const all = (id: string) => screen.root.findAll((x: any) => typeof x.type === 'string' && x.props['data-testid'] === id)
/** What each strip says; the count the screens make room for is the same. */
function strips(): string[] {
  const list = all('answer').map(text)
  expect(screen.root.findByType('main').props.told).toBe(list.length)
  return list
}

const ORDER: OrderRequest = { orderType: 'Limit', timeInForce: 'Day', price: 277.95, priceEffect: 'Debit', legs: [{ instrumentType: 'Equity', symbol: 'AAPL', quantity: 1, action: 'Buy to Open' }] }
const LEG = 'Buy to Open 1 AAPL (Equity)'
const TERMS = 'Limit $277.95 debit, Day'
const ACCOUNT = 'Account 5WT00001 (Individual) · LIVE'
/** An order as the server stores it: every leg, the terms, what it does to the position, the account. */
const live = (x: Partial<OrderIntent> = {}) =>
  intentOf({ env: 'production', accountNumber: '5WT00001', request: toApiOrder(ORDER, 'td-1'), summary: [LEG, TERMS, 'AAPL (Equity): opens 1 long', ACCOUNT], ...x })

beforeEach(() => {
  sent.set(SENT as never)
  intents.set([])
})
afterEach(() => act(async () => screen.unmount()))

it('is there from the start, says only what is known, names the order once the server has, and goes when it is closed', async () => {
  await act(async () => void (screen = create(createElement(Screen))))
  expect(strips()).toEqual([expect.stringMatching(/^Order action · sent .* · LIVE ?Outcome unknown until the server answers\. It is never resent\.✕$/)])
  await act(async () => noRecord.set(['i1']))
  expect(strips()).toEqual([expect.stringMatching(/The server has no record of it: check your orders and positions/)])
  await act(async () => {
    noRecord.set([])
    putIntents(live({ outcome: 'unknown' }))
  })
  expect(strips()).toEqual(['BUY 1 AAPL · LMT 277.95 · DAY · LIVE · account …0001Outcome unknown. The server is checking; it is never resent.✕'])
  await act(async () => putIntents(live({ outcome: 'rejected', error: 'No buying power', updatedAt: 2000 })))
  expect(strips()).toEqual(['BUY 1 AAPL · LMT 277.95 · DAY · LIVE · account …0001Rejected: No buying power✕'])
  await act(async () => all('answer-close')[0].props.onClick())
  expect(strips()).toEqual([])
})

const { legs: _legs, ...change } = toApiOrder(ORDER, 'td-1')
it.each<[string, Partial<OrderIntent>, string]>([
  [
    'bracket',
    {
      operation: 'bracket',
      request: toApiBracket({ entry: ORDER, takeProfit: 290, stopLoss: 270, exitTif: 'GTC' }, 'td-1'),
      summary: [LEG, TERMS, 'AAPL (Equity): opens 1 long', 'Exits (GTC): take profit 290.00, stop loss 270.00 → Sell to Close 1', ACCOUNT]
    },
    'BUY 1 AAPL · LMT 277.95 · DAY · TP 290.00 GTC / SL 270.00 GTC · LIVE'
  ],
  ['change', { operation: 'replace', targetOrderId: '77', request: change, summary: ['Change order #77 (Live, Limit $277.00 debit, Day) to:', LEG, TERMS, ACCOUNT] }, `Change order #77 to ${TERMS} · LIVE`],
  ['cancel', { operation: 'cancel', targetOrderId: '77', request: undefined, summary: ['Cancel order #77', `${LEG}, ${TERMS}, Live`, 'Account 5WT00001'] }, 'Cancel order #77 · LIVE'],
  // never without a word on it, whatever the server left out
  ['order without its request', { request: undefined }, [LEG, TERMS, 'AAPL (Equity): opens 1 long', ACCOUNT, 'LIVE'].join(' · ')]
])('names a %s as short as the screen it was sent from, with its account and LIVE once', async (_, x, words) => {
  await act(async () => void (screen = create(createElement(Screen))))
  await act(async () => putIntents(live({ outcome: 'unknown', ...x })))
  expect(strips()).toEqual([`${words} · account …0001Outcome unknown. The server is checking; it is never resent.✕`])
})

it('two of them are counted above, as the second can be out of view', async () => {
  await act(async () => void (screen = create(createElement(Shell, { force: DUO_POSES.closed }))))
  expect([all('answer').length, all('notices-count').length]).toEqual([1, 0])
  await act(async () => sent.set([...SENT, { ...SENT[0], id: 'i2' }] as never))
  expect([all('answer').length, all('notices-count').map(text)]).toEqual([2, ['2 NOTICES']])
})

it('shows nothing on a phone that was unpaired', async () => {
  await act(async () => conn.set((c) => ({ ...c, pairing: null, status: null })))
  await act(async () => void (screen = create(createElement(Screen))))
  expect(strips()).toEqual([])
})
