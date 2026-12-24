import { createElement, type ReactNode } from 'react'
import { createRequire } from 'node:module'
import { expect, it, vi } from 'vitest'
import type { Order } from '@tasty-desk/core/types'
import { ordersForChart } from '../lib/orderRows'
import { noLegReports, legReports, option, neighbor, partialVertical, reports } from '../../../packages/core/tests/orderReports'
import { ChangePrice } from '../app/ChangePrice'
import { ChainGrid } from '../app/chain/Grid'
import { Orders } from '../app/Account'
import { account } from '../lib/data'

const { renderToStaticMarkup } = createRequire(new URL('../../desktop/package.json', import.meta.url))('react-dom/server')

// Render the screen with a paired device, synchronous snapshots and plain swipe controls.
vi.mock('one', () => ({ One: {} }))
vi.mock('one/ui', () => ({
  Sheet: { Root: 'section', Viewport: 'div', Popup: 'div' },
  Scroll: ({ children }: { children: ReactNode }) => children,
  Swipeable: { Root: 'section', Actions: 'aside', Action: ({ children }: { children: string }) => createElement('button', {}, children) }
}))
vi.mock('../lib/persist', () => ({ readJson: () => undefined, stored: (key: string) => key }))
vi.mock('../lib/conn', () => ({ conn: { get: () => ({ pairing: {}, state: 'ready', device: { permissions: ['modify'] }, tradeKey: 'ready' }) } }))
vi.mock('../lib/store', async (real) => ({ ...await real(), useStore: (store: { get(): unknown }, select = (x: unknown) => x) => select(store.get()) }))
vi.mock('../lib/orderSheet', () => ({ closeOrderSheet: () => {} }))
vi.mock('../lib/orders', () => ({ bracketMates: () => [], changePhase: { get: () => ({ kind: 'editing' }) } }))
vi.mock('../lib/openContract', () => ({}))
vi.mock('../lib/quotes', () => ({ useQuote: () => undefined, useFresh: () => false, quoteTick: {}, freshTick: {} }))
vi.mock('../lib/subs', () => ({ useTicks: () => undefined }))
vi.mock('../app/SheetBody', () => ({ SheetBody: ({ children }: { children: ReactNode }) => children, SheetTitle: 'h2' }))
vi.mock('../app/PriceBox', () => ({ PriceBox: () => null }))
vi.mock('../app/reserve', () => ({ windowShape: { get: () => null } }))
vi.mock('../app/IntentNotice', () => ({}))
vi.mock('../app/IntentView', () => ({}))

function screen(...orders: Order[]) {
  account.set({ accounts: [], positions: [], orders })
  return renderToStaticMarkup(createElement(Orders, {}))
}

it.each(reports)('$status order with $field $how leaves both rows intact', ({ working, field, order }) => {
  const complete = screen(neighbor).match(/<section>.*?<\/section>/)![0]
  const html = screen(order, neighbor)
  expect(html).toContain(complete)
  expect(complete).toContain('>Cancel<')
  const row = html.replace(complete, '')
  expect(row).toContain('#81')
  expect(row).toContain(working ? '5 AMD' : '10 AMD')
  expect(row).not.toMatch(/undefined|null|NaN|\[object|MKT/)
  expect(row.includes('>Cancel<')).toBe(working && field !== 'cancellable')
  if (field === 'order-type') expect(row).toContain('TYPE UNKNOWN')
  if (!working) expect(row).toContain('94.75')
  else {
    if (field === 'time-in-force') expect(row).toContain('TIF UNKNOWN')
    if (field === 'status') expect(row).toContain('Status unknown')
    if (['order-type', 'time-in-force', 'status'].includes(field)) expect(row).toMatch(/disabled=""[^>]*data-testid="price-81"/)
    expect(row).toContain(field === 'price' ? '95.00/limit unknown' : field === 'stop-trigger' ? 'stop unknown/94.50' : '95.00/94.50')
  }
})

it.each(legReports)('first report with $field $how leaves the other row and chart line alone', ({ field, order, other }) => {
  const complete = screen(other).match(/<section>.*?<\/section>/)![0]
  const html = screen(order, other)
  expect(html).toContain(complete)
  const row = html.replace(complete, '')
  expect(row).toContain('#81')
  expect(row).toContain('>Cancel<')
  expect(row).toContain(field.includes('action') ? '? 2' : 'BUY OPEN 2')
  expect(row).toContain(field.includes('symbol') ? 'another leg' : 'SPY')
  expect(row).not.toMatch(/undefined|NaN|SELL/)
  expect(ordersForChart([order, other], option)).toEqual([other])
})

it.each(noLegReports)('legs $how on first report, replacement $replacement, keeps both cancels', ({ order, other, replacement }) => {
  const html = screen(order, other)
  expect(html).toContain('#81')
  expect(html).toContain('(legs unknown)')
  expect(html).toContain('Live, unconfirmed')
  expect(html).toContain('#80')
  expect(html.match(/>Cancel</g)).toHaveLength(2)
  if (replacement) expect(html).toContain('change #81 unconfirmed')
  else expect(html).toContain(screen(other).match(/<section>.*?<\/section>/)![0])
})

it('a chart line restored from an earlier report stays read-only', () => {
  const known = { symbol: 'INTC', action: 'Buy to Open', quantity: 1, instrumentType: 'Equity' } as const
  for (const legs of [[], [{ ...known, action: undefined }]]) {
    const order = { ...neighbor, legs, missingLegs: [known] }
    expect(ordersForChart([order], 'INTC')).toMatchObject([{ editable: false, legs: [known] }])
  }
})

it('the change sheet and its price button identify the unconfirmed leg counts before review', () => {
  for (const missing of [true, false]) {
    const order = partialVertical(missing)
    const row = screen(order)
    const sheet = renderToStaticMarkup(createElement(ChangePrice, { order }))
    expect(sheet).toContain(`SELL OPEN 1 SPY 01/15/27 685C / BUY OPEN ${missing ? 2 : 1} SPY 01/15/27 690C`)
    expect(sheet.includes('unconfirmed')).toBe(missing)
    expect(row.match(/aria-label="Change price,[^"]+"/)?.[0].includes('unconfirmed')).toBe(missing)
  }
})

let mode: string
const painted: [string, string][] = []
vi.mock('one/gestures', () => ({ Gestures: { tap: () => null }, useGesture: () => null }))
vi.mock('one/values', () => ({ useValue: () => ({}) }))
vi.mock('../lib/analytics', () => ({ spotOf: () => undefined }))
vi.mock('../app/theme', () => ({ useGridMode: () => mode, usePalette: () => ({ stale: 'stale', up: 'up', down: 'down' }) }))
vi.mock('../app/grid/openAt', () => ({ useOpenAt: () => ({}) }))
vi.mock('../app/grid/taps', () => ({ useTaps: () => ({}) }))
vi.mock('../app/grid/CanvasGrid', () => ({
  CanvasGrid: ({ overlay, rows }: any) => {
    overlay({}, { first: 0, last: rows, rowHeight: 36, top: 0, xs: [0] })
    return null
  }
}))
vi.mock('../app/grid/ink', () => ({ textWidth: () => 10, rbox: () => {}, label: (_: unknown, text: string, _x: number, _y: number, color: string) => painted.push([text, color]) }))

it.each(['canvas', 'text'])('the %s chain qualifies both counts until the buy leg is reported', (grid) => {
  mode = grid
  const rows = [685, 690].map((strike) => ({ strike, call: `SPY   270115C00${strike}000`, put: 'P' + strike }))
  for (const missing of [true, false]) {
    account.set({ accounts: [], positions: [], orders: [partialVertical(missing)] })
    painted.length = 0
    const html = renderToStaticMarkup(createElement(ChainGrid, { rows, tail: 0, draft: { legs: [] }, chain: {}, exp: {}, fit: { side: [], strikeWidth: 70, zoom: 1 } } as never))
    const expected = missing ? [['−1?', 'stale'], ['+2?', 'stale']] : [['−1', 'down'], ['+1', 'up']]
    if (grid === 'canvas') expect(painted).toEqual(expected)
    else {
      for (const [label, color] of expected) {
        expect(html).toContain(`chainMark chainOrder ${color}`)
        expect(html).toContain(`>${label}</span>`)
      }
      expect(html.match(/aria-label="[^"]*unconfirmed[^"]*"/g) ?? []).toHaveLength(missing ? 2 : 0)
    }
  }
})
