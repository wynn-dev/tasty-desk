import { describe, expect, it } from 'vitest'
import { legReports, option, partialVertical } from './orderReports'
import { chainMarks } from '../src/options/chainView'
import { describeOpenOrder, orderRole } from '../src/orders'
import { filledNothing, fillPrice, orderStatusText, wholeOrder } from '../src/orderStatus'
import { doubtText, orderPrices, orderWords, workingWords } from '../src/orderWords'
import type { LegKnown, Order, OrderLeg } from '../src/types'

// What an order is, says and filled at when its last report leaves out some of its legs.
const SHORT = 'SPY   270115C00660000'
const LONG = 'SPY   270115C00665000'
const leg = (symbol: string, action: LegKnown['action'], quantity: number): LegKnown => ({ symbol, action, quantity, instrumentType: symbol === 'AMD' ? 'Equity' : 'Equity Option' })

const KINDS = {
  single: { order: { orderType: 'Limit', price: 100, priceEffect: 'Debit' }, legs: [leg('AMD', 'Buy to Open', 10)], at: [99] },
  spread: { order: { orderType: 'Limit', price: 2.95, priceEffect: 'Credit' }, legs: [leg(SHORT, 'Sell to Open', 2), leg(LONG, 'Buy to Open', 2)], at: [8, 5] },
  'bracket exit': { order: { orderType: 'Stop Limit', stopTrigger: 4, price: 4.5, priceEffect: 'Debit', complexOrderId: '50', complexOrderTag: 'OTOCO::loss-order' }, legs: [leg(SHORT, 'Buy to Close', 2), leg(LONG, 'Sell to Close', 2)], at: [9, 5] }
} as const
type Kind = keyof typeof KINDS
const STATUS = { working: 'Live', filled: 'Filled', cancelled: 'Cancelled' } as const
type State = keyof typeof STATUS
type Missing = 'none' | 'one' | 'all'

/** An order as an app has it: whole, or as a report left it that lacks its last leg or all of them. */
function order(kind: Kind, state: State, missing: Missing): Order {
  const { order: terms, legs, at } = KINDS[kind]
  const whole = legs.map((l, i): OrderLeg => ({ ...l, remainingQuantity: state === 'working' ? l.quantity : 0, fills: state === 'filled' ? [{ price: at[i]!, quantity: l.quantity }] : [] }))
  const stay = missing === 'none' ? whole : missing === 'one' ? whole.slice(0, -1) : []
  const out: LegKnown[] = legs.slice(stay.length).map((l) => ({ ...l, placed: true }))
  return { id: '3', accountNumber: 'A1', status: STATUS[state], timeInForce: 'GTC', cancellable: state === 'working', editable: state === 'working', ...terms, legs: stay, ...(out.length && { uncertain: 'one leaves out a leg', missingLegs: out }) } as Order
}

const WORDS: Record<Kind, string> = {
  single: 'BUY OPEN 10 AMD',
  spread: 'SELL OPEN 2 SPY 01/15/27 660C / BUY OPEN 2 SPY 01/15/27 665C',
  'bracket exit': 'BUY CLOSE 2 SPY 01/15/27 660C / SELL CLOSE 2 SPY 01/15/27 665C'
}
const PRICES: Record<Kind, string[]> = { single: ['100.00 db'], spread: ['2.95 cr'], 'bracket exit': ['stop 4.00', '4.50 db'] }
const PRICED: Record<Kind, string> = { single: 'LMT 100.00', spread: 'LMT 2.95 CR', 'bracket exit': 'STP LMT 4.00/4.50 DB' }
const AT: Record<Kind, number> = { single: 99, spread: 3, 'bracket exit': 4 }
const ROLE: Record<Kind, string> = { single: 'part', spread: 'part', 'bracket exit': 'stop loss' }

describe('an order is all the legs it is known to have', () => {
  for (const kind of Object.keys(KINDS) as Kind[])
    for (const state of Object.keys(STATUS) as State[])
      for (const missing of ['none', 'one', 'all'] as Missing[]) {
        // one leg is all that a single order has
        if (kind === 'single' && missing === 'one') continue
        it(`${kind}, ${state}, missing from its report: ${missing}`, () => {
          const o = order(kind, state, missing)
          expect(orderWords(o)).toBe(WORDS[kind])
          expect(orderPrices(o)).toEqual(PRICES[kind])
          expect(workingWords(o)).toBe(`#3 ${WORDS[kind]} · ${PRICED[kind]} · GTC${missing === 'none' ? '' : ', unconfirmed'}`)
          expect(orderRole(o)).toBe(ROLE[kind])
          expect(orderStatusText(o)).toBe(`${STATUS[state]}${missing === 'none' ? '' : ', unconfirmed'}`)
          // never a price from a part of the legs
          expect(fillPrice(o)).toBe(state === 'filled' && missing === 'none' ? AT[kind] : undefined)
          const marks = [...chainMarks([], [o])].map(([symbol, m]) => [symbol, m.orders[0]!.legs, m.orders[0]!.status])
          expect(marks).toEqual(state !== 'working' || kind === 'single' ? [] : [SHORT, LONG].map((s) => [s, 2, missing === 'none' ? 'Live' : 'Live, unconfirmed']))
        })
      }

  it('a complete one is returned as it is, and one that was made whole stays so', () => {
    const o = order('spread', 'working', 'none')
    expect(wholeOrder(o)).toBe(o)
    const whole = wholeOrder(order('spread', 'working', 'one'))
    expect(whole.legs.map((l) => l.symbol)).toEqual([SHORT, LONG])
    expect(wholeOrder(whole)).toBe(whole)
  })

  it('a leg that its report lists with another type, or without its name, is not counted twice', () => {
    const o = order('spread', 'working', 'none')
    const known: LegKnown[] = [{ ...KINDS.spread.legs[1] }]
    expect(wholeOrder({ ...o, uncertain: 'x', missingLegs: known }).legs).toHaveLength(2)
    expect(wholeOrder({ ...o, uncertain: 'x', missingLegs: known, legs: [o.legs[0]!, { ...o.legs[1]!, action: undefined }] }).legs).toHaveLength(2)
  })

  it('what a leg that nobody could name says executed counts nowhere: only what is on record', () => {
    const o = order('spread', 'working', 'none')
    const known: LegKnown[] = [{ ...KINDS.spread.legs[1] }]
    const unread = { ...o, uncertain: 'x', missingLegs: known, legs: [o.legs[0]!, { ...o.legs[1]!, action: undefined, remainingQuantity: 1 }] }
    expect(orderWords(unread)).toBe('SELL OPEN 2 SPY 01/15/27 660C / BUY OPEN 2 SPY 01/15/27 665C')
    expect(chainMarks([], [unread]).get(LONG)!.orders).toMatchObject([{ side: 'buy', quantity: 2, legs: 2, status: 'Live, unconfirmed' }])
    expect(orderWords({ ...unread, missingLegs: [{ ...known[0]!, filled: 1.5 }] })).toContain('BUY OPEN 0.5 SPY')
  })

  it('what was never read of a missing leg is not made up: its size, or its name', () => {
    const o = { ...order('spread', 'working', 'one') }
    expect(orderWords({ ...o, missingLegs: [{ ...KINDS.spread.legs[1], quantity: 0 }] })).toBe('SELL OPEN 2 SPY 01/15/27 660C / BUY OPEN ? SPY 01/15/27 665C')
    // of an order kept by an earlier version only the size of all legs together is on record
    expect(orderWords({ ...o, missingLegs: [{ symbol: '', action: '' as never, instrumentType: 'Equity Option', quantity: 4 }] })).toBe('SELL OPEN 2 SPY 01/15/27 660C / ? another leg')
  })

  it('whether anything filled is known only with all legs', () => {
    expect((['none', 'one', 'all'] as const).map((m) => filledNothing(order('spread', 'cancelled', m)))).toEqual([true, false, false])
    expect(filledNothing(order('spread', 'filled', 'none'))).toBe(false)
  })

  it('what is signed for a change or a cancel says itself what the report leaves out, once', () => {
    expect(describeOpenOrder(order('bracket exit', 'working', 'none'))).toBe('#3 stop loss of OTOCO 50: Buy to Close 2 SPY 01/15/27 660C / Sell to Close 2 SPY 01/15/27 665C · Stop Limit $4.50 debit, trigger $4.00, GTC · Live')
    expect(describeOpenOrder(order('bracket exit', 'working', 'all'))).toBe(
      "#3 stop loss of OTOCO 50: Buy to Close SPY 01/15/27 660C (missing from tastytrade's last report) / Sell to Close SPY 01/15/27 665C (missing from tastytrade's last report) · Stop Limit $4.50 debit, trigger $4.00, GTC · Live, unconfirmed"
    )
  })
})

it.each(legReports)('first report with $field $how leaves the other option mark alone', ({ order, other }) => {
  expect(order.uncertain).toBeTruthy()
  expect(describeOpenOrder(order)).not.toMatch(/undefined|NaN|Sell/)
  expect(chainMarks([], [order, other])).toEqual(chainMarks([], [other]))
  expect(chainMarks([], [other]).get(option)?.orders).toMatchObject([{ id: '80', side: 'buy' }])
  const spread = { ...order, status: 'Filled', legs: [...order.legs, ...other.legs].map((l) => ({ ...l, fills: [{ quantity: 2, price: 1 }] })) }
  expect(fillPrice(spread)).toBeUndefined()
})

describe('the status of an order in doubt keeps what filled', () => {
  const uncertain = 'the quantity is 4 in the last one'
  const left = { ...leg('AMD', 'Buy to Open', 10), filled: 4 }
  it.each<[string, Parameters<typeof orderStatusText>[0], string, string]>([
    // what it is, the text while its reports disagree, and the text of the same order when they do not
    ['works', { status: 'Live', quantity: 10, filledQuantity: 4 }, 'Live, unconfirmed', 'Live'],
    ['was cancelled in part', { status: 'Cancelled', quantity: 10, filledQuantity: 4 }, 'Cancelled, 4 of 10 filled, unconfirmed', 'Cancelled, 4 of 10 filled'],
    ['was cancelled in part, by its legs', { status: 'Cancelled', legs: [left] }, 'Cancelled, 4 filled, unconfirmed', 'Cancelled, 4 of 10 filled'],
    ['was cancelled in part, for nobody knows how many', { status: 'Cancelled', filledQuantity: 4 }, 'Cancelled, 4 filled, unconfirmed', 'Cancelled, 4 filled'],
    // it may have been for 10: never "4 of 4"
    ['was cancelled with nothing left of what it is for now', { status: 'Cancelled', legs: [{ ...left, quantity: 4 }] }, 'Cancelled, 4 filled, unconfirmed', 'Filled'],
    ['was cancelled', { status: 'Cancelled', quantity: 10 }, 'Cancelled, unconfirmed', 'Cancelled'],
    ['filled', { status: 'Filled', quantity: 10, filledQuantity: 10 }, 'Filled, unconfirmed', 'Filled']
  ])('one that %s', (_what, v, inDoubt, clear) => {
    expect(orderStatusText({ ...v, uncertain })).toBe(inDoubt)
    expect(orderStatusText(v)).toBe(clear)
  })
  it('also of a leg that its last report leaves out', () => {
    expect(orderStatusText({ status: 'Cancelled', legs: [], missingLegs: [left], uncertain })).toBe('Cancelled, 4 of 10 filled, unconfirmed')
  })
  it('a size that one report gives and another does not is never added to the others', () => {
    const [sell, buy] = [{ ...KINDS.spread.legs[0], filled: 1 }, { ...KINDS.spread.legs[1], filled: 1 }]
    expect(orderStatusText({ status: 'Cancelled', legs: [sell, buy] })).toBe('Cancelled, 2 of 4 filled')
    expect(orderStatusText({ status: 'Cancelled', legs: [], missingLegs: [sell, buy], uncertain })).toBe('Cancelled, 2 of 4 filled, unconfirmed')
    // the last one lists one leg, for what filled of it or for a little more
    for (const quantity of [1, 1.5]) expect(orderStatusText({ status: 'Cancelled', legs: [{ ...sell, quantity }], missingLegs: [buy], uncertain })).toBe('Cancelled, 2 filled, unconfirmed')
  })
  it('and its row says in what they disagree, with contracts by name', () => {
    expect(doubtText({ uncertain: `one says Buy to Open ${LONG}` })).toBe("Tastytrade's reports of it disagree: one says Buy to Open SPY 01/15/27 665C")
    expect(doubtText({})).toBeUndefined()
  })
})

it('marks both sides of a partial vertical unconfirmed when the buy is missing', () => {
  for (const missing of [true, false]) {
    const marks = chainMarks([], [partialVertical(missing)])
    expect(marks.get('SPY   270115C00685000')?.orders).toMatchObject([{ side: 'sell', quantity: 1, unconfirmed: missing }])
    expect(marks.get('SPY   270115C00690000')?.orders).toMatchObject([{ side: 'buy', quantity: missing ? 2 : 1, unconfirmed: missing }])
  }
})
