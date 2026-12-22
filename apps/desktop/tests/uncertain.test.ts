import { ERR, RpcError } from '@tasty-desk/protocol'
import { describe, expect, it } from 'vitest'
import { afterLostAnswer, forgotten, localId, notSent, readSent, resultSeen, shownIntent, standIn, withLostAnswer } from '../src/main/uncertain'
import { unseenFailure } from '../src/shared/cancels'

const action = { id: 'i1', sentAt: 5, accountNumber: 'A1', operation: 'place' as const, env: 'mock' as const, deviceId: 'me', summary: ['Buy 1 AAPL'] }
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

  it('is kept for the next launch until its result is known, and a failure that was unknown first also seen', () => {
    for (const outcome of ['reviewed', 'pending', 'unknown']) expect(resultSeen(intent({ outcome }))).toBe(false)
    expect(resultSeen(intent({ outcome: 'accepted', wasUnknown: true }))).toBe(true)
    expect(resultSeen(intent({ outcome: 'refused' }))).toBe(true)
    expect(resultSeen(intent({ outcome: 'refused', wasUnknown: true }))).toBe(false)
    expect(resultSeen(intent({ outcome: 'refused', wasUnknown: true, acknowledgedAt: 6 }))).toBe(true)
  })

  it('what was stored comes back as unknown; what cannot be read is left out', () => {
    const cancel = { ...action, id: localId('r1'), clientRequestId: 'r1', operation: 'cancel' as const }
    const stored = JSON.parse(JSON.stringify([action, cancel]))
    expect(readSent(stored)).toEqual([action, cancel])
    expect(readSent(stored).map((a) => standIn(a))).toMatchObject([{ id: 'i1', outcome: 'unknown', updatedAt: 0, createdAt: 5 }, { id: 'local-r1', clientRequestId: 'r1', outcome: 'unknown' }])
    for (const bad of [undefined, null, 'x', {}]) expect(readSent(bad)).toEqual([])
    expect(readSent([null, 1, {}, { ...action, summary: 'x' }, { ...cancel, clientRequestId: undefined }, action])).toEqual([action])
  })

  it('is replaced by what the server says later', () => {
    const unknown = afterLostAnswer(intent(), action, 'lost')
    for (const outcome of ['accepted', 'rejected', 'pending', 'refused']) expect(withLostAnswer(unknown, intent({ outcome }), 900).outcome).toBe(outcome)
  })

  describe('hiding the unknown outcome hides that, and not what it turns out to be', () => {
    const ack = (outcome: string) => ({ acknowledgements: [{ by: 'me', at: 7, seen: 0, outcome }] })
    const hide = () => {
      const lost = shownIntent(afterLostAnswer(intent(), action, 'lost'), intent(), 'me', 900)
      expect(lost).toMatchObject({ outcome: 'unknown', wasUnknown: true, acknowledgedAt: undefined })
      // the server still has only the review
      const hidden = shownIntent(lost, intent({ updatedAt: 7, ...ack('unknown') }), 'me', 900)
      expect(hidden).toMatchObject({ outcome: 'unknown', acknowledgedAt: 7 })
      return hidden
    }

    it.each(['refused', 'rejected', 'expired', 'denied'])('%s: shown, until that is hidden too', (outcome) => {
      const failed = shownIntent(hide(), intent({ outcome, updatedAt: 8, ...ack('unknown') }), 'me', 900)
      expect(failed.acknowledgedAt).toBeUndefined()
      expect(unseenFailure(failed)).toBe(true)
      expect(resultSeen(failed)).toBe(false)
      expect(unseenFailure(shownIntent(failed, intent({ outcome, updatedAt: 9, ...ack(outcome) }), 'me', 900))).toBe(false)
    })

    it('a review that can no longer be sent, which only this app calls expired so far', () => {
      const failed = shownIntent(hide(), intent({ updatedAt: 8, ...ack('unknown') }), 'me', 1001)
      expect(failed.outcome).toBe('expired')
      expect(unseenFailure(failed)).toBe(true)
      expect(unseenFailure(shownIntent(failed, intent({ updatedAt: 9, ...ack('expired') }), 'me', 1002))).toBe(false)
    })

    it('still unknown: hidden', () => {
      expect(shownIntent(hide(), intent({ outcome: 'unknown', updatedAt: 8, ...ack('unknown') }), 'me', 900).acknowledgedAt).toBe(7)
    })
  })

  it('only a restarted simulator settles an intent the server does not know; on a live or sandbox account it stays unknown', () => {
    const no = new RpcError(ERR.notFound, 'No such order intent')
    const unknown = (env: string) => intent({ env, outcome: 'unknown' })
    expect(forgotten(unknown('mock'), 'mock', no)).toMatchObject({ gone: true, error: 'The simulator was restarted; this order no longer exists.' })
    for (const env of ['production', 'sandbox']) for (const server of ['mock', env]) expect(forgotten(unknown(env), server, no)).toBeUndefined()
    // a server that is no longer on the simulator, or an answer that is not about the record
    for (const server of ['production', 'sandbox', 'unknown', undefined]) expect(forgotten(unknown('mock'), server, no)).toBeUndefined()
    for (const e of [new RpcError(ERR.connectionLost, ''), new RpcError(ERR.internal, ''), new Error('')]) expect(forgotten(unknown('mock'), 'mock', e)).toBeUndefined()
  })
})
