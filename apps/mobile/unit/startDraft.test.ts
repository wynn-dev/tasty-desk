import type { AccountSnapshot, Instrument } from '@tasty-desk/core/types'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { keepAnswer, SEEN_MS, ticketShown, unseen } from '../lib/answers'
import { account, applyAccounts, chooseAccount } from '../lib/data'
import { accountFor } from '../lib/draftAccount'
import '../lib/followSymbol'
import { closeTicket, openTicket, ticketOpen } from '../lib/nav'
import { openTrade } from '../lib/orderEntry'
import { editTicket, newTicket, review, ticketPhase } from '../lib/orders'
import { quoteTick } from '../lib/quotes'
import { aside, editLegs, leadsTo, makesRoom, startFollowed, tapStrike, undoNewOrder, waiting } from '../lib/staging'
import { priced, startedDraft } from '../lib/startDraft'
import { ticket, ui } from '../lib/state'
import { draftOf, dropLeg, flipLeg, ratioLeg, type TicketDraft } from '../lib/ticket'
import type { Phase } from '../lib/ticketMachine'
import { saysInTicket, viewOf } from '../lib/ticketView'
import { intentOf } from './intents'

const at = vi.hoisted(() => ({ calls: [] as string[], quotes: {} as Record<string, { bid: number; ask: number }>, kept: {} as Record<string, unknown>, answer: undefined as ((intent: unknown) => void) | undefined }))
vi.mock('../lib/conn', () => ({
  call: async (method: string, p: { accountNumber?: string }) => {
    at.calls.push(`${method} ${p.accountNumber ?? ''}`)
    return method === 'account.select' ? null : new Promise((r) => (at.answer = r))
  },
  conn: { get: () => ({ status: { env: 'sim' } }), subscribe: () => () => {} },
  onServer: () => {},
  getClient: () => undefined,
  signingClient: () => undefined
}))
vi.mock('one', () => ({ One: { AppState: { current: () => 'active' } } }))
vi.mock('../lib/persist', () => ({ readJson: (k: string) => at.kept[k], writeJson: (k: string, v: unknown) => void (at.kept[k] = v), stored: (k: string) => k }))
vi.mock('../lib/quotes', async () => {
  const { createStore } = await import('../lib/store')
  return { getQuote: (s: string) => at.quotes[s], isFresh: (s: string) => !!at.quotes[s], quoteTick: createStore(0), freshTick: createStore(0) }
})
vi.mock('../lib/device', () => ({ confirmTrade: () => at.calls.push('SIGNED') }))
vi.mock('../lib/lock', () => ({ lock: { get: () => ({ locked: false }), subscribe: () => () => {} } }))

const NVDA: Instrument = { symbol: 'NVDA', instrumentType: 'Equity', streamerSymbol: 'NVDA', tickSize: 0.05 }
const SPY: Instrument = { symbol: 'SPY', instrumentType: 'Equity', streamerSymbol: 'SPY', tickSize: 0.01 }
const QQQ: Instrument = { symbol: 'QQQ', instrumentType: 'Equity', streamerSymbol: 'QQQ', tickSize: 0.01 }
const CALL: Instrument = { symbol: 'NVDA  270115C00200000', instrumentType: 'Equity Option', streamerSymbol: '.NVDA270115C200', multiplier: 100, tickSize: 0.05 }
const tick = () => new Promise<void>((r) => setTimeout(r))
const show = async (symbol: Instrument) => {
  ui.set((s) => ({ ...s, symbol, contract: undefined }))
  await tick()
}
const open = async () => {
  openTicket()
  await tick()
}
const close = async () => {
  closeTicket()
  await tick()
}
const editing: Phase = { kind: 'editing' }
const sent = (outcome: string) => ({ kind: 'sent', intent: intentOf({ outcome } as never), label: 'Buy' }) as Phase
const accounts = (...numbers: string[]) => applyAccounts(numbers.map((accountNumber) => ({ accountNumber, accounts: numbers.map((n) => ({ accountNumber: n })), positions: [], orders: [] }) as unknown as AccountSnapshot), undefined)
const holding = (quantity: number) =>
  applyAccounts([{ accountNumber: 'SIM0001', accounts: [{ accountNumber: 'SIM0001' }], positions: [{ symbol: 'NVDA', instrumentType: 'Equity', quantity }], orders: [] } as unknown as AccountSnapshot], undefined)

beforeEach(async () => {
  await close()
  ticketPhase.set(editing)
  ticket.set(draftOf([]))
  aside.set(null)
  startedDraft.set(null)
  at.kept = {}
  at.quotes = { NVDA: { bid: 185.88, ask: 185.92 }, SPY: { bid: 685, ask: 685.02 }, '.NVDA270115C200': { bid: 4, ask: 4.1 } }
  accounts('SIM0001', 'SIM0002')
  chooseAccount('SIM0001')
  await show(NVDA)
  at.calls.length = 0
})

describe('the ticket opened for the symbol on the chart', () => {
  it('is to buy one at mid, and asks and sends nothing by itself', async () => {
    await open()
    expect(ticket.get()).toMatchObject({ legs: [{ instrument: NVDA, side: 'buy' }], quantity: 1, orderType: 'Limit', tif: 'Day', limit: 185.9 })
    expect(ticket.get().bracket).toBeUndefined()
    expect([ticketPhase.get().kind, at.calls]).toEqual(['editing', []])
  })

  it('takes its price from the first live quote, and follows the market from there', async () => {
    at.quotes = {}
    await open()
    expect(ticket.get().limit).toBeUndefined()
    at.quotes = { NVDA: { bid: 190, ask: 190.1 } }
    quoteTick.set(1 as never)
    await tick()
    expect(ticket.get().limit).toBe(190.05)
    expect(ticket.get()).toBe(startedDraft.get())
  })

  it('follows the symbol until somebody changes it, and then never', async () => {
    await open()
    await show(SPY)
    expect(ticket.get()).toMatchObject({ legs: [{ instrument: SPY }], limit: 685.01 })
    editTicket((d) => ({ ...d, quantity: 7 }))
    const mine = ticket.get()
    await show(NVDA)
    expect(ticket.get()).toBe(mine)
    await close()
    await open()
    expect(ticket.get()).toBe(mine)
  })

  it('leaves nothing staged when it is closed untouched', async () => {
    await open()
    await close()
    expect(ticket.get().legs).toEqual([])
  })

  it('keeps an order whose review was asked for, though nothing in it was changed', async () => {
    await open()
    void review()
    const mine = ticket.get()
    expect(ticketPhase.get().kind).toBe('reviewing')
    await tick()
    await show(SPY)
    expect(ticket.get()).toBe(mine)
  })

  it('starts as large as the last order sent for it, with its exits as far away', async () => {
    await open()
    editTicket((d) => ({ ...d, quantity: 100, limit: 200, bracket: { takeProfit: 210, stopLoss: 190 } }))
    ticketPhase.set(sent('accepted'))
    await tick()
    await close()
    at.quotes.NVDA = { bid: 100, ask: 100 }
    await open()
    expect(ticket.get()).toMatchObject({ quantity: 100, limit: 100, bracket: { takeProfit: 105, stopLoss: 95 } })
    await show(SPY)
    expect(ticket.get()).toMatchObject({ quantity: 1 })
    expect(ticket.get().bracket).toBeUndefined()
  })

  describe('with exits remembered from the last order', () => {
    beforeEach(() => {
      at.kept['td.lastOrders'] = { 'sim NVDA': { quantity: 12, target: 0.05, stop: 0.05 } }
      at.quotes.NVDA = { bid: 100, ask: 100 }
    })

    it.each([
      ['to buy more of what is held', 62, { takeProfit: 105, stopLoss: 95 }],
      ['to buy back what is short', -62, undefined]
    ])('%s', async (_, held, bracket) => {
      holding(held)
      await tick()
      await open()
      expect(ticket.get()).toMatchObject({ quantity: 12, limit: 100, legs: [{ side: 'buy' }] })
      expect(ticket.get().bracket).toEqual(bracket)
    })

    it('loses them when the position it brings down arrives later, but never those somebody wrote', async () => {
      await open()
      expect(ticket.get().bracket).toEqual({ takeProfit: 105, stopLoss: 95 })
      holding(-62)
      await tick()
      expect(ticket.get().bracket).toBeUndefined()
      expect(ticket.get()).toMatchObject({ quantity: 12, limit: 100 })
      expect(ticket.get()).toBe(startedDraft.get())

      holding(0)
      await tick()
      editTicket((d) => ({ ...d, bracket: { takeProfit: 107 } }))
      holding(-62)
      await tick()
      expect(ticket.get().bracket).toEqual({ takeProfit: 107 })
    })
  })

  it('remembers nothing of an order that was refused', async () => {
    await open()
    editTicket((d) => ({ ...d, quantity: 100 }))
    ticketPhase.set(sent('rejected'))
    await tick()
    expect(at.kept).toEqual({})
  })

  it('an order whose fate is not known yet is never replaced', async () => {
    await open()
    const mine = ticket.get()
    ticketPhase.set(sent('unknown'))
    await tick()
    await close()
    await show(SPY)
    await open()
    expect(ticket.get()).toBe(mine)
  })

  it('opened for an instrument without a side stays without one', async () => {
    openTrade(NVDA)
    await tick()
    expect(ticket.get().legs).toEqual([])
    await close()
    await open()
    expect(ticket.get().legs).toHaveLength(1)
  })
})

describe('what nobody wrote', () => {
  it('is never joined by a tapped strike, and never waits behind it', async () => {
    await show(CALL)
    await open()
    tapStrike({ ...CALL, symbol: 'NVDA  270115C00210000' }, 'sell', true)
    expect(ticket.get().legs.map((l) => l.side)).toEqual(['sell'])
    expect(aside.get()).toBeNull()
  })

  it('an order for another symbol waits behind the new one, and comes back whole', async () => {
    await open()
    editTicket((d) => ({ ...d, quantity: 7 }))
    const mine = ticket.get()
    await show(SPY)
    startFollowed()
    expect(ticket.get()).toMatchObject({ legs: [{ instrument: SPY }], quantity: 1 })
    expect(waiting(aside.get(), ticket.get())).toBe(mine)
    undoNewOrder()
    expect(ticket.get()).toEqual(mine)
  })
})

describe('an order for the symbol on the chart, from the review of another', () => {
  const start = async (instrument: Instrument, quantity: number) => {
    await show(instrument)
    await open()
    editTicket((d) => ({ ...d, quantity }))
    return ticket.get()
  }

  it('has nothing of the reviewed one, which waits as it was and has to be reviewed again', async () => {
    const mine = await start(NVDA, 7)
    ticketPhase.set({ kind: 'reviewed', intent: intentOf(), label: 'Buy', reviewedAt: 1 } as never)
    await close()
    await show(SPY)
    await open()
    expect(ticketPhase.get().kind).toBe('reviewed')
    expect(makesRoom(ticketPhase.get(), ticket.get(), SPY)).toBe(true)
    startFollowed()
    expect(ticket.get()).toMatchObject({ legs: [{ instrument: SPY, side: 'buy' }], quantity: 1, limit: 685.01 })
    expect(ticket.get().bracket).toBeUndefined()
    expect(ticketPhase.get().kind).toBe('editing')
    editTicket((d) => ({ ...d, quantity: 3 }))
    expect(leadsTo(ticket.get(), aside.get(), SPY)).toBe('back')
    undoNewOrder()
    expect(ticket.get()).toEqual(mine)
    expect(ticketPhase.get().kind).toBe('editing')
    // nothing was asked, signed or sent on the way
    expect(at.calls.filter((c) => !c.startsWith('account.select'))).toEqual([])
  })

  it('is not touched by the answer to the review it left', async () => {
    await start(NVDA, 7)
    void review()
    await tick()
    expect(at.calls.some((c) => /preview|review/i.test(c))).toBe(true)
    await show(SPY)
    expect(makesRoom(ticketPhase.get(), ticket.get(), SPY)).toBe(true)
    startFollowed()
    const now = ticket.get()
    at.answer!(intentOf())
    await tick()
    expect([ticketPhase.get().kind, ticket.get()]).toEqual(['editing', now])
  })

  it('is not there while the reviewed one is on its way, and would change nothing', async () => {
    const mine = await start(NVDA, 7)
    ticketPhase.set({ kind: 'sending', intent: intentOf(), label: 'Buy' } as never)
    await show(SPY)
    const p = ticketPhase.get()
    expect(makesRoom(p, mine, SPY)).toBe(false)
    startFollowed()
    expect([ticket.get(), ticketPhase.get(), aside.get()]).toEqual([mine, p, null])
  })

  it('is not there once it went out: that one is told of, and never waits to be sent again', async () => {
    const mine = await start(NVDA, 7)
    ticketPhase.set(sent('unknown'))
    await show(SPY)
    expect(ticketPhase.get()).toMatchObject({ kind: 'sent', intent: { outcome: 'unknown' } })
    expect(makesRoom(ticketPhase.get(), mine, SPY)).toBe(false)
    startFollowed()
    expect(aside.get()).toBeNull()
  })

  it('is not there where the chart shows what the order is for, its contract too', async () => {
    const p = { kind: 'reviewed', intent: intentOf(), label: 'Buy' } as never
    expect(makesRoom(p, draftOf([{ instrument: NVDA, side: 'buy', ratio: 1 }]), NVDA)).toBe(false)
    expect(makesRoom(p, draftOf([{ instrument: CALL, side: 'buy', ratio: 1 }]), NVDA)).toBe(false)
    expect(makesRoom(p, draftOf([{ instrument: CALL, side: 'buy', ratio: 1 }]), SPY)).toBe(true)
  })

  it('stands before the way back once the chart shows a third symbol, and every one that waits is still reached', async () => {
    const first = await start(NVDA, 7)
    await show(SPY)
    startFollowed()
    editTicket((d) => ({ ...d, quantity: 3 }))
    const second = ticket.get()
    await show(QQQ)
    expect(leadsTo(second, aside.get(), QQQ)).toBe('new')
    startFollowed()
    expect(leadsTo(ticket.get(), aside.get(), QQQ)).toBe('back')
    undoNewOrder()
    expect(ticket.get()).toEqual(second)
    for (const chart of [SPY, NVDA]) expect(leadsTo(ticket.get(), aside.get(), chart)).toBe('back')
    undoNewOrder()
    expect(ticket.get()).toEqual(first)
    expect([leadsTo(first, aside.get(), NVDA), leadsTo(first, aside.get(), QQQ)]).toEqual([undefined, 'new'])
  })
})

describe('an order that waits behind one whose legs are changed in the ticket', () => {
  const two = async () => {
    await open()
    editTicket((d) => ({ ...d, quantity: 7, limit: 180, offered: undefined }))
    const mine = ticket.get()
    await show(SPY)
    startFollowed()
    return mine
  }
  const turn = (side: 'buy' | 'sell') => editLegs((d) => priced(flipLeg(d, 0, side)))
  const behind = () => waiting(aside.get(), ticket.get())

  it('still waits after Buy and Sell, as often as they are tapped, and comes back exactly', async () => {
    const mine = await two()
    for (const side of ['sell', 'sell', 'buy', 'sell'] as const) {
      turn(side)
      expect(ticket.get()).toMatchObject({ legs: [{ instrument: SPY, side }], quantity: 1 })
      expect([behind(), leadsTo(ticket.get(), aside.get(), SPY)]).toEqual([mine, 'back'])
    }
    expect(behind()).toBe(mine)
    undoNewOrder()
    expect(ticket.get()).toBe(mine)
    expect([aside.get(), accountFor(mine), ticketPhase.get().kind]).toEqual([null, 'SIM0001', 'editing'])
    expect(at.calls.filter((c) => !c.startsWith('account.select'))).toEqual([])
  })

  it('still waits after a side is chosen where none was', async () => {
    await open()
    editTicket((d) => ({ ...d, quantity: 7 }))
    const mine = ticket.get()
    openTrade(SPY)
    expect([ticket.get().legs, behind()]).toEqual([[], mine])
    editLegs(() => draftOf([{ instrument: SPY, side: 'sell', ratio: 1 }]))
    expect(behind()).toBe(mine)
  })

  it('still waits after a leg of a spread is turned, changed or taken out, and not once none is left', async () => {
    await open()
    editTicket((d) => ({ ...d, quantity: 7 }))
    const mine = ticket.get()
    tapStrike(CALL, 'buy', false)
    tapStrike({ ...CALL, symbol: 'NVDA  270115C00210000' }, 'sell', true)
    for (const [change, legs] of [
      [(d: TicketDraft) => flipLeg(d, 1, 'buy'), [['buy', 1], ['buy', 1]]],
      [(d: TicketDraft) => ratioLeg(d, 1, 2), [['buy', 1], ['buy', 2]]],
      [(d: TicketDraft) => dropLeg(d, 0), [['buy', 1]]]
    ] as const) {
      editLegs(change)
      expect(ticket.get().legs.map((l) => [l.side, l.ratio])).toEqual(legs)
      expect(behind()).toBe(mine)
    }
    editLegs((d) => dropLeg(d, 0))
    expect([ticket.get().legs, aside.get()]).toEqual([[], null])
  })

  it('has every one that waits behind it still behind it', async () => {
    const first = await two()
    turn('sell')
    const second = ticket.get()
    await show(QQQ)
    startFollowed()
    turn('sell')
    undoNewOrder()
    expect(ticket.get()).toBe(second)
    undoNewOrder()
    expect(ticket.get()).toBe(first)
  })

  it('takes no turn while the new one is being sent, and waits no more once that went out', async () => {
    await two()
    turn('sell')
    const now = [ticket.get(), aside.get()]
    ticketPhase.set({ kind: 'sending', intent: intentOf(), label: 'Sell' } as never)
    turn('buy')
    expect([ticket.get(), aside.get()]).toEqual(now)
    ticketPhase.set(sent('accepted'))
    turn('buy')
    expect(aside.get()).toBeNull()
  })
})

describe('the account an order is written for', () => {
  it('is shown again when its ticket is opened', async () => {
    await open()
    editTicket((d) => ({ ...d, quantity: 7 }))
    await close()
    chooseAccount('SIM0002')
    await open()
    expect(account.get()!.accountNumber).toBe('SIM0001')
  })

  it('what nobody wrote has none', async () => {
    await open()
    expect(accountFor(ticket.get())).toBeUndefined()
    editTicket((d) => ({ ...d, quantity: 7 }))
    expect(accountFor(ticket.get())).toBe('SIM0001')
  })
})

it('which face the ticket has', () => {
  const intent = intentOf()
  const faces: [Phase, string][] = [
    [editing, 'form'],
    [{ kind: 'failed', messages: ['Quantity?'] } as Phase, 'form'],
    [{ kind: 'failed', messages: ['No'], intent } as Phase, 'review'],
    [{ kind: 'reviewing' } as Phase, 'review'],
    [{ kind: 'reviewed', intent, label: '' } as Phase, 'review'],
    [{ kind: 'sending', intent, label: '' } as Phase, 'review'],
    [sent('reviewed'), 'unknown'],
    [sent('unknown'), 'unknown'],
    [sent('accepted'), 'gone'],
    [sent('pending'), 'unknown'],
    [sent('rejected'), 'form'],
    [sent('expired'), 'form']
  ]
  for (const [p, face] of faces) expect([p.kind, viewOf(p)]).toEqual([p.kind, face])
  newTicket()
})

describe('an order that was sent from the ticket', () => {
  it.each(['accepted', 'settled'])('closes it once the server says %s: its notice tells the rest', async (outcome) => {
    await open()
    editTicket((d) => ({ ...d, quantity: 7 }))
    ticketPhase.set(sent(outcome))
    await tick()
    expect(ticketOpen.get()).toBe(false)
    await open()
    // the one that went out is never there to be sent again
    expect([ticketPhase.get().kind, ticket.get().quantity]).toEqual(['editing', 7])
    expect(ticket.get()).toBe(startedDraft.get())
  })

  it.each(['reviewed', 'pending', 'unknown', 'refused', 'rejected', 'expired', 'denied'])('leaves it open while the server says %s', async (outcome) => {
    await open()
    ticketPhase.set(sent(outcome))
    await tick()
    expect(ticketOpen.get()).toBe(true)
  })

  it('has its answer seen there, but never one that is not known yet', () => {
    vi.useFakeTimers()
    const answered = (outcome: string) => {
      const p = sent(outcome) as Extract<Phase, { kind: 'sent' }>
      unseen.set([])
      keepAnswer(p, p)
      const off = saysInTicket(p, true)
      const said = ticketShown.get()
      vi.advanceTimersByTime(SEEN_MS * 5)
      off?.()
      return { said, kept: unseen.get().length }
    }
    expect(answered('rejected')).toEqual({ said: true, kept: 0 })
    expect(answered('unknown')).toEqual({ said: true, kept: 1 })
    expect(answered('reviewed')).toEqual({ said: true, kept: 1 })
    expect(answered('pending')).toEqual({ said: true, kept: 1 })
    expect(answered('accepted')).toEqual({ said: false, kept: 1 })
    unseen.set([])
    vi.useRealTimers()
  })
})
