// What became of an order stays in the app until it was seen, whatever takes the ticket off the screen.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SEEN_MS, answerSeen, goOn, inTicket, keepAnswer, placesShown, showInPlace, showInTicket, ticketShown, unseen } from '../lib/answers'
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

  it('a change or a cancel: where its order is, not in the ticket, nor on the other screen', () => {
    keepAnswer({ intent, label }, sent('i1', 'accepted'), 'orders')
    const offs = [showInTicket(sent('i2')), showInPlace('chart'), showInPlace('orders', false)]
    expect(placesShown.get()).toEqual({ orders: 1, chart: 1 })
    vi.advanceTimersByTime(60_000)
    expect(ids()).toEqual(['i1'])
    offs.push(showInPlace('orders'))
    vi.advanceTimersByTime(SEEN_MS)
    expect(ids()).toEqual([])
    offs.forEach((off) => off())
    expect(placesShown.get()).toEqual({ orders: 0, chart: 0 })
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
