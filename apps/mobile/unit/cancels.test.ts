// What a cancel came to stays in the notices and the badge until this phone
// acknowledged it as it is known now, and its words claim no more than the
// server reported.
import type { IntentBroker, OrderIntent } from '@tasty-desk/core/types'
import { beforeEach, describe, expect, it } from 'vitest'
import { cancelOf, clearIntents, intents, isOpen, outcomeOf, putIntents, putLost } from '../lib/intents'
import { intentOf } from './intents'

const ME = 'dev_1'
const cancel = (x: Partial<OrderIntent> = {}) => intentOf({ id: 'c', operation: 'cancel', targetOrderId: '7', outcome: 'accepted', ...x })
const orders = (...o: [status: string, filledQuantity?: number][]): IntentBroker['orders'] => o.map(([status, filledQuantity], n) => ({ id: String(7 + n), status, quantity: 10, filledQuantity }) as never)
const broker = (x: Partial<IntentBroker>) => ({ updatedAt: 5000, orders: [], ...x }) as IntentBroker
const partly = cancel({ broker: broker({ cancelResult: 'partial', orders: orders(['Cancelled', 5]) }) })

/** What this phone keeps on screen and counts in the badge. */
const open = () => intents.get().filter((i) => isOpen(i, ME)).map((i) => i.id)

beforeEach(clearIntents)

describe('a cancel that did not simply cancel', () => {
  const cases: [string, Partial<OrderIntent>][] = [
    ['partly filled', partly],
    ['filled', { broker: broker({ cancelResult: 'filled', orders: orders(['Filled', 10]) }) }],
    ['mixed', { broker: broker({ cancelResult: 'mixed', orders: orders(['Cancelled'], ['Expired']) }) }],
    ['ended some other way', { broker: broker({ cancelResult: 'other', orders: orders(['Expired']) }) }],
    ['settled', { outcome: 'settled', broker: broker({ cancelResult: 'filled', orders: orders(['Filled', 10]) }) }],
    ['rejected', { outcome: 'rejected', error: 'Order is not cancellable', broker: broker({ orders: orders(['Live']) }) }],
    ['rejected, nothing known of the order', { outcome: 'rejected', error: 'Order is not cancellable' }]
  ]
  it.each(cases)('%s: stays until this phone acknowledged it as it is now', (_, x) => {
    const i = cancel(x)
    const version = i.broker?.updatedAt ?? 0
    putIntents(i)
    expect(open()).toEqual(['c'])
    const seen = (by: string, seen: number) => putIntents({ ...i, updatedAt: i.updatedAt + 1, acknowledgements: [{ by, at: 9999, seen }] })
    seen('dev_2', version)
    expect(open()).toEqual(['c'])
    seen(ME, version)
    expect(open()).toEqual([])
    // the order went on: that was not on screen
    putIntents({ ...i, updatedAt: i.updatedAt + 2, broker: broker({ ...i.broker, updatedAt: version + 1 }), acknowledgements: [{ by: ME, at: 9999, seen: version }] })
    expect(open()).toEqual(['c'])
  })

  it('a plain cancel, one still on its way and one from elsewhere need no notice', () => {
    putIntents(cancel({ id: 'a', broker: broker({ cancelResult: 'cancelled', orders: orders(['Cancelled']) }) }))
    putIntents(cancel({ id: 'b', broker: broker({ cancelResult: 'requested', orders: orders(['Cancel Requested']) }) }))
    putIntents(cancel({ id: 'c', broker: partly.broker, principal: { kind: 'device', id: 'dev_2' } }))
    putIntents(cancel({ id: 'd', broker: partly.broker, principal: { kind: 'agent', id: ME } }))
    expect(open()).toEqual([])
  })

  it('is kept however many newer ones there are', () => {
    putIntents(partly, ...Array.from({ length: 250 }, (_, n) => intentOf({ id: `n${n}`, outcome: 'accepted', createdAt: 2000 + n })))
    expect(open()).toEqual(['c'])
  })
})

describe('an unknown cancel', () => {
  const unknown = cancel({ outcome: 'unknown', broker: broker({ updatedAt: 0, orders: orders(['Live']) }) })

  it('hidden, and then its order fills: back again, with what filled', () => {
    putIntents({ ...unknown, acknowledgements: [{ by: ME, at: 9999, seen: 0 }] })
    expect(open()).toEqual([])
    const filled = { ...unknown, updatedAt: 6000, acknowledgements: [{ by: ME, at: 9999, seen: 0 }], broker: broker({ updatedAt: 6000, orders: orders(['Live', 5]) }) }
    putIntents(filled)
    expect(open()).toEqual(['c'])
    expect(outcomeOf(filled)).toEqual({ text: 'Outcome unknown. The server is checking; it is never resent. · #7 filled 5 of 10 (Live)', tone: 'wait' })
  })

  it('whose answer was lost and which never went out says so until it was seen', () => {
    for (const outcome of ['refused', 'expired'] as const) {
      clearIntents()
      const reviewed = cancel({ outcome: 'reviewed' })
      putLost(reviewed)
      expect(open()).toEqual(['c'])
      const never = { ...reviewed, outcome, updatedAt: 3000 }
      putIntents(never)
      expect(open()).toEqual(['c'])
      expect(cancelOf(intents.get(), { id: '7', accountNumber: 'SIM0001' } as never)?.outcome).toBe(outcome)
      putIntents({ ...never, updatedAt: 3001, acknowledgements: [{ by: ME, at: 9999, seen: 0 }] })
      expect(open()).toEqual([])
    }
  })
})

describe('the cancel an order shows', () => {
  const o = { id: '7', accountNumber: 'SIM0001', status: 'Live', complexOrderId: '9' } as never

  it('is one that went out: a review that was left, expired or refused hides nothing', () => {
    for (const outcome of ['unknown', 'accepted'] as const) {
      const sent = cancel({ id: 'sent', outcome })
      const left = (['reviewed', 'expired', 'refused'] as const).map((x, n) => cancel({ id: x, outcome: x, createdAt: 2000 + n }))
      expect(cancelOf([...left, sent], o)?.id).toBe('sent')
    }
  })

  it('is the unknown one as long as there is one', () => {
    expect(cancelOf([cancel({ id: 'later', outcome: 'rejected' }), cancel({ id: 'first', outcome: 'unknown', targetOrderId: undefined, targetComplexOrderId: '9' })], o)?.id).toBe('first')
  })
})

describe('its words', () => {
  const mixed = (...o: Parameters<typeof orders>) => outcomeOf(cancel({ broker: broker({ cancelResult: 'mixed', orders: orders(...o) }) })).text

  it('mixed without a fill claims none, and says how each order ended', () => {
    const text = mixed(['Cancelled'], ['Cancelled'], ['Expired'])
    expect(text).toBe('Cancel: the orders ended differently · #7 Cancelled · #8 Cancelled · #9 Expired')
    expect(text).not.toMatch(/fill|position/i)
  })

  it('mixed with one names it', () => {
    expect(mixed(['Cancelled', 5], ['Cancelled'])).toBe('Cancel: the orders ended differently · #7 filled 5 of 10 (Cancelled) · #8 Cancelled · check positions')
    expect(mixed(['Filled'], ['Cancelled'])).toBe('Cancel: the orders ended differently · #7 Filled · #8 Cancelled · check positions')
  })

  it('a rejected one says what became of the order', () => {
    expect(outcomeOf(cancel({ outcome: 'rejected', error: 'Order is not cancellable', broker: broker({ orders: orders(['Live', 5]) }) }))).toEqual({ text: 'Rejected: Order is not cancellable · #7 filled 5 of 10 (Live)', tone: 'bad' })
  })
})
