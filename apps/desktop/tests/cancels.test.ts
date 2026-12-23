import { describe, expect, it } from 'vitest'
import { cancelResultText } from '@tasty-desk/core/cancels'
import { shownIntent } from '../src/main/uncertain'
import { acknowledgement, cancelResults, shownVersion } from '../src/shared/cancels'
import type { OrderIntent } from '../src/shared/types'

const cancel = (id: string, createdAt: number, over: Record<string, unknown> = {}): OrderIntent =>
  ({
    id,
    env: 'mock',
    accountNumber: 'A1',
    operation: 'cancel',
    principal: { kind: 'device', id: 'desk' },
    targetOrderId: '7',
    createdAt,
    broker: { cancelResult: 'filled', orders: [], updatedAt: 100 },
    ...over
  }) as unknown as OrderIntent
const acked = (seen: number | undefined, at = 500, by = 'desk') => ({ acknowledgements: [{ by, at, seen }] })
const shown = (list: OrderIntent[]) => cancelResults(list.map((i) => shownIntent(undefined, i, 'desk', undefined))).map((r) => [r.intent.id, r.covers.map((i) => i.id)])

describe('the notice of a cancel that ended with a fill', () => {
  it('is dismissed only by an acknowledgement of the version it shows, however late that arrived', () => {
    const i = cancel('a', 1)
    expect(shownVersion(i)).toBe(100)
    expect(shown([i])).toEqual([['a', ['a']]])
    // a click on the earlier warning, received after the fill
    expect(shown([{ ...i, ...acked(40), acknowledgedAt: 500 }])).toEqual([['a', ['a']]])
    expect(shown([{ ...i, ...acked(100) }])).toEqual([])
    expect(shown([{ ...i, ...acked(100, 500, 'phone') }])).toEqual([['a', ['a']]])
    // a server that keeps no version: its time of receipt is all there is
    expect(acknowledgement({ ...i, ...acked(undefined) }, 'desk')?.at).toBe(500)
  })

  it('also shows for a rejected cancel; a later cancel of the same order takes it over', () => {
    const rejected = cancel('a', 1, { outcome: 'rejected' })
    expect(shown([rejected])).toEqual([['a', ['a']]])
    expect(shown([rejected, cancel('b', 2)])).toEqual([['b', ['a', 'b']]])
    expect(shown([rejected, cancel('b', 2, { targetOrderId: '8' })])).toEqual([['b', ['b']], ['a', ['a']]])
    // a later cancel of the group that no longer lists its filled entry says nothing about that fill
    const orders = (...ids: string[]) => ({ cancelResult: 'other', updatedAt: 100, orders: ids.map((id) => ({ id, status: 'Expired', role: 'target' })) })
    const group = cancel('a', 1, { broker: orders('1', '2', '3') })
    expect(shown([group, cancel('b', 2, { broker: orders('2', '3') })])).toEqual([['b', ['b']], ['a', ['a']]])
    expect(shown([group, cancel('b', 2, { broker: orders('1', '2', '3') })])).toEqual([['b', ['a', 'b']]])
    // one from another device takes nothing over
    expect(shown([rejected, cancel('b', 2, { principal: { kind: 'device', id: 'phone' } })])).toEqual([['a', ['a']]])
  })
})

describe('a mixed result in words', () => {
  const mixed = (...orders: object[]) => cancelResultText(cancel('a', 1, { broker: { cancelResult: 'mixed', updatedAt: 1, orders } }))
  it('speaks of a fill only when an order shows one', () => {
    expect(mixed({ id: '1', status: 'Cancelled', quantity: 1 }, { id: '2', status: 'Expired', quantity: 1 })).toBe('the orders ended differently · #1 Cancelled · #2 Expired')
    expect(mixed({ id: '1', status: 'Cancelled', quantity: 1 }, { id: '2', status: 'Filled', quantity: 1, filledQuantity: 1 })).toBe('the orders ended differently · #1 Cancelled · #2 filled 1 of 1 (Filled) · check positions')
  })
})
