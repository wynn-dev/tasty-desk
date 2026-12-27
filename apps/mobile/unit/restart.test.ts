// The app opens again after it was killed mid-send: the strip over every screen,
// from nothing but what is saved of the send.
import { createRequire } from 'node:module'
import { createElement } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { toApiBracket, toApiOrder } from '@tasty-desk/core/orders'
import type { OrderIntent, OrderRequest } from '@tasty-desk/core/types'
import { FloatingNotices } from '../app/Notices'
import { windowShape } from '../app/reserve'
import { brackets } from '../lib/brackets'
import { conn } from '../lib/conn'
import { intents, putIntents } from '../lib/intents'
import { noRecord } from '../lib/orders'
import { sent } from '../lib/sent'
import { intentOf } from './intents'

const { act, create } = createRequire(new URL('../../desktop/package.json', import.meta.url))('react-test-renderer')
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, IS_REACT_NATIVE_TEST_ENVIRONMENT: true })

const SENT = vi.hoisted(() => [{ id: 'i1', serverId: 'home', env: 'production', deviceId: 'dev_1', sentAt: 1_800_000_000_000 }])
vi.mock('one', () => ({ One: { AppState: { current: () => 'active', subscribe: () => () => {} } }, useWindowSize: () => ({ width: 0, height: 0 }), useSystemScheme: () => 'dark' }))
vi.mock('one/ui', () => ({ Glass: 'aside', Drawing: {} }))
vi.mock('one/ios', () => ({ iOS: { Image: 'i' } }))
vi.mock('one/gestures', () => ({ Gestures: 'div', useGesture: () => ({}) }))
vi.mock('../lib/persist', () => ({ readJson: (k: string) => (k === 'td.sent' ? SENT : undefined), writeJson() {}, stored: (k: string) => k }))
vi.mock('../lib/device', () => ({ biometry: () => ({ name: 'Face ID' }) }))
vi.mock('../lib/haptics', () => ({ haptic: {} }))
vi.mock('../lib/lock', async () => ({ lock: (await import('../lib/store')).createStore({ locked: false }) }))
vi.mock('../lib/quotes', () => ({ getQuote: () => undefined, isFresh: () => false, useQuote: () => undefined, useFresh: () => false }))
vi.mock('../lib/subs', () => ({ useQuoteSubs() {} }))
// what the notices stand over
vi.mock('../app/reserve', async () => ({ useWindowShape: (shape: unknown) => shape, windowShape: (await import('../lib/store')).createStore(null) }))
vi.mock('../app/Page', async () => ({ barInsets: (await import('../lib/store')).createStore({ top: 0, right: 0, bottom: 0, left: 0 }) }))
vi.mock('../lib/conn', async () => ({
  // as saved: this phone is paired and not connected yet
  conn: (await import('../lib/store')).createStore({ pairing: { serverId: 'home' }, state: 'connecting', device: { id: 'dev_1', permissions: [] }, status: { env: 'production' }, features: [] }),
  clientRef: { subscribe() {} },
  getClient: () => null,
  onServer() {}
}))

let screen: any
const text = (n: any): string => (typeof n === 'string' ? n : n.children.map(text).join(''))
const all = (id: string) => screen.root.findAll((x: any) => typeof x.type === 'string' && x.props['data-testid'] === id)
/** What each strip says. */
const strips = (): string[] => all('answer').map(text)

const ORDER: OrderRequest = { orderType: 'Limit', timeInForce: 'Day', price: 277.95, priceEffect: 'Debit', legs: [{ instrumentType: 'Equity', symbol: 'AAPL', quantity: 1, action: 'Buy to Open' }] }
const LEG = 'Buy to Open 1 AAPL (Equity)'
const TERMS = 'Limit $277.95 debit, Day'
const ACCOUNT = 'Account 5WT00001 (Individual) · LIVE'
/** An order as the server stores it: every leg, the terms, what it does to the position, the account. */
const live = (x: Partial<OrderIntent> = {}) =>
  intentOf({ env: 'production', accountNumber: '5WT00001', request: toApiOrder(ORDER, 'td-1'), summary: [LEG, TERMS, 'AAPL (Equity): opens 1 long', ACCOUNT], ...x })

beforeEach(() => {
  windowShape.set({ width: 466, height: 678, segments: [] } as never)
  sent.set(SENT as never)
  intents.set([])
})
afterEach(() => act(async () => screen.unmount()))

it('is there from the start, says only what is known, names the order once the server has, and goes when it is closed', async () => {
  await act(async () => void (screen = create(createElement(FloatingNotices))))
  expect(strips()).toEqual([expect.stringMatching(/^Order action, sent .*, LIVE ?Outcome unknown until the server answers\. It is never resent\.$/)])
  await act(async () => noRecord.set(['i1']))
  expect(strips()).toEqual([expect.stringMatching(/The server has no record of it: check your orders and positions/)])
  await act(async () => {
    noRecord.set([])
    putIntents(live({ outcome: 'unknown' }))
  })
  expect(strips()).toEqual(['BUY 1 AAPL, LMT 277.95, DAY, LIVEOutcome unknown. The server is checking; it is never resent, account …0001Check now'])
  await act(async () => putIntents(live({ outcome: 'rejected', error: 'No buying power', updatedAt: 2000 })))
  expect(strips()).toEqual(['BUY 1 AAPL, LMT 277.95, DAY, LIVERejected: No buying power, account …0001'])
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
  await act(async () => void (screen = create(createElement(FloatingNotices))))
  await act(async () => putIntents(live({ outcome: 'unknown', ...x })))
  expect(strips()).toEqual([`${words.replaceAll(' · ', ', ')}Outcome unknown. The server is checking; it is never resent, account …0001Check now`])
})

it('says how many more there are than the two in view, and shows them all when asked', async () => {
  await act(async () => void (screen = create(createElement(FloatingNotices))))
  const more = () => all('notices-count').map(text)
  expect([strips().length, more()]).toEqual([1, []])
  await act(async () => sent.set(['i1', 'i2', 'i3'].map((id, n) => ({ ...SENT[0], id, sentAt: SENT[0].sentAt + n })) as never))
  expect([strips().length, more()]).toEqual([2, ['1 more']])
  await act(async () => all('notices-count')[0].props.onClick())
  expect([strips().length, more()]).toEqual([3, ['Show fewer']])
})

it('never leaves a lost stop behind older results', async () => {
  const lost = { id: 'b1', serverId: 'home', env: 'production', accountNumber: '5WT00001', seen: {}, lost: [{ exit: 'stop loss', at: 1, ended: ['1002'], text: 'No stop loss is working for bracket #1000 (MSFT, …0001). Ended: #1002 Cancelled.' }] }
  await act(async () => {
    sent.set(['i1', 'i2', 'i3'].map((id) => ({ ...SENT[0], id })) as never)
    brackets.set([lost] as never)
  })
  await act(async () => void (screen = create(createElement(FloatingNotices))))
  expect(all('lost-exit').map(text)).toEqual(['No stop loss is working for bracket #1000 (MSFT, …0001)Ended: #1002 Cancelled.'])
  expect(strips()).toHaveLength(1)
  await act(async () => brackets.set([]))
})

it('shows nothing on a phone that was unpaired', async () => {
  await act(async () => conn.set((c) => ({ ...c, pairing: null, status: null })))
  await act(async () => void (screen = create(createElement(FloatingNotices))))
  expect(strips()).toEqual([])
})
