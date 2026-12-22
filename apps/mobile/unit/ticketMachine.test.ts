import { describe, expect, it } from 'vitest'
import { canSend, isLost, step, type FlowEvent, type Phase } from '../lib/ticketMachine'
import { intentOf } from './intents'

const intent = intentOf()
const label = 'BUY 1 AAPL · LMT 1 · DAY · SIM'
const run = (p: Phase, ...events: FlowEvent[]) => events.reduce(step, p)
const reviewed = (): Phase => run({ kind: 'editing' }, { type: 'review', seq: 1 }, { type: 'reviewed', seq: 1, intent, label })

describe('order state machine', () => {
  it('goes editing → reviewing → reviewed → sending → sent, keeping the reviewed intent and its words', () => {
    let p = reviewed()
    expect(p).toEqual({ kind: 'reviewed', intent, label })
    expect(canSend(p)).toBe(true)
    p = step(p, { type: 'send' })
    expect(p).toEqual({ kind: 'sending', intent, label })
    expect(canSend(p)).toBe(false)
    const accepted = intentOf({ outcome: 'accepted', updatedAt: 2000 })
    p = step(p, { type: 'answered', intent: accepted })
    expect(p).toEqual({ kind: 'sent', intent: accepted, label })
    expect(canSend(p)).toBe(false)
  })

  it('drops the review on any edit, but never forgets an order being sent', () => {
    expect(step(reviewed(), { type: 'edit' })).toEqual({ kind: 'editing' })
    const sending = step(reviewed(), { type: 'send' })
    expect(step(sending, { type: 'edit' })).toBe(sending)
    expect(step(sending, { type: 'review', seq: 2 })).toBe(sending)
    expect(step(sending, { type: 'send' })).toBe(sending)
  })

  it('ignores a review that arrives after an edit or a newer review', () => {
    const late: FlowEvent = { type: 'reviewed', seq: 1, intent, label }
    expect(run({ kind: 'editing' }, { type: 'review', seq: 1 }, { type: 'edit' }, late)).toEqual({ kind: 'editing' })
    expect(run({ kind: 'editing' }, { type: 'review', seq: 1 }, { type: 'review', seq: 2 }, late)).toEqual({ kind: 'reviewing', seq: 2 })
    expect(run({ kind: 'editing' }, { type: 'review', seq: 1 }, { type: 'review', seq: 2 }, { type: 'reviewFailed', seq: 1, messages: ['x'] })).toEqual({ kind: 'reviewing', seq: 2 })
  })

  it('cannot send a review that did not pass, or that expired', () => {
    const denied = intentOf({ outcome: 'denied', dryRun: { ok: false, errors: [{ code: 'x', message: 'Not enough buying power' }], warnings: [] } })
    const p = run({ kind: 'editing' }, { type: 'review', seq: 1 }, { type: 'reviewed', seq: 1, intent: denied, label })
    expect(p).toMatchObject({ kind: 'failed', messages: ['Not enough buying power'] })
    expect(canSend(p)).toBe(false)
    expect(step(p, { type: 'send' })).toBe(p)
    expect(step(reviewed(), { type: 'expired', id: 'i1' }).kind).toBe('failed')
    expect(step(reviewed(), { type: 'expired', id: 'other' }).kind).toBe('reviewed')
    expect(step(reviewed(), { type: 'intent', intent: intentOf({ outcome: 'expired', updatedAt: 2000 }) }).kind).toBe('failed')
  })

  it('goes back to the review when nothing went out', () => {
    const p = run(reviewed(), { type: 'send' }, { type: 'notSent', note: 'Cancelled. Nothing was sent.' })
    expect(p).toEqual({ kind: 'reviewed', intent, label, note: 'Cancelled. Nothing was sent.' })
    expect(canSend(p)).toBe(true)
  })

  it('keeps a lost answer unknown, and cannot send it again, until the server says what happened', () => {
    let p = run(reviewed(), { type: 'send' }, { type: 'lost', note: 'The connection dropped' })
    expect(isLost(p)).toBe(true)
    expect(canSend(p)).toBe(false)
    expect(step(p, { type: 'send' })).toBe(p)
    // another intent says nothing about this one
    expect(step(p, { type: 'intent', intent: intentOf({ id: 'i2', outcome: 'accepted', updatedAt: 9000 }) })).toBe(p)
    p = step(p, { type: 'intent', intent: intentOf({ outcome: 'unknown', updatedAt: 2000 }) })
    expect(p).toMatchObject({ kind: 'sent', intent: { outcome: 'unknown' }, note: undefined })
    p = step(p, { type: 'intent', intent: intentOf({ outcome: 'accepted', updatedAt: 3000 }) })
    // an older report that arrives late changes nothing
    expect(step(p, { type: 'intent', intent: intentOf({ outcome: 'unknown', updatedAt: 2000 }) })).toBe(p)
  })
})
