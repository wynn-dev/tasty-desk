// What Face ID / Touch ID shows, taken where the app hands it over to be signed.
import { toApiBracket, toApiOrder } from '@tasty-desk/core/orders'
import type { AccountSnapshot, AgentApproval, BracketRequest, Order, OrderIntent, OrderRequest } from '@tasty-desk/core/types'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { account, applyAccounts, chooseAccount } from '../lib/data'
import { putIntents } from '../lib/intents'
import { signedWords } from '../lib/orderFlow'
import { answerApproval, approvalReview, cancelPhase, changePhase, editCancel, editTicket, newTicket, review, reviewCancel, reviewChange, send, sendCancel, sendChange, ticketPhase } from '../lib/orders'
import { ticket } from '../lib/state'
import { emptyDraft } from '../lib/ticket'
import { canSend, type Sent } from '../lib/ticketMachine'
import { intentOf } from './intents'

const { prompts, answers, call, listeners, client } = vi.hoisted(() => ({
  prompts: [] as string[],
  /** what the server says to a send, first to last; accepted when there is nothing here */
  answers: [] as object[],
  call: vi.fn(),
  listeners: [] as [name: string, fn: (x?: unknown) => void][],
  client: { pendingIntents: [] as string[], refreshIntent: vi.fn(async () => {}) }
}))
vi.mock('../lib/persist', () => ({ readJson: () => undefined, writeJson: () => {}, stored: (k: string) => k }))
vi.mock('../lib/device', () => ({ confirmTrade: () => {} }))
vi.mock('../lib/quotes', () => ({ getQuote: () => undefined, isFresh: () => false }))
vi.mock('../lib/conn', () => {
  const sign = async (i: { id: string }, _: unknown, prompt: string) => {
    prompts.push(prompt)
    return { ...i, outcome: 'accepted', updatedAt: 2000, ...answers.shift() }
  }
  return {
    call,
    onServer: (name: string, fn: (x?: unknown) => void) => listeners.push([name, fn]),
    conn: { get: () => ({ state: 'ready', device: { id: 'dev_1' } }) },
    getClient: () => client,
    signingClient: () => ({ submitConfirmed: sign, approveConfirmed: sign })
  }
})

const order = (id: string, x: Partial<Order>): Order => ({
  id,
  accountNumber: 'SIM0001',
  status: 'Live',
  orderType: 'Limit',
  timeInForce: 'GTC',
  priceEffect: 'Credit',
  underlying: 'JPM',
  legs: [{ instrumentType: 'Equity', symbol: 'JPM', quantity: 1, action: 'Sell to Close' }],
  cancellable: true,
  editable: true,
  complexOrderId: '9',
  ...x
})
const entry = order('77', { price: 315.83, timeInForce: 'Day', priceEffect: 'Debit', legs: [{ instrumentType: 'Equity', symbol: 'JPM', quantity: 1, action: 'Buy to Open' }] })
const profit = order('78', { status: 'Contingent', price: 340 })
const loss = order('79', { status: 'Contingent', orderType: 'Stop', stopTrigger: 290 })

beforeEach(() => {
  prompts.length = 0
  const others = [order('80', { status: 'Cancelled', price: 1 }), order('81', { complexOrderId: '10', price: 2 }), order('82', { complexOrderId: undefined, price: 3 })]
  applyAccounts([{ accountNumber: 'SIM0001', accounts: [], positions: [], orders: [entry, profit, loss, ...others] } as unknown as AccountSnapshot], undefined)
})

const ready = () => listeners.forEach(([name, fn]) => name === 'ready' && fn())

it('refreshes the displayed result by id even when a new client has no history', () => {
  const intent = intentOf({ outcome: 'accepted' })
  ticketPhase.set({ kind: 'sent', intent, label: 'Buy JPM' })
  ready()
  expect(client.refreshIntent).toHaveBeenCalledWith(intent.id)
  // The SDK already reads the orders it is tracking.
  client.pendingIntents = [intent.id]
  ready()
  expect(client.refreshIntent).toHaveBeenCalledTimes(1)
  client.pendingIntents = []
  ticketPhase.set({ kind: 'editing' })
})

it('a future that only brings its position down is reviewed as a close', async () => {
  const legs = [{ instrument: { symbol: '/ESH7', instrumentType: 'Future' as const, streamerSymbol: '/ESH27:XCME' }, side: 'sell' as const, ratio: 1 }]
  const hold = (...quantity: number[]) =>
    applyAccounts([{ accountNumber: 'SIM0001', accounts: [], positions: quantity.map((q) => ({ symbol: '/ESH7', quantity: q })), orders: [] } as unknown as AccountSnapshot], undefined)
  const asked = async (side: 'buy' | 'sell', quantity: number) => {
    call.mockClear()
    editTicket((d) => ({ ...d, legs: [{ ...legs[0], side }], quantity, orderType: 'Market', limit: undefined, bracket: undefined }))
    await review()
    return (call.mock.calls[0]![1] as { closes?: true }).closes
  }
  const effects = [{ symbol: '/ESH7', action: 'Sell' as const, quantity: 1, position: 1, effect: 'closes' as const }]
  call.mockImplementation(async (_: string, p: { order: OrderRequest; closes?: true }) => intentOf({ request: toApiOrder(p.order), effects }))
  hold(1)
  expect(await asked('buy', 1)).toBeUndefined()
  expect(await asked('sell', 2)).toBeUndefined()
  expect(await asked('sell', 1)).toBe(true)
  expect(ticketPhase.get()).toMatchObject({ kind: 'reviewed', intent: { effects } })
  hold()
  await expect.poll(() => ticketPhase.get().kind).toBe('editing')
  hold(-2)
  expect(await asked('sell', 1)).toBeUndefined()
  expect(await asked('buy', 2)).toBe(true)
  hold()
  expect(await asked('sell', 1)).toBeUndefined()
  // a server that does not know what an order does to the position: nothing to send
  hold(1)
  call.mockImplementation(async (_: string, p: { order: OrderRequest }) => intentOf({ request: toApiOrder(p.order) }))
  expect(await asked('sell', 1)).toBe(true)
  expect(ticketPhase.get()).toMatchObject({ kind: 'failed', messages: [expect.stringContaining('Update the server')] })
  newTicket()
})

it('a reviewed change cannot be sent once another device replaced its order, also before the account says so', async () => {
  const mine = intentOf({ operation: 'replace', targetOrderId: '82', request: { 'order-type': 'Limit', 'time-in-force': 'GTC', price: '4', 'price-effect': 'Credit' }, summary: ['Change order #82 to 4.00'] })
  const other = (outcome: OrderIntent['outcome']) =>
    intentOf({ ...mine, id: 'another', outcome, principal: { kind: 'device', id: 'dev_2' }, ...(outcome === 'accepted' && { broker: { orderId: '83', originalOrderId: '82', orders: [{ id: '83', status: 'Live', quantity: 1 }] } }) } as Partial<OrderIntent>)
  call.mockResolvedValueOnce(mine)
  await reviewChange(account.get()!.orders.find((o) => o.id === '82')!, 4)
  putIntents(other('pending'))
  await Promise.resolve()
  expect(canSend(changePhase.get())).toBe(true)
  putIntents(other('accepted'))
  await Promise.resolve()
  expect(canSend(changePhase.get())).toBe(false)
  expect(changePhase.get()).toMatchObject({ kind: 'failed', messages: [expect.stringContaining('The order changed')] })
})

it('a bracket: the entry and both exits, each with its own price and time in force', async () => {
  call.mockImplementation(async (_: string, p: { bracket: BracketRequest }) => intentOf({ operation: 'bracket', request: toApiBracket(p.bracket, 'td-1') }))
  editTicket((d) => ({ ...d, legs: [{ instrument: { symbol: 'JPM', instrumentType: 'Equity', streamerSymbol: 'JPM' }, side: 'buy', ratio: 1 }], limit: 315.83, bracket: { takeProfit: 340, stopLoss: 290 } }))
  await review()
  const words = 'BUY 1 JPM · LMT 315.83 · DAY · TP 340.00 GTC / SL 290.00 GTC · SIM'
  expect(ticketPhase.get()).toMatchObject({ kind: 'reviewed', label: words })
  await send()
  expect(prompts).toEqual([`${words} · account …0001`])
})

it.each(['refused', 'rejected', 'expired', 'denied'] as const)('an order that was %s can be reviewed again as it stands: a review and a signature of its own', async (outcome) => {
  prompts.length = 0
  const request = { 'order-type': 'Limit', 'time-in-force': 'Day', price: '1', 'price-effect': 'Debit', legs: [{ 'instrument-type': 'Equity', symbol: 'JPM', quantity: 1, action: 'Buy to Open' }] }
  let n = 0
  call.mockReset().mockImplementation(async (method: string) => (method === 'orders.preview' ? intentOf({ id: `try-${++n}`, request }) : null))
  editTicket(() => ({ ...emptyDraft(), legs: [{ instrument: { symbol: 'JPM', instrumentType: 'Equity', streamerSymbol: 'JPM' }, side: 'buy', ratio: 1 }], limit: 1 }))
  const draft = ticket.get()
  await review()
  answers.push({ outcome })
  await send()
  expect(ticketPhase.get()).toMatchObject({ kind: 'sent', intent: { id: 'try-1', outcome } })
  expect(ticket.get()).toEqual(draft)
  // sending again without a review does nothing
  await send()
  expect(prompts).toHaveLength(1)
  await review()
  expect(ticketPhase.get()).toMatchObject({ kind: 'reviewed', intent: { id: 'try-2' } })
  const asked = call.mock.calls.filter(([m]) => m === 'orders.preview').map(([, p]) => (p as { clientRequestId: string }).clientRequestId)
  expect(new Set(asked).size).toBe(2)
  await send()
  expect(prompts).toHaveLength(2)
  newTicket()
})

it.each<[string, Partial<OrderIntent>]>([
  ['sent', {}],
  ['unknown', { outcome: 'unknown' }],
  ['rejected', { outcome: 'rejected', error: 'No buying power' }],
  ['filled', { broker: { orderId: '7', status: 'Filled', updatedAt: 5000, orders: [] } }]
])('a ticket that was %s names the account it was sent for, whichever is selected', async (_, answer) => {
  const request = { 'order-type': 'Limit', 'time-in-force': 'Day', price: '1', 'price-effect': 'Debit', legs: [{ 'instrument-type': 'Equity', symbol: 'JPM', quantity: 1, action: 'Buy to Open' }] }
  call.mockReset().mockImplementation(async (method: string) => (method === 'orders.preview' ? intentOf({ request }) : null))
  editTicket(() => ({ ...emptyDraft(), legs: [{ instrument: { symbol: 'JPM', instrumentType: 'Equity', streamerSymbol: 'JPM' }, side: 'buy', ratio: 1 }], limit: 1 }))
  await review()
  answers.push(answer)
  await send()
  const others = ['SIM0001', 'SIM0002'].map((accountNumber) => ({ accountNumber, accounts: [], positions: [], orders: [] }) as unknown as AccountSnapshot)
  applyAccounts(others, undefined)
  chooseAccount('SIM0002')
  await Promise.resolve()
  expect(account.get()!.accountNumber).toBe('SIM0002')
  const p = ticketPhase.get()
  expect(p).toMatchObject({ kind: 'sent', intent: answer })
  expect(signedWords(p as Sent)).toMatch(/ · account …0001$/)
  newTicket()
  chooseAccount('SIM0001')
})

it("a change: only what the server's review says, whatever this phone's copy of the order says", async () => {
  // 10 shares here, 100 at the server: the change is for 100
  const o = order('90', { orderType: 'Stop Limit', stopTrigger: 95, price: 94.5, complexOrderId: undefined, legs: [{ instrumentType: 'Equity', symbol: 'JPM', quantity: 10, action: 'Sell to Close' }] })
  const summary = ['Change order #90 (Live, Stop Limit $94.75 credit, trigger $95.00, GTC) to:', 'Sell to Close 100 JPM (Equity)', 'Stop Limit $94.00 credit, trigger $95.00, GTC', 'Account SIM0001 · SIMULATOR']
  const request = { 'order-type': 'Stop Limit', 'time-in-force': 'GTC', price: '94', 'price-effect': 'Credit', 'stop-trigger': '95' }
  call.mockImplementation(async (): Promise<OrderIntent> => intentOf({ operation: 'replace', targetOrderId: '90', request, summary }))
  await reviewChange(o, 94)
  const words = 'Change order #90 (Live, Stop Limit $94.75 credit, trigger $95.00, GTC) to: · Sell to Close 100 JPM (Equity) · Stop Limit $94.00 credit, trigger $95.00, GTC · Account SIM0001 · SIMULATOR'
  expect(changePhase.get()).toMatchObject({ kind: 'reviewed', label: words })
  await sendChange()
  expect(prompts).toEqual([`${words} · account …0001`])
})

describe('a cancel', () => {
  const lines = ['Cancel complex order 9: 2 open orders', '#78 take profit of OTOCO 9: Sell to Close 1 JPM · Limit $340.00 credit, GTC · Live', '#79 stop loss of OTOCO 9: Sell to Close 1 JPM · Stop, trigger $290.00, GTC · Contingent', 'Account SIM0001']
  const listed = (id: string, summary = lines) => intentOf({ id, operation: 'cancel', targetComplexOrderId: '9', request: undefined, dryRun: undefined, summary })
  const bracket = { accountNumber: 'SIM0001', complexOrderId: '9' }
  beforeEach(() => {
    editCancel()
    call.mockReset()
  })

  it('is reviewed by the server first, and signs every line of that review', async () => {
    call.mockResolvedValueOnce(listed('c1'))
    await reviewCancel(bracket)
    expect(call.mock.calls).toEqual([['orders.prepareCancel', { ...bracket, orderId: undefined, clientRequestId: expect.any(String) }]])
    expect(prompts).toEqual([])
    await sendCancel()
    expect(prompts).toEqual([`${lines.join(' · ')} · SIM · account …0001`])
    expect(cancelPhase.get()).toMatchObject({ kind: 'sent', intent: { id: 'c1', outcome: 'accepted' } })
    expect(call).toHaveBeenCalledTimes(1)
  })

  it('refused because an order changed: the new review and why, and nothing goes out without another signature', async () => {
    const now = [...lines.slice(0, 2), '#80 stop loss of OTOCO 9: Sell to Close 1 JPM · Stop, trigger $285.00, GTC · Contingent', lines[3]]
    call.mockResolvedValueOnce(listed('c1')).mockResolvedValueOnce(listed('c2', now))
    answers.push({ outcome: 'refused', error: 'Changed since the review: #79 is no longer open' })
    await reviewCancel(bracket)
    await sendCancel()
    expect(cancelPhase.get()).toMatchObject({ kind: 'reviewed', intent: { id: 'c2' }, label: expect.stringContaining('#80 stop loss'), note: 'Not sent: Changed since the review: #79 is no longer open' })
    expect(prompts).toHaveLength(1)
    const [first, second] = call.mock.calls
    expect(second[1].clientRequestId).not.toBe(first[1].clientRequestId)
    await sendCancel()
    expect(prompts[1]).toContain('#80 stop loss')
    expect(call).toHaveBeenCalledTimes(2)
  })

  it('refused and nothing left to cancel: says both', async () => {
    call.mockResolvedValueOnce(listed('c1')).mockRejectedValueOnce(new Error('Every order in complex order 9 is already done'))
    answers.push({ outcome: 'refused', error: 'Changed since the review' })
    await reviewCancel(bracket)
    await sendCancel()
    expect(cancelPhase.get()).toEqual({ kind: 'failed', messages: ['Not sent: Changed since the review', 'Every order in complex order 9 is already done'] })
  })

  it('any other answer is final: nothing is reviewed or sent again by itself', async () => {
    for (const outcome of ['accepted', 'rejected', 'unknown', 'settled']) {
      call.mockReset().mockResolvedValueOnce(listed('c1'))
      answers.push({ outcome })
      await reviewCancel(bracket)
      await sendCancel()
      expect(cancelPhase.get()).toMatchObject({ kind: 'sent', intent: { outcome } })
      expect(call).toHaveBeenCalledTimes(1)
    }
  })

  it('after an unknown one asks for another by the name of the first, of exactly the order offered', async () => {
    call.mockResolvedValueOnce(listed('c2', ['An earlier cancel (intent c1) has an unknown outcome. This sends another one.', ...lines]))
    await reviewCancel({ accountNumber: 'SIM0001', after: 'c1', orderId: '79' })
    expect(call.mock.calls).toEqual([['orders.cancelAgain', { accountNumber: 'SIM0001', intentId: 'c1', orderId: '79', clientRequestId: expect.any(String) }]])
    await sendCancel()
    expect(prompts[0]).toMatch(/^An earlier cancel \(intent c1\) has an unknown outcome/)
  })

  it('its sheet gone while it is on its way: the answer is kept, and what is open now with it', async () => {
    call.mockResolvedValueOnce(listed('c1')).mockResolvedValueOnce(listed('c2'))
    answers.push({ outcome: 'refused', error: 'Changed since the review' })
    await reviewCancel(bracket)
    const sent = sendCancel()
    editCancel()
    await sent
    expect(cancelPhase.get()).toMatchObject({ kind: 'reviewed', intent: { id: 'c2' }, note: 'Not sent: Changed since the review' })
    expect(prompts).toHaveLength(1)
  })
})

it("an agent's request: every line of it", async () => {
  const lines = ['Buy to Open 1 JPM (Equity)', 'Limit $315.83 debit, Day', 'Exits (GTC): take profit $340.00, stop loss $290.00 → Sell to Close 1', 'Account SIM0001 · SIMULATOR']
  const a: AgentApproval = { id: 'a1', title: 'An agent wants to place a bracket order', lines, env: 'SIMULATOR', expiresAt: 0 }
  await answerApproval(a, true)
  expect(prompts).toEqual([`APPROVE on SIMULATOR: ${a.title} · ${lines.join(' · ')}`])
})

it("an agent's request whose review this phone was never sent: not approved until that review is here, rejected any time", async () => {
  const stored = intentOf({ id: 'i9', warnings: [{ code: 'margin', message: 'This order would exceed your buying power' }] })
  call.mockReset().mockImplementation(async (method: string) => (method === 'intents.get' ? stored : null))
  const a: AgentApproval = { id: 'a2', title: 'An agent wants to place an order', lines: ['Buy to Open 1 JPM (Equity)'], env: 'SIMULATOR', expiresAt: 0, intentId: 'i9' }
  await expect(answerApproval(a, true)).rejects.toThrow(/not on screen yet/)
  await expect(answerApproval(a, true, intentOf({ id: 'i8' }))).rejects.toThrow(/not on screen yet/)
  expect(prompts).toEqual([])
  const shown = await approvalReview('i9')
  expect(call).toHaveBeenLastCalledWith('intents.get', { intentId: 'i9' })
  expect(shown.warnings).toEqual(stored.warnings)
  await answerApproval(a, true, shown)
  expect(prompts).toHaveLength(1)
  await answerApproval(a, false)
  expect(call).toHaveBeenLastCalledWith('approvals.respond', { id: 'a2', approved: false })
})
