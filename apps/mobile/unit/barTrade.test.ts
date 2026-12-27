// The button beside the symbol opens the order that was started, whatever the
// bar shows: it says Trade only where it opens the instrument beside it.
import { createElement, type ReactNode } from 'react'
import { createRequire } from 'node:module'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Instrument } from '@tasty-desk/core/types'
import { LegsBar, useLegsBar } from '../app/chain/LegsBar'
import { useStrategies } from '../app/chain/Strategies'
import { SymbolBar } from '../app/SymbolBar'
import { barTakes } from '../lib/barTakes'
import { conn } from '../lib/conn'
import '../lib/followSymbol'
import { ticketOpen } from '../lib/nav'
import { ticketPhase } from '../lib/orders'
import { startOrder, tapStrike, undoNewOrder } from '../lib/staging'
import { ticket, ui } from '../lib/state'
import { draftOf, type TicketDraft } from '../lib/ticket'

const { act, create } = createRequire(new URL('../../desktop/package.json', import.meta.url))('react-test-renderer')
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, IS_REACT_NATIVE_TEST_ENVIRONMENT: true })

const all = ['read', 'preview', 'trade', 'modify']
const ready = vi.hoisted(() => (permissions: string[], readOnly = false) => ({ pairing: {}, state: 'ready', tradeKey: 'ready', device: { id: 'dev_1', permissions }, status: { env: 'mock', api: 'connected', marketData: 'connected', hasCredentials: true, readOnly } }))

vi.mock('one', () => ({
  One: { AppState: { current: () => 'active', subscribe: () => () => {} }, Keyboard: { dismiss() {}, onEvent: () => () => {} } },
  getSystemScheme: () => 'dark',
  onUserSchemeChange: () => () => {}
}))
vi.mock('one/ui', () => ({ Menu: { Root: 'div', Trigger: 'div', Popup: () => null } }))
vi.mock('one/ios', () => ({ iOS: { Image: 'i' } }))
vi.mock('one/gestures', () => ({ Gestures: { pan: () => ({}) }, useGesture: () => () => {} }))
vi.mock('../app/theme', () => ({ useDark: () => true }))
vi.mock('../app/styles', () => ({}))
vi.mock('../app/bits', () => ({ EnvTag: () => null }))
vi.mock('../app/Busy', () => ({ Busy: () => null }))
vi.mock('../app/size', () => ({ useSize: () => ({ w: 0, h: 0 }) }))
vi.mock('../lib/persist', () => ({ readJson: () => undefined, writeJson() {}, stored: (k: string) => k }))
vi.mock('../lib/haptics', () => ({ haptic: { tap() {}, warn() {}, select() {} } }))
vi.mock('../lib/analytics', () => ({ useMetrics: () => undefined, useSpot: () => undefined }))
vi.mock('../lib/intervals', () => ({ INTERVALS: [], setInterval() {}, useInterval: () => '1D' }))
vi.mock('../lib/quotes', async () => {
  const { createStore } = await import('../lib/store')
  return { useQuote: () => undefined, useFresh: () => true, getQuote: () => undefined, isFresh: () => false, quoteTick: createStore(0), freshTick: createStore(0) }
})
vi.mock('../lib/subs', () => ({ useQuoteSubs() {}, useNetPrices: () => undefined }))
vi.mock('../lib/conn', async () => ({ APP_VERSION: '0', conn: (await import('../lib/store')).createStore(ready(['read', 'preview', 'trade', 'modify'])), onServer() {}, call: async () => [] }))

const SPY: Instrument = { symbol: 'SPY', instrumentType: 'Equity', streamerSymbol: 'SPY' }
const QQQ: Instrument = { symbol: 'QQQ', instrumentType: 'Equity', streamerSymbol: 'QQQ' }
const option = (strike: number): Instrument => ({ symbol: `SPY   270108C00${strike}000`, instrumentType: 'Equity Option', streamerSymbol: `.SPY270108C${strike}`, underlying: 'SPY' })
const order = (...legs: Instrument[]) => ticket.set(draftOf(legs.map((instrument, i) => ({ instrument, side: i ? 'sell' : 'buy', ratio: 1 }))))

interface Node {
  type: unknown
  props: Record<string, any>
}
let screen: { root: { findAll(is: (n: Node) => boolean): Node[] }; toJSON(): unknown; unmount(): void } | undefined
const show = (what: ReactNode = createElement(SymbolBar)) => act(async () => void (screen = create(what)))
const button = (id = 'bar-trade') => screen!.root.findAll((x) => x.type === 'button' && x.props['data-testid'] === id)[0]?.props
const says = (text: string) => JSON.stringify(screen!.toJSON()).includes(text)

beforeEach(() => {
  conn.set(ready(all) as never)
  ui.set((s) => ({ ...s, symbol: SPY, contract: undefined }))
  ticketPhase.set({ kind: 'editing' })
  barTakes.set({})
  ticketOpen.set(false)
  order()
})
afterEach(async () => {
  await act(async () => screen?.unmount())
  screen = undefined
})

describe('the button of the bar', () => {
  it('is Trade while nothing is written, and for an order of the symbol beside it', async () => {
    await show()
    expect(button()).toMatchObject({ children: 'Trade', 'aria-label': undefined })
    await act(async () => order(SPY))
    expect(button()).toMatchObject({ children: 'Trade', 'aria-label': undefined })
  })

  it.each([
    ['another symbol', [QQQ], 'Resume order, QQQ'],
    ['an option, beside the price of its stock', [option(685)], 'Resume order, SPY 685 call'],
    ['several legs', [option(685), option(690)], 'Resume order, SPY call spread']
  ])('is Resume for an order of %s, says which, and still opens it', async (_, legs, name) => {
    order(...legs)
    const written = ticket.get()
    await show()
    expect(button()).toMatchObject({ children: 'Resume', 'aria-label': name })
    await act(async () => button().onClick())
    expect(ticketOpen.get()).toBe(true)
    expect(ticket.get()).toBe(written)
  })

  it('is Resume for an option that was tapped, which the ticket offers still', async () => {
    ui.set((s) => ({ ...s, contract: option(685) }))
    await show()
    expect(button()).toMatchObject({ children: 'Resume', 'aria-label': 'Resume order, SPY 685 call' })
  })

  it('is Trade after that order went out: the ticket starts with the symbol then', async () => {
    order(QQQ)
    ticketPhase.set({ kind: 'sent', intent: { outcome: 'accepted' } } as never)
    await show()
    expect(button().children).toBe('Trade')
  })

  it('stays Trade on Options, where the bar shows the legs it opens', async () => {
    order(option(685))
    barTakes.set({ legs: createElement(LegsBar) })
    await show()
    expect(button()).toBeUndefined()
    expect(button('open-ticket').children).toBe('Trade')
    expect(says('Resume')).toBe(false)
  })

  it('is Read only before anything else: on a read-only server', async () => {
    conn.set(ready(all, true) as never)
    order(option(685))
    await show()
    expect(button()).toBeUndefined()
    expect(says('Read only')).toBe(true)
  })

  it('is Read only on a phone that may not even preview, and says no more on one that may not trade', async () => {
    order(option(685))
    conn.set(ready(['read']) as never)
    await show()
    expect(button()).toBeUndefined()
    expect(says('Read only')).toBe(true)
    await act(async () => conn.set(ready(['read', 'preview']) as never))
    expect(button().children).toBe('Trade')
    expect(says('Read only')).toBe(false)
  })
})

describe('the bar on Options says what its button opens', () => {
  const AMZN: Instrument = { symbol: 'AMZN', instrumentType: 'Equity', streamerSymbol: 'AMZN' }
  const PUT: Instrument = { symbol: 'NVDA  270115P00180000', instrumentType: 'Equity Option', streamerSymbol: '.NVDA270115P180', underlying: 'NVDA', multiplier: 100 }
  /** what "Close 2" fills in */
  const close2 = (): TicketDraft => ({ ...draftOf([{ instrument: PUT, side: 'buy', ratio: 1 }]), quantity: 2, closes: true, limit: 3.75, offered: undefined })
  let menu: string[] = []
  const Options = () => {
    useLegsBar(true)
    menu = useStrategies({ und: AMZN }).legs.map((c) => c.label)
    return createElement(SymbolBar)
  }
  const follow = (symbol: Instrument, contract?: Instrument) => ui.set((s) => ({ ...s, symbol, contract }))
  const sent = (outcome: string) => ticketPhase.set({ kind: 'sent', intent: { outcome } } as never)

  it('an order that went out is not there any more: the bar is the symbol\'s, and opens that', async () => {
    ticket.set(close2())
    sent('accepted')
    follow(AMZN)
    await show(createElement(Options))
    expect(button('open-ticket')).toBeUndefined()
    expect(says('180')).toBe(false)
    expect(menu).toEqual(['Pick several legs'])
    expect(button()).toMatchObject({ children: 'Trade' })
    await act(async () => button().onClick())
    expect(ticket.get().legs).toMatchObject([{ instrument: AMZN }])
  })

  it('it goes the moment it is sent', async () => {
    ticket.set(close2())
    follow(AMZN)
    await show(createElement(Options))
    expect(button('open-ticket')).toBeDefined()
    await act(async () => sent('accepted'))
    expect(button('open-ticket')).toBeUndefined()
    expect(button()).toMatchObject({ children: 'Trade' })
  })

  const NVDA: Instrument = { symbol: 'NVDA', instrumentType: 'Equity', streamerSymbol: 'NVDA' }
  const PUT170 = { ...PUT, symbol: 'NVDA  270115P00170000', streamerSymbol: '.NVDA270115P170' }
  it.each([
    ['a put that was bought', [{ instrument: PUT, side: 'buy' as const, ratio: 1 }]],
    ['a put that was sold', [{ instrument: PUT, side: 'sell' as const, ratio: 1 }]],
    ['a spread', [{ instrument: PUT, side: 'buy' as const, ratio: 1 }, { instrument: PUT170, side: 'sell' as const, ratio: 1 }]]
  ])('%s goes too while its own symbol stays, and a strike tapped then joins nothing', async (_, legs) => {
    ticket.set(draftOf(legs))
    follow(NVDA)
    await show(createElement(Options))
    expect(button('open-ticket').children).toBe('Trade')
    await act(async () => sent('accepted'))
    expect(button('open-ticket')).toBeUndefined()
    const next = { ...PUT, symbol: 'NVDA  270115P00160000', streamerSymbol: '.NVDA270115P160' }
    await act(async () => tapStrike(next, 'sell', true))
    expect(ticket.get().legs).toMatchObject([{ instrument: next, side: 'sell' }])
    expect(says('Sell 160 put')).toBe(true)
    await act(async () => button('open-ticket').onClick())
    expect(ticket.get().legs).toMatchObject([{ instrument: next, side: 'sell' }])
  })

  it('an order that waited behind the one that went out can still be brought back', async () => {
    const waits = close2()
    ticket.set(waits)
    follow(AMZN)
    await act(async () => startOrder(AMZN, 'buy', 100))
    sent('accepted')
    await show(createElement(Options))
    expect(button('open-ticket')).toBeUndefined()
    expect(menu).toContain('Undo new order')
    await act(async () => undoNewOrder())
    expect(ticket.get()).toBe(waits)
    expect(button('open-ticket').children).toBe('Resume')
  })

  it.each(['open-ticket', 'staged-count'])('one that waits names its own symbol, and %s opens it as it was: size, price and that it is a close', async (id) => {
    const waits = close2()
    ticket.set(waits)
    follow(AMZN)
    await show(createElement(Options))
    expect(says('NVDA buy 2 × 180 put')).toBe(true)
    expect(button('open-ticket').children).toBe('Resume')
    await act(async () => button(id).onClick())
    expect(ticketOpen.get()).toBe(true)
    expect(ticket.get()).toBe(waits)
  })

  it.each(['refused', 'rejected', 'reviewed', 'pending', 'unknown'])('one that was not taken, or whose fate nobody knows yet (%s), is still what it opens', async (outcome) => {
    const waits = close2()
    ticket.set(waits)
    sent(outcome)
    follow(AMZN)
    await show(createElement(Options))
    await act(async () => button('open-ticket').onClick())
    expect(ticket.get()).toBe(waits)
  })

  it('an option tapped after an order went out is what the ticket offers, never the order that was sent', async () => {
    ticket.set(close2())
    sent('accepted')
    follow(NVDA, PUT170)
    await show(createElement(Options))
    expect(button()).toMatchObject({ children: 'Resume', 'aria-label': 'Resume order, NVDA 170 put' })
    await act(async () => button().onClick())
    expect([ticketOpen.get(), ticket.get().legs, ticketPhase.get().kind]).toEqual([true, [], 'editing'])
  })
})
