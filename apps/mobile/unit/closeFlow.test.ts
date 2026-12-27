// A Close from the tap to the send: one review, one signature, one order, and
// none at all once anything changed on the way, up to after the signature.
import { toApiSingle } from '@tasty-desk/core/orders'
import type { AccountSnapshot, Order, OrderIntent, OrderRequest, Position, Quote } from '@tasty-desk/core/types'
import { ERR, RpcError } from '@tasty-desk/protocol'
import { createRequire } from 'node:module'
import { createElement } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { unseen } from '../lib/answers'
import { SAY } from '../lib/closePosition'
import { applyAccounts, chooseAccount, markAccountsStale } from '../lib/data'
import { clearIntents, intents, intentsListed, putIntents } from '../lib/intents'
import { closePosition, useWhyNoClose, whyNoClose } from '../lib/orderEntry'
import { closePhase, sendClose } from '../lib/orders'
import { closeOrderSheet, orderSheet } from '../lib/orderSheet'
import { sent } from '../lib/sent'
import { noteServerTime } from '../lib/serverClock'
import { clearTicks } from '../lib/ticks'
import { intentOf } from './intents'

const h = vi.hoisted(() => ({
  previews: [] as { order: OrderRequest; closes?: boolean; alone?: boolean; accountNumber: string }[],
  /** orders that left the phone, each with the words that were signed */
  out: [] as { id: string; prompt: string }[],
  prompts: 0,
  /** while the person looks at Face ID / Touch ID */
  atPrompt: undefined as (() => unknown) | undefined,
  /** what the server makes of a review, over the honest one */
  stored: {} as object,
  answer: undefined as (() => object) | undefined,
  resolve: undefined as (() => object) | undefined,
  /** while the server reviews */
  reviewing: undefined as (() => void) | undefined,
  listeners: [] as [string, () => void][],
  serverId: 's1',
  env: 'production',
  features: [] as string[],
  conn: {} as object,
  quote: undefined as object | undefined,
  fresh: true
}))
vi.mock('one', () => ({ One: { AppState: { current: () => 'active' } } }))
vi.mock('../lib/persist', () => ({ readJson: () => undefined, writeJson: () => {}, stored: (k: string) => k }))
vi.mock('../lib/lock', () => ({ lock: { get: () => ({ locked: false }), subscribe: () => () => {} } }))
vi.mock('../lib/quotes', () => ({ getQuote: () => h.quote as Quote, isFresh: () => h.fresh }))
vi.mock('../lib/device', () => ({
  confirmTrade: async () => {
    h.prompts++
    await h.atPrompt?.()
    return new Uint8Array()
  }
}))
vi.mock('../lib/conn', () => {
  const client = () => ({ server: { id: h.serverId }, deviceId: 'dev_1', pendingIntents: [] })
  return {
    call: async (method: string, p: never) => {
      if (method === 'symbols.resolve') return h.resolve ? h.resolve() : { symbol: 'NVDA', instrumentType: 'Equity', streamerSymbol: 'NVDA', tickSize: 0.01 }
      if (method !== 'orders.preview') return null
      const { order, accountNumber, alone } = p as (typeof h.previews)[0]
      h.previews.push(p)
      const now = Date.now()
      h.reviewing?.()
      const [l] = order.legs
      const effects = [{ symbol: l.symbol, action: l.action, quantity: l.quantity, position: l.action === 'Sell to Close' ? l.quantity : -l.quantity, effect: 'closes' }]
      return { ...intentOf({ id: `c${h.previews.length}`, env: h.env as never, accountNumber, createdAt: now, expiresAt: Date.now() + 120_000, updatedAt: Date.now(), request: toApiSingle(order), alone: alone as never, effects: effects as never }), ...h.stored }
    },
    onServer: (name: string, fn: () => void) => h.listeners.push([name, fn]),
    conn: { get: () => ({ pairing: {}, state: 'ready', tradeKey: 'ready', status: { env: h.env, api: 'connected', hasCredentials: true }, features: h.features, device: { id: 'dev_1', permissions: ['read', 'preview', 'trade'] }, ...h.conn }), subscribe: () => () => {} },
    getClient: client,
    signingClient: () => ({
      ...client(),
      submitConfirmed: async (i: OrderIntent, confirm: (x: unknown, prompt: string) => Promise<unknown>, prompt: string) => {
        await confirm({}, prompt)
        h.out.push({ id: i.id, prompt })
        return { ...i, outcome: 'accepted', dispatchedAt: Date.now(), updatedAt: Date.now(), broker: { orderId: '50', orders: [{ id: '50', status: 'Live' }] }, ...h.answer?.() }
      }
    })
  }
})

const position = (x: Partial<Position> = {}) => ({ key: 'k', accountNumber: 'SIM0001', symbol: 'NVDA', instrumentType: 'Equity', underlying: 'NVDA', quantity: 100, streamerSymbol: 'NVDA', ...x }) as Position
const working = { id: '50', accountNumber: 'SIM0001', status: 'Live', underlying: 'NVDA', legs: [{ symbol: 'NVDA', instrumentType: 'Equity', quantity: 100, action: 'Sell to Close' }] } as Order
const show = (positions: Position[], orders: Order[] = []) =>
  applyAccounts([{ accountNumber: 'SIM0001', accounts: [], positions, orders }, { accountNumber: 'SIM0002', accounts: [], positions: [position({ accountNumber: 'SIM0002' })], orders: [] }] as unknown as AccountSnapshot[], 'SIM0001')
const at = (utc: string) => {
  vi.setSystemTime(Date.parse(utc))
  noteServerTime(Date.now())
}
const settle = async () => {
  for (let n = 0; n < 20; n++) await Promise.resolve()
}
/** Tap Close and wait for its review. */
const tap = async (p = position()) => {
  closePosition(p)
  await settle()
}
const refused = (why: string) => {
  expect(closePhase.get()).toEqual({ kind: 'failed', messages: [why] })
  expect(h.out).toEqual([])
}

beforeEach(async () => {
  vi.useFakeTimers()
  Object.assign(h, { previews: [], out: [], prompts: 0, atPrompt: undefined, stored: {}, answer: undefined, resolve: undefined, reviewing: undefined, serverId: 's1', env: 'production', features: ['orders.alone'], conn: {}, quote: { bid: 185.88, ask: 185.92 }, fresh: true })
  orderSheet.set(null)
  closePhase.set({ kind: 'editing' })
  clearIntents()
  sent.set([])
  unseen.set([])
  clearTicks()
  chooseAccount('SIM0001')
  show([position()])
  intentsListed.set(true)
  at('2026-12-28T15:00:00Z')
  await settle()
})
afterEach(() => vi.useRealTimers())

it('is one review of the whole position at the bid, asked for as a close, and one send of exactly that', async () => {
  await tap()
  expect(h.previews).toMatchObject([{ accountNumber: 'SIM0001', operation: 'place', closes: true, alone: true, order: { orderType: 'Limit', timeInForce: 'Day', price: 185.88, priceEffect: 'Credit', legs: [{ symbol: 'NVDA', quantity: 100, action: 'Sell to Close' }] } }])
  expect(closePhase.get().kind).toBe('reviewed')
  // a look so far
  expect([h.prompts, h.out.length]).toEqual([0, 0])
  await Promise.all([sendClose(), sendClose()])
  await sendClose()
  expect(h.prompts).toBe(1)
  expect(h.out).toEqual([{ id: 'c1', prompt: 'SELL TO CLOSE 100 NVDA · LMT 185.88 · DAY · LIVE · account …0001' }])
  expect(h.previews).toHaveLength(1)
  // and what came of it is told when its sheet is gone
  closeOrderSheet()
  expect(unseen.get()).toMatchObject([{ intent: { id: 'c1', outcome: 'accepted' } }])
})

it('buys back a short position at the ask', async () => {
  show([position({ quantity: -62 })])
  await tap(position({ quantity: -62 }))
  expect(h.previews).toMatchObject([{ closes: true, alone: true, order: { price: 185.92, priceEffect: 'Debit', legs: [{ quantity: 62, action: 'Buy to Close' }] } }])
  await sendClose()
  expect(h.out).toHaveLength(1)
})

it('is not there at a server that cannot promise it to be the only order in its symbol, which is not asked for one', async () => {
  h.features = ['tradeConfirm']
  expect(whyNoClose(position())).toBe(SAY.server)
  await tap()
  expect([orderSheet.get(), h.previews.length]).toEqual([null, 0])
})

it('one that dropped the promise from what it stored is not sent', async () => {
  h.stored = { alone: undefined }
  await tap()
  refused(SAY.review)
  await sendClose()
  expect([h.prompts, h.out.length]).toEqual([0, 0])
})

it('a server that lost the rule between the review and the tap gets no Close', async () => {
  await tap()
  h.features = []
  await sendClose()
  refused(SAY.server)
  expect(h.prompts).toBe(0)
})

it('the reviewed limit stays as it is when the price moves on', async () => {
  await tap()
  h.quote = { bid: 180, ask: 180.02 }
  await sendClose()
  expect(h.out[0].prompt).toContain('LMT 185.88')
})

const changes: [string, () => void, string][] = [
  ['flat', () => show([]), SAY.changed],
  ['another size', () => show([position({ quantity: 60 })]), SAY.changed],
  ['the other side', () => show([position({ quantity: -100 })]), SAY.changed],
  ['a fill it does not have yet', () => show([position({ stale: true })]), SAY.updating],
  ['another account', () => chooseAccount('SIM0002'), SAY.other],
  ['a working order in it', () => show([position()], [working]), SAY.working],
  ['an order of another device, not known what became of it', () => putIntents(intentOf({ id: 'x', env: 'production', outcome: 'unknown', request: toApiSingle({ orderType: 'Market', timeInForce: 'Day', legs: working.legs as never }) })), SAY.unknown],
  ['the connection gone', () => markAccountsStale(), SAY.loading]
]
it.each(changes)('changed while it is reviewed: %s', async (_, change, why) => {
  closePosition(position())
  change()
  await settle()
  refused(why)
  await sendClose()
  expect(h.prompts).toBe(0)
})
it.each(changes)('changed while the review is on screen: %s', async (_, change, why) => {
  await tap()
  change()
  // before the store has told anybody
  const sending = sendClose()
  await settle()
  await sending
  refused(why)
  expect(h.prompts).toBe(0)
})
it.each(changes)('changed while Face ID was up: %s', async (_, change, why) => {
  await tap()
  h.atPrompt = change
  await sendClose()
  refused(why)
  expect(h.prompts).toBe(1)
  // nothing went out, so nothing is waited for
  expect(sent.get()).toEqual([])
})

it('the session ends while the review is open, and while Face ID is up', async () => {
  at('2026-12-28T20:59:30Z')
  await tap()
  expect(closePhase.get().kind).toBe('reviewed')
  at('2026-12-28T21:00:00Z')
  await sendClose()
  refused(SAY.closed)
  expect(h.prompts).toBe(0)

  at('2027-11-26T17:59:50Z')
  await tap()
  expect(closePhase.get().kind).toBe('reviewed')
  h.atPrompt = () => at('2027-11-26T18:00:00Z')
  await sendClose()
  refused(SAY.closed)
  expect(h.prompts).toBe(1)
})

/** A quote batch that was on its way for `late` ms, on a phone whose clock is `behind` the server's. */
const quoteFrom = (late: number, behind = 0) => noteServerTime(Date.now() + behind - late)
it.each([
  ['16:00', '2026-12-28T20:59:50Z'],
  ['an early close', '2027-11-26T17:59:50Z']
])('a quote that came late does not make it earlier again, at %s', async (_, utc) => {
  // this phone's clock is right, and then 20 s slow: only the review says what time it is there
  for (const behind of [0, 20_000]) {
    vi.setSystemTime(Date.parse(utc) - behind)
    quoteFrom(0, behind)
    h.stored = { createdAt: Date.now() + behind }
    h.prompts = 0
    await tap()
    expect(closePhase.get().kind).toBe('reviewed')
    vi.advanceTimersByTime(9000)
    h.atPrompt = () => {
      vi.advanceTimersByTime(1500)
      quoteFrom(2000, behind)
    }
    await sendClose()
    refused(SAY.closed)
    expect(h.prompts).toBe(1)
    h.atPrompt = undefined
    closeOrderSheet()
  }
})
it('a review whose answer took long is counted from when it was asked for', async () => {
  // made at 15:59:57 by the server, and asked for 5 s before its answer: it can be 16:00:02 there by now
  at('2026-12-28T20:59:50Z')
  h.stored = { createdAt: Date.now() + 7000 }
  h.reviewing = () => vi.advanceTimersByTime(5000)
  await tap()
  refused(SAY.closed)
  expect(h.prompts).toBe(0)
})
it('in time by every reckoning it goes out, also with a late quote', async () => {
  at('2026-12-28T20:59:50Z')
  await tap()
  h.atPrompt = () => {
    vi.advanceTimersByTime(8000)
    quoteFrom(2000)
  }
  await sendClose()
  expect(h.out).toHaveLength(1)
})

it.each([
  ['the weekend', '2026-12-27T15:00:00Z'],
  ['a holiday', '2027-03-26T15:00:00Z'],
  ['after an early close', '2027-11-26T18:30:00Z']
])('is not there on %s: a tap opens nothing', async (_, utc) => {
  at(utc)
  expect(whyNoClose(position())).toBe(SAY.closed)
  await tap()
  expect([orderSheet.get(), h.previews.length]).toEqual([null, 0])
})

it("needs a clock that agrees with the server's: before, at the review, and at the send", async () => {
  noteServerTime(Date.now() + 61_000)
  expect(whyNoClose(position())).toBe(SAY.clock)
  noteServerTime(Date.now())
  // a review from another time than this phone's
  h.stored = { createdAt: Date.now() + 90_000 }
  await tap()
  refused(SAY.clock)
  h.stored = {}
  await tap()
  noteServerTime(Date.now() - 61_000)
  await sendClose()
  refused(SAY.clock)
  expect(h.prompts).toBe(0)
})

it.each<[string, () => void, string]>([
  ['no quote', () => (h.quote = undefined), SAY.quote],
  ['an old quote', () => (h.fresh = false), SAY.quote],
  ['a crossed quote', () => (h.quote = { bid: 2, ask: 1 }), SAY.quote],
  ['no price step', () => (h.resolve = () => ({ symbol: 'NVDA' })), SAY.tick]
])('is not even asked for with %s', async (_, given, why) => {
  given()
  await tap()
  refused(why)
  expect(h.previews).toEqual([])
})

it.each<[string, object, string]>([
  ['an older server that does not say what it does', { effects: undefined }, 'Update the server'],
  ['another order', { request: { legs: [] } }, SAY.review],
  ['one that would start in the next session', { warnings: [{ code: 'tif_next_valid_sesssion', message: 'x' }] }, SAY.nextSession]
])('no Send for a review of %s', async (_, stored, why) => {
  h.stored = stored
  await tap()
  expect(closePhase.get()).toMatchObject({ kind: 'failed', messages: [expect.stringContaining(why)] })
  await sendClose()
  expect([h.prompts, h.out.length]).toEqual([0, 0])
})

it('a prompt that was cancelled sent nothing, and the same review can be signed again', async () => {
  await tap()
  h.atPrompt = () => {
    throw new Error('Cancelled')
  }
  await sendClose()
  expect(closePhase.get()).toMatchObject({ kind: 'reviewed', note: 'Cancelled' })
  h.atPrompt = undefined
  await sendClose()
  expect(h.out.map((o) => o.id)).toEqual(['c1'])
})

it('once sent it is not offered again: while it arrives, while it works, and while nobody knows', async () => {
  await tap()
  await sendClose()
  await settle()
  expect(whyNoClose(position())).toBe(SAY.arriving)
  show([position()], [working])
  expect(whyNoClose(position())).toBe(SAY.working)
  show([position()], [{ ...working, status: 'Cancelled' }])
  expect(whyNoClose(position())).toBeUndefined()

  h.answer = () => {
    throw new RpcError(ERR.connectionLost, 'lost')
  }
  closeOrderSheet()
  await tap()
  await sendClose()
  const lost = intents.get().find((i) => i.id === 'c2')!
  expect(lost.outcome).toBe('unknown')
  expect(whyNoClose(position())).toBe(SAY.unknown)
  // seen, and still not known
  putIntents({ ...lost, acknowledgements: [{ id: 'dev_1', at: Date.now() }] as never })
  expect(whyNoClose(position())).toBe(SAY.unknown)
  expect(h.out).toHaveLength(2)
})

it('leaving the server ends it, also while Face ID is up', async () => {
  await tap()
  h.atPrompt = () => {
    h.serverId = 's2'
    for (const [name, fn] of h.listeners) if (name === 'left') fn()
  }
  await sendClose()
  expect(h.out).toEqual([])
  expect(closePhase.get().kind).toBe('editing')
})

it('its button comes and goes by itself: with an order in the symbol, and when the market closes', async () => {
  const { act, create } = createRequire(new URL('../../desktop/package.json', import.meta.url))('react-test-renderer')
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, IS_REACT_NATIVE_TEST_ENVIRONMENT: true })
  const Row = ({ p }: { p: Position }) => createElement('i', null, useWhyNoClose(p) ?? 'Close')
  let row!: { toJSON(): { children: string[] }; unmount(): void }
  await act(() => void (row = create(createElement(Row, { p: position() }))))
  const says = () => row.toJSON().children[0]
  expect(says()).toBe('Close')
  await act(async () => show([position()], [working]))
  expect(says()).toBe(SAY.working)
  await act(async () => show([position()]))
  expect(says()).toBe('Close')
  // nothing arrives any more, only time passes
  at('2026-12-28T20:59:58Z')
  await act(async () => void vi.advanceTimersByTime(1000))
  expect(says()).toBe('Close')
  await act(async () => void vi.advanceTimersByTime(1000))
  expect(says()).toBe(SAY.closed)
  const timers = vi.getTimerCount()
  await act(async () => row.unmount())
  expect(vi.getTimerCount()).toBe(timers - 1)
})

it.each([
  ['read-only', { status: { env: 'production', api: 'connected', hasCredentials: true, readOnly: true } }],
  ['offline', { state: 'connecting' }],
  ['without a trade key', { tradeKey: 'setup' }],
  ['a device that may not trade', { device: { id: 'dev_1', permissions: ['read', 'preview'] } }],
  ['a device that may not review', { device: { id: 'dev_1', permissions: ['read', 'trade'] } }]
])('is not there %s: a tap opens nothing', async (_, conn) => {
  h.conn = conn
  expect(whyNoClose(position())).toBeTruthy()
  await tap()
  expect(orderSheet.get()).toBeNull()
  expect(h.previews).toEqual([])
})
