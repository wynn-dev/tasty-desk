import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import { orderLines } from '../src/renderer/src/panels/chart/data'
import { noLegReports, legReports, option, neighbor, reports, thenLive } from '../../../packages/core/tests/orderReports'
import { Orders } from '../src/renderer/src/panels/Orders'
import type { Order } from '../src/shared/types'

let orders: Order[]
vi.hoisted(() => vi.stubGlobal('window', { addEventListener: () => {}, tasty: { on: () => {} } }))
vi.mock('../src/renderer/src/store/app', () => ({
  useAccount: () => ({ orders }), useStatus: () => null, useIntents: () => new Map(), useSettings: () => ({}), useLacks: () => false,
  useOffline: () => undefined, useStop: () => undefined, useDraft: () => undefined, useLinked: () => undefined, showOrdersBox: { use: () => null }
}))

/** The row of each, wherever the list puts it. */
function rows(...list: Order[]): string[] {
  orders = list
  const html = renderToStaticMarkup(createElement(Orders, { params: { kind: 'orders', filter: 'all', link: 'none' }, update: vi.fn(), setTitle: vi.fn() }))
  const drawn = html.split('<tbody>')[1].split('</tbody>')[0].match(/<tr .*?<\/tr>/g) ?? []
  return list.map((o) => drawn.find((row) => row.includes(`data-key="${o.accountNumber}:${o.id}"`))!)
}

it.each(reports)('$status order with $field $how leaves both rows intact', ({ working, field, order }) => {
  const [complete] = rows(neighbor)
  const [row, other] = rows(order, neighbor)
  expect(other).toBe(complete)
  expect(other).toContain('Cancel</button>')
  expect(row).toContain('#81')
  expect(row).toContain(working ? '5 of 10 AMD' : '10 AMD')
  expect(row).toContain('94.75')
  expect(row).not.toMatch(/undefined|null|NaN|\[object|MKT/)
  expect(row.includes('Cancel</button>')).toBe(working && field !== 'cancellable')
  if (['order-type', 'time-in-force', 'status'].includes(field)) expect(row).not.toContain('clickable')
  if (field === 'order-type' || field === 'time-in-force') expect(row).toContain('>Unknown')
  if (field === 'status' && working) expect(row).toContain('Status unknown')
  if (field === 'price') expect(row).toContain('limit unknown')
  if (field === 'stop-trigger') expect(row).toContain('stop unknown')
})

it('a working order keeps its Cancel when its last report leaves out whether it can be cancelled', () => {
  const said = thenLive({ cancellable: false })
  const leftOut = thenLive({ cancellable: undefined })
  expect(rows(said)[0]).not.toContain('Cancel</button>')
  expect(rows(leftOut)[0]).toContain('Cancel</button>')
  const line = (o: Order) => orderLines([o], option, { canModify: true, readOnly: false, locked: false })[0]
  expect(line(said)).toMatchObject({ id: '84', cancellable: false })
  expect(line(leftOut)).toMatchObject({ id: '84', cancellable: true })
})

it.each(legReports)('first report with $field $how leaves the other row and chart line alone', ({ field, order, other }) => {
  const [row, complete] = rows(order, other)
  expect(complete).toBe(rows(other)[0])
  expect(row).toContain('#81')
  expect(row).toContain('Cancel</button>')
  expect(row).toContain(field.includes('action') ? '>?</span>' : 'Buy to Open')
  expect(row).toContain(field.includes('symbol') ? 'another leg' : 'SPY')
  expect(row).not.toMatch(/clickable|undefined|NaN|Sell/)
  const lines = (...orders: Order[]) => orderLines(orders, option, { canModify: true, readOnly: false, locked: false })
  expect(lines(order, other)).toEqual(lines(other))
  expect(lines(other)[0]).toMatchObject({ id: '80', side: 'buy', draggable: true })
})

it.each(noLegReports)('legs $how on first report, replacement $replacement, keeps both cancels', ({ order, other, replacement }) => {
  const [row, original] = rows(order, other)
  expect(row).toContain('#81')
  expect(row).toContain('(legs unknown)</td>')
  expect(row).toContain('Cancel (legs unknown)')
  expect(row).toContain('Live, unconfirmed')
  expect(row).toContain('Cancel</button>')
  expect(original).toContain('#80')
  expect(original).toContain('Cancel</button>')
  if (replacement) expect(original).toContain('change #81 unconfirmed')
  else expect(original).toBe(rows(other)[0])
})
