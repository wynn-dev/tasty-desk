import { ERR, RpcError } from '@tasty-desk/protocol'
import { describe, expect, it } from 'vitest'
import { afterLostAnswer, notSent, withLostAnswer } from '../src/main/uncertain'

const action = { id: 'i1', accountNumber: 'A1', operation: 'place' as const, env: 'mock' as const, deviceId: 'me', summary: ['Buy 1 AAPL'] }
const intent = (extra: object = {}) => ({ ...action, principal: { kind: 'device', id: 'me' }, createdAt: 0, expiresAt: 1000, warnings: [], review: 'reviewed', outcome: 'reviewed', updatedAt: 5, ...extra }) as any

describe('an order action whose answer was lost (finding 13)', () => {
  it('only a definite refusal counts as not sent', () => {
    for (const code of [ERR.forbidden, ERR.readOnly, ERR.notConnected]) expect(notSent(new RpcError(code, ''))).toBe(true)
    expect(notSent(new Error('Tasty Desk is locked'))).toBe(true)
    for (const code of [ERR.connectionLost, ERR.timeout, ERR.internal, 'something_new']) expect(notSent(new RpcError(code as any, ''))).toBe(false)
  })

  it('is unknown, unless the server already said what happened', () => {
    expect(afterLostAnswer(undefined, action, 'lost')).toMatchObject({ id: 'i1', outcome: 'unknown', error: 'lost', updatedAt: 0 })
    expect(afterLostAnswer(intent(), action, 'lost')).toMatchObject({ outcome: 'unknown', updatedAt: 5 })
    expect(afterLostAnswer(intent({ outcome: 'accepted' }), action, 'lost').outcome).toBe('accepted')
  })

  it('stays unknown while the server still shows the review, until that can no longer be sent', () => {
    const unknown = afterLostAnswer(intent(), action, 'lost')
    expect(withLostAnswer(unknown, intent(), 900).outcome).toBe('unknown')
    expect(withLostAnswer(unknown, intent(), 1001)).toMatchObject({ outcome: 'expired', error: 'The server never sent it.' })
  })

  it('never goes back to a review once it was unknown, also after it was shown as expired', () => {
    expect(withLostAnswer(intent({ outcome: 'expired', wasUnknown: true }), intent(), 1001).outcome).toBe('expired')
  })

  it('is replaced by what the server says later', () => {
    const unknown = afterLostAnswer(intent(), action, 'lost')
    for (const outcome of ['accepted', 'rejected', 'pending', 'refused']) expect(withLostAnswer(unknown, intent({ outcome }), 900).outcome).toBe(outcome)
  })
})
