// A tap meant for what was there a moment ago never sends, approves or
// confirms. The real screens, with a finger that taps whatever is under it:
// each button that acts stands where the one before it stood.
import { createRequire } from 'node:module'
import { createElement, type ReactNode } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { AgentApproval, Order } from '@tasty-desk/core/types'
import { ApprovalSheet } from '../app/Overlays'
import { CancelReview } from '../app/CancelReview'
import { ChangePrice } from '../app/ChangePrice'
import { Settings } from '../app/Settings'
import { Ticket } from '../app/Ticket'
import { TicketPlace } from '../app/TicketPlace'
import { SheetBody } from '../app/SheetBody'
import { SaysOutcome, ScreenShown } from '../app/visible'
import { cover, openSheets, unseen } from '../lib/answers'
import { account, approvals } from '../lib/data'
import { intents } from '../lib/intents'
import { lock } from '../lib/lock'
import { ticketOpen } from '../lib/nav'
import { cancelPhase, changePhase, ticketPhase } from '../lib/orders'
import { ticket } from '../lib/state'
import { emptyDraft } from '../lib/ticket'
import type { Phase } from '../lib/ticketMachine'
import { intentOf } from './intents'

interface Node {
  props: Record<string, any>
}
const { act, create } = createRequire(new URL('../../desktop/package.json', import.meta.url))('react-test-renderer')
// the second flag: no word per test about the renderer's age
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, IS_REACT_NATIVE_TEST_ENVIRONMENT: true, requestAnimationFrame: () => 0 })

const answer = vi.hoisted(() => ({ wait: undefined as Promise<void> | undefined, done: () => {} }))
const did = vi.hoisted(() => ({ sent: [] as string[], answered: [] as string[] }))
const ready = vi.hoisted(() => ({ pairing: {}, state: 'ready', tradeKey: 'ready', device: { id: 'dev_1', permissions: ['read', 'preview', 'trade', 'modify'] }, status: { env: 'mock', api: 'connected', hasCredentials: true } }))

// ------------------------------------------- stand-ins for the phone and the server

vi.mock('one', () => ({
  One: { AppState: { current: () => 'active', subscribe: () => () => {} }, Keyboard: { dismiss() {}, onEvent: () => () => {} } },
  useKeyboardValues: () => ({ height: { get: () => 0 }, visible: { get: () => false } }),
  useSystemScheme: () => 'dark',
  getSystemScheme: () => 'dark',
  onUserSchemeChange: () => () => {}
}))
vi.mock('one/ui', () => ({ Glass: 'div', Sheet: { Root: 'section', Viewport: 'div', Popup: 'div', Title: 'h2' }, DateField: 'input', Spinner: 'i', Menu: { Root: 'div', Trigger: 'div', Popup: () => null, RadioGroup: 'div', RadioItem: 'div', Item: 'div' } }))
vi.mock('one/ios', () => ({ iOS: {
  Image: 'i', Form: 'div', Section: 'section', LabeledContent: 'span', Text: 'span', HStack: 'div', Slot: 'div', Spacer: 'i', Picker: 'select',
  Button: ({ testID, onPress, swiftStyle }: { testID?: string; onPress?: () => void; swiftStyle?: { disabled?: boolean } }) =>
    createElement('button', { 'data-testid': testID, onClick: onPress, disabled: swiftStyle?.disabled })
} }))
vi.mock('../app/TicketRisk', () => ({ TicketRisk: () => null }))
vi.mock('one/values', () => ({ Values: { create: () => ({ get: () => 0, set() {} }) }, useValue: () => ({}) }))
vi.mock('../lib/persist', () => ({ readJson: () => undefined, writeJson() {}, stored: (k: string) => k }))
vi.mock('../lib/held', () => ({ useHeld: () => undefined, closeHeld() {} }))
vi.mock('../lib/haptics', () => ({ haptic: { tap() {}, warn() {}, success() {}, error() {}, select() {} } }))
vi.mock('../lib/device', () => ({ biometry: () => ({ name: 'Face ID', state: 'ready' }), authenticate: async () => 'ok' }))
const finger = vi.hoisted(() => ({ down: 0 }))
vi.mock('../lib/lockWindow', () => ({ LockWindow: { update: async () => {}, onUnlock() {}, onUse() {}, touchAge: async () => performance.now() - finger.down } }))
vi.mock('../lib/quotes', () => ({ useQuote: () => undefined, useFresh: () => true, stats: {}, quoteTick: {}, freshTick: {} }))
vi.mock('../lib/subs', () => ({ useTicks: () => undefined, useQuoteSubs() {}, useNetPrices: () => undefined }))
vi.mock('../lib/conn', async () => {
  const { createStore } = await import('../lib/store')
  return { APP_VERSION: '0', conn: createStore(ready), onServer() {}, setReadOnly: async (on: boolean) => void did.sent.push(`read-only ${on}`), unpair: async () => void did.sent.push('unpair'), setUpTradeKey() {} }
})
vi.mock('../lib/orderSheet', () => ({ closeOrderSheet() {}, closeAnswered() {}, orderSheet: { get: () => null, subscribe: () => () => {} } }))
vi.mock('../app/reserve', async () => ({ windowShape: (await import('../lib/store')).createStore(null) }))
vi.mock('../app/Page', async () => ({ usePaneInsets: () => ({ top: 0, bottom: 0 }), barInsets: (await import('../lib/store')).createStore({ top: 0, right: 0, bottom: 0, left: 0 }) }))
vi.mock('../app/size', () => ({ useSize: () => ({ w: 0, h: 0 }) }))
vi.mock('../app/LiveChart', () => ({ LiveChart: 'canvas' }))
vi.mock('../app/IntentNotice', () => ({ IntentNotice: () => null }))
vi.mock('../lib/orders', async () => {
  const { createStore } = await import('../lib/store')
  const phases = { ticketPhase: createStore<Phase>({ kind: 'editing' }), changePhase: createStore<Phase>({ kind: 'editing' }), cancelPhase: createStore<Phase>({ kind: 'editing' }) }
  // reviewed and sent at once: the fastest link there is
  const reviewed = (of: keyof typeof phases, id: string) => () => phases[of].set({ kind: 'reviewed', intent: intentOf({ id }), label: `BUY 1 AAPL ${id}` } as Phase)
  const send = (of: keyof typeof phases) => () => {
    const p = phases[of].get()
    if (p.kind !== 'reviewed') return
    did.sent.push(p.intent.id)
    phases[of].set({ ...p, kind: 'sending' } as Phase)
  }
  return {
    ...phases,
    review: reviewed('ticketPhase', 'order'),
    reviewChange: reviewed('changePhase', 'change'),
    reviewCancel: reviewed('cancelPhase', 'cancel'),
    send: send('ticketPhase'),
    sendChange: send('changePhase'),
    sendCancel: send('cancelPhase'),
    editTicket() {},
    editChange() {},
    newTicket() {},
    approvalWords: (a: AgentApproval) => `Approve ${a.title}`,
    approvalReview: () => new Promise(() => {}),
    answerApproval: async (a: AgentApproval, yes: boolean) => {
      await answer.wait
      did.answered.push(`${a.id} ${yes ? 'approved' : 'rejected'}`)
    }
  }
})

// ------------------------------------------- the finger

let screen: { root: { findAll(is: (n: Node & { type: unknown }) => boolean): Node[] }; unmount(): void } | undefined
const show = (what: ReactNode) => act(async () => void (screen = create(what)))
const wait = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)))
/** What is under the finger: the first of these on the screen. */
const under = (...ids: string[]) => {
  for (const id of ids) {
    const n = screen!.root.findAll((x) => x.type === 'button' && x.props['data-testid'] === id)[0]
    if (n) return n
  }
  throw new Error(`none of ${ids} is on the screen`)
}
/**
 * Down, then up `ms` later, with `during` in between. As iOS does it: a click
 * goes to the button the finger went down on, if that is still there, was on
 * then and has not been off since.
 */
async function tap(...ids: string[]) {
  await hold(40, async () => {}, ...ids)
}
async function hold(ms: number, during: () => Promise<unknown>, ...ids: string[]) {
  const id = under(...ids).props['data-testid']
  let on = !under(...ids).props.disabled
  await during()
  for (let t = 0; t < ms; t += 10) {
    on &&= !under(...ids).props.disabled
    await wait(10)
  }
  const up = under(...ids)
  if (on && !up.props.disabled && up.props['data-testid'] === id) await act(async () => up.props.onClick?.({}))
}
/** Two taps on one place, this far apart. */
async function twice(gap: number, ...ids: string[]) {
  await tap(...ids)
  await wait(gap - 40)
  await tap(...ids)
}

const order = { id: '31', accountNumber: 'SIM0001', status: 'Live', orderType: 'Limit', timeInForce: 'Day', price: 100, priceEffect: 'Debit', editable: true, cancellable: true, legs: [{ symbol: 'AAPL', instrumentType: 'Equity', action: 'Buy to Open', quantity: 1 }] } as unknown as Order
const ask = (id: string): AgentApproval => ({ id, env: 'SIMULATOR', title: `order ${id}`, lines: [`BUY 1 ${id}`], accountNumber: 'SIM0001', expiresAt: Date.now() + 120_000 }) as unknown as AgentApproval

beforeEach(() => {
  answer.wait = undefined
  vi.useFakeTimers()
  did.sent.length = did.answered.length = 0
  for (const p of [ticketPhase, changePhase, cancelPhase]) p.set({ kind: 'editing' })
  account.set({ accountNumber: 'SIM0001', accounts: [], positions: [], orders: [order] } as never)
  ticket.set({ ...emptyDraft(), quantity: 1, limit: 100, legs: [{ side: 'buy', ratio: 1, instrument: { symbol: 'AAPL', streamerSymbol: 'AAPL', instrumentType: 'Equity' } }] } as never)
  approvals.set([])
  intents.set([])
  openSheets.set([])
  unseen.set([])
  lock.set({ locked: false, prompting: false })
})
afterEach(async () => {
  await act(async () => screen?.unmount())
  screen = undefined
  vi.useRealTimers()
})

// ------------------------------------------- the taps

const GAPS = [50, 300, 1000]
const screens = {
  ticket: { what: () => createElement(Ticket, {}), first: 'ticket-review', then: 'ticket-send', does: 'order' },
  'price change': { what: () => createElement(ChangePrice, { order, price: 99 }), first: 'change-review', then: 'change-send', does: 'change' },
  'read-only': { what: () => createElement(Settings, {}), first: 'readonly', then: 'readonly-confirm', does: 'read-only true' },
  unpair: { what: () => createElement(Settings, {}), first: 'unpair', then: 'unpair-confirm', does: 'unpair' }
}
const each = Object.entries(screens).flatMap(([name, s]) => GAPS.map((gap) => ({ name, gap, ...s })))

it.each(each)('$name: two taps $gap ms apart only bring up the question; a press after that answers it, once', async ({ gap, what, first, then, does }) => {
  await show(what())
  await twice(gap, then, first)
  expect(did.sent).toEqual([])
  await wait(1000)
  await tap(then, first)
  expect(did.sent).toEqual([does])
})

it.each(GAPS)('cancel: a tap up to %i ms after its review came does not confirm it', async (gap) => {
  await show(createElement(CancelReview, { target: { accountNumber: 'SIM0001', orderId: '31' } as never }))
  await act(async () => cancelPhase.set({ kind: 'reviewed', intent: intentOf({ id: 'cancel', operation: 'cancel' }), label: 'CANCEL' } as Phase))
  await wait(gap - 40)
  await tap('cancel-send')
  expect(did.sent).toEqual([])
  await wait(1000)
  await tap('cancel-send')
  expect(did.sent).toEqual(['cancel'])
})

it.each(GAPS.flatMap((gap) => ['approve', 'reject'].map((button) => ({ gap, button }))))('an agent request: a tap on $button up to $gap ms after it came up does nothing', async ({ gap, button }) => {
  await show(createElement(ApprovalSheet))
  await act(async () => approvals.set([ask('a')]))
  await wait(gap - 40)
  await tap(`approval-${button}`)
  expect(did.answered).toEqual([])
})

it.each(GAPS)('two taps on Approve %i ms apart approve one request, and leave the next', async (gap) => {
  await show(createElement(ApprovalSheet))
  await act(async () => approvals.set([ask('a'), ask('b')]))
  await wait(1500)
  await twice(gap, 'approval-approve')
  expect(did.answered).toEqual(['a approved'])
  await wait(1000)
  await tap('approval-approve')
  expect(did.answered).toEqual(['a approved', 'b approved'])
})

it('a request that takes the place of another under the finger is not approved by it', async () => {
  await show(createElement(ApprovalSheet))
  await act(async () => approvals.set([ask('a'), ask('b')]))
  await wait(1500)
  // another device answered the first; the finger is lifted long after
  await hold(3000, () => act(async () => approvals.set([ask('b')])), 'approval-approve')
  expect(did.answered).toEqual([])
})

it('a request keeps every server line intact and shows all warnings before the mark', async () => {
  const title = 'An agent wants to place an order'
  const summary = ['BUY 1 SPY   261229C00690000', 'Limit $1.05 debit, Day', 'Account SIM0001 · SIMULATOR']
  const lines = [...summary, 'Net premium about $105.00', 'Warning: MARKET CLOSED']
  intents.set([intentOf({ summary, warnings: [{ code: 'closed', message: 'MARKET CLOSED' }, { code: 'extra', message: 'WARNING · EXTRA' }] })])
  approvals.set([{ ...ask('a'), title, lines, intentId: 'i1' }, ask('b')])
  await show(createElement(ApprovalSheet))
  const words = screen!.root.findAll((x) => x.type === 'span').map((x) => x.props.children)
  const expected = [title, ...lines, 'WARNING · EXTRA', 'Mark']
  expect(words.filter((w) => expected.includes(w))).toEqual(expected)
  expect(words).not.toContain('MARKET CLOSED')
  expect(words).toContain('Fees')
  expect(words).toContain('Buying power')
})

it('Approve counts from when its warnings are read, not from when the request came', async () => {
  await show(createElement(ApprovalSheet))
  await act(async () => approvals.set([{ ...ask('a'), intentId: 'i1' }]))
  await wait(3000)
  await act(async () => intents.set([intentOf({ id: 'i1' })]))
  await wait(300)
  await tap('approval-approve')
  expect(did.answered).toEqual([])
  await wait(1000)
  await tap('approval-approve')
  expect(did.answered).toEqual(['a approved'])
})

it('a swipe meant for the screen before does not reject a request; one after it was seen does', async () => {
  await show(createElement(ApprovalSheet))
  await act(async () => approvals.set([ask('a')]))
  const swipe = async (ms: number) => {
    finger.down = performance.now()
    await wait(ms)
    await act(async () => screen!.root.findAll((x) => x.type === 'section')[0].props.onOpenChange(false))
  }
  await wait(300)
  await swipe(50)
  expect(did.answered).toEqual([])
  // begins at 850 ms, while it cannot be answered yet, and ends at 1,200
  await wait(500)
  await swipe(350)
  expect(did.answered).toEqual([])
  expect(under('approval-reject').props.disabled).toBe(false)
  await swipe(350)
  expect(did.answered).toEqual(['a rejected'])
})

it('an agent request cannot be flicked away before it was seen, nor while it is answered', async () => {
  await show(createElement(ApprovalSheet))
  await act(async () => approvals.set([ask('a')]))
  const held = () => screen!.root.findAll((x) => !!x.props.nativeSheet)[0].props.nativeSheet.interactiveDismissDisabled
  expect(held()).toBe(true)
  await wait(900)
  expect(held()).toBe(true)
  await wait(200)
  expect(held()).toBe(false)
  // the answer is under way
  answer.wait = new Promise((done) => (answer.done = done))
  await tap('approval-reject')
  expect(held()).toBe(true)
  await act(async () => answer.done())
  expect(did.answered).toEqual(['a rejected'])
})

it('Send under a sheet that just closed, or on a phone just unlocked, is seen anew', async () => {
  await show(createElement(Ticket, {}))
  await tap('ticket-review')
  await wait(2000)
  let close = () => {}
  for (const [over, gone] of [
    [() => void (close = cover()), () => close()],
    [() => lock.set({ locked: true, prompting: false }), () => lock.set({ locked: false, prompting: false })]
  ]) {
    await act(async () => over())
    await wait(2000)
    await act(async () => gone())
    await wait(300)
    await tap('ticket-send')
    expect(did.sent).toEqual([])
  }
  await wait(1000)
  await tap('ticket-send')
  expect(did.sent).toEqual(['order'])
})

it('Send in the ticket’s own sheet works, and is off while another sheet lies over it, whichever React told of first', async () => {
  const inSheet = (above: boolean) => createElement(SheetBody, { testID: 'ticket-sheet', children: [createElement(Ticket, { key: 'ticket' }), above ? createElement(SheetBody, { key: 'above', children: 'columns' }) : null] })
  const redraw = (above: boolean) => act(async () => (screen as unknown as { update(e: ReactNode): void }).update(inSheet(above)))
  await show(inSheet(false))
  await tap('ticket-review')
  await wait(2000)
  expect(under('ticket-send').props.disabled).toBe(false)
  await redraw(true)
  await wait(2000)
  await tap('ticket-send')
  expect(did.sent).toEqual([])
  await redraw(false)
  await wait(1100)
  await tap('ticket-send')
  expect(did.sent).toEqual(['order'])
  // both at once, as when the Duo is folded
  await act(async () => screen!.unmount())
  ticketPhase.set({ kind: 'reviewed', intent: intentOf({ id: 'order' }), label: 'BUY 1 AAPL order' } as Phase)
  await show(inSheet(true))
  await wait(2000)
  await tap('ticket-send')
  expect(did.sent).toEqual(['order'])
})

it('Send on a screen that is not the one shown is off, and is seen anew when it comes back', async () => {
  const on = (shown: boolean) => createElement(ScreenShown.Provider, { value: shown }, createElement(Ticket, {}))
  await show(on(true))
  await tap('ticket-review')
  await wait(2000)
  const redraw = (shown: boolean) => act(async () => (screen as unknown as { update(e: ReactNode): void }).update(on(shown)))
  await redraw(false)
  await wait(2000)
  await tap('ticket-send')
  await redraw(true)
  await wait(300)
  await tap('ticket-send')
  expect(did.sent).toEqual([])
  await wait(1000)
  await tap('ticket-send')
  expect(did.sent).toEqual(['order'])
})

it('an agent request lies over a sheet that is opened later: that one sends nothing under it', async () => {
  await show(createElement('div', {}, createElement(ApprovalSheet), createElement(CancelReview, { target: { accountNumber: 'SIM0001', orderId: '31' } as never })))
  await act(async () => {
    approvals.set([ask('a')])
    cancelPhase.set({ kind: 'reviewed', intent: intentOf({ id: 'cancel', operation: 'cancel' }), label: 'CANCEL' } as Phase)
  })
  await wait(2000)
  await tap('cancel-send')
  expect(did.sent).toEqual([])
  await tap('approval-approve')
  await wait(1100)
  expect(did.answered).toEqual(['a approved'])
  await tap('cancel-send')
  expect(did.sent).toEqual(['cancel'])
})

it('what the sheet of a change says counts as seen only while no other sheet is over it', async () => {
  const failed = { words: 'BUY 1 AAPL', intent: intentOf({ id: 'change' }), notSent: 'refused', sheet: true } as const
  unseen.set([failed])
  const over = cover({ over: true })
  await show(createElement(SheetBody, { children: createElement(SaysOutcome) }))
  await wait(3000)
  expect(unseen.get()).toEqual([failed])
  await act(async () => over())
  await wait(900)
  expect(unseen.get()).toEqual([failed])
  await wait(200)
  expect(unseen.get()).toEqual([])
})

it('a finger that went down on Send in its first second does not send, however late it is lifted', async () => {
  await show(createElement(Ticket, {}))
  await tap('ticket-review')
  await wait(900)
  await hold(3000, async () => {}, 'ticket-send')
  expect(did.sent).toEqual([])
})

it.each(GAPS)('after a double tap of %i ms, the first press that means it sends', async (gap) => {
  await show(createElement(Ticket, {}))
  await twice(gap, 'ticket-send', 'ticket-review')
  await wait(2000)
  await tap('ticket-send')
  expect(did.sent).toEqual(['order'])
})

it('VoiceOver presses without a finger: a second after it came up, Send takes it', async () => {
  await show(createElement(Ticket, {}))
  await tap('ticket-review')
  await wait(1000)
  await act(async () => under('ticket-send').props.onClick?.({}))
  expect(did.sent).toEqual(['order'])
})

it('while an order is being sent, nothing says that it was not', async () => {
  await show(createElement(Ticket, {}))
  await tap('ticket-review')
  const heading = () => String(screen!.root.findAll((x) => x.type === 'span' && x.props['data-testid'] === 'ticket-standing')[0].props.children)
  expect(heading()).toBe('Review passed, not sent yet')
  await wait(1000)
  await tap('ticket-send')
  expect(did.sent).toEqual(['order'])
  expect(heading()).toBe('Review passed, being sent')
  await wait(3000)
  expect(heading()).toBe('Being sent, outcome not known yet')
})

it('a request cannot be answered offline, only rejected in read-only, and waits again on return', async () => {
  const { conn } = await import('../lib/conn')
  const original = conn.get()
  try {
    await show(createElement(ApprovalSheet))
    await act(async () => approvals.set([ask('a')]))
    await wait(1100)
    await act(async () => conn.set({ ...original, state: 'idle' }))
    await wait(1100)
    await tap('approval-approve')
    await tap('approval-reject')
    expect(did.answered).toEqual([])
    await act(async () => conn.set({ ...original, status: { ...original.status!, readOnly: true } }))
    await wait(1100)
    expect(under('approval-reject').props.disabled).toBe(false)
    await tap('approval-approve')
    await act(async () => conn.set(original))
    await wait(300)
    await tap('approval-approve')
    expect(did.answered).toEqual([])
    await wait(1000)
    await tap('approval-approve')
    expect(did.answered).toEqual(['a approved'])
  } finally {
    await act(async () => conn.set(original))
  }
})

it('turning the phone resets both the approval button and swipe wait', async () => {
  const { windowShape } = await import('../app/reserve')
  const { DUO_POSES } = await import('../lib/testing')
  try {
    await act(async () => windowShape.set(DUO_POSES.closed))
    await show(createElement(ApprovalSheet))
    await act(async () => approvals.set([ask('a')]))
    await wait(1100)
    await act(async () => windowShape.set(DUO_POSES.closedLeft))
    await wait(300)
    expect(screen!.root.findAll((x) => !!x.props.nativeSheet)[0].props.nativeSheet.interactiveDismissDisabled).toBe(true)
    await tap('approval-approve')
    expect(did.answered).toEqual([])
    await wait(1000)
    await tap('approval-approve')
    expect(did.answered).toEqual(['a approved'])
  } finally {
    await act(async () => windowShape.set(null))
  }
})

it('a request covers Send on the open Duo, keeps its wait across folding and releases Send only when answered', async () => {
  const { windowShape } = await import('../app/reserve')
  const { DUO_POSES } = await import('../lib/testing')
  const has = (id: string) => screen!.root.findAll((n) => n.props['data-testid'] === id).length > 0
  try {
    await act(async () => windowShape.set(DUO_POSES.flat))
    await show(createElement('div', {}, createElement(Ticket), createElement(ApprovalSheet)))
    await tap('ticket-review')
    await wait(1100)
    await act(async () => approvals.set([ask('a')]))
    await wait(1100)
    expect(has('approval-panel')).toBe(true)
    await tap('ticket-send')
    expect(did.sent).toEqual([])
    await act(async () => windowShape.set(DUO_POSES.closed))
    expect(has('approval-sheet')).toBe(true)
    await wait(300)
    await tap('approval-approve')
    await act(async () => windowShape.set(DUO_POSES.book))
    expect(has('approval-panel')).toBe(true)
    await wait(300)
    await tap('approval-approve')
    expect(did.answered).toEqual([])
    await wait(1000)
    await tap('approval-reject')
    expect(did.answered).toEqual(['a rejected'])
    await wait(300)
    await tap('ticket-send')
    expect(did.sent).toEqual([])
    await wait(1000)
    await tap('ticket-send')
    expect(did.sent).toEqual(['order'])
  } finally {
    await act(async () => windowShape.set(null))
  }
})

const poses = async (run: (turn: (p: 'flat' | 'closed' | 'closedLeft' | 'closedRight') => Promise<void>) => Promise<void>) => {
  const { windowShape } = await import('../app/reserve')
  const { DUO_POSES } = await import('../lib/testing')
  try {
    await run((p) => act(async () => windowShape.set(DUO_POSES[p])))
  } finally {
    await act(async () => (ticketOpen.set(false), windowShape.set(null)))
  }
}
const has = (id: string) => screen!.root.findAll((n) => n.props['data-testid'] === id).length > 0

it.each([
  ['the sheet of a cancel', () => createElement(CancelReview, { key: 'over', target: { accountNumber: 'SIM0001', orderId: '31' } as never })],
  ['the sheet of a price change', () => createElement(ChangePrice, { key: 'over', order })],
  ['any other sheet', () => createElement(SheetBody, { key: 'over', children: 'indicators' })]
])('Send in the ticket beside the chart is off under %s, and is seen anew after it', (_, over) =>
  poses(async (turn) => {
    await turn('flat')
    ticketOpen.set(true)
    const place = (above: boolean) => createElement('div', {}, createElement(TicketPlace, { key: 'place' }), above ? over() : null)
    const redraw = (above: boolean) => act(async () => (screen as unknown as { update(e: ReactNode): void }).update(place(above)))
    await show(place(false))
    expect([has('ticket-panel'), has('ticket-sheet')]).toEqual([true, false])
    // the panel is no sheet: what stands beside it stays on
    expect(openSheets.get()).toEqual([])
    await tap('ticket-review')
    await wait(2000)
    expect(under('ticket-send').props.disabled).toBe(false)
    await redraw(true)
    await wait(2000)
    await tap('ticket-send')
    await redraw(false)
    await wait(300)
    await tap('ticket-send')
    expect(did.sent).toEqual([])
    await wait(1000)
    await tap('ticket-send')
    expect(did.sent).toEqual(['order'])
  })
)

it('a fold with a review up takes it from the panel into the sheet, where Send is seen anew', () =>
  poses(async (turn) => {
    await turn('flat')
    ticketOpen.set(true)
    await show(createElement(TicketPlace))
    await tap('ticket-review')
    await wait(2000)
    await turn('closed')
    expect([has('ticket-panel'), has('ticket-sheet'), openSheets.get().length]).toEqual([false, true, 1])
    await wait(300)
    await tap('ticket-send')
    expect(did.sent).toEqual([])
    await turn('flat')
    await wait(300)
    await tap('ticket-send')
    expect([did.sent, openSheets.get()]).toEqual([[], []])
    await wait(1000)
    await tap('ticket-send')
    expect(did.sent).toEqual(['order'])
  }))

const sends = {
  ticket: { what: () => createElement(TicketPlace), phase: ticketPhase, button: 'ticket-send' },
  'price change': { what: () => createElement(ChangePrice, { order }), phase: changePhase, button: 'change-send' },
  cancel: { what: () => createElement(CancelReview, { target: { accountNumber: 'SIM0001', orderId: '31' } as never }), phase: cancelPhase, button: 'cancel-send' }
}
it.each(Object.entries(sends).flatMap(([name, s]) => (['closedLeft', 'closedRight'] as const).map((to) => ({ name, to, ...s }))))('$name: Send in a sheet that stays up while the phone is turned to $to is seen anew', ({ what, phase, button, to }) =>
  poses(async (turn) => {
    // already on its side, or upright: the size alone does not tell every turn
    await turn(to === 'closedRight' ? 'closedLeft' : 'closed')
    ticketOpen.set(true)
    await show(what())
    await act(async () => phase.set({ kind: 'reviewed', intent: intentOf({ id: 'it' }), label: 'BUY 1 AAPL' } as Phase))
    await wait(1300)
    expect(under(button).props.disabled).toBe(false)
    await turn(to)
    await wait(250)
    await tap(button)
    expect(did.sent).toEqual([])
    await wait(1000)
    await tap(button)
    expect(did.sent).toEqual(['it'])
  })
)
