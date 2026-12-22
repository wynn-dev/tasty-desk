import { afterEach, describe, expect, it } from 'vitest'
import type { Transport } from '../src/api/http'
import { Brokerage } from '../src/brokerage'
import { toApiBracket, toApiOrder } from '../src/orders'
import type { OrderRequest } from '../src/types'

// What tastytrade answers is used only when it is about the account and order
// asked for (S7), and a dry-run passes only when it is readable and describes
// the frozen request (S10). Real Brokerage and TastyApi, scripted transport.

type Json = Record<string, any>

const leg = { 'instrument-type': 'Equity', symbol: 'AAPL', quantity: 1, action: 'Buy to Open' }
const raw = (id: unknown, over: Json = {}): Json => ({
  id,
  'account-number': 'A1',
  status: 'Live',
  'order-type': 'Limit',
  'time-in-force': 'Day',
  price: '1.0',
  'price-effect': 'Debit',
  'updated-at': 1,
  legs: [{ ...leg, 'remaining-quantity': 1, fills: [] }],
  ...over
})

const open: Brokerage[] = []
afterEach(() => {
  for (const b of open.splice(0)) b.stop()
})

/** A started brokerage with accounts A1 and B2, answering `routes` (path → data, or a whole answer from a function). */
async function brokerage(routes: Record<string, unknown> = {}) {
  const items = (l: unknown[]) => ({ data: { items: l } })
  const started: Record<string, unknown> = {
    'GET /customers/me/accounts': items(['A1', 'B2'].map((a) => ({ account: { 'account-number': a }, 'authority-level': 'owner' })))
  }
  let up = false
  const t = {
    async request(method: string, path: string) {
      const key = `${method} ${path}`
      if (up && key in routes) return { data: routes[key] }
      if (key in started) return started[key]
      if (path.endsWith('/balances')) return { data: {} }
      return items([])
    },
    accessToken: async () => 't',
    close() {}
  } as unknown as Transport
  const b = new Brokerage({ env: 'mock', transport: t, streamerUrl: 'ws://127.0.0.1:1/none', onStatus: () => {}, onAccount: () => {} })
  open.push(b)
  await b.start()
  up = true
  return b
}

describe('S7: an order read back is the one asked for, or an error', () => {
  const get = async (answer: unknown) => (await brokerage({ 'GET /accounts/A1/orders/5005': answer })).getOrder('A1', '5005')

  it('takes the requested order (ids are numbers or strings)', async () => {
    expect(await get(raw(5005))).toMatchObject({ id: '5005', accountNumber: 'A1' })
    expect(await get(raw('5005'))).toMatchObject({ id: '5005' })
  })

  it.each([
    ['another order of the account', raw(5006)],
    ['the same id on another account', raw(5005, { 'account-number': 'B2' })],
    ['an order without an account', raw(5005, { 'account-number': undefined })],
    ['an order without an id', raw(undefined)],
    ['a list', [raw(5005)]]
  ])('refuses %s', async (_what, answer) => {
    await expect(get(answer)).rejects.toThrow()
  })
})

describe('S7: a complex order and every member are the ones asked for, or an error', () => {
  const member = (id: number, over: Json = {}) => raw(id, { 'complex-order-id': 77, ...over })
  const group = (over: Json = {}): Json => ({ id: 77, 'account-number': 'A1', type: 'OTOCO', 'trigger-order': member(1), orders: [member(2), member(3)], ...over })
  const get = async (answer: unknown) => (await brokerage({ 'GET /accounts/A1/complex-orders/77': answer })).getComplexOrder('A1', '77')

  it('takes the requested group; the fields real answers may leave out stay optional', async () => {
    expect((await get(group())).orders.map((o) => o.id)).toEqual(['1', '2', '3'])
    // an OCO has no trigger; members nested in the group may not repeat its id
    expect((await get(group({ 'account-number': undefined, 'trigger-order': null, orders: [member(2, { 'complex-order-id': undefined }), member(3)] }))).orders.map((o) => o.complexOrderId)).toEqual(['77', '77'])
  })

  it.each([
    ['another group', group({ id: 78 })],
    ['a group without an id', group({ id: undefined })],
    ['a group of another account', group({ 'account-number': 'B2' })],
    ['a trigger of another account', group({ 'trigger-order': member(1, { 'account-number': 'B2' }) })],
    ['an exit of another account', group({ orders: [member(2), member(3, { 'account-number': 'B2' })] })],
    ['an exit without an account', group({ orders: [member(2, { 'account-number': undefined })] })],
    ['an exit without an id', group({ orders: [member(2, { id: undefined })] })],
    ['an exit of another group', group({ orders: [member(2, { 'complex-order-id': 78 })] })],
    ['a group without its list of orders', group({ orders: undefined })],
    ['an unreadable member', group({ orders: [null] })]
  ])('refuses %s', async (_what, answer) => {
    await expect(get(answer)).rejects.toThrow()
  })
})

describe('S7: a scan holding a foreign or unidentified order is incomplete and never returns it', () => {
  it.each([
    ['an order of another account', raw(5005, { status: 'Cancelled', 'account-number': 'B2' })],
    ['an order without an account', raw(5005, { status: 'Cancelled', 'account-number': undefined })],
    ['an order without an id', raw(null, { status: 'Cancelled' })]
  ])('%s', async (_what, foreign) => {
    const b = await brokerage({ 'GET /accounts/A1/orders/live': { items: [raw(1), foreign] }, 'GET /accounts/A1/orders': { items: [foreign] } })
    const { live, history } = await b.scanOrders('A1', '2026-12-22')
    expect(live).toMatchObject({ complete: false, orders: [{ id: '1' }] })
    expect(history).toMatchObject({ complete: false, orders: [] })
    await expect(b.todayOrders('A1')).rejects.toThrow(/every order/)
  })
})

describe('S10: a dry-run passes only when it is readable and describes the frozen request', () => {
  const bpe = { 'change-in-buying-power': '100.0', 'change-in-buying-power-effect': 'Debit' }
  const limit: OrderRequest = { orderType: 'Limit', timeInForce: 'Day', price: 1, priceEffect: 'Debit', legs: [{ instrumentType: 'Equity', symbol: 'AAPL', quantity: 1, action: 'Buy to Open' }] }
  const body = toApiOrder(limit, 'td-x')
  const echo = (over: Json = {}): Json => ({ ...raw(undefined, { status: 'Received', 'external-identifier': 'td-x' }), ...over })
  const answer = (order: unknown, over: Json = {}): Json => ({ order, warnings: [], 'buying-power-effect': bpe, ...over })

  const place = async (data: unknown, sent = body) => (await brokerage({ 'POST /accounts/A1/orders/dry-run': data })).dryRun('A1', 'place', sent)

  it('a genuine answer passes, however it writes its numbers', async () => {
    expect(await place(answer(echo()))).toMatchObject({ ok: true, buyingPowerChange: -100 })
    expect(await place(answer(echo({ price: 1, legs: [{ ...leg, quantity: '1.0' }] }), { errors: [] }))).toMatchObject({ ok: true })
    // not every answer carries these
    expect(await place(answer(echo({ 'external-identifier': undefined }), { errors: null }))).toMatchObject({ ok: true })
    expect(await place(answer(echo(), { 'buying-power-effect': { 'change-in-buying-power': '0.0', 'change-in-buying-power-effect': 'None' } }))).toMatchObject({ ok: true, buyingPowerChange: 0 })
  })

  it('stops, GTD, futures, spreads and even-money prices pass when echoed as sent', async () => {
    const pass = async (o: OrderRequest, over: Json = {}) => {
      const sent = toApiOrder(o, 'td-x')
      expect(await place(answer({ ...sent, 'account-number': 'A1', ...over }), sent)).toMatchObject({ ok: true })
    }
    await pass({ ...limit, orderType: 'Stop Limit', timeInForce: 'GTD', gtcDate: '2027-01-15', stopTrigger: 1.5 })
    await pass({ ...limit, orderType: 'Stop', price: undefined, priceEffect: undefined, stopTrigger: 1.5 })
    await pass({ ...limit, orderType: 'Market', price: undefined, priceEffect: undefined })
    // a plain futures Buy may come back with its open/close intent
    await pass({ ...limit, legs: [{ instrumentType: 'Future', symbol: '/ESZ6', quantity: 1, action: 'Buy' }] }, { legs: [{ 'instrument-type': 'Future', symbol: '/ESZ6', quantity: 1, action: 'Buy to Open' }] })
    const spread: OrderRequest = { ...limit, price: 0, legs: [100, 105].map((k, i) => ({ instrumentType: 'Equity Option', symbol: `AAPL  270115C00${k}000`, quantity: 1, action: i ? 'Sell to Open' : 'Buy to Open' })) }
    await pass(spread, { 'price-effect': 'None', legs: [...(toApiOrder(spread).legs as Json[])].reverse() })
  })

  it('reported errors deny it, with their text', async () => {
    expect(await place(answer(echo(), { errors: [{ code: 'denied', message: 'No' }] }))).toMatchObject({ ok: false, errors: [{ code: 'denied', message: 'No' }] })
  })

  it.each<[string, Json]>([
    ['the reviewed counterexample', answer({ 'order-type': 'Market', legs: [null] }, { errors: { code: 'denied' }, 'buying-power-effect': { 'change-in-buying-power': '100', 'change-in-buying-power-effect': 'typo' } })],
    ['errors that are not a list', answer(echo(), { errors: { code: 'denied' } })],
    ['errors as text', answer(echo(), { errors: 'denied' })],
    ['an unknown buying-power effect', answer(echo(), { 'buying-power-effect': { ...bpe, 'change-in-buying-power-effect': 'typo' } })],
    ['a change with no direction', answer(echo(), { 'buying-power-effect': { ...bpe, 'change-in-buying-power-effect': 'None' } })],
    ['a change that is not a number', answer(echo(), { 'buying-power-effect': { ...bpe, 'change-in-buying-power': [] } })],
    ['no account', answer(echo({ 'account-number': undefined }))],
    ['another account', answer(echo({ 'account-number': 'B2' }))],
    ['another external id', answer(echo({ 'external-identifier': 'td-y' }))],
    ['legs that are not legs', answer(echo({ legs: [null] }))],
    ['a leg without an action', answer(echo({ legs: [{ ...leg, action: undefined }] }))],
    ['another symbol', answer(echo({ legs: [{ ...leg, symbol: 'MSFT' }] }))],
    ['another instrument type', answer(echo({ legs: [{ ...leg, 'instrument-type': 'Equity Option' }] }))],
    ['another side', answer(echo({ legs: [{ ...leg, action: 'Sell to Open' }] }))],
    ['another quantity', answer(echo({ legs: [{ ...leg, quantity: 10 }] }))],
    ['an extra leg', answer(echo({ legs: [leg, { ...leg, symbol: 'MSFT' }] }))],
    ['another order type', answer(echo({ 'order-type': 'Market' }))],
    ['another time in force', answer(echo({ 'time-in-force': 'GTC' }))],
    ['another price', answer(echo({ price: '10.0' }))],
    ['no price', answer(echo({ price: undefined }))],
    ['another price effect', answer(echo({ 'price-effect': 'Credit' }))]
  ])('refuses %s', async (_what, data) => {
    await expect(place(data)).rejects.toThrow(/dry-run/)
  })

  it('one echoed leg never stands for two sent legs', async () => {
    const call = (over: Json = {}) => ({ 'instrument-type': 'Equity Option', symbol: 'AAPL  270115C00100000', quantity: 1, action: 'Buy to Open', ...over })
    const sent = { ...body, legs: [call(), call()] }
    await expect(place(answer(echo({ legs: [call(), call({ symbol: 'AAPL  270115C00105000', action: 'Sell to Open' })] })), sent)).rejects.toThrow(/dry-run/)
  })

  it('refuses another stop trigger or GTD date', async () => {
    const sent = toApiOrder({ ...limit, orderType: 'Stop Limit', timeInForce: 'GTD', gtcDate: '2027-01-15', stopTrigger: 1.5 }, 'td-x')
    await expect(place(answer({ ...sent, 'account-number': 'A1', 'stop-trigger': '2' }), sent)).rejects.toThrow(/dry-run/)
    await expect(place(answer({ ...sent, 'account-number': 'A1', 'gtc-date': '2027-02-15' }), sent)).rejects.toThrow(/dry-run/)
  })

  it('a change is compared with the legs of the original order', async () => {
    const { legs: _legs, ...change } = body
    const run = async (order: unknown, original?: OrderRequest['legs']) =>
      (await brokerage({ 'POST /accounts/A1/orders/5005/dry-run': answer(order) })).dryRun('A1', 'replace', change, '5005', original)
    expect(await run(echo(), limit.legs)).toMatchObject({ ok: true })
    await expect(run(echo({ legs: [{ ...leg, quantity: 2 }] }), limit.legs)).rejects.toThrow(/dry-run/)
    await expect(run(echo({ price: '2' }), limit.legs)).rejects.toThrow(/dry-run/)
    // nothing to compare the legs with is not a pass
    await expect(run(echo())).rejects.toThrow(/dry-run/)
  })

  describe('brackets', () => {
    const sent = toApiBracket({ entry: limit, takeProfit: 2, stopLoss: 0.5, exitTif: 'GTC' }, 'td-x') as Json
    const [profit, stop] = sent.orders as Json[]
    const co = (over: Json = {}): Json => ({ type: 'OTOCO', 'account-number': 'A1', 'trigger-order': echo(), orders: [profit, stop].map((o) => ({ ...o, 'account-number': 'A1' })), ...over })
    const run = async (complex: unknown, body = sent) =>
      (await brokerage({ 'POST /accounts/A1/complex-orders/dry-run': { 'complex-order': complex, warnings: [], 'buying-power-effect': bpe } })).dryRun('A1', 'bracket', body)

    it('passes as sent, with the account on the group or the trigger, and exits in any order or not returned', async () => {
      expect(await run(co())).toMatchObject({ ok: true })
      expect(await run(co({ 'account-number': undefined, orders: [stop, profit] }))).toMatchObject({ ok: true })
      expect(await run(co({ 'trigger-order': echo({ 'account-number': undefined }), orders: undefined }))).toMatchObject({ ok: true })
    })

    it('a futures bracket may come back as opening then closing, never another way', async () => {
      const entry: OrderRequest = { ...limit, legs: [{ instrumentType: 'Future', symbol: '/ESZ6', quantity: 1, action: 'Buy' }] }
      const future = toApiBracket({ entry, takeProfit: 2, exitTif: 'GTC' }, 'td-x') as Json
      const as = (o: Json, action: string) => ({ ...o, legs: [{ ...o.legs[0], action }] })
      const answered = (open: string, close: string) =>
        run({ ...future, 'account-number': 'A1', 'trigger-order': as(future['trigger-order'], open), orders: [as(future.orders[0], close)] }, future)
      expect(await answered('Buy', 'Sell')).toMatchObject({ ok: true })
      expect(await answered('Buy to Open', 'Sell to Close')).toMatchObject({ ok: true })
      await expect(answered('Buy to Open', 'Sell to Open')).rejects.toThrow(/dry-run/)
      await expect(answered('Buy to Close', 'Sell to Close')).rejects.toThrow(/dry-run/)
    })

    it.each<[string, Json]>([
      ['neither the exits nor the external id', co({ 'trigger-order': echo({ 'external-identifier': undefined }), orders: undefined })],
      ['null exits and no external id', co({ 'trigger-order': echo({ 'external-identifier': null }), orders: null })],
      ['no account anywhere', co({ 'account-number': undefined, 'trigger-order': echo({ 'account-number': undefined }) })],
      ['a group of another account', co({ 'account-number': 'B2' })],
      ['another entry', co({ 'trigger-order': echo({ price: '3' }) })],
      ['another kind of group', co({ type: 'OCO' })],
      ['exits that are not a list', co({ orders: {} })],
      ['a missing exit', co({ orders: [profit] })],
      ['the same exit twice', co({ orders: [profit, profit] })],
      ['an unreadable exit', co({ orders: [profit, null] })],
      ['another take-profit price', co({ orders: [{ ...profit, price: '20' }, stop] })],
      ['another stop trigger', co({ orders: [profit, { ...stop, 'stop-trigger': '0.05' }] })],
      ['an exit on another account', co({ orders: [profit, { ...stop, 'account-number': 'B2' }] })],
      ['an exit that opens', co({ orders: [profit, { ...stop, legs: [leg] }] })]
    ])('refuses %s', async (_what, complex) => {
      await expect(run(complex)).rejects.toThrow(/dry-run/)
    })
  })
})
