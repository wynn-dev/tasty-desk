import { describe, expect, it } from 'vitest'
import { bracketExits, bracketFacts } from '../src/brackets'
import type { IntentBrokerOrder, Order, OrderIntent } from '../src/types'

// A bracket of 10: entry 1, take profit 2, stop loss 3.
type Row = Partial<IntentBrokerOrder>
const row = (id: string, status: string, extra: Row = {}): IntentBrokerOrder => ({ id, status, role: id === '1' ? 'trigger' : 'exit', quantity: 10, filledQuantity: status === 'Filled' ? 10 : undefined, updatedAt: 5, ...extra })
const limit = { 'order-type': 'Limit' }
const stop = { 'order-type': 'Stop' }
const bracket = (orders: IntentBrokerOrder[], request: object[] = [limit, stop]) =>
  ({ id: 'b', operation: 'bracket', outcome: 'accepted', accountNumber: 'A1', env: 'mock', createdAt: 1, updatedAt: 5, request: { orders: request }, broker: { orderId: '1', complexOrderId: '50', orders } }) as unknown as OrderIntent
const inAccount = (id: string, orderType: string, extra: Partial<Order> = {}) =>
  ({ id, accountNumber: 'A1', status: 'Live', orderType, complexOrderId: '50', complexOrderTag: id === '1' ? 'OTOCO::trigger-order' : 'OTOCO::order', legs: [{ action: id === '1' ? 'Buy to Open' : 'Sell to Close', quantity: 10 }], ...extra }) as unknown as Order
const account = [inAccount('1', 'Limit'), inAccount('2', 'Limit'), inAccount('3', 'Stop')]
const action = (operation: string, extra: object) => ({ id: `${operation}-1`, operation, outcome: 'accepted', accountNumber: 'A1', env: 'mock', createdAt: 2, ...extra }) as unknown as OrderIntent
const look = (i: OrderIntent, intents: OrderIntent[] = [], orders = account) => bracketExits(i, bracketFacts(i, { orders, intents }))
const said = (i: OrderIntent, intents?: OrderIntent[], orders?: Order[]) => look(i, intents, orders).lost.map((x) => x.text)

/** what the entry came to, and whether there is (or can be) a position */
const ENTRIES: [string, Row, 'has' | 'will have' | undefined][] = [
  ['Received', {}, 'will have'],
  ['Live', {}, 'will have'],
  ['Live', { filledQuantity: 4 }, 'has'],
  ['Filled', {}, 'has'],
  ['Cancelled', { filledQuantity: 4 }, 'has'],
  ['Rejected', { filledQuantity: 4 }, 'has'],
  ['Expired', { filledQuantity: 4 }, 'has'],
  ['Cancelled', {}, undefined],
  ['Rejected', {}, undefined],
  ['Expired', {}, undefined]
]
const cancelled = (target: object, extra: object = {}) => (id: string) => [action('cancel', { ...(('order' in target) ? { targetOrderId: id, broker: { orders: [{ id, role: 'target', status: 'Cancelled' }] } } : { targetComplexOrderId: '50', broker: { orders: ('without' in target ? ['2', '3'].filter((x) => x !== id) : ['2', '3']).map((x) => ({ id: x, role: 'target', status: 'Cancelled' })) } }), ...extra })]
/** what the exit came to, what else is known, and how it is said when it is a problem */
const EXITS: [string, string, Row, { other?: string; intents?: (id: string) => OrderIntent[] }, string | undefined][] = [
  ['waits for the entry', 'Contingent', {}, {}, undefined],
  ['works', 'Live', {}, {}, undefined],
  ['is being cancelled', 'Cancel Requested', {}, {}, undefined],
  ['filled', 'Filled', {}, { other: 'Cancelled' }, undefined],
  ['is cancelled by the other one filling', 'Cancelled', {}, { other: 'Filled' }, undefined],
  ['is cancelled from here', 'Cancelled', {}, { intents: cancelled({ order: 1 }) }, undefined],
  ['is cancelled with its group', 'Cancelled', {}, { other: 'Cancelled', intents: cancelled({ group: 1 }) }, undefined],
  ['is removed with its group', 'Removed', {}, { other: 'Removed', intents: cancelled({ group: 1 }, { outcome: 'settled' }) }, undefined],
  ['had been cancelled by nobody here before the rest of its group was cancelled', 'Cancelled', {}, { other: 'Cancelled', intents: cancelled({ group: 1, without: 1 }) }, 'Cancelled'],
  ['is cancelled while the cancel has no answer yet', 'Cancelled', {}, { intents: cancelled({ order: 1 }, { outcome: 'unknown' }) }, undefined],
  ['is rejected', 'Rejected', { rejectReason: 'Exchange closed.' }, {}, 'Rejected: Exchange closed'],
  ['is rejected while it is being cancelled from here', 'Rejected', {}, { intents: cancelled({ order: 1 }) }, undefined],
  ['expired', 'Expired', {}, {}, 'Expired'],
  ['is cancelled by nobody here', 'Cancelled', {}, {}, 'Cancelled'],
  ['is removed by nobody here', 'Removed', {}, {}, 'Removed'],
  ['is cancelled though tastytrade refused our cancel', 'Cancelled', {}, { intents: cancelled({ order: 1 }, { outcome: 'rejected' }) }, 'Cancelled'],
  ['is cancelled though our cancel was never sent', 'Cancelled', {}, { intents: cancelled({ order: 1 }, { outcome: 'refused' }) }, 'Cancelled'],
  ['is cancelled as the same order of another account is', 'Cancelled', {}, { intents: cancelled({ order: 1 }, { accountNumber: 'A2' }) }, 'Cancelled'],
  ['is cancelled after it filled in part', 'Cancelled', { filledQuantity: 3 }, {}, 'Cancelled, 3 of 10 filled'],
  ['is cancelled when the other one filled only in part', 'Cancelled', {}, { other: 'Live 4' }, 'Cancelled']
]

describe('a bracket is protected only by exits that work', () => {
  for (const [id, name, other] of [['2', 'take profit', '3'], ['3', 'stop loss', '2']] as const)
    for (const [entry, entryRow, position] of ENTRIES)
      for (const [what, status, extra, { other: sibling = 'Live', intents }, problem] of EXITS)
        it(`entry ${entry}${entryRow.filledQuantity ? ' in part' : ''}, the ${name} ${what}`, () => {
          const [s, filled] = sibling.split(' ')
          const i = bracket([row('1', entry, entryRow), row(id, status, extra), row(other, s, filled ? { filledQuantity: Number(filled) } : {})])
          const mine = look(i, intents?.(id)).lost.filter((x) => x.exit === name)
          expect(mine.map((x) => x.text)).toEqual(problem && position ? [`${name[0].toUpperCase()}${name.slice(1)} #${id} ${problem}. The position ${position} no ${name} from this bracket${position === 'has' ? ' now' : ''}.`] : [])
        })

  it('both exits are told of, each by itself', () => {
    expect(said(bracket([row('1', 'Filled'), row('2', 'Rejected'), row('3', 'Rejected')]))).toEqual([
      'Take profit #2 Rejected. The position has no take profit from this bracket now.',
      'Stop loss #3 Rejected. The position has no stop loss from this bracket now.'
    ])
  })
  it('none is missed once one filled, also when nothing says which one it was', () => {
    for (const orders of [account, []]) expect(said(bracket([row('1', 'Filled'), row('2', 'Filled'), row('3', 'Rejected')]), [], orders)).toEqual([])
  })
  it('one the account does not list yet is waited for', () => {
    expect(look(bracket([row('1', 'Filled'), row('2', 'Live'), row('3', 'Live')]), [], [])).toEqual({ lost: [], done: false, filled: true })
  })
  it('nothing is said of exits nothing is known of while the entry works', () => {
    for (const orders of [account, []]) expect(look(bracket([row('1', 'Live')]), [], orders.slice(0, 1))).toEqual({ lost: [], done: false, filled: false })
  })
  it('one that is listed nowhere is not taken to work', () => {
    expect(said(bracket([row('1', 'Filled'), row('2', 'Live')]))).toEqual([])
    expect(said(bracket([row('1', 'Filled'), row('2', 'Live')]), [], account.slice(0, 2))).toEqual(['Stop loss is no longer working. Check that this position is protected.'])
  })
  it('a plain order has none', () => {
    expect(look({ ...bracket([row('1', 'Filled'), row('3', 'Rejected')]), operation: 'place' })).toEqual({ lost: [], done: true, filled: false })
  })
})

/**
 * An exit is gone unless it is certain that it is not needed, whatever became of the entry's
 * order and however long this app was closed: the account drops what ended a day ago.
 */
describe('how the entry was changed x what became of an exit x when the app is opened again', () => {
  const entries = ['known', 'changed here', 'changed elsewhere', 'unplaced'] as const
  const states = ['works', 'rejected', 'cancelled here', 'cancelled elsewhere', 'replaced, then cancelled elsewhere', 'replaced, then the new one cancelled here', 'replaced after it was to be cancelled here'] as const
  for (const [id, name, type, other] of [['2', 'Take profit', 'Limit', '3'], ['3', 'Stop loss', 'Stop', '2']] as const)
    for (const entry of entries)
      for (const state of states)
        for (const opened of ['soon', 'after more than 24 hours'] as const)
          it(`entry ${entry}, the ${name.toLowerCase()} ${state}, ${opened}`, () => {
            const rows = [row('1', entry === 'known' ? 'Filled' : 'Cancelled'), row(other, 'Live')]
            const orders = [inAccount('1', 'Limit'), inAccount(other, type === 'Limit' ? 'Stop' : 'Limit')]
            const intents: OrderIntent[] = []
            if (entry !== 'known') {
              rows.push(row('4', 'Filled', { role: 'exit' }))
              if (entry === 'changed here') intents.push(action('replace', { targetOrderId: '1', broker: { orderId: '4', orders: [row('4', 'Filled')] } }))
              orders.push(entry === 'unplaced' ? inAccount('4', 'Limit', { complexOrderTag: 'OTOCO::order', legs: [] as never }) : inAccount('4', 'Limit', { replacesOrderId: '1' }))
            }
            const replaced = state.startsWith('replaced')
            const ended = state === 'works' ? 'Live' : state === 'rejected' ? 'Rejected' : 'Cancelled'
            rows.push(row(id, ended))
            orders.push(inAccount(id, type))
            if (replaced) {
              rows.push(row('5', 'Cancelled'))
              orders.push(inAccount('5', type, { replacesOrderId: id }))
            }
            if (state.endsWith(' here')) {
              const target = state.includes('new one') ? '5' : id
              // the server lists what came later beside what it was to cancel
              intents.push(action('cancel', { targetComplexOrderId: '50', broker: { orders: [{ id: target, role: 'target' }, ...(replaced && target !== '5' ? [{ id: '5', role: 'member' }] : [])] } }))
            }
            for (const o of orders) o.status = rows.find((x) => x.id === o.id)!.status as Order['status']
            const i = bracket(rows)
            const { lost } = look(i, intents, opened === 'soon' ? orders : orders.filter((o) => o.status === 'Live'))

            if (state === 'works' || state === 'cancelled here' || (state.includes('new one') && opened === 'soon')) return expect(lost).toEqual([])
            const last = `${name} #${replaced ? '5' : id}`
            const certain = opened === 'soon' && entry !== 'unplaced'
            const which = !replaced || opened === 'soon' ? last : name
            expect(lost.map((x) => x.text)).toEqual([certain ? `${last} ${ended}. The position has no ${name.toLowerCase()} from this bracket now.` : `${which} is no longer working. Check that this position is protected.`])
          })

  it('what was seen before it was closed is still certain', () => {
    const before = bracketFacts(bracket([row('1', 'Live'), row('2', 'Contingent'), row('3', 'Contingent')]), { orders: account, intents: [] })
    const i = bracket([row('1', 'Cancelled'), row('2', 'Live'), row('3', 'Rejected'), row('4', 'Filled')])
    expect(bracketExits(i, bracketFacts(i, { orders: [account[1]], intents: [] }, before)).lost.map((x) => x.text)).toEqual(['Stop loss #3 is no longer working. Check that this position is protected.'])
    const filled = bracket([row('1', 'Filled'), row('2', 'Live'), row('3', 'Rejected')])
    expect(bracketExits(filled, bracketFacts(filled, { orders: [account[1]], intents: [] }, before)).lost.map((x) => x.text)).toEqual(['Stop loss #3 Rejected. The position has no stop loss from this bracket now.'])
  })
})

describe('an order that was changed is the one that took its place', () => {
  const change = (from: string, to: string, extra: object = {}) => action('replace', { targetOrderId: from, broker: { orderId: to, orders: [{ id: to, role: 'replacement', status: 'Live' }] }, ...extra })
  const known: [string, OrderIntent[], Order[]][] = [
    ['by the change sent from here', [change('3', '4')], account],
    ['by the account', [], [...account, inAccount('4', 'Stop', { replacesOrderId: '3' })]]
  ]
  for (const [how, intents, orders] of known) {
    it(`an exit, ${how}`, () => {
      const now = (...rows: IntentBrokerOrder[]) => said(bracket([row('1', 'Filled'), row('2', 'Live'), ...rows]), intents, orders)
      expect(now(row('3', 'Cancelled'), row('4', 'Live'))).toEqual([])
      // listed in a moment
      expect(now(row('3', 'Cancelled'))).toEqual([])
      expect(now(row('3', 'Cancelled'), row('4', 'Rejected'))).toEqual(['Stop loss #4 Rejected. The position has no stop loss from this bracket now.'])
      // the change came too late: the first one did its work, or still does
      expect(now(row('3', 'Filled'), row('4', 'Rejected'))).toEqual([])
      expect(now(row('3', 'Live'), row('4', 'Rejected'))).toEqual([])
    })
  }
  it('a change that was rejected is no exit of its own once another change works', () => {
    const orders = [...account, inAccount('4', 'Stop', { replacesOrderId: '3' }), inAccount('5', 'Stop', { replacesOrderId: '3' })]
    const intents = [change('3', '4', { outcome: 'rejected' }), change('3', '5')]
    const i = (...rows: IntentBrokerOrder[]) => bracket([row('1', 'Filled'), row('2', 'Live'), ...rows])
    expect(said(i(row('3', 'Live'), row('4', 'Rejected')), intents, orders.slice(0, 4))).toEqual([])
    expect(said(i(row('3', 'Cancelled'), row('4', 'Rejected'), row('5', 'Live')), intents, orders)).toEqual([])
    expect(said(i(row('3', 'Cancelled'), row('4', 'Rejected'), row('5', 'Rejected')), intents, orders)).toEqual(['Stop loss #5 Rejected. The position has no stop loss from this bracket now.'])
  })
  it('nor is a rejected change of the entry', () => {
    const orders = [...account, inAccount('4', 'Limit', { replacesOrderId: '1', complexOrderTag: 'OTOCO::trigger-order' }), inAccount('5', 'Limit', { replacesOrderId: '1', complexOrderTag: 'OTOCO::trigger-order' })]
    expect(said(bracket([row('1', 'Cancelled'), row('4', 'Rejected'), row('5', 'Filled'), row('2', 'Live'), row('3', 'Live')]), [], orders)).toEqual([])
  })
  it('the entry too: its fill makes the position', () => {
    const at = (status: string) => said(bracket([row('1', 'Cancelled'), row('4', status), row('2', 'Live'), row('3', 'Rejected')]), [change('1', '4')])
    expect(at('Filled')).toEqual(['Stop loss #3 Rejected. The position has no stop loss from this bracket now.'])
    expect(at('Live')).toEqual(['Stop loss #3 Rejected. The position will have no stop loss from this bracket.'])
    expect(at('Cancelled')).toEqual([])
    // its exits end with it when it is cancelled, whatever ends first
    expect(said(bracket([row('1', 'Cancel Requested'), row('2', 'Cancelled'), row('3', 'Cancelled')]))).toEqual([])
  })
  it('while the change is on its way nothing is lost yet; when it did not go through, it is', () => {
    const i = bracket([row('1', 'Filled'), row('2', 'Live'), row('3', 'Cancelled')])
    expect(said(i, [change('3', '', { outcome: 'pending' })])).toEqual([])
    expect(said(i, [change('3', '', { outcome: 'refused' })])).toHaveLength(1)
  })
})

describe('what was known stays known', () => {
  const i = bracket([row('1', 'Filled'), row('2', 'Live'), row('3', 'Cancelled')])
  it('who cancelled it and what it was, when nothing says so any more', () => {
    const before = bracketFacts(i, { orders: account, intents: cancelled({ order: 1 })('3') })
    const later = bracketFacts(i, { orders: [], intents: [] }, before)
    expect(later).toEqual(before)
    expect(bracketExits(i, later).lost).toEqual([])
    const both = bracket([row('1', 'Filled'), row('2', 'Rejected'), row('3', 'Cancelled')])
    expect(bracketExits(both, later).lost.map((x) => x.brief)).toEqual(['Take profit #2 Rejected'])
  })
  it('but not that a change was on its way', () => {
    const before = bracketFacts(i, { orders: account, intents: [action('replace', { targetOrderId: '3', outcome: 'pending' })] })
    expect(before.changing).toEqual(['3'])
    expect(bracketExits(i, bracketFacts(i, { orders: [], intents: [] }, before)).lost).toHaveLength(1)
  })
})

it('a bracket is done when no exit of it can be lost any more', () => {
  const done = (...rows: IntentBrokerOrder[]) => look(bracket(rows)).done
  expect(done(row('1', 'Live'), row('2', 'Rejected'), row('3', 'Rejected'))).toBe(false)
  // the entry is all that is known so far
  expect(done(row('1', 'Filled'))).toBe(false)
  expect(done(row('1', 'Filled'), row('2', 'Live'), row('3', 'Rejected'))).toBe(false)
  expect(done(row('1', 'Filled'), row('2', 'Filled'), row('3', 'Cancelled'))).toBe(true)
  expect(done(row('1', 'Expired'), row('2', 'Contingent'))).toBe(true)
  // until its fill is reported after all
  expect(look(bracket([row('1', 'Cancelled'), row('2', 'Cancelled')])).filled).toBe(false)
  expect(done(row('1', 'Filled'), row('2', 'Cancelled'))).toBe(false)
})
