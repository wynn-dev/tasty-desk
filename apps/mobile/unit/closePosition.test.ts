// The one rule of a Close: what it is for, the order it is, and everything that refuses it.
import { toApiSingle } from '@tasty-desk/core/orders'
import type { AccountSnapshot, Order, OrderIntent, OrderRequest, Position } from '@tasty-desk/core/types'
import { describe, expect, it, vi } from 'vitest'
import { closeOrder, closeTarget, SAY, whyNotClose, whyNotReviewed, type CloseFacts, type CloseTarget } from '../lib/closePosition'
import { saveSent } from '../lib/sent'
import { intentOf } from './intents'

vi.mock('../lib/persist', () => ({ readJson: () => undefined, writeJson: () => {}, stored: (k: string) => k }))

const AT = Date.parse('2026-12-28T15:00:00Z')
/** The server's time, when it is known to the moment. */
const at = (from: number, to = from) => ({ from, to })
const held = (x: Partial<Position> = {}) => ({ key: 'k', accountNumber: 'SIM0001', symbol: 'NVDA', instrumentType: 'Equity', underlying: 'NVDA', quantity: 100, streamerSymbol: 'NVDA', ...x }) as Position
const order = (x: Partial<Order> = {}) => ({ id: '31', accountNumber: 'SIM0001', status: 'Live', orderType: 'Limit', underlying: 'NVDA', legs: [{ symbol: 'NVDA', instrumentType: 'Equity', quantity: 100, action: 'Sell to Close' }], ...x }) as Order
const snap = (positions: Position[], orders: Order[] = []) => ({ accountNumber: 'SIM0001', accounts: [], positions, orders }) as AccountSnapshot
const facts = (x: Partial<CloseFacts> = {}): CloseFacts => ({ serverId: 's1', env: 'production', alone: true, account: snap([held()]), live: true, intents: [], listed: true, sends: [], now: at(AT), ...x })
const intent = (x: Partial<OrderIntent>) => intentOf({ env: 'production', ...x })
const T = closeTarget(held(), facts())!
const SHORT = closeTarget(held({ quantity: -62 }), facts())!
const NVDA = { symbol: 'NVDA', tickSize: 0.01 }
const placed = (symbol: string) => ({ legs: [{ 'instrument-type': 'Equity', symbol, quantity: 1, action: 'Buy to Open' }] })

describe('what it is for', () => {
  it('one stock in whole shares, as it was tapped', () => {
    expect(T).toEqual({ serverId: 's1', env: 'production', accountNumber: 'SIM0001', key: 'k', symbol: 'NVDA', streamerSymbol: 'NVDA', underlying: 'NVDA', held: 100 })
    expect(SHORT.held).toBe(-62)
    expect(whyNotClose(T, facts())).toBeUndefined()
  })
  it.each<[string, Partial<Position>]>([
    ['an option', { instrumentType: 'Equity Option' }],
    ['a future', { instrumentType: 'Future' }],
    ['a future option', { instrumentType: 'Future Option' }],
    ['crypto', { instrumentType: 'Cryptocurrency' }],
    ['a part of a share', { quantity: 100.5 }],
    ['nothing held', { quantity: 0 }],
    ['one with no name for its quotes', { streamerSymbol: undefined }]
  ])('not %s', (_, x) => expect(closeTarget(held(x), facts())).toBeUndefined())
  it('not without a server and its environment', () => {
    expect(closeTarget(held(), facts({ serverId: undefined }))).toBeUndefined()
    expect(closeTarget(held(), facts({ env: undefined }))).toBeUndefined()
  })
})

describe('refused, for as long as it is true', () => {
  it.each<[string, Partial<CloseFacts>, string]>([
    ['server without the Close check', { alone: false }, 'Update the server to use Close here.'],
    ['another server', { serverId: 's2' }, SAY.other],
    ['another environment', { env: 'mock' }, SAY.other],
    ['another account on the screen', { account: { ...snap([held()]), accountNumber: 'SIM0002' } }, SAY.other],
    ['no account yet', { account: null }, SAY.loading],
    ['an account from before the connection', { live: false }, SAY.loading],
    ['not all actions listed yet', { listed: false }, SAY.loading],
    ['flat', { account: snap([]) }, SAY.changed],
    ['fewer held', { account: snap([held({ quantity: 99 })]) }, SAY.changed],
    ['more held', { account: snap([held({ quantity: 101 })]) }, SAY.changed],
    ['the other side held', { account: snap([held({ quantity: -100 })]) }, SAY.changed],
    ['a new position in the same stock', { account: snap([held({ key: 'k2' })]) }, SAY.changed],
    ['two rows of the stock', { account: snap([held(), held({ key: 'k2' })]) }, SAY.changed],
    ['a fill the position does not have yet', { account: snap([held({ stale: true })]) }, SAY.updating],
    ['no time from the server', { now: undefined }, SAY.clock],
    ['before the open', { now: at(Date.parse('2026-12-28T14:29:59Z')) }, SAY.closed],
    ['after the close', { now: at(Date.parse('2026-12-28T21:00:00Z')) }, SAY.closed],
    ['a holiday', { now: at(Date.parse('2027-03-26T15:00:00Z')) }, SAY.closed],
    ['after an early close', { now: at(Date.parse('2027-11-26T18:00:00Z')) }, SAY.closed],
    ['perhaps before the open', { now: at(Date.parse('2026-12-28T14:29:59Z'), Date.parse('2026-12-28T14:30:01Z')) }, SAY.closed],
    ['perhaps after the close', { now: at(Date.parse('2026-12-28T20:59:59Z'), Date.parse('2026-12-28T21:00:00Z')) }, SAY.closed],
    ['a year without a calendar', { now: at(Date.parse('2029-01-03T15:00:00Z')) }, SAY.noCalendar]
  ])('%s', (_, x, why) => expect(whyNotClose(T, facts(x))).toBe(why))

  it.each<[string, Partial<Order>]>([
    ['a working exit', {}],
    ['an exit that waits for its entry', { status: 'Contingent' }],
    ['one being cancelled', { status: 'Cancel Requested' }],
    ['one being replaced', { status: 'Replace Requested' }],
    ['an opening order', { legs: [{ symbol: 'NVDA', instrumentType: 'Equity', quantity: 1, action: 'Buy to Open' }] }],
    ['a status this app does not know', { status: 'Something' as never }],
    ['one whose leg is not named', { legs: [{ quantity: 1 }] } as never],
    ['one with no legs reported', { legs: [] }],
    ['one that ended in doubt', { status: 'Cancelled', uncertain: 'two reports' }]
  ])('an order in it: %s', (_, x) => expect(whyNotClose(T, facts({ account: snap([held()], [order(x)]) }))).toBe(SAY.working))
  it('not an order that ended, nor one in something else', () => {
    const others = [order({ status: 'Filled' }), order({ status: 'Cancelled' }), order({ underlying: 'SPY', legs: [{ symbol: 'SPY', instrumentType: 'Equity', quantity: 1, action: 'Buy to Open' }] }), order({ legs: [{ symbol: 'NVDA  270115C00180000', instrumentType: 'Equity Option', quantity: 1, action: 'Buy to Open' }] })]
    expect(whyNotClose(T, facts({ account: snap([held()], others) }))).toBeUndefined()
  })

  it.each<[string, Partial<OrderIntent>]>([
    ['being sent', { outcome: 'pending', request: placed('NVDA') }],
    ['unknown', { outcome: 'unknown', request: placed('NVDA') }],
    ['unknown, and seen to be', { outcome: 'unknown', request: placed('NVDA'), acknowledgements: [{ id: 'dev_1', at: 1 }] as never }],
    ['unknown, with no record of it', { outcome: 'unknown', gone: true, request: placed('NVDA') } as Partial<OrderIntent>],
    ['one that does not say what it is', { outcome: 'unknown', request: undefined }],
    ['a bracket', { outcome: 'unknown', operation: 'bracket', request: { 'trigger-order': placed('NVDA'), orders: [] } }],
    ['a change of an order in it', { outcome: 'pending', operation: 'replace', targetOrderId: '40' }],
    ['a cancel of an order that is not listed', { outcome: 'unknown', operation: 'cancel', targetOrderId: '99' }],
    ['a cancel of a bracket in it', { outcome: 'unknown', operation: 'cancel', targetComplexOrderId: '9' }]
  ])('an earlier action not known: %s', (_, x) => {
    const orders = [order({ id: '40', status: 'Filled', complexOrderId: '9' })]
    expect(whyNotClose(T, facts({ account: snap([held()], orders), intents: [intent(x)] }))).toBe(SAY.unknown)
  })
  it('not an unknown one in something else, or of another account', () => {
    const spy = order({ id: '41', status: 'Filled', underlying: 'SPY', legs: [{ symbol: 'SPY', instrumentType: 'Equity', quantity: 1, action: 'Buy to Open' }] })
    const intents = [intent({ outcome: 'unknown', request: placed('SPY') }), intent({ outcome: 'pending', operation: 'cancel', targetOrderId: '41' }), intent({ outcome: 'unknown', accountNumber: 'SIM0002', request: placed('NVDA') })]
    expect(whyNotClose(T, facts({ account: snap([held()], [spy]), intents }))).toBeUndefined()
  })
  it('a send from before the restart that the server has not told of', () => {
    const send = { id: 'old', serverId: 's1', env: 'production' as const, deviceId: 'dev_1', sentAt: 1 }
    saveSent([send])
    expect(whyNotClose(T, facts({ sends: [send] }))).toBe(SAY.unknown)
    expect(whyNotClose(T, facts({ sends: [{ ...send, serverId: 's2' }] }))).toBeUndefined()
    expect(whyNotClose(T, facts({ sends: [send], intents: [intent({ id: 'old', outcome: 'rejected', request: placed('NVDA') })] }))).toBeUndefined()
    saveSent([])
  })
  it('one accepted a moment ago, until its order is in the list', () => {
    const sent = (x: Partial<OrderIntent> = {}) => intent({ outcome: 'accepted', dispatchedAt: AT - 1000, request: placed('NVDA'), broker: { orderId: '50', orders: [] }, ...x })
    expect(whyNotClose(T, facts({ intents: [sent()] }))).toBe(SAY.arriving)
    expect(whyNotClose(T, facts({ intents: [sent({ broker: undefined })] }))).toBe(SAY.arriving)
    expect(whyNotClose(T, facts({ intents: [sent()], account: snap([held()], [order({ id: '50' })]) }))).toBe(SAY.working)
    expect(whyNotClose(T, facts({ intents: [sent()], account: snap([held()], [order({ id: '50', status: 'Filled' })]) }))).toBeUndefined()
    expect(whyNotClose(T, facts({ intents: [sent({ dispatchedAt: AT - 600_000 })] }))).toBeUndefined()
    // as long as it can be a moment ago
    expect(whyNotClose(T, facts({ intents: [sent({ dispatchedAt: AT - 600_000 })], now: at(AT - 1, AT) }))).toBe(SAY.arriving)
    expect(whyNotClose(T, facts({ intents: [sent({ request: placed('SPY') })] }))).toBeUndefined()
  })
  it('the simulator has no hours, and every other rule', () => {
    const sim = { ...T, env: 'mock' as const }
    const night = Date.parse('2026-12-27T03:00:00Z')
    expect(whyNotClose(sim, facts({ env: 'mock', now: at(night) }))).toBeUndefined()
    expect(whyNotClose(sim, facts({ env: 'mock', now: undefined }))).toBe(SAY.clock)
    expect(whyNotClose(sim, facts({ env: 'mock', now: at(night), account: snap([held()], [order()]) }))).toBe(SAY.working)
    expect(whyNotClose({ ...T, env: 'sandbox' }, facts({ env: 'sandbox', now: at(night) }))).toBe(SAY.closed)
  })
})

describe('the order', () => {
  it('sells all of it at the bid, for credit', () =>
    expect(closeOrder(T, { bid: 185.88, ask: 185.92 }, true, NVDA)).toEqual({ orderType: 'Limit', timeInForce: 'Day', price: 185.88, priceEffect: 'Credit', legs: [{ instrumentType: 'Equity', symbol: 'NVDA', quantity: 100, action: 'Sell to Close' }] }))
  it('buys back all that is short at the ask, for debit', () =>
    expect(closeOrder(SHORT, { bid: 185.88, ask: 185.92 }, true, NVDA)).toEqual({ orderType: 'Limit', timeInForce: 'Day', price: 185.92, priceEffect: 'Debit', legs: [{ instrumentType: 'Equity', symbol: 'NVDA', quantity: 62, action: 'Buy to Close' }] }))
  it.each([
    ['none', undefined, true],
    ['an old one', { bid: 185.88, ask: 185.92 }, false],
    ['only a last trade', { last: 185.9 }, true],
    ['no bid', { bid: 0, ask: 185.92 }, true],
    ['no ask', { bid: 185.88 }, true],
    ['a negative bid', { bid: -1, ask: 185.92 }, true],
    ['a crossed one', { bid: 185.93, ask: 185.92 }, true],
    ['not a number', { bid: Number.NaN, ask: 185.92 }, true],
    ['one between two steps', { bid: 185.885, ask: 185.925 }, true]
  ])('no order from a quote that is %s', (_, q, fresh) => {
    for (const t of [T, SHORT]) expect(() => closeOrder(t, q, fresh, NVDA)).toThrow(SAY.quote)
  })
  it('no order while its steps are not known: a cent is not assumed', () => expect(() => closeOrder(T, { bid: 185.88, ask: 185.92 }, true, { symbol: 'NVDA' })).toThrow(SAY.tick))
  it('at the edge of two steps the price is one of its own', () => {
    const inst = { symbol: 'PNY', tickSizes: [{ value: 0.0001, threshold: 1 }, { value: 0.01 }] }
    const at = (bid: number) => closeOrder(T, { bid, ask: bid }, true, inst).price
    expect(at(0.9999)).toBe(0.9999)
    expect(at(1)).toBe(1)
    expect(at(1.01)).toBe(1.01)
    expect(() => at(1.0001)).toThrow(SAY.quote)
  })
})

describe('what the server stored', () => {
  const asked = closeOrder(T, { bid: 185.88, ask: 185.92 }, true, NVDA)
  const effect = { symbol: 'NVDA', action: 'Sell to Close' as const, quantity: 100, position: 100, effect: 'closes' as const }
  const stored = (x: Partial<OrderIntent> = {}, r: Partial<OrderRequest> = {}) => intent({ alone: true, request: toApiSingle({ ...asked, ...r }, 'td-i1'), effects: [effect], ...x })
  const request = (x: object) => stored({ request: { ...toApiSingle(asked), ...x } })
  const [leg] = asked.legs

  it('is this close', () => {
    expect(whyNotReviewed(stored(), T, asked)).toBeUndefined()
    const back = closeOrder(SHORT, { bid: 185.88, ask: 185.92 }, true, NVDA)
    expect(whyNotReviewed(intent({ alone: true, request: toApiSingle(back), effects: [{ ...effect, action: 'Buy to Close', quantity: 62, position: -62 }] }), SHORT, back)).toBeUndefined()
  })
  it.each<[string, OrderIntent]>([
    ['another account', stored({ accountNumber: 'SIM0002' })],
    ['another environment', stored({ env: 'mock' })],
    ['a bracket', stored({ operation: 'bracket' })],
    ['a market order', stored({}, { orderType: 'Market' })],
    ['another duration', stored({}, { timeInForce: 'GTC' })],
    ['another price', stored({}, { price: 185.87 })],
    ['another price effect', stored({}, { priceEffect: 'Debit' })],
    ['another size', stored({}, { legs: [{ ...leg, quantity: 99 }] })],
    ['another symbol', stored({}, { legs: [{ ...leg, symbol: 'SPY' }] })],
    ['an opening order', stored({}, { legs: [{ ...leg, action: 'Sell to Open' }] })],
    ['a second leg', stored({}, { legs: [leg, leg] })],
    ['no strict validation', request({ 'advanced-instructions': undefined })],
    ['strict validation off', request({ 'advanced-instructions': { 'strict-position-effect-validation': false } })],
    ['a stop beside it', request({ 'stop-trigger': '180' })],
    ['something this app does not know', request({ 'preflight-id': '1' })],
    ['no request', stored({ request: undefined })],
    ['other orders may fill beside it', stored({ alone: undefined })],
    ['no effects, from an older server', stored({ effects: undefined })],
    ['it only reduces', stored({ effects: [{ ...effect, position: 200, effect: 'reduces' }] })],
    ['it reverses', stored({ effects: [{ ...effect, position: 50, effect: 'reverses' }] })],
    ['it closes another size', stored({ effects: [{ ...effect, position: 101 }] })],
    ['two effects', stored({ effects: [effect, effect] })]
  ])('is not: %s', (_, i) => expect(whyNotReviewed(i, T, asked)).toBe(SAY.review))
  it.each(['tif_next_valid_sesssion', 'tif_next_valid_session'])('would only start in the next session: %s', (code) => expect(whyNotReviewed(stored({ warnings: [{ code, message: 'x' }] }), T, asked)).toBe(SAY.nextSession))
  it.each(['closing_with_no_position', 'also_closing', 'uncertain_order', 'not_synchronized', 'authority'])('is warned against: %s', (code) => expect(whyNotReviewed(stored({ warnings: [{ code: 'other', message: 'y' }, { code, message: 'Why' }] }), T, asked)).toBe('Why'))
  it('any other warning is shown with it, and one that did not pass says why itself', () => {
    expect(whyNotReviewed(stored({ warnings: [{ code: 'other', message: 'y' }] }), T, asked)).toBeUndefined()
    expect(whyNotReviewed(intent({ outcome: 'refused' }), T, asked)).toBeUndefined()
  })
})
