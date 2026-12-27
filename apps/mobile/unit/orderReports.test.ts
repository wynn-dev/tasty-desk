import { createElement, type ReactNode } from 'react'
import { createRequire } from 'node:module'
import { expect, it, vi } from 'vitest'
import type { Order, OrderIntent, Position } from '@tasty-desk/core/types'
import { fitColumns } from '../lib/chain'
import { ordersForChart } from '../lib/orderRows'
import { noLegReports, legReports, option, neighbor, partialVertical, reports, thenLive } from '../../../packages/core/tests/orderReports'
import { ChangePrice } from '../app/ChangePrice'
import { ChainGrid, useChainMarks } from '../app/chain/Grid'
import { AccountScreen, AccountTitle, Orders } from '../app/Account'
import { account, accountLive } from '../lib/data'
import { intents } from '../lib/intents'

const { renderToStaticMarkup } = createRequire(new URL('../../desktop/package.json', import.meta.url))('react-dom/server')

const permissions = vi.hoisted(() => ({ now: ['modify'], readOnly: false }))

// Render the screen with a paired device, synchronous snapshots and plain swipe controls.
vi.mock('one', () => ({ One: {}, useSystemScheme: () => 'dark' }))
vi.mock('one/ios', () => ({ iOS: { Image: () => null, ContentUnavailableView: () => null, Gauge: () => null, Picker: () => null, Text: () => null } }))
vi.mock('one/ui', () => ({
  Sheet: { Root: 'section', Viewport: 'div', Popup: 'div', Title: 'h2' },
  Scroll: ({ children }: { children: ReactNode }) => children,
  Swipeable: { Root: 'section', Actions: ({ children }: { children: ReactNode }) => createElement('aside', {}, children), Action: ({ children }: { children: string }) => createElement('button', {}, children) }
}))
vi.mock('../lib/persist', () => ({ readJson: () => undefined, stored: (key: string) => key }))
vi.mock('../lib/conn', () => ({ conn: { get: () => ({ pairing: {}, state: 'ready', device: { id: 'dev_1', permissions: permissions.now }, tradeKey: 'ready', status: { hasCredentials: true, api: 'connected', marketData: 'connected', readOnly: permissions.readOnly } }) } }))
vi.mock('../lib/store', async (real) => ({ ...await real(), useStore: (store: { get(): unknown }, select = (x: unknown) => x) => select(store.get()) }))
vi.mock('../lib/orderSheet', () => ({ closeOrderSheet: () => {} }))
vi.mock('../lib/alerts', () => ({ useAlerts: () => [], alertsToShow: () => [], useAlertsLocked: () => null }))
vi.mock('../lib/orderEntry', () => ({}))
vi.mock('../lib/orders', () => ({ bracketMates: () => [], ticketPhase: { get: () => ({ kind: 'editing' }) }, changePhase: { get: () => ({ kind: 'editing' }) } }))
vi.mock('../lib/openContract', () => ({}))
vi.mock('../lib/quotes', () => ({ useQuoteBook: () => ({ quote: () => undefined, fresh: (s: string) => s === 'PRICED' }), useQuote: () => undefined, useFresh: () => false, quoteTick: {}, freshTick: {} }))
vi.mock('../lib/subs', () => ({ useTicks: () => undefined, useQuoteSubs: () => {} }))
vi.mock('../app/SheetBody', () => ({ SheetBody: ({ children }: { children: ReactNode }) => children }))
vi.mock('../app/visible', async () => ({ ScreenShown: (await import('react')).createContext(true), SaysOutcome: () => null, useVisible: () => true }))
vi.mock('../app/PriceBox', () => ({ PriceBox: () => null }))
vi.mock('../app/reserve', () => ({ windowShape: { get: () => null } }))
vi.mock('../app/Page', () => ({ useRail: () => false }))
vi.mock('../app/IntentNotice', () => ({ IntentNotice: ({ testID }: { testID: string }) => testID }))
vi.mock('../app/IntentView', () => ({}))

function screen(...orders: Order[]) {
  account.set({ accounts: [], positions: [], orders })
  return renderToStaticMarkup(createElement(Orders, {}))
}

it('puts unknown sends with Check now above newer pending sends and working orders', () => {
  const action = (id: string, outcome: string) => ({ id, outcome, principal: { kind: 'device', id: 'dev_1' } }) as OrderIntent
  intents.set([action('new', 'pending'), action('check', 'unknown')])
  try {
    expect(screen(neighbor)).toMatch(/intent-check.*intent-new.*data-testid="order-/)
  } finally {
    intents.set([])
  }
})

it('gives the native title the screen name and exact balance, keeping one copy of the figures', () => {
  account.set({
    accountNumber: 'A0001', accounts: [{ accountNumber: 'A0001' }, { accountNumber: 'B0002' }],
    positions: [], orders: [], balances: { netLiq: 1234567.89, cash: 6543 }
  })
  const onDetails = () => {}
  const title = renderToStaticMarkup(createElement(AccountTitle, { room: 266, onDetails }))
  const body = renderToStaticMarkup(createElement(AccountScreen, { inBar: true, details: false, onDetails }))
  expect(title).toContain('aria-label="Portfolio …0001, net liquidation $1,234,567.89, – today')
  expect(title).toContain('>$1,234,568<')
  expect(body).not.toContain('net-liq')
  expect(body).toContain('>$6,543<')
})

it('keeps the four account digits visible when the title drops today or puts the day below the total', () => {
  for (const [netLiq, realizedDayGain] of [[92285, 1707], [1234567, 98765]]) {
    account.set({
      accountNumber: 'A0001', accounts: [{ accountNumber: 'A0001' }, { accountNumber: 'B0002' }],
      positions: [], orders: [], balances: { netLiq }, closedToday: { complete: true, gains: [{ symbol: 'ABC', realizedDayGain }] }
    })
    const title = renderToStaticMarkup(createElement(AccountTitle, { room: 266, onDetails: () => {} }))
    expect(title).toContain('>…0001</span>')
    if (netLiq === 92285) expect(title).not.toContain('>today<')
    else expect(title).toMatch(/>\$1,234,567<.*>\+\$98,765</)
  }
})

it('dims an incomplete profit on both account buttons while the live day result is known', () => {
  const p: Position = { key: 'p', accountNumber: 'one', symbol: 'ABC', underlying: 'ABC', streamerSymbol: 'PRICED', instrumentType: 'Equity', quantity: 10, multiplier: 1, closePrice: 15, dayOpenPrice: 13, realizedDayGain: 0 }
  const onDetails = () => {}
  accountLive.set(true)
  try {
    for (const averageOpenPrice of [undefined, 12]) {
      account.set({ accounts: [], positions: [{ ...p, averageOpenPrice }], orders: [] })
      const title = renderToStaticMarkup(createElement(AccountTitle, { room: 266, onDetails }))
      const body = renderToStaticMarkup(createElement(AccountScreen, { inBar: false, details: false, onDetails }))
      for (const html of [title, body]) {
        expect(html).toMatch(averageOpenPrice ? /<button [^>]*data-testid="day-pl"/ : /<button [^>]*data-testid="day-pl-stale"/)
        expect(html).toMatch(averageOpenPrice ? /class="[^"]*up"[^>]*>\+\$20</ : /class="[^"]*muted"[^>]*>\+\$20</)
      }
    }
  } finally {
    accountLive.set(false)
  }
})

it('shows only the last position size through a fill and waits for the account to confirm it', () => {
  const position: Position = { key: 'held', accountNumber: neighbor.accountNumber, symbol: 'AMD', underlying: 'AMD', instrumentType: 'Equity', quantity: 50, stale: true }
  const fill: Order = { ...neighbor, status: 'Filled', legs: [{ symbol: 'AMD', instrumentType: 'Equity', action: 'Buy to Open', quantity: 5 }] }
  const show = (p: Position) => {
    account.set({ accounts: [], positions: [p], orders: [fill] })
    return renderToStaticMarkup(createElement(AccountScreen, { inBar: false, details: false, onDetails: () => {} }))
  }
  const pending = show(position)
  expect(pending).toContain('AMD, 50 shares, Size unconfirmed, No exits, average –, now –')
  expect(pending).not.toContain('55 shares')
  const confirmed = show({ ...position, stale: false, quantity: 54 })
  expect(confirmed).toContain('AMD, 54 shares, No exits')
  expect(confirmed).not.toContain('Size unconfirmed')
})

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
  if (field === 'order-type') expect(row).toContain('Type unknown')
  if (!working) expect(row).toContain('94.75')
  else {
    if (field === 'time-in-force') expect(row).toContain('TIF UNKNOWN')
    if (field === 'status') expect(row).toContain('Status unknown')
    if (['order-type', 'time-in-force', 'status'].includes(field)) expect(row).toMatch(/disabled=""[^>]*data-testid="price-81"/)
    expect(row).toContain(field === 'price' ? '95.00/limit unknown' : field === 'stop-trigger' ? 'stop unknown/94.50' : '95.00/94.50')
  }
})

it('a working order keeps its Cancel when its last report leaves out whether it can be cancelled', () => {
  expect(screen(thenLive({ cancellable: false }))).not.toContain('>Cancel<')
  expect(screen(thenLive({ cancellable: undefined }))).toContain('>Cancel<')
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
  expect(html).toContain('Working, unconfirmed')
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

it('with orders open, a phone that can send but not cancel says why its buttons are off', () => {
  const why = 'tdsrv devices grant dev_1 modify'
  expect(screen(neighbor)).not.toContain(why)
  permissions.now = ['read', 'preview', 'trade']
  try {
    expect(screen(neighbor)).toContain(why)
    expect(renderToStaticMarkup(createElement(ChangePrice, { order: neighbor }))).toContain(why)
    expect(screen()).not.toContain(why)
  } finally {
    permissions.now = ['modify']
  }
})

it('a phone that can change orders but not review them says why Review change is off', () => {
  const sheet = () => renderToStaticMarkup(createElement(ChangePrice, { order: neighbor }))
  try {
    permissions.now = ['read', 'trade', 'modify']
    const why = 'This device cannot preview orders. On the server: tdsrv devices grant dev_1 preview'
    expect(sheet()).toContain(why)
    permissions.readOnly = true
    expect(sheet()).toContain(why)
    expect(sheet()).not.toContain('Review still works')
    permissions.now = ['read', 'preview', 'trade', 'modify']
    expect(sheet()).toContain('Review still works')
    permissions.readOnly = false
    expect(sheet()).not.toContain('tdsrv devices grant')
  } finally {
    permissions.readOnly = false
    permissions.now = ['modify']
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
const boxes: [number, number][] = []
let strikeAt: number[]
vi.mock('one/gestures', () => ({ Gestures: { tap: () => null }, useGesture: () => null }))
vi.mock('one/values', () => ({ useValue: () => ({}) }))
vi.mock('../lib/analytics', () => ({ spotOf: () => undefined }))
vi.mock('../app/theme', () => ({ useDark: () => true, useGridMode: () => mode, usePalette: () => ({ stale: 'stale', up: 'up', down: 'down' }) }))
vi.mock('../app/grid/openAt', () => ({ useOpenAt: () => ({}) }))
vi.mock('../app/grid/taps', () => ({ useTaps: () => ({}) }))
vi.mock('../app/grid/CanvasGrid', () => ({
  CanvasGrid: ({ overlay, rows, columns }: any) => {
    const xs = [0]
    for (const c of columns) xs.push(xs[xs.length - 1] + c.width)
    const at = columns.findIndex((c: any) => c.id === 'strike')
    strikeAt = [xs[at], xs[at + 1], xs[xs.length - 1]]
    overlay({}, { first: 0, last: rows, rowHeight: 36, top: 0, height: 36 * rows, xs })
    return null
  }
}))
vi.mock('../app/chain/ground', () => ({ SIGMAS: [], useGround: () => ({ current: { zones: [], levels: [] } }) }))
vi.mock('../app/chain/sideChart', () => ({ useSideBars: () => ({}) }))
vi.mock('../app/grid/ink', () => ({
  textWidth: (text: string) => text.length * 5,
  pageWidth: (text: string) => text.length * 5.75,
  rbox: (_: unknown, x: number, _y: number, width: number) => boxes.push([x, x + width]),
  label: (_: unknown, text: string, _x: number, _y: number, color: string) => painted.push([text, color])
}))

const call = 'SPY   270115C00685000'
const put = 'SPY   270115P00685000'

function strike(grid: string, orders: Order[], positions: Position[] = [], rows = [{ strike: 685, call, put }]) {
  mode = grid
  account.set({ accounts: [], positions, orders })
  painted.length = boxes.length = 0
  function Grid() {
    const marks = useChainMarks()
    const fit = fitColumns([], 390, 685, 1, 58)
    return createElement(ChainGrid, { marks, rows, side: 0, foot: 0, draft: { legs: [] }, chain: {}, exp: {}, fit } as never)
  }
  return renderToStaticMarkup(createElement(Grid))
}

it.each([true, false])('both sides of a closing order fit beside the positions on a phone (unconfirmed %s)', (missing) => {
  const legs = [call, put].map((symbol) => ({ symbol, instrumentType: 'Equity Option', quantity: 22, action: symbol === call ? 'Buy to Close' : 'Sell to Close' }))
  const order = { ...neighbor, legs, ...(missing && { status: undefined, uncertain: 'status missing' }) } as Order
  const positions: Position[] = legs.map(({ symbol }) => ({
    key: symbol, symbol, instrumentType: 'Equity Option', accountNumber: neighbor.accountNumber,
    underlying: 'SPY', quantity: symbol === call ? -22 : 22
  }))
  strike('canvas', [order], positions)
  expect(painted.map(([text]) => text)).toEqual(['−22', missing ? '+22?' : '+22', '+22', missing ? '−22?' : '−22'])
  // beside the strike on its own side, over no other mark
  const [x0, x1, end] = strikeAt
  const sorted = boxes.sort(([a], [b]) => a - b)
  expect(sorted).toHaveLength(4)
  for (const [i, [left, right]] of sorted.entries()) {
    expect(left).toBeGreaterThan(i ? sorted[i - 1][1] : 0)
    expect(right).toBeLessThan(end)
    if (i < 2) expect(right).toBeLessThan(x0)
    else expect(left).toBeGreaterThan(x1)
  }
})

it.each(['canvas', 'text'])('the %s chain keeps opposite orders separate and flags only the side in doubt', (grid) => {
  const buy = { ...neighbor, legs: [{ ...neighbor.legs[0], symbol: call, instrumentType: 'Equity Option' }] } as Order
  for (const missing of [true, false]) {
    const html = strike(grid, [partialVertical(missing), buy])
    const sell = missing ? '−1?' : '−1'
    if (grid === 'canvas') expect(painted).toEqual([['+1', 'up'], [sell, missing ? 'stale' : 'down']])
    else {
      expect(html).toContain('chainOrder up">+1</span>')
      expect(html).toContain(`>${sell}</span>`)
      expect(html.match(/unconfirmed/g) ?? []).toHaveLength(missing ? 1 : 0)
    }
  }
})

it.each(['canvas', 'text'])('the %s chain qualifies both counts until the buy leg is reported', (grid) => {
  const rows = [685, 690].map((strike) => ({ strike, call: `SPY   270115C00${strike}000`, put: 'P' + strike }))
  for (const missing of [true, false]) {
    const html = strike(grid, [partialVertical(missing)], [], rows)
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

it('VoiceOver reads a price in the chain with its strike, call or put, and bid or ask', () => {
  const html = strike('text', [])
  for (const [id, name] of [['bid-C', '685 call bid'], ['ask-C', '685 call ask'], ['bid-P', '685 put bid'], ['ask-P', '685 put ask']])
    expect(html).toMatch(new RegExp(`<button[^>]*aria-label="${name} —"[^>]*data-testid="${id}-685"`))
})
