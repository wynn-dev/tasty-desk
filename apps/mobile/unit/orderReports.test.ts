import { createElement } from 'react'
import { createRequire } from 'node:module'
import { expect, it, vi } from 'vitest'
import type { Order } from '@tasty-desk/core/types'
import { ordersForChart } from '../lib/orderRows'
import { noLegReports, legReports, option, neighbor, reports } from '../../../packages/core/tests/orderReports'
import { Orders } from '../app/Account'
import { account } from '../lib/data'

const { renderToStaticMarkup } = createRequire(new URL('../../desktop/package.json', import.meta.url))('react-dom/server')

// Render the screen with a paired device, synchronous snapshots and plain swipe controls.
vi.mock('one', () => ({ One: {} }))
vi.mock('one/ui', () => ({ Swipeable: { Root: 'section', Actions: 'aside', Action: ({ children }: { children: string }) => createElement('button', {}, children) } }))
vi.mock('../lib/persist', () => ({ readJson: () => undefined, stored: (key: string) => key }))
vi.mock('../lib/conn', () => ({ conn: { get: () => ({ pairing: {}, state: 'ready', device: { permissions: ['modify'] }, tradeKey: 'ready' }) } }))
vi.mock('../lib/store', async (real) => ({ ...await real(), useStore: (store: { get(): unknown }, select = (x: unknown) => x) => select(store.get()) }))
vi.mock('../lib/orderSheet', () => ({}))
vi.mock('../lib/orders', () => ({ bracketMates: () => [] }))
vi.mock('../lib/openContract', () => ({}))
vi.mock('../lib/quotes', () => ({}))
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
