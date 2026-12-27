// What was just done is said where the symbol stands, and is never in the way of
// a finger: a tap on it changes the symbol, a swipe goes to the next at once.
import { createElement } from 'react'
import { createRequire } from 'node:module'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { SaidInBar } from '../app/SaidInBar'
import { SymbolBar } from '../app/SymbolBar'
import { barTakes, sayInBar } from '../lib/barTakes'
import { watchlists } from '../lib/data'
import { barSheet } from '../lib/nav'
import { ui } from '../lib/state'

const { act, create } = createRequire(new URL('../../desktop/package.json', import.meta.url))('react-test-renderer')
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, IS_REACT_NATIVE_TEST_ENVIRONMENT: true })

const finger = vi.hoisted(() => ({ plan: undefined as unknown as { onPointers(e: unknown, control: unknown): void } }))
vi.mock('one', () => ({
  One: { AppState: { current: () => 'active', subscribe: () => () => {} }, Keyboard: { dismiss() {}, onEvent: () => () => {} } },
  getSystemScheme: () => 'dark',
  onUserSchemeChange: () => () => {}
}))
vi.mock('one/ui', () => ({ Menu: { Root: 'div', Trigger: 'div', Popup: () => null } }))
vi.mock('one/ios', () => ({ iOS: { Image: 'i' } }))
vi.mock('one/gestures', () => ({ Gestures: { pan: (o: unknown) => o }, useGesture: (plan: typeof finger.plan) => ((finger.plan = plan), () => {}) }))
vi.mock('../app/theme', () => ({ useDark: () => true }))
vi.mock('../app/styles', () => ({}))
vi.mock('../app/bits', () => ({ EnvTag: () => null }))
vi.mock('../app/Busy', () => ({ Busy: () => null }))
vi.mock('../app/size', () => ({ useSize: () => ({ w: 362, h: 52 }) }))
vi.mock('../lib/persist', () => ({ readJson: () => undefined, writeJson() {}, stored: (k: string) => k }))
vi.mock('../lib/haptics', () => ({ haptic: { tap() {}, warn() {}, select() {} } }))
vi.mock('../lib/analytics', () => ({ useMetrics: () => undefined, useSpot: () => undefined }))
vi.mock('../lib/intervals', () => ({ INTERVALS: [], setInterval() {}, useInterval: () => '1D' }))
vi.mock('../lib/quotes', () => ({ useQuote: () => undefined, useFresh: () => true, getQuote: () => undefined, isFresh: () => false, quoteTick: {}, freshTick: {} }))
vi.mock('../lib/subs', () => ({ useQuoteSubs() {}, useNetPrices: () => undefined }))
vi.mock('../lib/conn', async () => ({
  APP_VERSION: '0',
  conn: (await import('../lib/store')).createStore({ pairing: {}, state: 'ready', tradeKey: 'ready', device: { id: 'd', permissions: ['read', 'preview', 'trade', 'modify'] }, status: { env: 'mock', api: 'connected', marketData: 'connected', hasCredentials: true } }),
  onServer() {},
  call: async () => []
}))

interface Node {
  type: unknown
  props: Record<string, any>
}
let screen: { root: { findAll(is: (n: Node) => boolean): Node[] }; unmount(): void }
const button = (id: string) => screen.root.findAll((x) => x.type === 'button' && x.props['data-testid'] === id)[0]?.props
const touch = (phase: string, x: number) => act(async () => finger.plan.onPointers({ phase, changed: [{ x, y: 20 }] }, { activate() {}, end() {} }))
const undo = vi.fn()
const symbol = (s: string) => ({ symbol: s, instrumentType: 'Equity' as const, streamerSymbol: s })

beforeEach(async () => {
  undo.mockClear()
  barSheet.set(null)
  watchlists.set({ rev: 1, lists: [{ name: 'Main', items: [symbol('SPY'), symbol('QQQ')] }] } as never)
  ui.set((s) => ({ ...s, symbol: symbol('SPY'), watchlist: 'Main', chartFullscreen: false }))
  // the stores tell of a change a moment later
  await Promise.resolve()
  sayInBar(createElement(SaidInBar, { title: 'Alert set at 90.00', more: '4.20 below the price', undo }))
  await act(async () => void (screen = create(createElement(SymbolBar))))
})
afterEach(async () => {
  await act(async () => (screen.unmount(), sayInBar(null)))
})

it('has the words and Undo in place of the symbol', async () => {
  expect(button('symbol-strip')).toBeUndefined()
  expect(button('alert-set')!['aria-label']).toBe('Alert set at 90.00, 4.20 below the price. Change symbol')
  await act(async () => button('alert-undo')!.onClick())
  expect(undo).toHaveBeenCalledOnce()
})

it('a tap on the words opens the search, and they are gone', async () => {
  await act(async () => button('alert-set')!.onClick())
  expect(barSheet.get()).toBe('find')
  expect(barTakes.get().alert).toBeUndefined()
})

it('a swipe over the words goes to the next symbol in the same movement', async () => {
  await touch('down', 200)
  await touch('move', 170)
  // the words are gone and the symbol it would go to stands there
  expect(button('alert-set')).toBeUndefined()
  expect(button('symbol-strip')!['aria-label']).toContain('QQQ')
  await touch('up', 170)
  expect(ui.get().symbol.symbol).toBe('QQQ')
})
