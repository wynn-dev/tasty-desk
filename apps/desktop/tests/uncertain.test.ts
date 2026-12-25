import { ERR, RpcError } from '@tasty-desk/protocol'
import { describe, expect, it } from 'vitest'
import { bracketExits } from '@tasty-desk/core/brackets'
import type { OrderIntent } from '@tasty-desk/core/types'
import { afterLostAnswer, followed, keptSend, noRecord, notSent, oldRequest, readSent, resultSeen, seenLost, sentTo, shownIntent, standIn, withLostAnswer, type SentAction } from '../src/main/uncertain'
import { unseenCancelResult, unseenFailure } from '../src/shared/cancels'
import { lostId, orderResults } from '../src/shared/results'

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

  it('stays unknown while the server still shows the review, whatever this computer thinks the time is, until the server says it expired', () => {
    const unknown = afterLostAnswer(intent(), 'lost')
    for (const expiresAt of [0, Date.now() - 1, Date.now() + 60_000]) expect(withLostAnswer(unknown, intent({ expiresAt }))).toMatchObject({ outcome: 'unknown', error: 'lost' })
    expect(withLostAnswer(unknown, intent({ outcome: 'expired', expiresAt: Date.now() + 60_000 })).outcome).toBe('expired')
  })

  it('never goes back to a review once it was unknown', () => {
    expect(withLostAnswer(intent({ outcome: 'expired', wasUnknown: true }), intent()).outcome).toBe('unknown')
  })

  it('is kept for the next launch until its result is known, and a failure of what is followed also seen', () => {
    for (const outcome of ['reviewed', 'pending', 'unknown']) expect(resultSeen(intent({ outcome }))).toBe(false)
    expect(resultSeen(intent({ outcome: 'accepted', wasUnknown: true }))).toBe(true)
    expect(resultSeen(intent({ outcome: 'refused' }))).toBe(true)
    for (const known of [{ wasUnknown: true }, { followed: true }]) expect(resultSeen(intent({ outcome: 'refused', ...known }))).toBe(false)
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
    for (const outcome of ['accepted', 'rejected', 'pending', 'refused']) expect(withLostAnswer(unknown, intent({ outcome })).outcome).toBe(outcome)
  })

  describe('hiding the unknown outcome hides that, and not what it turns out to be', () => {
    const ack = (outcome: string) => ({ acknowledgements: [{ by: 'me', at: 7, seen: 0, outcome }] })
    const hide = () => {
      const lost = shownIntent(afterLostAnswer(intent(), 'lost'), intent(), 'me', undefined)
      expect(lost).toMatchObject({ outcome: 'unknown', wasUnknown: true, acknowledgedAt: undefined })
      // the server still has only the review
      const hidden = shownIntent(lost, intent({ updatedAt: 7, ...ack('unknown') }), 'me', undefined)
      expect(hidden).toMatchObject({ outcome: 'unknown', acknowledgedAt: 7 })
      return hidden
    }

    it.each(['refused', 'rejected', 'expired', 'denied'])('%s: shown, until that is hidden too', (outcome) => {
      const failed = shownIntent(hide(), intent({ outcome, updatedAt: 8, ...ack('unknown') }), 'me', undefined)
      expect(failed.acknowledgedAt).toBeUndefined()
      expect(unseenFailure(failed)).toBe(true)
      expect(resultSeen(failed)).toBe(false)
      expect(unseenFailure(shownIntent(failed, intent({ outcome, updatedAt: 9, ...ack(outcome) }), 'me', undefined))).toBe(false)
    })

    it('still unknown: hidden', () => {
      expect(shownIntent(hide(), intent({ outcome: 'unknown', updatedAt: 8, ...ack('unknown') }), 'me', undefined).acknowledgedAt).toBe(7)
    })
  })

  it('dismissed here while the server still counts it as a close: shown again, in Orders and in the status bar, until the server says that this device dismissed it', () => {
    const hidden = { ...action, dismissed: { at: 7, outcome: 'unknown' as const, filled: 0 } }
    const unknown = (extra: object) => intent({ outcome: 'unknown', updatedAt: 8, ...extra })
    const mark = (by: string) => ({ acknowledgements: [{ by, at: 7, seen: 0, outcome: 'unknown' }] })
    const lines = (i: OrderIntent) => orderResults([], new Map([[i.id, i]])).length
    const reader = shownIntent(undefined, unknown({ stillCounts: true, ...mark('me') }), 'me', hidden)
    expect([reader.acknowledgedAt, lines(reader)]).toEqual([7, 0])
    // it may trade now: the server leaves its old mark out
    const trader = shownIntent(reader, unknown({ stillCounts: true, acknowledgements: [] }), 'me', hidden)
    expect([trader.acknowledgedAt, lines(trader)]).toEqual([undefined, 1])
    const pairedAgain = shownIntent(undefined, unknown({ stillCounts: true, ...mark('me') }), 'new device', hidden)
    expect([pairedAgain.acknowledgedAt, lines(pairedAgain)]).toEqual([undefined, 1])
    // lifted: hidden, also as any later device
    for (const me of ['me', 'new device']) expect(shownIntent(trader, unknown({ updatedAt: 9, ...mark('me') }), me, hidden).acknowledgedAt).toBe(7)
  })

  for (const [whose, sent] of [['its own order', { ...action, dismissed: { at: 7, outcome: 'unknown' as const, filled: 0 } }], ["another device's order", undefined]] as const)
    it(`dismissed here at a server from before stillCounts, ${whose}: shown again once that server is upgraded, and hidden when dismissed again`, () => {
      const by = sent ? {} : { principal: { kind: 'device', id: 'other' } }
      const mark = { acknowledgements: [{ by: 'me', at: 7, seen: 0, outcome: 'unknown' }] }
      const before = shownIntent(undefined, intent({ outcome: 'unknown', ...by, ...mark }), 'me', sent)
      expect(before.acknowledgedAt).toBe(7)
      const after = shownIntent(before, intent({ outcome: 'unknown', ...by, stillCounts: true, acknowledgements: [] }), 'me', sent)
      expect(after.acknowledgedAt).toBeUndefined()
      expect(shownIntent(after, intent({ outcome: 'unknown', ...by, ...mark }), 'me', sent).acknowledgedAt).toBe(7)
    })

  it('belongs to the server it went to, however often this computer is paired', () => {
    const [here, there] = ['s1', 's2'].map((serverId) => ({ ...action, id: serverId, serverId }))
    expect(sentTo([here, there, action], 's1')).toEqual([here, action])
  })

  it('stays this computer\'s own after pairing again, with its fill, until the new device has seen that', () => {
    const cancel = { operation: 'cancel', outcome: 'settled', broker: { cancelResult: 'partial', updatedAt: 8, orders: [] }, updatedAt: 8 }
    expect(shownIntent(undefined, intent(cancel), 'new device', undefined).own).toBeUndefined()
    const mine = shownIntent(undefined, intent(cancel), 'new device', action)
    expect(mine).toMatchObject({ own: true, acknowledgedAt: undefined })
    expect(resultSeen(mine)).toBe(false)
    // the device it was before had not hidden it, whatever it says; the one it is now has
    expect(resultSeen(shownIntent(mine, intent({ ...cancel, acknowledgements: [{ by: 'new device', at: 9, seen: 8, outcome: 'settled' }] }), 'new device', action))).toBe(true)
  })

  it('a cancel that still waits is kept', () => {
    expect(resultSeen(intent({ operation: 'cancel', outcome: 'accepted', broker: { cancelResult: 'requested' } }))).toBe(false)
    expect(resultSeen(intent({ operation: 'cancel', outcome: 'accepted', broker: { cancelResult: 'cancelled' } }))).toBe(true)
  })

  describe('a cancel that ended without a fill stays until dismissed, unknown to its server, or 30 days old', () => {
    const hour = 3600_000
    const now = 1000 * hour
    const cancel = { ...action, operation: 'cancel' as const, serverId: 's1', target: { accountNumber: 'A1', orderId: '7' } }
    const settled = (hours: number) => ({ ...cancel, sentAt: now - hours * hour, settledAt: now - hours * hour })
    const said = (result: string, extra: object = {}) =>
      intent({ operation: 'cancel', targetOrderId: '7', outcome: result === 'cancelled' ? 'accepted' : 'settled', broker: { cancelResult: result, orders: [] }, updatedAt: 8, ...extra })
    const ages = [['1 h', 1], ['25 h', 25], ['31 d', 31 * 24]] as const
    for (const [pairing, me] of [['same pairing', 'me'], ['paired again', 'new device']] as const) {
      const heard = (i: any) => shownIntent(undefined, i, me, cancel)
      const dismissed = (outcome: string) => ({ acknowledgements: [{ by: me, at: 9, seen: 8, outcome }] })
      it.each(ages)(`settled %s ago, ${pairing}`, (_name, hours) => {
        const a = settled(hours)
        const inTime = hours > 30 * 24 ? undefined : a
        const open = { ...a, settledAt: undefined }
        // said again, any number of times
        const again = keptSend(a, heard(said('cancelled')), 's1', now)
        expect(again).toBe(inTime)
        if (again) expect(keptSend(again, heard(said('cancelled')), 's1', now)).toBe(a)
        expect(keptSend(a, 'not found', 's1', now)).toBeUndefined()
        // a fill nobody dismissed: kept, whatever its age and whatever is heard next
        expect(keptSend(a, heard(said('partial')), 's1', now)).toEqual(open)
        for (const next of ['not found', heard(said('partial'))] as const) expect(keptSend(open, next, 's1', now + 1000 * hour)).toBe(open)
        // dismissed: kept with what was, also past the 30 days, until its server does not know it
        const seen = keptSend(open, heard(said('partial', dismissed('settled'))), 's1', now)!
        expect(seen).toMatchObject({ settledAt: now, dismissed: { outcome: 'settled', result: 'partial', filled: 0 } })
        expect(keptSend(seen, 'not found', 's1', now)).toBeUndefined()
      })
    }
    it.each(['me', 'new device'])('a dismissed fill stays dismissed until more of it filled, as %s', (me) => {
      const filled = (filledQuantity: number, extra: object = {}) =>
        said('partial', { broker: { cancelResult: 'partial', updatedAt: 8 + filledQuantity, orders: [{ id: '7', status: 'Cancelled', quantity: 10, filledQuantity }] }, ...extra })
      const ack = { acknowledgements: [{ by: 'me', at: 14, seen: 13, outcome: 'settled' }] }
      const a = keptSend(cancel, shownIntent(undefined, filled(5, ack), 'me', cancel), 's1', now)!
      expect(readSent(JSON.parse(JSON.stringify([a])))).toEqual([a])
      expect(a).toMatchObject({ id: 'i1', serverId: 's1', deviceId: 'me', dismissed: { outcome: 'settled', result: 'partial', filled: 5 } })
      const again = (i: any, stored = a, at = now) => {
        const shown = shownIntent(undefined, i, me, stored)
        return [unseenCancelResult(shown), keptSend(stored, shown, 's1', at)] as const
      }
      // the same quantity, however new its record is
      expect(again(filled(5, { updatedAt: 99, broker: { ...filled(5).broker, updatedAt: 99 } }))).toEqual([false, a])
      expect(again(filled(5), a, now + 1000 * hour)).toEqual([false, a])
      const [shows, newer] = again(filled(6, ack))
      expect(shows).toBe(true)
      expect(newer).toEqual({ ...a, settledAt: undefined })
      // dismissed again: six is what was seen now
      const six = keptSend(newer, shownIntent(undefined, filled(6, { acknowledgements: [{ by: me, at: 20, seen: 14, outcome: 'settled' }] }), me, newer), 's1', now)!
      expect(six.dismissed!.filled).toBe(6)
      expect(again(filled(6), six)[0]).toBe(false)
    })
    it('a dismissed unknown outcome stays dismissed as another device, and what it turns out to be shows', () => {
      const a = keptSend(cancel, shownIntent(undefined, said('requested', { outcome: 'unknown', acknowledgements: [{ by: 'me', at: 9, seen: 0, outcome: 'unknown' }] }), 'me', cancel), 's1', now)!
      expect(standIn(a).acknowledgedAt).toBe(now)
      expect(shownIntent(standIn(a), said('requested', { outcome: 'unknown' }), 'new device', a).acknowledgedAt).toBe(now)
      expect(unseenFailure(shownIntent(standIn(a), said('requested', { outcome: 'refused' }), 'new device', a))).toBe(true)
    })
    it('a fill of this computer\'s own cancel that is not stored is stored again, until dismissed', () => {
      const again = keptSend(undefined, shownIntent(undefined, said('partial', { createdAt: 5 }), 'me', undefined), 's1', now)
      expect(again).toEqual(cancel)
      expect(readSent([again])).toEqual([again])
      // dismissed, no fill, or not this computer's: nothing to store
      expect(keptSend(undefined, shownIntent(undefined, said('partial', { acknowledgements: [{ by: 'me', at: 9, seen: 8, outcome: 'settled' }] }), 'me', undefined), 's1', now)).toBeUndefined()
      expect(keptSend(undefined, shownIntent(undefined, said('cancelled'), 'me', undefined), 's1', now)).toBeUndefined()
      expect(keptSend(undefined, shownIntent(undefined, said('partial'), 'another device', undefined), 's1', now)).toBeUndefined()
    })
    it('what is not settled is never dropped by "not found"; nor is one whose server is not known', () => {
      const { settledAt: _, ...open } = settled(1000)
      expect(keptSend(open, 'not found', 's1', now)).toBe(open)
      const nowhere = { ...settled(1), serverId: undefined }
      expect(keptSend(nowhere, 'not found', 's1', now)).toBe(nowhere)
    })
    it('the first answer starts the 30 days, however old the cancel is; nothing else gets them', () => {
      const { settledAt: _, ...open } = settled(1000)
      expect(keptSend(open, said('cancelled'), 's1', now)).toEqual({ ...open, settledAt: now })
      expect(keptSend(open, said('cancelled', { outcome: 'refused' }), 's1', now)).toBeUndefined()
      const working = keptSend(action, intent({ outcome: 'accepted', broker: { status: 'Live', orders: [] } }), 's1', now)
      expect(keptSend(working, intent({ outcome: 'accepted', broker: { status: 'Live', orders: [] } }), 's1', now + 1000 * hour)).toBe(working)
    })
  })

  describe('an accepted order is followed until it has ended', () => {
    const sent = { ...action, serverId: 's1' }
    const at = (status: string, extra: object = {}) => intent({ outcome: status === 'Rejected' ? 'rejected' : 'accepted', broker: { status, orders: [], ...(status === 'Rejected' && { rejectReason: 'Exchange closed' }) }, updatedAt: 8, ...extra })
    const hear = (a: typeof sent | undefined, i: any, prev?: any) => {
      const shown = shownIntent(prev, i, 'me', a)
      return [shown, keptSend(a, shown, 's1', 50)] as const
    }

    it('while it works it is stored with nothing to show; how it ended without failing needs nothing', () => {
      const [shown, working] = hear(sent, at('Live'))
      expect([unseenFailure(shown), working]).toEqual([false, { ...sent, settledAt: 50 }])
      for (const status of ['Filled', 'Cancelled', 'Expired', 'Removed']) {
        const [ended, stored] = hear(working as any, at(status))
        expect([status, unseenFailure(ended), stored]).toEqual([status, false, undefined])
      }
      expect(keptSend(working, 'not found', 's1')).toBeUndefined()
    })
    for (const operation of ['place', 'replace'] as const)
      it(`a ${operation} rejected later is stored with why until it is dismissed, on any device`, () => {
        const [, working] = hear({ ...sent, operation } as any, at('Live', { operation }))
        // seen by another device: this computer pairs again
        const shown = shownIntent(undefined, at('Rejected', { operation }), 'new device', working)
        const failed = keptSend(working, shown, 's1', 50)!
        expect(unseenFailure(shown)).toBe(true)
        expect(failed).toMatchObject({ failed: { outcome: 'rejected', error: 'Exchange closed' }, settledAt: undefined })
        // the next start says it before the server is there, and the server's answer changes nothing
        const [again] = readSent(JSON.parse(JSON.stringify([failed])))
        expect(standIn(again!)).toMatchObject({ outcome: 'rejected', error: 'Exchange closed', own: true })
        expect(unseenFailure(standIn(again!))).toBe(true)
        expect(keptSend(failed, shown, 's1')).toBe(failed)
        expect(keptSend(failed, 'not found', 's1')).toBe(failed)
        const seen = { ...shown, acknowledgedAt: 60 }
        expect(keptSend(failed, seen, 's1')).toBeUndefined()
        // listed again by a new connection, and after a restart
        expect(unseenFailure(shownIntent(seen, at('Rejected', { operation }), 'me', undefined))).toBe(false)
        expect(unseenFailure(shownIntent(undefined, at('Rejected', { operation }), 'me', undefined))).toBe(false)
      })
  })

  describe('a dismissal covers what was dismissed, and nothing that came of it later', () => {
    const sent = { ...action, serverId: 's1' }
    const has = (outcome: string, updatedAt: number) => intent({ outcome, updatedAt, broker: outcome === 'rejected' ? { status: 'Rejected', rejectReason: 'Exchange closed', orders: [] } : undefined })
    /** The stored send and what is shown of it, like main has them. */
    const desk = () => {
      let stored: ReturnType<typeof keptSend> = sent
      let shown: any
      const note = (i: any) => {
        shown = shownIntent(shown, i, 'me', stored)
        stored = keptSend(stored, shown, 's1', 50)
      }
      return {
        note,
        // in the app only: the server hears of it later or never
        dismiss: () => (stored = keptSend(stored, (shown = { ...shown, acknowledgedAt: 40 }), 's1', 50)),
        restart: () => {
          stored = readSent(JSON.parse(JSON.stringify(stored ? [stored] : [])))[0]
          shown = stored && !stored.settledAt ? standIn(stored) : undefined
        },
        visible: () => !!shown && !shown.acknowledgedAt && (shown.outcome === 'unknown' ? !!shown.own : unseenFailure(shown))
      }
    }
    it.each([
      ['nothing', 'unknown', true],
      ['nothing', 'rejected', true],
      ['nothing', 'rejected, restarted', true],
      ['unknown', 'unknown', false],
      ['unknown', 'rejected', true],
      ['unknown', 'rejected, restarted', true],
      ['the failure', 'rejected', false],
      ['the failure', 'rejected, restarted', false]
    ])('dismissed: %s, now %s: shown %s', (dismissed, now, shown) => {
      const d = desk()
      d.note(has('unknown', 5))
      if (dismissed === 'unknown') d.dismiss()
      if (now !== 'unknown') d.note(has('rejected', 8))
      if (dismissed === 'the failure') d.dismiss()
      if (now === 'rejected, restarted') d.restart()
      expect(d.visible()).toBe(shown)
      // and when the server says the same again, on every later connection
      d.note(has(now === 'unknown' ? 'unknown' : 'rejected', 8))
      expect(d.visible()).toBe(shown)
      d.restart()
      d.note(has(now === 'unknown' ? 'unknown' : 'rejected', 8))
      expect(d.visible()).toBe(shown)
    })
    it('a cancel dismissed as unknown stays so after a restart, whatever the broker had said of it', () => {
      const cancel = { ...sent, operation: 'cancel' as const }
      const lost = intent({ operation: 'cancel', outcome: 'unknown', broker: { cancelResult: 'requested', orders: [] }, acknowledgedAt: 9 })
      expect(standIn(keptSend(cancel, lost, 's1', 50)!)).toMatchObject({ outcome: 'unknown', acknowledgedAt: 50 })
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
    // what is known already stands, on the simulator too
    for (const env of ['production', 'mock']) expect(noRecord(intent({ env, outcome: 'rejected' }), env)).toEqual({})
  })
})

describe('a bracket is followed until none of its exits can be lost', () => {
  const sent: SentAction = { ...action, operation: 'bracket', serverId: 's1' }
  const leg = (action: string) => ({ symbol: 'MSFT', action, quantity: 1, 'instrument-type': 'Equity' })
  const exit = (type: string) => ({ 'order-type': type, legs: [leg('Sell to Close')] })
  const at = (entry: string, tp: string, sl?: string) =>
    intent({ operation: 'bracket', outcome: 'accepted', updatedAt: 8, request: { 'trigger-order': { legs: [leg('Buy to Open')] }, orders: [exit('Limit'), exit('Stop')] }, broker: { orderId: '1', complexOrderId: '50', status: entry, orders: [{ id: '1', status: entry, quantity: 1 }, { id: '2', status: tp, quantity: 1 }, ...(sl ? [{ id: '3', status: sl, quantity: 1 }] : [])] } })
  /** as main does it: the state is noted, then its exits are looked at with what works in the account, once nothing more is about to be heard */
  const hear = (a: SentAction | undefined, i: any, now = 50, { intents = [] as any[], sure = true } = {}) => {
    const shown = shownIntent(undefined, i, 'me', a)
    const noted = keptSend(a, shown, 's1', now)
    if (!noted) return undefined
    const orders = i.broker.orders.map((o: any) => ({ ...o, accountNumber: i.accountNumber, orderType: o.id === '3' ? 'Stop' : 'Limit', complexOrderId: '50', legs: [leg(o.id === '1' ? 'Buy to Open' : 'Sell to Close')] }))
    const first = bracketExits(shown, { orders, intents }, noted.exits, now - 6000)
    return followed(noted, bracketExits(shown, { orders, intents }, first.facts, now), sure, now)
  }
  const lost = (a: SentAction | undefined) => a?.lost?.map((x) => x.exit)
  const ids = (a: SentAction, exit: string) => a.lost!.filter((x) => x.exit === exit).map((x) => lostId(a.id, x))

  it('also once its entry filled, and while an exit is not listed yet', () => {
    for (const i of [at('Filled', 'Live', 'Live'), at('Filled', 'Live')]) expect(hear(sent, i)).toMatchObject({ id: 'i1' })
    for (const i of [at('Filled', 'Filled', 'Cancelled'), at('Filled', 'Filled')]) expect(hear(sent, i)).toBeUndefined()
  })

  it('it is not forgotten before the account and the actions were read', () => {
    expect(keptSend(sent, at('Filled', 'Filled', 'Cancelled'), 's1', 50)).toBeDefined()
    expect(hear(sent, at('Filled', 'Filled', 'Cancelled'), 50, { sure: false })).toBeDefined()
  })

  it('one that ended without a fill is kept for 30 days from when that was heard: its fill can still be reported', () => {
    const day = 24 * 3600_000
    const none = hear(sent, at('Cancelled', 'Cancelled', 'Cancelled'))!
    expect(none.lost).toEqual([])
    expect(hear(none, at('Cancelled', 'Cancelled', 'Cancelled'), 29 * day)).toBe(none)
    expect(lost(hear(none, at('Filled', 'Cancelled', 'Cancelled'), 29 * day))).toEqual(['take profit', 'stop loss'])
    expect(hear(none, at('Cancelled', 'Cancelled', 'Cancelled'), 31 * day)).toBeUndefined()
    expect(keptSend(none, 'not found', 's1')).toBeUndefined()
    // it worked again meanwhile: counted anew
    const again = hear(none, at('Live', 'Contingent', 'Contingent'), 20 * day)!
    expect(hear(hear(again, at('Cancelled', 'Cancelled', 'Cancelled'), 31 * day)!, at('Cancelled', 'Cancelled', 'Cancelled'), 32 * day)).toMatchObject({ endedAt: 31 * day })
    // one that never went out needs none of this
    expect(hear(sent, { ...at('Cancelled', 'Cancelled'), outcome: 'refused', acknowledgements: [{ by: 'me', at: 9, seen: 8, outcome: 'refused' }] })).toBeUndefined()
  })

  it('a lost exit is stored until it is dismissed: over a restart, without the server, and when the server forgot it', () => {
    const both = hear(sent, at('Filled', 'Cancelled', 'Rejected'))!
    expect(lost(both)).toEqual(['take profit', 'stop loss'])
    expect(standIn(both)).toMatchObject({ outcome: 'accepted', lostExits: both.lost })
    expect(unseenFailure(standIn(both))).toBe(false)
    expect(keptSend(both, 'not found', 's1')).toBe(both)
    expect(hear(both, at('Filled', 'Cancelled', 'Rejected'))).toBe(both)

    // each by itself
    const one = seenLost(both, ids(both, 'stop loss'))
    expect(lost(one)).toEqual(['take profit'])
    expect(lost(hear(one, at('Filled', 'Cancelled', 'Rejected')))).toEqual(['take profit'])
    expect(seenLost(both, ['i2/stop loss/2/3', 'i1'])).toBe(both)
    // and then nothing is left of it
    expect(hear(seenLost(one, ids(one, 'take profit')), at('Filled', 'Cancelled', 'Rejected'))).toBeUndefined()
  })

  it('one that was dismissed stays so until another order of it ends', () => {
    const said = hear(sent, at('Filled', 'Live', 'Rejected'))!
    const seen = hear(seenLost(said, ids(said, 'stop loss')), at('Filled', 'Live', 'Rejected'))!
    expect(seen.lost).toEqual([])
    // the take profit is cancelled from here: no news of either, and nothing is left to lose
    const cancel = intent({ id: 'c', operation: 'cancel', outcome: 'accepted', broker: { orders: [{ id: '2', role: 'target' }] } })
    expect(lost(hear(seen, at('Filled', 'Cancelled', 'Rejected'), 50, { intents: [cancel] }))).toBeUndefined()
    // it is lost elsewhere: that is news, and the stop is not
    expect(lost(hear(seen, at('Filled', 'Expired', 'Rejected')))).toEqual(['take profit'])
    // dismissed as it was said a moment before the other one ended
    expect(lost(seenLost(hear(said, at('Filled', 'Expired', 'Rejected'))!, ids(said, 'stop loss')))).toEqual(['take profit'])
  })

  it('one that was dismissed is news again when it worked meanwhile, also while nobody looked', () => {
    const row = (id: string, status: string, orderType: string, from?: string) => ({ id, status, orderType, replacesOrderId: from, accountNumber: 'A1', complexOrderId: '50', quantity: 1, legs: [leg(id === '1' ? 'Buy to Open' : 'Sell to Close')] })
    const see = (a: SentAction, ...exits: any[]) => {
      const orders = [row('1', 'Filled', 'Limit'), row('2', 'Live', 'Limit'), ...exits]
      const i = { ...at('Filled', 'Live'), broker: { orderId: '1', complexOrderId: '50', orders } }
      return followed(a, bracketExits(i, { orders, intents: [] }, bracketExits(i, { orders, intents: [] }, a.exits, 0).facts, 9000), true, 9000)!
    }
    // the stop became a limit, a stop again, and a limit once more
    const limit = [row('3', 'Cancelled', 'Stop'), row('4', 'Live', 'Limit', '3')]
    const said = see(sent, ...limit)
    expect(lost(said)).toEqual(['stop loss'])
    const seen = seenLost(said, ids(said, 'stop loss'))
    expect(lost(see(seen, ...limit))).toEqual([])
    expect(lost(see(seen, limit[0], row('4', 'Cancelled', 'Limit', '3'), row('5', 'Cancelled', 'Stop', '4'), row('6', 'Live', 'Limit', '5')))).toEqual(['stop loss'])
    // the take profit got another price: no news of the stop
    const moved = see(seen, ...limit, row('7', 'Live', 'Limit', '2'))
    expect(lost(moved)).toEqual([])
  })

  it('a stop whose last report leaves out its legs is not said to be gone, and dismissing that hides no real loss', () => {
    const row = (id: string, status: string, orderType: string, legs?: object[]) => ({ id, status, orderType, accountNumber: 'A1', complexOrderId: '50', quantity: 1, legs: legs ?? [leg(id === '1' ? 'Buy to Open' : 'Sell to Close')] })
    const see = (a: SentAction, stop: object) => {
      const orders = [row('1', 'Filled', 'Limit'), row('2', 'Live', 'Limit'), stop] as any[]
      const i = { ...at('Filled', 'Live'), broker: { orderId: '1', complexOrderId: '50', orders } }
      return followed(a, bracketExits(i, { orders, intents: [] }, bracketExits(i, { orders, intents: [] }, a.exits, 0).facts, 9000), true, 9000)!
    }
    const blind = { ...row('3', 'Live', 'Stop', []), uncertain: 'one leaves out Sell to Close MSFT', missingLegs: [{ ...leg('Sell to Close'), instrumentType: 'Equity' }] }
    const doubt = see(sent, blind)
    expect(doubt.lost!.map((l) => l.brief)).toEqual(['Stop loss not confirmed · #50'])
    // the whole report ends it
    expect(lost(see(doubt, row('3', 'Live', 'Stop')))).toEqual([])
    const gone = (a: SentAction) => see(a, row('3', 'Cancelled', 'Stop')).lost!.map((l) => l.brief)
    expect(gone(doubt)).toEqual(['No stop loss working · #50'])
    const seen = seenLost(doubt, ids(doubt, 'stop loss'))
    expect(lost(see(seen, blind))).toEqual([])
    expect(gone(seen)).toEqual(['No stop loss working · #50'])
  })

  describe('a take profit reads as filled, for 4 of 10 only, and the stop is gone', () => {
    const DOUBT = 'it is for 4 in one and 10 in another'
    const row = (id: string, status: string, filled = 0, extra: object = {}) =>
      ({ id, status, orderType: id === '3' ? 'Stop' : 'Limit', accountNumber: 'A1', complexOrderId: '50', legs: [{ ...leg(id === '1' ? 'Buy to Open' : 'Sell to Close'), quantity: 10, filled }], ...extra }) as any
    const live = row('2', 'Live', 4)
    const disputed = row('2', 'Filled', 4, { uncertain: DOUBT, legs: [{ ...leg('Sell to Close'), quantity: 4, filled: 4 }] })
    const cancelled = row('2', 'Cancelled', 4)
    const inRecord = (o: any) => ({ id: o.id, status: o.status, quantity: o.uncertain ? undefined : 10, filledQuantity: o.legs[0].filled, uncertain: o.uncertain })
    /** by what the bracket's own record says of the take profit, and what the account does: either can be the first to hear more */
    const see = (a: SentAction | undefined, record: any, account: any, ...more: any[]) => {
      const others = [row('1', 'Filled', 10), row('3', 'Cancelled'), ...more]
      const i = { ...at('Filled', 'Live'), broker: { orderId: '1', complexOrderId: '50', orders: [record, ...others].map(inRecord) } }
      const known = { orders: [account, ...others], intents: [] }
      return a && followed(a, bracketExits(i, known, bracketExits(i, known, a.exits, 0).facts, 9000), true, 9000)
    }
    const says = (a?: SentAction) => a?.lost?.map((l) => l.brief)
    const dismissed = (a: SentAction) => seenLost(a, a.lost!.map((l) => lostId(a.id, l)))
    const NO_STOP = ['No stop loss working · #50']
    const UNSURE = ['Take profit not confirmed · #50', 'Stop loss not confirmed · #50']
    const LOST = ['No take profit working · #50', ...NO_STOP]

    it('whichever hears of it first, it is followed, and both are said to be lost once that is known', () => {
      let a = see(sent, live, live)
      expect(says(a)).toEqual(NO_STOP)
      for (const [record, account, said] of [[disputed, live, UNSURE], [disputed, disputed, UNSURE], [disputed, cancelled, LOST], [cancelled, cancelled, LOST]] as const) expect(says((a = see(a, record, account)))).toEqual(said)
      a = see(sent, live, live)
      for (const [record, account, said] of [[live, disputed, UNSURE], [live, cancelled, LOST], [cancelled, cancelled, LOST]] as const) expect(says((a = see(a, record, account)))).toEqual(said)
      // one that did fill ends it
      const whole = row('2', 'Filled', 10)
      expect(see(see(sent, disputed, disputed), disputed, whole)).toBeUndefined()
    })

    it('a doubt that was dismissed hides no loss that follows', () => {
      const seen = dismissed(see(sent, disputed, disputed)!)
      expect(says(see(seen, disputed, disputed))).toEqual([])
      expect(says(see(seen, disputed, cancelled))).toEqual(LOST)
      expect(says(see(seen, cancelled, cancelled))).toEqual(LOST)
    })

    it('a loss that was dismissed is no news when a doubt comes and goes', () => {
      const seen = dismissed(see(sent, live, live)!)
      const doubt = see(seen, disputed, disputed)!
      expect(says(doubt)).toEqual(UNSURE.slice(0, 1))
      expect(says(see(dismissed(doubt), live, live))).toEqual([])
      // nor when the doubt was about what took its place, which turns out to be no stop
      const other = see(seen, live, live, row('4', 'Live', 0, { orderType: undefined, replacesOrderId: '3' }))!
      expect(says(other)).toEqual(UNSURE.slice(1))
      expect(says(see(dismissed(other), live, live, row('4', 'Live', 0, { replacesOrderId: '3' })))).toEqual([])
    })
  })

  it('one that was said stays when no entry fills after all', () => {
    const said = hear(sent, at('Live', 'Contingent', 'Rejected'))!
    expect(lost(said)).toEqual(['stop loss'])
    const none = hear(said, at('Cancelled', 'Cancelled', 'Rejected'))!
    expect(lost(none)).toEqual(['stop loss'])
    expect(lost(hear(seenLost(none, ids(none, 'stop loss')), at('Cancelled', 'Cancelled', 'Rejected')))).toEqual([])
  })

  it('one that turns out to be cancelled by the other one filling is no longer lost', () => {
    const early = hear(sent, at('Filled', 'Live', 'Cancelled'))!
    expect(early.lost).toHaveLength(1)
    expect(hear(early, at('Filled', 'Filled', 'Cancelled'))).toBeUndefined()
  })

  it('what is said stays while more is about to be heard, and nothing new is said until then', () => {
    const stop = hear(sent, at('Filled', 'Live', 'Rejected'))!
    const look = (a: SentAction) => {
      const i = at('Filled', 'Cancelled', 'Rejected')
      const cancel = intent({ id: 'c', operation: 'cancel', outcome: 'pending', broker: { orders: [{ id: '2', role: 'target' }] } })
      return followed(a, bracketExits(i, { orders: [], intents: [cancel] }, a.exits, 50), true, 50)
    }
    expect(lost(look(stop))).toEqual(['stop loss'])
    expect(lost(look(sent))).toEqual([])
  })

  it('a bracket that was rejected is kept until that was seen', () => {
    const i = { ...at('Rejected', 'Cancelled'), outcome: 'rejected', own: true, followed: true }
    const day = 24 * 3600_000
    expect(hear(hear(sent, i)!, i, 31 * day)).toBeDefined()
  })
})
