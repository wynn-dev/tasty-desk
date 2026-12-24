import { describe, expect, it } from 'bun:test'
import type { IntentBrokerOrder, Order } from '@tasty-desk/core/types'
import { mayWork } from '../src/orders/effects'
import { cancelResultOf, isWorking, type IntentRow } from '../src/orders/intents'
import { fold } from '../src/orders/reconciler'

// Only an order whose last report is complete and undisputed, and that
// tastytrade knows, proves anything: every place in the server that draws such a
// conclusion. Core's and both apps' are in apps/mobile/unit/unconfirmed.test.ts.

type Doubt = { uncertain?: string; notFound?: true }
const row = (status: string, d: Doubt, x: object = {}) => ({ id: '1', status, role: 'target', quantity: 10, ...d, ...x }) as IntentBrokerOrder
const order = (id: string, status: string, x: object = {}) => ({ id, accountNumber: 'A1', status, legs: [{ symbol: 'AAPL', instrumentType: 'Equity', action: 'Buy to Open', quantity: 10, remainingQuantity: 10 }], ...x }) as unknown as Order
/** a cancel whose answer was lost, and what the order then reads */
const lost = (d: Doubt) => {
  const r = { id: 'c', operation: 'cancel', dispatch: 'unknown', account: 'A1', targetOrderId: '1', context: { components: ['1'] } } as unknown as IntentRow
  const { dispatch, broker } = fold(r, [order('1', 'Cancelled', d)], (o) => ({ ...o, ...d }))
  return [dispatch, broker?.cancelResult]
}

const SURFACES: [string, (d: Doubt) => unknown, confirmed: unknown, doubt: unknown][] = [
  ['a cancelled order: the cancel worked', (d) => cancelResultOf([row('Cancelled', d)]), 'cancelled', undefined],
  ['a filled order: it filled before the cancel', (d) => cancelResultOf([row('Filled', d)]), 'filled', undefined],
  ['another order of the group that ended', (d) => cancelResultOf([row('Cancelled', {})], [row('Cancelled', d, { id: '2', role: 'member' })]), 'cancelled', undefined],
  ['a cancelled order: a cancel whose answer was lost went through', lost, ['acknowledged', 'cancelled'], ['unknown', undefined]],
  ['a working order can be cancelled again', (d) => isWorking(row('Live', d)), true, false],
  ["an order in the place of one tastytrade doesn't have: that one ended", (d) => mayWork(order('1', 'Live'), [order('2', 'Live', { replacesOrderId: '1', ...d })], ['1']), false, true]
]

describe('only a confirmed order proves anything', () => {
  it.each(SURFACES)('%s', (_what, says, confirmed, doubt) => {
    expect(says({})).toEqual(confirmed)
    for (const d of [{ uncertain: 'it is for 4 in one and 10 in another' }, { notFound: true as const }]) expect(says(d)).toEqual(doubt)
  })
})
