import type { Instrument } from '@tasty-desk/core/types'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { draftLines, gainAt, linesOf, moveDraftLine } from '../lib/draftLines'
import { closeTicket, openTicket, ticketOpen } from '../lib/nav'
import { ticketPhase } from '../lib/orders'
import { ticket, ui } from '../lib/state'
import { draftOf, type TicketDraft } from '../lib/ticket'
import type { Phase } from '../lib/ticketMachine'
import { intentOf } from './intents'

const calls = vi.hoisted(() => [] as string[])
vi.mock('../lib/conn', () => ({
  call: async (method: string) => {
    calls.push(method)
    return new Promise(() => {})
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
const ES: Instrument = { symbol: '/ESH7', instrumentType: 'Future', streamerSymbol: '/ESH27:XCME', tickSize: 0.25, multiplier: 50 }
const buy = (x: Partial<TicketDraft> = {}, i = NVDA): TicketDraft => ({ ...draftOf([{ instrument: i, side: 'buy', ratio: 1 }]), quantity: 100, limit: 185.9, bracket: { takeProfit: 194, stopLoss: 182 }, ...x })
const editing: Phase = { kind: 'editing' }
const reviewed = { kind: 'reviewed', intent: intentOf(), label: 'BUY 100 NVDA' } as Phase
const said = (d: TicketDraft, p: Phase = editing) => linesOf(d, p).map((l) => `${l.id} ${l.price} ${l.label}${l.draggable ? '' : ' fixed'}`)
const tick = () => new Promise<void>((r) => queueMicrotask(r))

beforeEach(() => {
  calls.length = 0
  ticketPhase.set(editing)
  ticket.set(buy())
  ticketOpen.set(false)
  ui.set((s) => ({ ...s, symbol: NVDA, contract: undefined }))
})

describe('the lines of a draft', () => {
  it('are its entry, target and stop, with what the whole order gains there', () => {
    expect(said(buy())).toEqual(['entry 185.9 Buy 100', 'target 194 Target +$810', 'stop 182 Stop -$390'])
    const [l] = buy().legs
    expect(said(buy({ legs: [{ ...l, side: 'sell' }], bracket: { takeProfit: 182 } }))).toEqual(['entry 185.9 Sell 100', 'target 182 Target +$390'])
  })
  it('a future counts its point value; an unknown one, or no size, says no money', () => {
    expect(gainAt(buy({ quantity: 2, limit: 6000 }, ES), 6010)).toBe(1000)
    expect(gainAt(buy({ quantity: 2, limit: 6000 }, { ...ES, multiplier: undefined }), 6010)).toBeUndefined()
    expect(said(buy({ quantity: NaN }))).toEqual(['entry 185.9 Buy', 'target 194 Target', 'stop 182 Stop'])
  })
  it('a stop order opens at its stop; a stop-limit has its trigger too; a market order has no entry', () => {
    expect(said(buy({ orderType: 'Stop', stop: 190, bracket: undefined }))).toEqual(['entry 190 Buy 100'])
    expect(said(buy({ orderType: 'Stop Limit', stop: 185, bracket: undefined }))).toEqual(['entry 185.9 Buy 100', 'trigger 185 Starts at'])
    expect(said(buy({ orderType: 'Market', bracket: undefined }))).toEqual([])
  })
  it('a price that was refused has no line, nor has a spread', () => {
    expect(said(buy({ limit: NaN }))).toEqual(['target 194 Target', 'stop 182 Stop'])
    expect(said(buy({ legs: [...buy().legs, ...buy().legs] }))).toEqual([])
  })
  it('stand still from the review on, and go when the order went out', () => {
    const ends = (outcome: 'reviewed' | 'accepted' | 'refused') => ({ kind: 'sent', intent: intentOf({ outcome }), label: '' }) as Phase
    const fixed = said(buy(), reviewed)
    expect(fixed.every((l) => l.endsWith('fixed'))).toBe(true)
    // the answer got lost
    expect(said(buy(), ends('reviewed'))).toEqual(fixed)
    expect(said(buy(), ends('accepted'))).toEqual([])
    expect(said(buy(), ends('refused'))).toEqual(said(buy()))
  })
})

describe('on the chart', () => {
  it('stand only while the ticket is open, over the chart of what it trades', async () => {
    await tick()
    expect(draftLines.get()).toEqual([])
    openTicket()
    await tick()
    expect(draftLines.get()).toHaveLength(3)
    ui.set((s) => ({ ...s, symbol: { ...NVDA, symbol: 'AMD' } }))
    await tick()
    expect(draftLines.get()).toEqual([])
    ui.set((s) => ({ ...s, symbol: NVDA }))
    closeTicket()
    await tick()
    expect(draftLines.get()).toEqual([])
  })
  it('a moved line lands on a valid price, as if typed, and nothing is sent', async () => {
    openTicket()
    moveDraftLine('target', 195.03)
    moveDraftLine('entry', 185.71)
    moveDraftLine('stop', 181.98)
    expect(ticket.get()).toMatchObject({ limit: 185.7, bracket: { takeProfit: 195.05, stopLoss: 182 } })
    const before = ticket.get()
    moveDraftLine('entry', 185.71)
    expect(ticket.get()).toBe(before)
    expect(calls).toEqual([])
  })
  it('a line does not move under a review, for an order that has no such price, or with an unknown step', () => {
    openTicket()
    ticketPhase.set(reviewed)
    moveDraftLine('entry', 150)
    expect([ticket.get().limit, ticketPhase.get()]).toEqual([185.9, reviewed])
    ticketPhase.set(editing)
    ticket.set(buy({ bracket: undefined }))
    moveDraftLine('stop', 150)
    expect(ticket.get().bracket).toBeUndefined()
    ticket.set(buy({}, { ...NVDA, tickSize: undefined }))
    moveDraftLine('entry', 150)
    expect(ticket.get().limit).toBe(185.9)
  })
})
