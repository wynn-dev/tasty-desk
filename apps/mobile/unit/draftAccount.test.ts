import type { AccountSnapshot, Instrument } from '@tasty-desk/core/types'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { account, applyAccounts, chooseAccount } from '../lib/data'
import { accountFor } from '../lib/draftAccount'
import { editTicket, newTicket, review, selectTicketAccount, ticketPhase } from '../lib/orders'
import { aside, startOrder, undoNewOrder } from '../lib/staging'
import { ticket } from '../lib/state'
import { draftOf } from '../lib/ticket'
import { intentOf } from './intents'

const calls = vi.hoisted(() => [] as string[])
vi.mock('../lib/conn', () => ({
  call: async (method: string, p: { accountNumber?: string }) => {
    calls.push(`${method} ${p.accountNumber ?? ''}`)
    return method === 'account.select' ? null : new Promise(() => {})
  },
  conn: { get: () => ({}), subscribe: () => () => {} },
  onServer: () => {},
  getClient: () => undefined,
  signingClient: () => undefined
}))
vi.mock('one', () => ({ One: { AppState: { current: () => 'active' } } }))
vi.mock('../lib/persist', () => ({ readJson: () => undefined, writeJson: () => {}, stored: (k: string) => k }))
vi.mock('../lib/quotes', () => ({ getQuote: () => undefined, isFresh: () => false }))
vi.mock('../lib/device', () => ({ confirmTrade: () => calls.push('SIGNED') }))
vi.mock('../lib/lock', () => ({ lock: { get: () => ({ locked: false }), subscribe: () => () => {} } }))

const NVDA: Instrument = { symbol: 'NVDA', instrumentType: 'Equity', streamerSymbol: 'NVDA', tickSize: 0.05 }
const SPY: Instrument = { symbol: 'SPY', instrumentType: 'Equity', streamerSymbol: 'SPY', tickSize: 0.01 }
const accounts = (...numbers: string[]) => applyAccounts(numbers.map((accountNumber) => ({ accountNumber, accounts: numbers.map((n) => ({ accountNumber: n })), positions: [], orders: [] }) as unknown as AccountSnapshot), undefined)
const chosen = () => account.get()!.accountNumber

beforeEach(() => {
  newTicket()
  aside.set(null)
  accounts('SIM0001', 'SIM0002')
  chooseAccount('SIM0001')
  startOrder(NVDA, 'buy', 180)
  calls.length = 0
})

describe('the account an order is written for', () => {
  it('is the one shown when it was written, whatever is edited or shown later', () => {
    expect(accountFor(ticket.get())).toBe('SIM0001')
    chooseAccount('SIM0002')
    editTicket((d) => ({ ...d, quantity: 7, limit: 181 }))
    expect(accountFor(ticket.get())).toBe('SIM0001')
    expect(accountFor(draftOf([]))).toBeUndefined()
  })

  it('no review for another one that merely happens to be shown', async () => {
    chooseAccount('SIM0002')
    await review()
    expect(ticketPhase.get()).toMatchObject({ kind: 'failed', messages: [expect.stringMatching(/…0001.*…0002/)] })
    expect(calls).toEqual([])
    chooseAccount('SIM0001')
    void review()
    expect(calls).toEqual(['orders.preview SIM0001'])
  })

  it('is another one once that is chosen for it', async () => {
    selectTicketAccount('SIM0002')
    expect([accountFor(ticket.get()), chosen()]).toEqual(['SIM0002', 'SIM0002'])
    void review()
    expect(calls).toEqual(['account.select SIM0002', 'orders.preview SIM0002'])
  })

  it('does not change while the order is being sent', () => {
    ticketPhase.set({ kind: 'sending', intent: intentOf(), label: 'BUY 1 NVDA' })
    selectTicketAccount('SIM0002')
    expect([accountFor(ticket.get()), chosen()]).toEqual(['SIM0001', 'SIM0001'])
    ticketPhase.set({ kind: 'editing' })
  })

  it('comes back with an order that waited behind another', () => {
    chooseAccount('SIM0002')
    startOrder(SPY, 'buy', 600)
    expect(accountFor(ticket.get())).toBe('SIM0002')
    undoNewOrder()
    expect([ticket.get().legs[0].instrument.symbol, accountFor(ticket.get()), chosen()]).toEqual(['NVDA', 'SIM0001', 'SIM0001'])
  })

  it('is no hindrance once the login has it no more', () => {
    accounts('SIM0002')
    expect(accountFor(ticket.get())).toBeUndefined()
  })
})
