// A price typed or pasted into the real screens, key by key as the number pad
// gives it: a comma that can stand for thousands never becomes a price.
import { createRequire } from 'node:module'
import { createElement, type ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Order } from '@tasty-desk/core/types'
import { ChangePrice } from '../app/ChangePrice'
import { Ticket } from '../app/Ticket'
import { account } from '../lib/data'
import { changePhase, editTicket, ticketPhase } from '../lib/orders'
import { atPrice } from '../lib/pricing'
import { ticket, ui } from '../lib/state'
import { remember } from '../lib/startDraft'
import { tapStrike, undoNewOrder } from '../lib/staging'
import { emptyDraft, validateDraft, withOrderType } from '../lib/ticket'
import type { Phase } from '../lib/ticketMachine'
import { ticks, type Ticked } from '../lib/ticks'

interface Node {
  type: unknown
  props: Record<string, any>
}
const { act, create } = createRequire(new URL('../../desktop/package.json', import.meta.url))('react-test-renderer')
// the second flag: no word per test about the renderer's age
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, IS_REACT_NATIVE_TEST_ENVIRONMENT: true, requestAnimationFrame: () => 0 })

/** the fields asked to open, each as it was put there */
const opened: Record<string, any>[] = []
/** why a review was refused, each time that is brought into view */
const reasons: unknown[] = []
const refusedFor = () => (ticketPhase.get() as Extract<Phase, { kind: 'failed' }>).messages
const reviewed = vi.hoisted(() => [] as number[])
const kept = vi.hoisted(() => new Map<string, unknown>())
const ready = vi.hoisted(() => ({ pairing: {}, state: 'ready', tradeKey: 'ready', device: { id: 'dev_1', permissions: ['read', 'preview', 'trade', 'modify'] }, status: { env: 'mock', api: 'connected', hasCredentials: true } }))

vi.mock('one', () => ({
  One: { AppState: { current: () => 'active', subscribe: () => () => {} }, Keyboard: { dismiss() {}, onEvent: () => () => {} } },
  useKeyboardValues: () => ({ height: { get: () => 0 }, visible: { get: () => false } }),
  useSystemScheme: () => 'dark',
  getSystemScheme: () => 'dark',
  onUserSchemeChange: () => () => {}
}))
vi.mock('one/ui', () => ({ Sheet: { Root: 'section', Viewport: 'div', Popup: 'div', Title: 'h2' }, DateField: 'input', Spinner: 'i', Menu: { Root: 'div', Trigger: 'div', Popup: () => null, RadioGroup: 'div', RadioItem: 'div', Item: 'div' } }))
vi.mock('one/ios', () => ({ iOS: { Image: 'i' } }))
vi.mock('../app/TicketRisk', () => ({ TicketRisk: () => null }))
vi.mock('one/values', () => ({ Values: { create: () => ({ get: () => 0, set() {} }) }, useValue: () => ({}) }))
vi.mock('../lib/persist', () => ({ readJson: (k: string) => kept.get(k), writeJson: (k: string, v: unknown) => void kept.set(k, v), stored: (k: string) => k }))
vi.mock('../lib/held', () => ({ useHeld: () => undefined, closeHeld() {} }))
vi.mock('../lib/haptics', () => ({ haptic: { tap() {}, warn() {}, success() {}, error() {}, select() {} } }))
vi.mock('../lib/quotes', () => ({ useQuote: () => undefined, useFresh: () => true, isFresh: () => false, stats: {}, quoteTick: {}, freshTick: {} }))
vi.mock('../lib/subs', async () => {
  const { ticks } = await import('../lib/ticks')
  const { useStore } = await import('../lib/store')
  return { useTicks: () => useStore(ticks), useQuoteSubs() {}, useNetPrices: () => undefined }
})
vi.mock('../lib/conn', async () => ({ APP_VERSION: '0', conn: (await import('../lib/store')).createStore(ready), onServer() {} }))
vi.mock('../lib/orderSheet', () => ({ closeOrderSheet() {}, closeAnswered() {}, orderSheet: { get: () => null, subscribe: () => () => {} } }))
vi.mock('../app/reserve', async () => ({ windowShape: (await import('../lib/store')).createStore(null) }))
vi.mock('../app/size', () => ({ useSize: () => ({ w: 0, h: 0 }) }))
vi.mock('../app/IntentNotice', () => ({ IntentNotice: () => null }))
vi.mock('../lib/orders', async () => {
  const { createStore } = await import('../lib/store')
  const { ticket } = await import('../lib/state')
  return {
    ticketPhase: createStore<Phase>({ kind: 'editing' }),
    changePhase: createStore<Phase>({ kind: 'editing' }),
    cancelPhase: createStore<Phase>({ kind: 'editing' }),
    editTicket: (fn: (d: never) => never) => ticket.set(fn as never),
    reviewChange: (_: Order, price: number) => void reviewed.push(price),
    wasSent: () => false,
    showTicketAccount() {},
    editChange() {},
    newTicket() {},
    review() {},
    send() {},
    sendChange() {}
  }
})

let screen: { root: { findAll(is: (n: Node) => boolean): Node[] }; toJSON(): unknown; unmount(): void } | undefined
const show = (what: ReactNode) => act(async () => void (screen = create(what, { createNodeMock: (e: Node) => (e.type === 'input' ? { focus: () => opened.push(e.props) } : e.props['data-testid'] === 'ticket-review-result' ? { scrollIntoView: () => reasons.push(refusedFor()) } : null) })))
const byId = (type: string, id: string) => screen!.root.findAll((x) => x.type === type && x.props['data-testid'] === id)[0]
const paste = (id: string, value: string) => act(async () => byId('input', id).props.onChange({ target: { value } }))
/** Each key gives the field's text so far and that key. */
async function type(id: string, text: string) {
  await paste(id, '')
  for (const key of text) await paste(id, byId('input', id).props.value + key)
}
/** The lines on the screen that say why a comma was refused. */
const refusal = () => JSON.stringify(screen!.toJSON()).match(/Max \d decimals?|No decimals|Steps of [\d.]+|2 decimals for now|Only one comma|Comma or point|Type it again|Not a price/g) ?? []

const AAPL: Ticked = { symbol: 'AAPL', tickSizes: [{ value: 0.0001, threshold: 1 }, { value: 0.01 }] }
const EURO: Ticked = { symbol: '/6EH7', tickSize: 0.00005 }
const BOND: Ticked = { symbol: '/ZBH7', tickSize: 0.03125 }
const stage = (symbol: string, instrumentType: string) =>
  ticket.set({ ...emptyDraft(), quantity: 1, orderType: 'Stop Limit', bracket: {}, legs: [{ side: 'sell', ratio: 1, instrument: { symbol, streamerSymbol: symbol, instrumentType } }] } as never)
const orderFor = (symbol: string, instrumentType: string) =>
  ({ id: '31', accountNumber: 'SIM0001', status: 'Live', orderType: 'Limit', timeInForce: 'Day', price: 1.1, priceEffect: 'Credit', editable: true, cancellable: true, legs: [{ symbol, instrumentType, action: 'Sell to Close', quantity: 1 }] }) as unknown as Order

const refusedStock = [['1,234', 'Max 2 decimals'], ['1,234.50', 'Comma or point'], ['1,234,567', 'Only one comma']] as const

const boxes = {
  'ticket-limit': () => ticket.get().limit,
  'ticket-stop': () => ticket.get().stop,
  'ticket-tp': () => ticket.get().bracket?.takeProfit,
  'ticket-sl': () => ticket.get().bracket?.stopLoss
}

beforeEach(() => {
  reviewed.length = 0
  opened.length = 0
  kept.clear()
  for (const p of [ticketPhase, changePhase]) p.set({ kind: 'editing' })
  ticks.set(new Map([AAPL, EURO, BOND].map((t) => [t.symbol, t])))
})
afterEach(async () => {
  await act(async () => screen?.unmount())
  screen = undefined
})

describe.each(Object.entries(boxes))('%s', (id, price) => {
  it.each([['typed', type], ['pasted', paste]] as const)('%s: a comma with three digits is refused, and why is said there', async (_, enter) => {
    stage('AAPL', 'Equity')
    await show(createElement(Ticket, {}))
    for (const [text, why] of refusedStock) {
      await enter(id, text)
      expect(price(), text).toBeNaN()
      expect(byId('input', id).props.value).toBe(text)
      expect(refusal(), text).toEqual([why])
    }
    for (const [text, is] of [['0,65', 0.65], ['12,5', 12.5], ['1234', 1234], ['1234.50', 1234.5]] as const) {
      await enter(id, text)
      expect(price(), text).toBe(is)
      expect(refusal(), text).toEqual([])
    }
  })

  it('takes three decimals after a comma where the future has them', async () => {
    stage('/6EH7', 'Future')
    await show(createElement(Ticket, {}))
    await type(id, '1,085')
    expect(price()).toBe(1.085)
    expect(refusal()).toEqual([])
    await type(id, '1,234.50')
    expect(price()).toBeNaN()
  })

  it('refuses three decimals that are not on the price step of the future', async () => {
    stage('/ZBH7', 'Future')
    await show(createElement(Ticket, {}))
    for (const [text, is] of [['1,234', NaN], ['117,125', 117.125], ['117,531', NaN]] as const) {
      await type(id, text)
      expect(price(), text).toBe(is)
      expect(refusal(), text).toEqual(Number.isNaN(is) ? ['Steps of 0.03125'] : [])
    }
  })
})

const CALL = { symbol: 'AAPL  270115C00280000', streamerSymbol: '.AAPL270115C280', instrumentType: 'Equity Option', tickSize: 0.01, multiplier: 100 } as const
const does = (what: () => unknown) => act(async () => void what())
/** Another order takes this one's place; `typed` is the same box's price in it. */
const replaced = async (id: string, typed: string) => {
  await does(() => (tapStrike(CALL, 'buy', false), full()))
  expect(byId('input', id).props.value).toBe('')
  await type(id, typed)
}
const full = () => ticket.set((d) => ({ ...d, orderType: 'Stop Limit', bracket: {} }))
const after = {
  'another tab': async () => {
    await does(() => screen!.unmount())
    await show(createElement(Ticket, {}))
  },
  'Undo of an order with a good price': async (id: string) => {
    await replaced(id, '2.50')
    await does(undoNewOrder)
  },
  'Undo of an order with a refused price': async (id: string) => {
    await replaced(id, '3,456')
    await does(undoNewOrder)
  },
  'Undo, with the ticket off the screen in between': async (id: string) => {
    await replaced(id, '2.50')
    await does(() => screen!.unmount())
    await does(undoNewOrder)
    await show(createElement(Ticket, {}))
  },
  'another order type and back': async () => {
    await does(() => editTicket((d) => withOrderType(d, 'Limit')))
    await does(() => editTicket((d) => withOrderType(d, 'Stop Limit')))
  }
}

describe.each(Object.entries(after))('a refused price after %s', (_, go) => {
  it.each(Object.entries(boxes))('%s: the box, its warning and the draft still agree', async (id, price) => {
    await does(() => (tapStrike(CALL, 'sell', false), full()))
    await show(createElement(Ticket, {}))
    // the others are fine: only this one can be what Review refuses
    for (const [other, good] of Object.entries({ 'ticket-limit': '10', 'ticket-stop': '11', 'ticket-tp': '9', 'ticket-sl': '12' })) if (other !== id) await type(other, good)
    await type(id, '1,234')
    await go(id)
    expect(ticket.get().legs[0].side).toBe('sell')
    expect(byId('input', id).props.value).toBe('1,234')
    expect(price()).toBeNaN()
    expect(refusal()).toEqual(['Max 2 decimals'])
    expect(validateDraft(ticket.get(), () => 0)).not.toEqual([])
    // Backspace to the end leaves it out, as ever: an entry's own price is asked for, an exit is not in the order
    for (const left of ['1,23', '1,2', '1,', '1', '']) await paste(id, left)
    expect(price()).toBeUndefined()
    expect(refusal()).toEqual([])
    expect(validateDraft(ticket.get(), () => 0)).toEqual(id === 'ticket-limit' ? ['Enter a limit price'] : id === 'ticket-stop' ? ['Enter a stop price'] : [])
  })
})

it('a price set by a button takes the place of a refused one, text and all', async () => {
  stage('AAPL', 'Equity')
  await show(createElement(Ticket, {}))
  await type('ticket-limit', '1,234')
  await does(() => editTicket((d) => atPrice(d, { price: 278.5, effect: 'Credit' })))
  expect(byId('input', 'ticket-limit').props.value).toBe('278.50')
  expect(ticket.get().refused).toBeUndefined()
  expect(refusal()).toEqual([])
})

it('only typing writes a price: steps that come later change nothing by themselves', async () => {
  ticks.set(new Map())
  stage('/6EH7', 'Future')
  await show(createElement(Ticket, {}))
  await type('ticket-limit', '1,085')
  expect(refusal()).toEqual(['2 decimals for now'])
  await act(async () => ticks.set(new Map([[EURO.symbol, EURO]])))
  expect(ticket.get().limit).toBeNaN()
  expect(refusal()).toEqual(['Type it again'])
  await type('ticket-limit', '1,085')
  expect(ticket.get().limit).toBe(1.085)
})

describe('Change price', () => {
  const open = async (order: Order) => {
    account.set({ accountNumber: 'SIM0001', accounts: [], positions: [], orders: [order] } as never)
    await show(createElement(ChangePrice, { order }))
  }
  const review = () => byId('button', 'change-review')

  it('refuses a comma with three digits, and says why', async () => {
    await open(orderFor('AAPL', 'Equity'))
    for (const enter of [type, paste])
      for (const [text, why] of refusedStock) {
        await enter('change-input', text)
        expect(review().props.disabled, text).toBe(true)
        expect(refusal(), text).toEqual([why])
      }
    for (const text of ['0,65', '12,5']) {
      await type('change-input', text)
      expect(refusal(), text).toEqual([])
      await act(async () => review().props.onClick())
    }
    expect(reviewed).toEqual([0.65, 12.5])
  })

  it('takes three decimals after a comma where the future has them', async () => {
    await open(orderFor('/6EH7', 'Future'))
    await type('change-input', '1,085')
    await act(async () => review().props.onClick())
    expect(reviewed).toEqual([1.085])
  })

  it('refuses three decimals that are not on the price step of the future', async () => {
    await open(orderFor('/ZBH7', 'Future'))
    for (const text of ['1,234', '117,531']) {
      await type('change-input', text)
      expect(review().props.disabled, text).toBe(true)
      expect(refusal(), text).toEqual(['Steps of 0.03125'])
    }
    await type('change-input', '117,125')
    await act(async () => review().props.onClick())
    expect(reviewed).toEqual([117.125])
  })
})

it('Buy and Sell keep the way back to the order that waits', async () => {
  stage('AAPL', 'Equity')
  ui.set((x) => ({ ...x, symbol: ticket.get().legs[0].instrument }))
  const mine = ticket.get()
  tapStrike(CALL, 'buy', false)
  await show(createElement(Ticket, {}))
  for (const side of [1, 0]) {
    await act(async () => byId('div', 'leg-side-0').props.children[side].props.onClick())
    expect(ticket.get().legs).toMatchObject([{ instrument: CALL, side: side ? 'sell' : 'buy' }])
  }
  await act(async () => byId('button', 'ticket-undo').props.onClick())
  expect(ticket.get()).toBe(mine)
})

it('why a review was refused is brought into view, also the second time it is the same', async () => {
  const frames = vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((then) => (then(0), 0))
  reasons.length = 0
  stage('AAPL', 'Equity')
  await show(createElement(Ticket, {}))
  const refuse = () => act(async () => ticketPhase.set({ kind: 'failed', messages: ['There are working orders in AAPL'] } as Phase))
  await refuse()
  await refuse()
  expect(reasons).toEqual([['There are working orders in AAPL'], ['There are working orders in AAPL']])
  await act(async () => ticketPhase.set({ kind: 'editing' }))
  expect(reasons).toHaveLength(2)
  frames.mockRestore()
})

describe('a tap on a price that follows the market', () => {
  const offer = (limit: number) => act(async () => ticket.set((d) => ({ ...d, limit })))
  const box = () => byId('input', 'ticket-limit')
  /** What a finger comes down on. */
  const top = () => byId('div', 'ticket-limit-tap') ?? box()
  beforeEach(async () => {
    stage('AAPL', 'Equity')
    ticket.set((d) => ({ ...d, orderType: 'Limit', limit: 100, offered: true }))
    await show(createElement(Ticket, {}))
  })
  afterEach(() => void vi.useRealTimers())

  it('is not lost when the price changes under the finger: it opens the field that is there then', async () => {
    const finger = top()
    const before = box()
    await offer(100.01)
    expect(box()).not.toBe(before)
    expect(top()).toBe(finger)
    await act(async () => finger.props.onPointerDown())
    expect(ticket.get()).toMatchObject({ limit: 100.01, offered: undefined })
    await act(async () => finger.props.onClick())
    expect(opened.map((p) => p.value)).toEqual(['100.01'])
  })

  it('stops the price also where only the tap is told', async () => {
    await act(async () => top().props.onClick())
    expect(ticket.get()).toMatchObject({ limit: 100, offered: undefined })
  })

  it('opens the next field too, when one more price comes before the keyboard; much later none opens by itself', async () => {
    vi.useFakeTimers({ toFake: ['performance'] })
    await act(async () => top().props.onClick())
    await offer(100.02)
    expect(box().props).toMatchObject({ value: '100.02', autoFocus: true })
    vi.advanceTimersByTime(1000)
    await offer(100.03)
    expect(box().props).toMatchObject({ value: '100.03', autoFocus: false })
  })

  // a field replaced as it asks for the keyboard leaves the sheet, and Review with it, under the keyboard
  it('opens the field once, with the price the draft has, when both come in the same moment', async () => {
    const finger = top()
    await act(async () => {
      ticket.set((d) => ({ ...d, limit: 100.01 }))
      finger.props.onPointerDown()
      finger.props.onClick()
    })
    expect(ticket.get()).toMatchObject({ limit: 100.01, offered: undefined })
    expect(opened.map((p) => p.value)).toEqual(['100.01'])
    expect(box().props).toMatchObject({ value: '100.01', autoFocus: false })
  })

  it('opens an exit once too, with the price it starts at already in it', async () => {
    remember({ ...ticket.get(), bracket: { takeProfit: 90, stopLoss: 105 } })
    for (const [id, exit, price] of [['ticket-tp', 'takeProfit', 90], ['ticket-sl', 'stopLoss', 105]] as const) {
      opened.length = 0
      const finger = byId('div', `${id}-tap`)
      await act(async () => finger.props.onPointerDown())
      expect(ticket.get().bracket?.[exit]).toBeUndefined()
      await act(async () => finger.props.onClick())
      expect(ticket.get().bracket?.[exit]).toBe(price)
      expect(opened.map((p) => p.value)).toEqual([`${price}.00`])
      expect(byId('input', id).props.autoFocus).toBe(false)
    }
  })

  it.each([['ticket-tp', 'ticket-limit'], ['ticket-sl', 'ticket-tp'], ['ticket-limit', 'ticket-sl']])('of taps on %s and %s before one render, only the last opens', async (first, last) => {
    await act(async () => {
      for (const id of [first, last]) {
        const finger = byId('div', `${id}-tap`)
        finger.props.onPointerDown()
        finger.props.onClick()
      }
    })
    expect(opened.map((p) => p['data-testid'])).toEqual([last])
  })

  it.each([['ticket-limit', 'ticket-qty'], ['ticket-sl', 'ticket-qty'], ['ticket-qty', 'ticket-limit']])('of taps on %s and %s before one render, the last has the keyboard', async (first, last) => {
    await act(async () => {
      for (const id of [first, last]) {
        if (id === 'ticket-qty') screen!.root.findAll((x) => x.type === 'div' && x.props.className === 'tkCount')[0].props.onClick()
        else byId('div', `${id}-tap`).props.onClick()
      }
    })
    expect(opened.at(-1)!['data-testid']).toBe(last)
    // the prices stand still from the first touch on either way
    expect(ticket.get()).toMatchObject({ limit: 100, offered: undefined, quantity: 1 })
  })

  it('leaves the field to the finger while it is typed in', async () => {
    await act(async () => box().props.onFocus())
    expect(top()).toBe(box())
    await act(async () => box().props.onBlur())
    expect(top()).not.toBe(box())
  })
})
