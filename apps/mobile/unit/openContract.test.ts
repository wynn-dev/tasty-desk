import type { Instrument, Position } from '@tasty-desk/core/types'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { selection } from '../lib/analytics'
import { contractAt, openContract, tradable } from '../lib/openContract'
import { selectSymbol, ticket, ui } from '../lib/state'
import { emptyDraft } from '../lib/ticket'

vi.mock('../lib/persist', () => ({ readJson: () => undefined, writeJson: () => {}, stored: (k: string) => k }))
// what those two need of the phone itself is not part of this
vi.mock('../lib/conn', () => ({}))
vi.mock('../lib/quotes', () => ({}))
vi.mock('../lib/subs', () => ({}))

const held = (symbol: string, x: Partial<Position> = {}) => ({ symbol, instrumentType: 'Equity Option', quantity: 1, multiplier: 100, streamerSymbol: `.${symbol.replace(/\s/g, '')}`, ...x }) as Position
const never = () => new Promise<Instrument>(() => {})
const SPY: Instrument = { symbol: 'SPY', instrumentType: 'Equity', streamerSymbol: 'SPY' }

describe('tapping an option that is held', () => {
  beforeEach(() => {
    selectSymbol({ symbol: 'QQQ', instrumentType: 'Equity', streamerSymbol: 'QQQ' }, 'account')
    ticket.set(emptyDraft())
  })

  it('finds the contract where the chain has it', () => {
    expect(contractAt('SPY   261229C00690000')).toEqual({ underlying: 'SPY', expiry: '2026-12-29|SPY', strike: 690 })
    // weeklies stand beside the monthlies of the same day
    expect(contractAt('SPXW  270115P06012500')).toMatchObject({ expiry: '2027-01-15|SPXW', strike: 6012.5 })
    expect(contractAt('./ESH7 ESWF7 270108P6325')).toEqual({ underlying: '/ESH7', expiry: '2027-01-08|ESW', strike: 6325 })
    expect(contractAt('SPY')).toBeUndefined()
  })

  it('opens its underlying in Chain at that expiration and strike, with the ticket ready for exactly it', () => {
    expect(openContract(held('SPY   261229C00690000'), never)).toBe(true)
    expect(ui.get()).toMatchObject({ symbol: SPY, tab: 'chain', side: 'chain', chainMode: 'chain', contract: { symbol: 'SPY   261229C00690000', instrumentType: 'Equity Option', underlying: 'SPY' } })
    expect(selection.get().SPY).toMatchObject({ expiry: '2026-12-29|SPY', open: { strike: 690 } })
  })

  it('offers exactly it before the server has said the name of its quotes, never its underlying', () => {
    openContract(held('SPY   261229C00690000', { streamerSymbol: undefined }), never)
    const { contract } = ui.get()
    expect(contract).toMatchObject({ symbol: 'SPY   261229C00690000', instrumentType: 'Equity Option' })
    expect(tradable(contract!, undefined)).toMatchObject({ symbol: 'SPY   261229C00690000', streamerSymbol: '.SPY261229C690' })
  })

  it('an option on a future waits for that name, and can be traded once its position has it', () => {
    const option = held('./ESH7 ESWF7 270108P6325', { instrumentType: 'Future Option', streamerSymbol: undefined, multiplier: 50 })
    openContract(option, never)
    const { contract } = ui.get()
    expect(contract?.symbol).toBe('./ESH7 ESWF7 270108P6325')
    expect(tradable(contract!, undefined)).toBeUndefined()
    expect(tradable(contract!, [held('SPY   261229C00690000'), option])).toBeUndefined()
    expect(tradable(contract!, [{ ...option, streamerSymbol: './ESWF27P6325:XCME' }])).toEqual({ ...contract, streamerSymbol: './ESWF27P6325:XCME' })
  })

  it('a second tap on the same one is another one: the chain goes there again', () => {
    openContract(held('SPY   261229C00690000'), never)
    const first = selection.get().SPY.open?.n
    openContract(held('SPY   261229C00690000'), never)
    expect(selection.get().SPY.open?.n).not.toBe(first)
  })

  it('stages nothing, and an order that is staged stays', () => {
    openContract(held('SPY   261229C00690000'), never)
    expect(ticket.get().legs).toEqual([])
    const d = { ...emptyDraft(), legs: [{ instrument: SPY, side: 'buy' as const, ratio: 1 }] }
    ticket.set(d)
    openContract(held('SPY   261229C00690000'), never)
    expect(ticket.get()).toBe(d)
  })

  it('is over once another symbol is opened', () => {
    openContract(held('SPY   261229C00690000'), never)
    selectSymbol(SPY)
    expect(ui.get().contract).toBeUndefined()
  })

  it('takes a future’s own instrument once the server has said it, unless another symbol was opened since', async () => {
    const es: Instrument = { symbol: '/ESH7', instrumentType: 'Future', streamerSymbol: '/ESH27:XCME' }
    const option = held('./ESH7 ESWF7 270108P6325', { instrumentType: 'Future Option' })
    let answer = (_: Instrument) => {}
    const later = () => new Promise<Instrument>((r) => (answer = r))
    openContract(option, later)
    expect(ui.get().symbol).toMatchObject({ symbol: '/ESH7', instrumentType: 'Future' })
    answer(es)
    await Promise.resolve()
    await Promise.resolve()
    expect(ui.get().symbol).toEqual(es)
    expect(ui.get().contract?.symbol).toBe('./ESH7 ESWF7 270108P6325')
    openContract(option, later)
    selectSymbol(SPY)
    answer(es)
    await Promise.resolve()
    await Promise.resolve()
    expect(ui.get().symbol).toEqual(SPY)
  })

  it('anything that is no option is left to its own chart', () => {
    expect(openContract(held('SPY', { instrumentType: 'Equity' }), never)).toBe(false)
    expect(ui.get().symbol.symbol).toBe('QQQ')
  })
})
