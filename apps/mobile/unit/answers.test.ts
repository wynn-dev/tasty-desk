// What became of an order stays in the app until it was seen, whatever takes the ticket off the screen.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SEEN_MS, answerSeen, cover, goOn, inTicket, keepAnswer, openSheets, showInTicket, ticketShown, uncovered, unseen, type OpenSheet } from '../lib/answers'
import type { Phase } from '../lib/ticketMachine'
import { intentOf } from './intents'

vi.mock('../lib/persist', () => ({ readJson: () => undefined, writeJson: () => {}, stored: (k: string) => k }))

const intent = intentOf({ id: 'i1' })
const label = 'BUY 1 JPM'
const sent = (id = 'i1', outcome = 'rejected'): Phase => ({ kind: 'sent', intent: intentOf({ id, outcome: outcome as never }), label })
const ids = () => unseen.get().map((a) => a.intent.id)

beforeEach(() => {
  vi.useFakeTimers()
  unseen.set([])
})
afterEach(() => vi.useRealTimers())

describe('what is kept', () => {
  it.each<[string, Phase, string | undefined | null]>([
    ['an outcome', sent(), undefined],
    ['nothing went out, and why', { kind: 'reviewed', intent, label, note: 'not connected' }, 'not connected'],
    ['the review ran out as it was signed', { kind: 'failed', messages: ['Not connected', 'The review expired.'] }, 'Not connected · The review expired.'],
    ['a review that was not confirmed', { kind: 'reviewed', intent, label }, null],
    ['an empty ticket', { kind: 'editing' }, null]
  ])('%s', (_, phase, notSent) => {
    keepAnswer({ intent, label }, phase)
    expect(unseen.get().map((a) => a.notSent)).toEqual(notSent === null ? [] : [notSent])
    if (notSent !== null) expect(inTicket(unseen.get()[0], phase)).toBe(true)
  })

  it('one for each order: a second try takes the place of the first', () => {
    keepAnswer({ intent, label }, { kind: 'reviewed', intent, label, note: 'not connected' })
    keepAnswer({ intent, label }, sent('i2'))
    keepAnswer({ intent, label }, sent('i1', 'accepted'))
    expect(ids()).toEqual(['i2', 'i1'])
    answerSeen('i2')
    expect(ids()).toEqual(['i1'])
  })
})

describe('seen', () => {
  it('once the ticket had it on the screen for a moment', () => {
    keepAnswer({ intent, label }, sent())
    const off = showInTicket(sent())
    vi.advanceTimersByTime(SEEN_MS - 1)
    expect(ids()).toEqual(['i1'])
    vi.advanceTimersByTime(1)
    expect(ids()).toEqual([])
    off()
  })

  it('not on a screen that is folded away as it comes, nor by a new order made elsewhere', () => {
    keepAnswer({ intent, label }, sent())
    const off = showInTicket(sent())
    vi.advanceTimersByTime(SEEN_MS / 2)
    off()
    expect(ticketShown.get()).toBe(false)
    goOn(sent())
    vi.advanceTimersByTime(60_000)
    expect(ids()).toEqual(['i1'])
  })

  it('not while the app is locked or in the background', () => {
    keepAnswer({ intent, label }, sent())
    const off = showInTicket(sent(), false)
    vi.advanceTimersByTime(60_000)
    expect(ids()).toEqual(['i1'])
    off()
  })

  it('when the person goes on from the ticket that says it', () => {
    keepAnswer({ intent, label }, sent('i0'))
    keepAnswer({ intent, label }, sent())
    const off = showInTicket(sent())
    goOn(sent())
    expect(ids()).toEqual(['i0'])
    off()
  })
})

describe('which open sheet can be read', () => {
  const readable = (sheet?: OpenSheet) => uncovered(openSheets.get(), sheet)

  it('the last one opened, and a screen only while none is', () => {
    const ticket: OpenSheet = {}
    const change: OpenSheet = {}
    expect(readable()).toBe(true)
    const closeTicket = cover(ticket)
    expect([readable(), readable(ticket)]).toEqual([false, true])
    const closeChange = cover(change)
    expect([readable(ticket), readable(change)]).toEqual([false, true])
    // the lower one goes first: the upper one stays as it was
    closeTicket()
    expect([readable(), readable(change)]).toEqual([false, true])
    closeChange()
    expect(readable()).toBe(true)
  })

  it('one opened from another is above it, whichever is told of first', () => {
    const ticket: OpenSheet = {}
    const account: OpenSheet = { from: ticket }
    const warning: OpenSheet = { from: account }
    const close = [cover(warning), cover(ticket), cover(account)]
    expect(openSheets.get()).toEqual([ticket, account, warning])
    close.forEach((c) => c())
    expect(openSheets.get()).toEqual([])
  })

  it('an agent’s request lies over a sheet that opens after it', () => {
    const request: OpenSheet = { over: true }
    const ticket: OpenSheet = {}
    const close = [cover(request), cover(ticket)]
    expect([readable(ticket), readable(request)]).toEqual([false, true])
    close[0]()
    expect(readable(ticket)).toBe(true)
    close[1]()
  })
})
