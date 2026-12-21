import { describe, expect, it } from 'vitest'
import { canSend, freeze, step, type FrozenRequest, type Phase } from '../lib/ticketMachine'

const req: FrozenRequest = {
  kind: 'order',
  accountNumber: '5WT00001',
  order: { orderType: 'Limit', timeInForce: 'Day', price: 1, priceEffect: 'Debit', legs: [{ instrumentType: 'Equity', symbol: 'AAPL', quantity: 1, action: 'Buy to Open' }] }
}
const ok = { ok: true, errors: [], warnings: [], buyingPowerChange: -1, fees: 0 }

function reviewed(): Phase {
  let p: Phase = { kind: 'editing' }
  p = step(p, { type: 'review', seq: 1 })
  return step(p, { type: 'reviewed', seq: 1, request: req, summary: 'BUY 1 AAPL · LMT 1 · DAY · SIM', review: ok })
}

describe('ticket state machine', () => {
  it('goes editing → reviewing → reviewed → sending → result', () => {
    let p = reviewed()
    expect(p.kind).toBe('reviewed')
    expect(canSend(p)).toBe(true)
    p = step(p, { type: 'send' })
    expect(p.kind).toBe('sending')
    p = step(p, { type: 'sent', outcome: 'accepted', message: 'Sent', orderId: '1' })
    expect(p).toMatchObject({ kind: 'result', outcome: 'accepted', summary: 'BUY 1 AAPL · LMT 1 · DAY · SIM' })
  })

  it('freezes the reviewed request so later edits cannot change what is sent', () => {
    const p = reviewed()
    if (p.kind !== 'reviewed') throw new Error('not reviewed')
    expect(Object.isFrozen(p.request)).toBe(true)
    expect(p.request).not.toBe(req)
    expect(() => {
      ;(p.request as { order: { price: number } }).order.price = 2
    }).toThrow()
    ;(req.order as { price?: number }).price = 99 // the caller's object is not the frozen one
    expect((p.request as { order: { price: number } }).order.price).toBe(1)
    ;(req.order as { price?: number }).price = 1
  })

  it('drops the review on any edit', () => {
    const p = step(reviewed(), { type: 'edit' })
    expect(p).toEqual({ kind: 'editing' })
    expect(canSend(p)).toBe(false)
    expect(step(p, { type: 'send' })).toBe(p)
  })

  it('ignores a review that finishes after an edit or a newer review', () => {
    let p: Phase = step({ kind: 'editing' }, { type: 'review', seq: 1 })
    p = step(p, { type: 'review', seq: 2 })
    p = step(p, { type: 'reviewed', seq: 1, request: req, summary: 'old', review: ok })
    expect(p.kind).toBe('reviewing')
    p = step(step({ kind: 'editing' }, { type: 'review', seq: 3 }), { type: 'edit' })
    expect(step(p, { type: 'reviewed', seq: 3, request: req, summary: 's', review: ok }).kind).toBe('editing')
  })

  it('cannot send twice, and edits do not interrupt a send in flight', () => {
    const sending = step(reviewed(), { type: 'send' })
    expect(step(sending, { type: 'send' })).toBe(sending)
    expect(step(sending, { type: 'edit' })).toBe(sending)
    expect(step(sending, { type: 'review', seq: 9 })).toBe(sending)
  })

  it('does not send a failed review', () => {
    let p: Phase = step({ kind: 'editing' }, { type: 'review', seq: 1 })
    p = step(p, { type: 'reviewed', seq: 1, request: req, summary: 's', review: { ok: false, errors: [{ code: 'x', message: 'no' }], warnings: [] } })
    expect(canSend(p)).toBe(false)
    expect(step(p, { type: 'send' })).toBe(p)
    const failed = step(step({ kind: 'editing' }, { type: 'review', seq: 2 }), { type: 'reviewFailed', seq: 2, message: 'offline' })
    expect(canSend(failed)).toBe(false)
  })

  it('returns to the review when the biometric prompt is cancelled', () => {
    const r = reviewed()
    const p = step(step(r, { type: 'send' }), { type: 'sendAborted' })
    expect(p).toBe(r)
    expect(canSend(p)).toBe(true)
  })

  it('freezes deeply', () => {
    const f = freeze(req)
    expect(Object.isFrozen((f as { order: { legs: unknown[] } }).order.legs[0])).toBe(true)
  })
})
