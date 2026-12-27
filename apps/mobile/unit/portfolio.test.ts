import { expect, it, vi } from 'vitest'
import type { Order, Position } from '@tasty-desk/core/types'
import type { SentBracket } from '../lib/brackets'
import { besidePosition, portfolioKey, portfolioPlace, positionSymbol, titleFigures, titleRoom } from '../lib/portfolio'
import { ems } from '../lib/gridFit'
import { money, pnl } from '../lib/format'
import { DUO_POSES } from '../lib/testing'
import { orderDistance, orderStream } from '../lib/orderDistance'
import { exitsOf, trackOf } from '../lib/positionTrack'

vi.mock('../lib/persist', () => {
  const values = new Map<string, unknown>()
  return { writeJson: (k: string, v: unknown) => values.set(k, structuredClone(v)), readJson: (k: string) => values.get(k) }
})

const p: Position = { key: 'p', accountNumber: 'one', symbol: 'ABC', underlying: 'ABC', quantity: 10, instrumentType: 'Equity' }
const stop: Order = { id: 's', accountNumber: 'one', legs: [{ instrumentType: 'Equity', symbol: 'ABC', quantity: 10, action: 'Sell to Close' }], underlying: 'ABC', status: 'Live', orderType: 'Stop', stopTrigger: 90, cancellable: true, editable: false }
const target: Order = { ...stop, id: 't', orderType: 'Limit', stopTrigger: undefined, price: 110 }
const exits = (...orders: Order[]) => exitsOf(p, orders, [], () => false)

it('uses the phone title only where the totals fit and can stay fixed', () => {
  const { iphone, closed, flat, book } = DUO_POSES
  for (const shape of [closed, flat, book, { ...flat, hinge: null }]) expect(titleRoom(shape, true, 1)).toBeUndefined()
  expect(titleRoom(iphone, true, 2)).toBe(0)
  const width = titleRoom(iphone, true, 1)!
  expect(titleRoom(iphone, false, 1)).toBe(width + 44)
  const short = titleFigures(width, true, 1, 92065, 3921)
  expect(short.stacked).toBe(false)
  expect(short.showToday).toBe(false)
  expect(titleFigures(width + 20, true, 1, 92065, 3921).showToday).toBe(true)
  expect(titleFigures(width, true, 1, 92065, -12)).toEqual(short)
  expect(titleFigures(width, true, 1, 1234567, 123456).stacked).toBe(true)
})

it('keeps the whole total and day line inside the title at each phone width', () => {
  for (const width of [320, 375, 402, 440]) for (const several of [true, false]) for (const scale of [0.9, 1, 1.15, 1.3]) {
    const room = titleRoom({ ...DUO_POSES.iphone, width }, several, scale)!
    for (const [net, day] of [[undefined, undefined], [92285, 1707], [1234567, 98765], [1234567, 123456], [-12345678, -9876543]]) {
      const fit = titleFigures(room, several, scale, net, day)
      const total = ems(money(net, 0)) * fit.total
      const change = fit.slot + (several ? 4 + fit.caption * 3.75 : 0) + (fit.showToday ? 4 + ems('today') * fit.caption : 0)
      expect(Math.min(fit.caption, fit.daily)).toBeGreaterThanOrEqual(11)
      expect(fit.slot).toBeGreaterThanOrEqual(ems(pnl(day, 0)) * fit.daily)
      expect(fit.stacked ? Math.max(total, change) : total + 8 + change).toBeLessThanOrEqual(room)
      expect((fit.total + (fit.stacked ? fit.daily : 0)) * 1.1).toBeLessThanOrEqual(44)
    }
  }
})

it('opening a position follows its contract only when the chart is in view', () => {
  const future = { ...p, instrumentType: 'Future' as const, underlying: '/ES', symbol: '/ESH7', streamerSymbol: '/ESH27:XCME', multiplier: 50 }
  const { closed, iphone, flat, book, tabletop, upright } = DUO_POSES
  for (const shape of [null, closed, iphone]) expect(besidePosition(future, shape)).toBeUndefined()
  for (const shape of [flat, book, tabletop, upright, { ...flat, width: 1180, hinge: null }]) {
    expect(besidePosition(future, shape)).toEqual(positionSymbol(future))
    expect(besidePosition(future, shape)).toMatchObject({ symbol: '/ESH7', streamerSymbol: '/ESH27:XCME', multiplier: 50 })
    expect(besidePosition(p, shape)).toBeUndefined()
  }
})

it('plots the stop trigger, average, mark and target on one scale, including a mark beyond the target', () => {
  const result = exits({ ...stop, orderType: 'Stop Limit', price: 89 }, target)
  expect(result.warning).toBeUndefined()
  expect(trackOf(95, 100, result.exits)).toMatchObject({ average: 29.5, mark: 50, ticks: [{ at: 9 }, { at: 91 }] })
  expect(trackOf(100, 120, result.exits).mark).toBe(91)
  expect(trackOf(undefined, undefined, [])).toEqual({ average: undefined, mark: undefined, ticks: [] })
  expect(trackOf(11, 11, [])).toEqual({ average: 50, mark: 50, ticks: [] })
})

it('only a working exit for this side, account and contract has a tick', () => {
  const leg = stop.legs[0]
  for (const change of [{ accountNumber: 'two' }, { legs: [leg, leg] }, { legs: [{ ...leg, symbol: 'XYZ' }] }, { legs: [{ ...leg, action: 'Sell to Open' as const }] }]) {
    expect(exits({ ...stop, ...change }).warning).toBe('No exits')
  }
  expect(exits(target).warning).toBe('No stop')
  for (const change of [{ status: 'Contingent' as const }, { uncertain: 'unknown' }, { stopTrigger: undefined }]) {
    const result = exits({ ...stop, ...change })
    expect(result.warning).toBe('Check stop')
    expect(trackOf(90, 100, result.exits).ticks).toEqual([])
  }
  expect(exitsOf(p, [stop], [], () => true).warning).toBe('Check stop')
  const short = { ...p, quantity: -10 }
  const cover = { ...stop, stopTrigger: 120, legs: [{ ...leg, action: 'Buy to Close' as const }] }
  expect(trackOf(100, 95, exitsOf(short, [stop, cover], [], () => false).exits).ticks).toEqual([{ kind: 'Stop', id: 's', at: 91 }])
})

it('distinguishes a lost stop from an uncertain or absent stop', () => {
  const entry = { symbol: 'ABC', 'instrument-type': 'Equity', action: 'Buy to Open' }
  const lost = { accountNumber: 'one', record: { request: { 'trigger-order': { legs: [entry] } } }, lost: [{ exit: 'stop loss' }] } as unknown as SentBracket
  expect(exitsOf(p, [target], [lost], () => false).warning).toBe('Stop lost')
  expect(exitsOf({ ...p, quantity: -1 }, [], [lost], () => false).warning).toBe('No exits')
  expect(exitsOf({ ...p, accountNumber: 'two' }, [], [lost], () => false).warning).toBe('No exits')
  lost.lost[0].unconfirmed = true
  expect(exitsOf(p, [], [lost], () => false).warning).toBe('Stop unconfirmed')
})

it('restores both scroll positions and the segment for each account, server and environment', () => {
  const key = portfolioKey('a', 'mock', 'one')
  const first = portfolioPlace(key)
  first.scroll('positions', 285)
  first.select('orders')
  first.scroll('orders', 147)
  for (const other of [portfolioKey('a', 'mock', 'two'), portfolioKey('b', 'mock', 'one'), portfolioKey('a', 'production', 'one')]) {
    expect(portfolioPlace(other).place).toEqual({ part: 'positions', positions: 0, orders: 0 })
  }
  expect(portfolioPlace(key).place).toEqual({ part: 'orders', positions: 285, orders: 147 })
})

it('compares a stop limit with the trigger, never with a missing trigger, a spread or another contract', () => {
  const quote = { bid: 99, ask: 101 }
  expect(orderDistance({ ...stop, orderType: 'Stop Limit', price: 89 }, quote)).toMatchObject({ text: '10% away' })
  expect(orderDistance({ ...stop, orderType: 'Stop Limit', stopTrigger: undefined, price: 89 }, quote)).toBeUndefined()
  expect(orderDistance({ ...target, price: 100 }, quote)?.progress).toBe(1)
  expect(orderDistance(target)).toBeUndefined()
  expect(orderStream(stop, [])).toBe('ABC')
  expect(orderStream({ ...stop, missingLegs: [{ symbol: 'DEF', instrumentType: 'Equity', action: 'Buy to Close', quantity: 1 }] }, [])).toBeUndefined()
  const future = { ...stop, legs: [{ ...stop.legs[0], instrumentType: 'Future' as const }] }
  expect(orderStream(future, [{ ...p, streamerSymbol: 'ABC' }])).toBeUndefined()
  expect(orderStream(future, [{ ...p, instrumentType: 'Future', streamerSymbol: '/ABC:X' }])).toBe('/ABC:X')
})
