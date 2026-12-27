// A change, a cancel or a close that went as asked closes its sheet by itself,
// and a notice says what was done.
import type { Order } from '@tasty-desk/core/types'
import { beforeEach, expect, it, vi } from 'vitest'
import { unseen } from '../lib/answers'
import { clearIntents } from '../lib/intents'
import { closeAnswered, openCancel, openChange, openClose, orderSheet } from '../lib/orderSheet'
import { intentOf } from './intents'

const phases = vi.hoisted(() => ({ cancel: { kind: 'editing' } as object, change: { kind: 'editing' } as object, close: { kind: 'editing' } as object }))
vi.mock('../lib/persist', () => ({ readJson: () => undefined, writeJson: () => {}, stored: (k: string) => k }))
vi.mock('../lib/conn', () => ({ conn: { get: () => ({}) }, onServer: () => {} }))
vi.mock('../lib/gate', () => ({ tradeGate: () => ({ canPreview: false }) }))
vi.mock('../lib/orders', () => ({
  cancelPhase: { get: () => phases.cancel },
  changePhase: { get: () => phases.change },
  closePhase: { get: () => phases.close },
  editCancel: () => {},
  editChange: () => {},
  editClose: () => {},
  reviewCancel: () => {},
  reviewChange: () => {},
  reviewClose: () => {}
}))

const ways: Record<string, () => void> = {
  cancel: () => openCancel({ accountNumber: 'SIM0001', orderId: '31' } as never),
  change: () => openChange({ id: '31', accountNumber: 'SIM0001' } as Order)
}

beforeEach(() => {
  phases.cancel = phases.change = phases.close = { kind: 'editing' }
  unseen.set([])
  clearIntents()
})

it.each(['cancel', 'change'])('a %s that went as asked closes its sheet and is told', (way) => {
  ways[way]()
  phases.cancel = phases.change = { kind: 'sent', label: '#31', intent: intentOf({ outcome: 'accepted' }) }
  closeAnswered()
  expect(orderSheet.get()).toBeNull()
  expect(unseen.get()).toMatchObject([{ intent: { id: 'i1' } }])
})

it('a close too', () => {
  openClose({ accountNumber: 'SIM0001' } as never)
  phases.close = { kind: 'sent', label: 'SELL 100 NVDA', intent: intentOf({ outcome: 'accepted' }) }
  closeAnswered()
  phases.close = { kind: 'editing' }
  expect(orderSheet.get()).toBeNull()
  expect(unseen.get()).toMatchObject([{ words: 'SELL 100 NVDA · account …0001' }])
})

it('nothing else opens over a close that is being sent', () => {
  openClose({ accountNumber: 'SIM0001' } as never)
  phases.close = { kind: 'sending' }
  for (const way of Object.values(ways)) way()
  openClose({ accountNumber: 'SIM0002' } as never)
  phases.close = { kind: 'editing' }
  expect(orderSheet.get()).toMatchObject({ kind: 'close', target: { accountNumber: 'SIM0001' } })
  orderSheet.set(null)
})
