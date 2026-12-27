// Only an order whose last report is complete and undisputed, and that tastytrade
// knows, proves something about another order or makes a result a success: every
// place in core and both apps that draws such a conclusion, one row each. The
// server's own are in apps/server/tests/unconfirmed.test.ts.
import { bracketExits } from '@tasty-desk/core/brackets'
import { cancelledOrderText } from '@tasty-desk/core/cancels'
import { changedExits, changedLine, followed } from '@tasty-desk/core/changed'
import { orderStatusText } from '@tasty-desk/core/orderStatus'
import { bracketWords } from '@tasty-desk/core/orderWords'
import { replacedText, replacements, workingOrders } from '@tasty-desk/core/replaced'
import type { Order, OrderIntent } from '@tasty-desk/core/types'
import { describe, expect, it, vi } from 'vitest'
import { orderLines } from '../../desktop/src/renderer/src/panels/chart/data'
import { orderResults, verdict } from '../../desktop/src/shared/results'
import { outcomeOf } from '../lib/intents'
import { lineLabel, priceName } from '../lib/orderRows'
import { intentOf } from './intents'

vi.mock('../lib/persist', () => ({ readJson: () => undefined, writeJson: () => {}, stored: (k: string) => k }))

type Doubt = { uncertain?: string; notFound?: true }
const UNCERTAIN = 'it is for 4 in one and 10 in another'

const leg = (action: string, quantity = 10) => ({ symbol: 'AAPL', instrumentType: 'Equity', action, quantity })
const order = (id: string, status: string, x: object = {}) =>
  ({ id, accountNumber: 'SIM0001', status, orderType: 'Limit', price: 300, timeInForce: 'Day', legs: [leg('Buy to Open')], ...x }) as unknown as Order
const row = (id: string, status: string, x: object = {}) => ({ id, status, quantity: 10, ...x })
const sent = (operation: string, orders: object[], x: object = {}) => intentOf({ operation, outcome: 'accepted', broker: { orderId: '1', orders }, ...x } as unknown as Partial<OrderIntent>)

/** a filled entry 1, its take profit 2 and its stop loss 3, which became 4 */
const request = (type: string, action: string) => ({ 'order-type': type, 'time-in-force': 'Day', price: '300', 'stop-trigger': '250', legs: [{ symbol: 'AAPL', 'instrument-type': 'Equity', quantity: 10, action }] })
const bracket = sent('bracket', [row('1', 'Filled')], {
  request: { 'trigger-order': request('Limit', 'Buy to Open'), orders: [request('Limit', 'Sell to Close'), request('Stop', 'Sell to Close')] },
  broker: { orderId: '1', complexOrderId: '9', orders: [row('1', 'Filled')] }
})
const part = (id: string, status: string, x: object = {}) => order(id, status, { complexOrderId: '9', complexOrderTag: id === '1' ? 'OTOCO::trigger-order' : 'OTOCO::order', legs: [leg(id === '1' ? 'Buy to Open' : 'Sell to Close')], ...x })
const stop = { orderType: 'Stop', price: undefined, stopTrigger: 250 }
const exits = (...orders: Order[]) => {
  const { lost, over } = bracketExits(bracket, { orders, intents: [] }, undefined, 1e15)
  return [...lost.map((l) => l.brief), ...(over ? ['over'] : [])]
}
const ENDED = [part('2', 'Rejected'), part('3', 'Rejected', stop)]
const cancelled = (status: string, cancelResult: string | undefined, d: Doubt) => sent('cancel', [row('1', status, d)], { targetOrderId: '1', broker: { cancelResult, orders: [row('1', status, d)] } })
const change = (d: Doubt, status = 'Live') => ({ orders: [order('1', 'Live'), order('2', status, { replacesOrderId: '1', ...d })], intents: [] })

/** the working orders where 4 of the new order filled, and what the old one says. One that tastytrade doesn't have is on no list, only in the change that was sent. */
const partly = (d: Doubt) => {
  const filled = { legs: [{ ...leg('Buy to Open'), filled: 4 }], filledQuantity: 4 }
  const { orders } = change(d)
  const own = sent('replace', [row('2', 'Live', { filledQuantity: 4, ...d })], { targetOrderId: '1', broker: { orderId: '2', orders: [row('2', 'Live', { filledQuantity: 4, ...d })] } })
  const seen = { orders: d.notFound ? [orders[0]!] : [orders[0]!, { ...orders[1]!, ...filled } as Order], intents: [own] }
  return [workingOrders(seen).map((o) => o.id), followed('SIM0001', '1', seen)?.text]
}

// The original receipt still says Live while the account report lacks a status.
const live = sent('place', [row('1', 'Live')], { request: request('Limit', 'Buy to Open'), broker: { orderId: '1', status: 'Live', orders: [row('1', 'Live')] } })
const latest = (d: Doubt) => ({ orders: [order('1', 'Live', { ...d, ...(d.uncertain && { status: undefined }) })], intents: [] })

/** The surface, what it says of a confirmed order, and of one in doubt (or of each doubt where they differ). */
const SURFACES: [string, (d: Doubt) => unknown, confirmed: unknown, uncertain: unknown, notFound?: unknown][] = [
  ['the original Mac ticket', (d) => changedLine(live, latest(d)), undefined,
    { text: 'Sent #1 · Status unknown, unconfirmed', tone: 'wait' }, { text: 'Sent #1 · Live, unconfirmed', tone: 'wait' }],
  ['the original iPhone ticket', (d) => outcomeOf(live, latest(d)),
    { text: 'Sent · order 1', tone: 'ok' }, { text: 'Status unknown, unconfirmed · order 1', tone: 'wait' }, { text: 'Working, unconfirmed · order 1', tone: 'wait' }],
  ['the Mac result after unlocking', (d) => orderResults([{ id: live.id, at: 1, accountNumber: live.accountNumber, intent: live, unseen: true }], new Map(), latest(d).orders)[0]?.text,
    'Sent #1', 'Sent #1 · Status unknown, unconfirmed', 'Sent #1 · Live, unconfirmed'],
  ['the other order in a bracket', (d) => bracketWords(part('2', 'Live'), [part('1', 'Live', d)]),
    'Bracket #9 with #1 BUY OPEN 10 AAPL · LMT 300.00 · DAY', 'Bracket #9 with #1 BUY OPEN 10 AAPL · LMT 300.00 · DAY, unconfirmed'],
  ['the change price button', (d) => priceName(order('1', 'Live', d)),
    'Change price, BUY OPEN 10 AAPL, Limit 300.00, DAY', 'Change price, BUY OPEN 10 AAPL, Limit 300.00, DAY, unconfirmed'],
  ['the original order after a change', (d) => replacedText(order('1', 'Live', d), '2').includes('unconfirmed'), false, true],
  ['the original order in change history', (d) => followed('SIM0001', '1', { orders: [order('1', 'Live', d), order('2', 'Live', { replacesOrderId: '1' })], intents: [] })?.text.includes('unconfirmed'), false, true],
  ['the status, everywhere', (d) => orderStatusText(order('1', 'Filled', d)), 'Filled', 'Filled, unconfirmed'],
  ["a cancel's order", (d) => cancelledOrderText(row('1', 'Filled', { filledQuantity: 6, ...d }) as never), '#1 filled 6 of 10 (Filled)', '#1 filled 6 of 10 (Filled, unconfirmed)'],
  // about another order. One that tastytrade doesn't have took no place: the old order stays, and its line says "change 2 unconfirmed" (`followed`).
  ['a new order that works ended the old one', (d) => replacements(change(d)).successor(order('1', 'Live')), { id: '2', accepted: true }, { id: '2', accepted: false }, undefined],
  ['a new order that was rejected never took its place', (d) => replacements(change(d, 'Rejected')).successor(order('1', 'Live'))?.accepted, undefined, false, undefined],
  ['a new order that ended did take its place', (d) => replacements(change(d, 'Cancelled')).maybeReplacedText(order('1', 'Live')), 'Not known whether it still works: it was changed to #2, which ended', 'Not known whether it still works · change #2 unconfirmed', undefined],
  // what filled of it proves that it was taken on also while its reports disagree, but not once tastytrade has no such order
  ['a new order that filled in part ended the old one', partly, [['2'], 'Working, 4 of 10 filled · order 2 · changed from 1 (end not reported yet)'], [['2'], 'Live, unconfirmed, 4 filled · order 2 · changed from 1 (end not reported yet)'], [['1'], 'Working · order 1 · change 2 unconfirmed']],
  ['a filled exit is why the other one ended', (d) => changedExits(bracket, { orders: [part('1', 'Filled'), part('2', 'Filled', d), part('3', 'Cancelled', stop), part('4', 'Cancelled', { ...stop, stopTrigger: 255, replacesOrderId: '3' })], intents: [] }).map((x) => x.tone), ['ok'], ['bad']],
  ['a filled exit closed the position', (d) => exits(part('1', 'Filled'), part('2', 'Filled', d), part('3', 'Cancelled', stop)), ['over'], ['Take profit not confirmed · #9', 'Stop loss not confirmed · #9']],
  ['of two filled orders one is an exit', (d) => exits(part('1', 'Filled', d), part('5', 'Filled', { replacesOrderId: '1', legs: [leg('Buy to Open')] }), ...ENDED), ['over'], ['No take profit working · #9', 'No stop loss working · #9']],
  ['a working exit protects', (d) => exits(part('1', 'Filled'), part('2', 'Live'), part('3', 'Live', { ...stop, ...d })), [], ['Stop loss not confirmed · #9']],
  // whether a result is a success
  ['a changed order, in the ticket', (d) => changedLine(sent('place', [row('1', 'Cancelled')], { request: request('Limit', 'Buy to Open') }), change(d, 'Filled'))?.tone, 'ok', 'wait'],
  ['a changed order, on the phone', (d) => followed('SIM0001', '1', change(d, 'Filled'))?.tone, 'ok', 'wait'],
  ['a filled order, on the phone', (d) => outcomeOf(sent('place', [row('1', 'Filled', d)])), { text: 'Filled · order 1', tone: 'ok' }, { text: 'Filled, unconfirmed · order 1', tone: 'wait' }],
  ['a sent order, on the phone', (d) => outcomeOf(sent('place', [row('1', 'Live', d)])), { text: 'Sent · order 1', tone: 'ok' }, { text: 'Sent, unconfirmed · order 1', tone: 'wait' }],
  ['a cancel that cancelled, on the phone', (d) => outcomeOf(cancelled('Cancelled', 'cancelled', d)), { text: 'Cancel: cancelled', tone: 'ok' }, { text: 'Cancel: cancelled · #1 Cancelled, unconfirmed', tone: 'wait' }],
  ['a cancel that was asked for, on the phone', (d) => outcomeOf(cancelled('Live', undefined, d)), { text: 'Cancel requested', tone: 'ok' }, { text: 'Cancel requested, unconfirmed', tone: 'wait' }],
  ['what a cancel found filled, on the phone', (d) => outcomeOf(sent('cancel', [], { outcome: 'unknown', broker: { orders: [row('1', 'Filled', { filledQuantity: 6, quantity: undefined, ...d })] } })).text.split(' · ')[1], '#1 filled 6 (Filled)', '#1 filled 6 (Filled, unconfirmed)'],
  ['a sent order, on the Mac', (d) => verdict(sent('place', [row('1', 'Filled', d)])).kind, 'ok', 'warn'],
  ['a cancel, on the Mac', (d) => verdict(cancelled('Cancelled', 'cancelled', d)), { kind: 'ok', text: 'Cancelled' }, { kind: 'warn', text: 'Cancelled, unconfirmed', brief: 'Cancelled', why: ', unconfirmed' }],
  ['its line on the chart, on the Mac', (d) => orderLines([order('1', 'Live', d)], 'AAPL', { canModify: true, readOnly: false, locked: false })[0]!.label, 'LMT', 'LMT, unconfirmed'],
  ['its line on the chart, on the phone', (d) => lineLabel(order('1', 'Live', d)), 'LMT', 'LMT, unconfirmed']
]

describe('only a confirmed order proves anything', () => {
  it.each(SURFACES)('%s', (...row) => {
    const [, says, confirmed, uncertain] = row
    const notFound = row.length > 4 ? row[4] : uncertain
    expect(says({})).toEqual(confirmed)
    expect(says({ uncertain: UNCERTAIN })).toEqual(uncertain)
    expect(says({ notFound: true })).toEqual(notFound)
  })
})
