// What Face ID / Touch ID shows, taken where the app hands it over to be signed.
import { toApiBracket } from '@tasty-desk/core/orders'
import type { AccountSnapshot, AgentApproval, BracketRequest, Order, OrderIntent } from '@tasty-desk/core/types'
import { beforeEach, expect, it, vi } from 'vitest'
import { applyAccounts } from '../lib/data'
import { answerApproval, approvalReview, cancelOrder, editTicket, review, reviewChange, send, sendChange, ticketPhase } from '../lib/orders'
import { intentOf } from './intents'

const { prompts, call, listeners, client } = vi.hoisted(() => ({
  prompts: [] as string[],
  call: vi.fn(),
  listeners: new Map<string, () => void>(),
  client: { pendingIntents: [] as string[], refreshIntent: vi.fn(async () => {}) }
}))
vi.mock('../lib/persist', () => ({ readJson: () => undefined, writeJson: () => {}, stored: (k: string) => k }))
vi.mock('../lib/device', () => ({ confirmTrade: () => {} }))
vi.mock('../lib/quotes', () => ({ getQuote: () => undefined, isFresh: () => false }))
vi.mock('../lib/conn', () => {
  const sign = async (_: unknown, __: unknown, prompt: string) => {
    prompts.push(prompt)
    return { id: 'x', outcome: 'accepted', updatedAt: 1 }
  }
  return {
    call,
    conn: { get: () => ({ status: { env: 'mock' } }) },
    loadIntents: async () => {},
    onServer: (name: string, fn: () => void) => listeners.set(name, fn),
    getClient: () => client,
    signingClient: () => ({ submitConfirmed: sign, cancelConfirmed: sign, approveConfirmed: sign })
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

it('refreshes the displayed result by id even when a new client has no history', () => {
  const intent = intentOf({ outcome: 'accepted' })
  ticketPhase.set({ kind: 'sent', intent, label: 'Buy JPM' })
  listeners.get('ready')!()
  expect(client.refreshIntent).toHaveBeenCalledWith(intent.id)
  // The SDK already reads the orders it is tracking.
  client.pendingIntents = [intent.id]
  listeners.get('ready')!()
  expect(client.refreshIntent).toHaveBeenCalledTimes(1)
  client.pendingIntents = []
  ticketPhase.set({ kind: 'editing' })
})

it('a bracket: the entry and both exits, each with its own price and time in force', async () => {
  call.mockImplementation(async (_: string, p: { bracket: BracketRequest }) => intentOf({ operation: 'bracket', request: toApiBracket(p.bracket, 'td-1') }))
  editTicket((d) => ({ ...d, legs: [{ instrument: { symbol: 'JPM', instrumentType: 'Equity', streamerSymbol: 'JPM' }, side: 'buy', ratio: 1 }], limit: 315.83, bracket: { takeProfit: 340, stopLoss: 290 } }))
  await review()
  const words = 'BUY 1 JPM · LMT 315.83 · DAY · TP 340 GTC / SL 290 GTC · SIM'
  expect(ticketPhase.get()).toMatchObject({ kind: 'reviewed', label: words })
  await send()
  expect(prompts).toEqual([`${words} · account …0001`])
})

it('a change: every price it has and will have', async () => {
  const o = order('90', { orderType: 'Stop Limit', stopTrigger: 95, price: 94.5, complexOrderId: undefined })
  call.mockImplementation(async (): Promise<OrderIntent> => intentOf({ operation: 'replace', request: { 'order-type': 'Stop Limit', 'time-in-force': 'GTC', price: '94', 'price-effect': 'Credit', 'stop-trigger': '95' } }))
  await reviewChange(o, 94)
  await sendChange()
  expect(prompts).toEqual(['CHANGE #90 SELL CLOSE 1 JPM · STP LMT 95/94.5 → 95/94 · GTC · SIM · account …0001'])
})

it('a cancel: one order, or every working order of the bracket', async () => {
  await cancelOrder(entry)
  await cancelOrder(entry, true)
  expect(prompts).toEqual([
    'CANCEL #77 BUY OPEN 1 JPM · LMT 315.83 · DAY · SIM · account …0001',
    'CANCEL BRACKET #9: #77 BUY OPEN 1 JPM · LMT 315.83 · DAY / #78 SELL CLOSE 1 JPM · LMT 340 · GTC / #79 SELL CLOSE 1 JPM · STP 290 · GTC · SIM · account …0001'
  ])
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
