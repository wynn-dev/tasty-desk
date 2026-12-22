import { ERR, RpcError } from '@tasty-desk/protocol'
import { describe, expect, it } from 'vitest'
import { afterAnswer, afterLostAnswer, noRecord, notSent, oldRequest, readSent, resultSeen, sentTo, shownIntent, standIn, withLostAnswer } from '../src/main/uncertain'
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
    expect(standIn(action, 'lost')).toMatchObject({ id: 'i1', outcome: 'unknown', error: 'lost', updatedAt: 0 })
    expect(afterLostAnswer(intent(), 'lost')).toMatchObject({ outcome: 'unknown', updatedAt: 5 })
    expect(afterLostAnswer(intent({ outcome: 'accepted' }), 'lost').outcome).toBe('accepted')
  })

  it('stays unknown while the server still shows the review, until that can no longer be sent', () => {
    const unknown = afterLostAnswer(intent(), 'lost')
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
    const cancel = { ...action, id: 'i2', serverId: 's1', operation: 'cancel' as const, target: { accountNumber: 'A1', orderId: '7' } }
    const stored = JSON.parse(JSON.stringify([action, cancel]))
    expect(readSent(stored)).toEqual([action, cancel])
    expect(readSent(stored).map((a) => standIn(a))).toMatchObject([{ id: 'i1', outcome: 'unknown', updatedAt: 0, createdAt: 5 }, { id: 'i2', operation: 'cancel', targetOrderId: '7', outcome: 'unknown' }])
    for (const bad of [undefined, null, 'x', {}]) expect(readSent(bad)).toEqual([])
    expect(readSent([null, 1, {}, { ...action, summary: 'x' }, action])).toEqual([action])
  })

  it('is replaced by what the server says later', () => {
    const unknown = afterLostAnswer(intent(), 'lost')
    for (const outcome of ['accepted', 'rejected', 'pending', 'refused']) expect(withLostAnswer(unknown, intent({ outcome }), 900).outcome).toBe(outcome)
  })

  describe('hiding the unknown outcome hides that, and not what it turns out to be', () => {
    const ack = (outcome: string) => ({ acknowledgements: [{ by: 'me', at: 7, seen: 0, outcome }] })
    const hide = () => {
      const lost = shownIntent(afterLostAnswer(intent(), 'lost'), intent(), 'me', false, 900)
      expect(lost).toMatchObject({ outcome: 'unknown', wasUnknown: true, acknowledgedAt: undefined })
      // the server still has only the review
      const hidden = shownIntent(lost, intent({ updatedAt: 7, ...ack('unknown') }), 'me', false, 900)
      expect(hidden).toMatchObject({ outcome: 'unknown', acknowledgedAt: 7 })
      return hidden
    }

    it.each(['refused', 'rejected', 'expired', 'denied'])('%s: shown, until that is hidden too', (outcome) => {
      const failed = shownIntent(hide(), intent({ outcome, updatedAt: 8, ...ack('unknown') }), 'me', false, 900)
      expect(failed.acknowledgedAt).toBeUndefined()
      expect(unseenFailure(failed)).toBe(true)
      expect(resultSeen(failed)).toBe(false)
      expect(unseenFailure(shownIntent(failed, intent({ outcome, updatedAt: 9, ...ack(outcome) }), 'me', false, 900))).toBe(false)
    })

    it('a review that can no longer be sent, which only this app calls expired so far', () => {
      const failed = shownIntent(hide(), intent({ updatedAt: 8, ...ack('unknown') }), 'me', false, 1001)
      expect(failed.outcome).toBe('expired')
      expect(unseenFailure(failed)).toBe(true)
      expect(unseenFailure(shownIntent(failed, intent({ updatedAt: 9, ...ack('expired') }), 'me', false, 1002))).toBe(false)
    })

    it('still unknown: hidden', () => {
      expect(shownIntent(hide(), intent({ outcome: 'unknown', updatedAt: 8, ...ack('unknown') }), 'me', false, 900).acknowledgedAt).toBe(7)
    })
  })

  it('belongs to the server it went to, however often this computer is paired', () => {
    const [here, there] = ['s1', 's2'].map((serverId) => ({ ...action, id: serverId, serverId }))
    expect(sentTo([here, there, action], 's1')).toEqual([here, action])
  })

  it('stays this computer\'s own after pairing again, with its fill, until the new device has seen that', () => {
    const cancel = { operation: 'cancel', outcome: 'settled', broker: { cancelResult: 'partial', updatedAt: 8, orders: [] }, updatedAt: 8 }
    expect(shownIntent(undefined, intent(cancel), 'new device', false).own).toBeUndefined()
    const mine = shownIntent(undefined, intent(cancel), 'new device', true)
    expect(mine).toMatchObject({ own: true, acknowledgedAt: undefined })
    expect(resultSeen(mine)).toBe(false)
    // the device it was before had not hidden it, whatever it says; the one it is now has
    expect(resultSeen(shownIntent(mine, intent({ ...cancel, acknowledgements: [{ by: 'new device', at: 9, seen: 8, outcome: 'settled' }] }), 'new device', true))).toBe(true)
  })

  it('a cancel that still waits is kept', () => {
    expect(resultSeen(intent({ operation: 'cancel', outcome: 'accepted', broker: { cancelResult: 'requested' } }))).toBe(false)
    expect(resultSeen(intent({ operation: 'cancel', outcome: 'accepted', broker: { cancelResult: 'cancelled' } }))).toBe(true)
  })

  describe('a cancel that ended without a fill stays until dismissed, or the server says so again a day later', () => {
    const hour = 3600_000
    const now = 100 * hour
    const answer = (result: string, extra = {}) => intent({ operation: 'cancel', outcome: result === 'cancelled' ? 'accepted' : 'settled', own: true, broker: { cancelResult: result, orders: [] }, ...extra })
    const settled = (hours: number) => ({ ...action, operation: 'cancel' as const, sentAt: now - hours * hour, settledAt: now - hours * hour })
    it.each([1, 23, 24, 25, 1000])('settled %d hours ago', (hours) => {
      const a = settled(hours)
      // no answer: what was saved is still there after a restart
      expect(readSent(JSON.parse(JSON.stringify([a])))).toEqual([a])
      expect(afterAnswer(a, answer('cancelled'), now)).toBe(hours < 24 ? a : undefined)
      // a fill: open again, so kept however often it is told
      const filled = afterAnswer(a, answer('partial'), now)!
      expect(filled).toEqual({ ...a, settledAt: undefined })
      expect(afterAnswer(filled, answer('partial'), now + 1000 * hour)).toBe(filled)
      expect(afterAnswer(a, answer('partial', { acknowledgedAt: 9 }), now)).toBeUndefined()
    })
    it('the first answer starts the day, however old the cancel is; nothing else gets one', () => {
      const { settledAt: _, ...open } = settled(1000)
      expect(afterAnswer(open, answer('cancelled'), now)).toEqual({ ...open, settledAt: now })
      expect(afterAnswer(open, answer('cancelled', { outcome: 'refused' }), now)).toBeUndefined()
      expect(afterAnswer(action, intent({ outcome: 'accepted' }), now)).toBeUndefined()
    })
  })

  it('a cancel of an older version is known by its request id, and the server not knowing its made-up id says nothing', () => {
    expect([oldRequest('local-r1'), oldRequest('i1')]).toEqual(['r1', undefined])
    const said = noRecord(intent({ id: 'local-r1', operation: 'cancel', outcome: 'unknown' }), 'mock')
    expect(said.gone).toBeUndefined()
    expect(said.error).toMatch(/can't be checked from this pairing/)
  })

  it('only a restarted simulator settles an intent the server does not know; anywhere else its absence proves nothing', () => {
    const unknown = (env: string, extra = {}) => intent({ env, outcome: 'unknown', cancelAgain: [{}], ...extra })
    expect(noRecord(unknown('mock'), 'mock')).toMatchObject({ gone: true, error: 'The simulator was restarted; this order no longer exists.' })
    const elsewhere = [...['mock', 'production', 'sandbox'].flatMap((server) => ['production', 'sandbox'].map((env) => [env, server])), ...['production', 'sandbox', 'unknown', undefined].map((server) => ['mock', server])]
    for (const [env, server] of elsewhere)
      for (const operation of ['cancel', 'replace', 'place']) {
        const said = noRecord(unknown(env!, { operation }), server)
        expect(said).toMatchObject({ outcome: 'unknown', lastCheckComplete: false })
        expect(said.gone).toBeUndefined()
        // no blind resend, and no claim about the order
        expect('cancelAgain' in said && said.cancelAgain).toBeUndefined()
        expect(said.error).toMatch(/can't be checked from this pairing\. Look at the order's own status in Orders\.$/)
        expect(said.error).not.toMatch(/no record|again/)
      }
    // what is known already stands
    expect(noRecord(intent({ env: 'production', outcome: 'rejected' }), 'production')).toEqual({})
  })
})
