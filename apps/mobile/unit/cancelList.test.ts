// A cancel opened from an order in a bracket can end only it, or the bracket.
// Each is listed by the server and signed on its own; the first list is dropped.
import type { Order, Position } from '@tasty-desk/core/types'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { cancelChoice, stopsLost } from '../lib/cancelList'
import { cancelPhase, editCancel } from '../lib/orders'
import { closeOrderSheet, openCancel, orderSheet } from '../lib/orderSheet'
import { intentOf } from './intents'

const asked = vi.hoisted(() => [] as { method: string; params: Record<string, unknown>; answer: (v: unknown) => void }[])
vi.mock('../lib/conn', () => {
  const call = (method: string, params: Record<string, unknown>) => new Promise((answer) => asked.push({ method, params, answer }))
  return { call, conn: { get: () => ({}), subscribe: () => () => {} }, onServer: () => {}, getClient: () => undefined, signingClient: () => undefined }
})
vi.mock('one', () => ({ One: { AppState: { current: () => 'active' } } }))
vi.mock('../lib/persist', () => ({ readJson: () => undefined, writeJson: () => {}, stored: (k: string) => k }))
vi.mock('../lib/quotes', () => ({ getQuote: () => undefined, isFresh: () => true }))
vi.mock('../lib/lock', () => ({ lock: { get: () => ({ locked: false }), subscribe: () => () => {} } }))

const at = { accountNumber: 'SIM0001', underlying: 'NVDA', cancellable: true, editable: true }
const leg = { symbol: 'NVDA', instrumentType: 'Equity', quantity: 100, action: 'Sell to Close' }
const target = { ...at, id: '40', status: 'Live', orderType: 'Limit', price: 194, timeInForce: 'GTC', complexOrderId: 'c9', complexOrderTag: 'OTOCO::take-profit-order', legs: [leg] } as unknown as Order
const stop = { ...target, id: '41', orderType: 'Stop', price: undefined, stopTrigger: 182, complexOrderTag: 'OTOCO::stop-loss-order' } as Order
const held = { key: 'k', accountNumber: 'SIM0001', symbol: 'NVDA', instrumentType: 'Equity', underlying: 'NVDA', quantity: 100 } as Position
const only = { accountNumber: 'SIM0001', orderId: '41' }
const all = { accountNumber: 'SIM0001', complexOrderId: 'c9' }
const tick = () => new Promise((r) => setTimeout(r))

beforeEach(() => {
  closeOrderSheet()
  editCancel()
  asked.length = 0
})

describe('only this order, or its bracket', () => {
  it('is offered while more of the bracket works, whichever of the two is listed', () => {
    const both = { order: only, bracket: all, from: '41' }
    expect(cancelChoice(only, undefined, [target, stop])).toEqual(both)
    expect(cancelChoice(all, '41', [target, stop])).toEqual(both)
  })

  it('is not for an order alone, one of another account, a bracket opened as one, or another cancel after an unknown one', () => {
    expect(cancelChoice(only, undefined, [stop])).toBeUndefined()
    expect(cancelChoice(only, undefined, [{ ...stop, complexOrderId: undefined }, target])).toBeUndefined()
    expect(cancelChoice(only, undefined, [stop, { ...target, accountNumber: 'SIM0002' }])).toBeUndefined()
    expect(cancelChoice({ ...only, accountNumber: 'SIM0002' }, undefined, [target, stop])).toBeUndefined()
    expect(cancelChoice(all, undefined, [target, stop])).toBeUndefined()
    expect(cancelChoice({ ...only, after: 'i1' }, undefined, [target, stop])).toBeUndefined()
  })

  it('asks the server anew, and an answer to the first question is never what is signed', async () => {
    openCancel(only)
    openCancel(all, '41')
    expect(orderSheet.get()).toEqual({ kind: 'cancel', target: all, from: '41' })
    expect(asked.map(({ method, params: { clientRequestId: _, ...p } }) => ({ method, ...p }))).toEqual([
      { method: 'orders.prepareCancel', ...only, complexOrderId: undefined },
      { method: 'orders.prepareCancel', ...all, orderId: undefined }
    ])
    expect(asked[0].params.clientRequestId).not.toBe(asked[1].params.clientRequestId)
    const cancel = (id: string, x: object) => intentOf({ id, operation: 'cancel', request: undefined, ...x })
    asked[0].answer(cancel('one', { targetOrderId: '41' }))
    await tick()
    expect(cancelPhase.get().kind).toBe('reviewing')
    asked[1].answer(cancel('both', { targetComplexOrderId: 'c9' }))
    await tick()
    expect(cancelPhase.get()).toMatchObject({ kind: 'reviewed', intent: { id: 'both', targetComplexOrderId: 'c9' } })
    // and back: the bracket's review is gone at once
    openCancel(only)
    expect(cancelPhase.get().kind).toBe('reviewing')
  })
})

describe('a position left without a stop', () => {
  const cancel = (...ids: string[]) => intentOf({ operation: 'cancel', request: undefined, targetComplexOrderId: 'c9', broker: { orders: ids.map((id) => ({ id, role: 'target' as const })) } })

  it('is told when its last working stop is on the list', () => {
    expect(stopsLost(cancel('40', '41'), [held], [target, stop])).toEqual([held])
    expect(stopsLost(intentOf({ operation: 'cancel', request: undefined, targetOrderId: '41' }), [held], [target, stop])).toEqual([held])
  })

  it('is not told for its target alone, while another stop works, or of another account', () => {
    expect(stopsLost(cancel('40'), [held], [target, stop])).toEqual([])
    expect(stopsLost(cancel('41'), [held], [stop, { ...stop, id: '50', complexOrderId: undefined, complexOrderTag: undefined }])).toEqual([])
    expect(stopsLost(cancel('41'), [{ ...held, accountNumber: 'SIM0002' }], [stop])).toEqual([])
    expect(stopsLost(cancel('41'), [], [stop])).toEqual([])
  })

  it('is told when nobody knows whether the other stop still works', () => {
    const other = { ...stop, id: '50' }
    expect(stopsLost(cancel('41'), [held], [stop, other], (o) => o.id === '50')).toEqual([held])
  })
})
