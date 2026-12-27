// A change or a cancel that went as asked closes its sheet by itself. Its order
// says the rest, unless the panes under the sheet are not the ones it was opened on.
import type { Order } from '@tasty-desk/core/types'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { unseen } from '../lib/answers'
import { arrangement, chooseLayout, type LayoutInput } from '../lib/layout'
import { closeAnswered, openCancel, openChange, openClose, orderSheet, screenMoved } from '../lib/orderSheet'
import { DUO_POSES } from '../lib/testing'
import { intentOf } from './intents'

const phases = vi.hoisted(() => ({ cancel: { kind: 'editing' } as object, change: { kind: 'editing' } as object, close: { kind: 'editing' } as object }))
vi.mock('one', () => ({ One: { AppState: { current: () => 'active' } } }))
vi.mock('../lib/persist', () => ({ readJson: () => undefined, writeJson: () => {}, stored: (k: string) => k }))
vi.mock('../lib/lock', () => ({ lock: { get: () => ({ locked: false }) } }))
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

interface Screen {
  pose: string
  shape: LayoutInput
  full: boolean
}
const screens: Screen[] = Object.entries(DUO_POSES).flatMap(([pose, shape]) => [false, true].map((full) => ({ pose, shape, full })))
const name = (s: Screen) => `${s.pose}${s.full ? ', chart in full screen' : ''}`
/** What is up, and where. */
const panes = ({ shape, full }: Screen) => ({ layout: chooseLayout(shape), width: shape.width, height: shape.height, full })
/** What the shell's effect depends on: React runs `screenMoved` when one of them is another. */
const deps = ({ shape, full }: Screen) => arrangement(chooseLayout(shape), shape, full)

const ways: Record<string, () => void> = {
  cancel: () => openCancel({ accountNumber: 'SIM0001', orderId: '31' } as never),
  change: () => openChange({ id: '31', accountNumber: 'SIM0001' } as Order)
}

/** Opened on one screen, confirmed on another: the answers that are told then. */
function told(way: string, from: Screen, to: Screen): number {
  // the one before is over
  screenMoved()
  unseen.set([])
  ways[way]()
  const before = deps(from)
  if (deps(to).some((d, k) => !Object.is(d, before[k]))) screenMoved()
  phases.cancel = phases.change = { kind: 'sent', label: '#31', intent: intentOf({ outcome: 'accepted' }) }
  closeAnswered()
  expect(orderSheet.get()).toBeNull()
  return unseen.get().length
}

beforeEach(() => {
  phases.cancel = phases.change = { kind: 'editing' }
})

describe.each(Object.keys(ways))('a %s confirmed after the screen changed under its sheet', (way) => {
  it.each(screens.map((s) => [name(s), s] as const))('from %s: told once on every other arrangement, not on the same one', (_, from) => {
    for (const to of screens) {
      const same = JSON.stringify(panes(from)) === JSON.stringify(panes(to))
      expect([name(to), told(way, from, to)]).toEqual([name(to), same ? 0 : 1])
    }
  })

  it('half open with the chart in full screen, then flat: the same size, and Orders is gone', () => {
    const [book, flat] = ['book', 'flat'].map((pose) => screens.find((s) => s.pose === pose && s.full)!)
    expect([book.shape.width, book.shape.height]).toEqual([flat.shape.width, flat.shape.height])
    expect(told(way, book, flat)).toBe(1)
  })

  it('the keyboard and the safe areas move no pane', () => {
    for (const s of screens) {
      const shape = { ...s.shape, segments: s.shape.segments.map((r) => ({ ...r })), occlusions: [], insets: { ...s.shape.insets, bottom: 300 } }
      expect(told(way, s, { ...s, shape })).toBe(0)
    }
  })
})

it('a close is told on the screen it was made on too: the row of its position says nothing of it', () => {
  screenMoved()
  unseen.set([])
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
