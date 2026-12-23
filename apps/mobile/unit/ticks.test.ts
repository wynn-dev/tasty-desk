// Price steps and drags: one price for what is shown, drawn, reviewed and sent.
// The instruments are the simulator's own, resolved the way the server does it,
// and the lines are dragged with a finger on the real chart engine.
import { ChartEngine } from '@tasty-desk/charts'
import { SymbolResolver, TastyApi } from '@tasty-desk/core'
import { tickFor, toApiOrder } from '@tasty-desk/core/orders'
import type { Instrument } from '@tasty-desk/core/types'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { RecordingPainter } from '../../../packages/charts/src/render/recording'
import { MockTransport } from '../../server/src/sim/transport'
import { intentPrice } from '../lib/ticket'
import { clearTicks, keepLearning, learnTick, snapLines, stepOf, stepPrice, tickAt } from '../lib/ticks'
import { intentOf } from './intents'

const inst: Record<string, Instrument> = {}

beforeAll(async () => {
  const api = new TastyApi(new MockTransport())
  const resolver = new SymbolResolver(api)
  const optionOf = async (root: string) => {
    const chain = root.startsWith('/') ? await api.futuresChain(root) : await api.equityChain(root)
    return resolver.resolve(chain.expirations[2].strikes[10].call)
  }
  for (const s of ['SPY', '/ES', '/RTY', '/CL', '/GC', '/ZB']) inst[s] = await resolver.resolve(s)
  inst['SPY call'] = await optionOf('SPY')
  inst['/ES call'] = await optionOf('/ES')
})

const option = [
  [0, undefined, 0.01],
  [2.98, 2.97, 2.99],
  [2.99, 2.98, 3],
  [3, 2.99, 3.05],
  [3.05, 3, 3.1],
  // typed between two valid prices: the next one, not one tick from there
  [2.995, 2.99, 3],
  [3.02, 3, 3.05],
  [3.04, 3, 3.05]
] as const
const steps: Record<string, readonly (readonly [from: number, down: number | undefined, up: number])[]> = {
  SPY: [
    [0.9998, 0.9997, 0.9999],
    [0.9999, 0.9998, 1],
    [1, 0.9999, 1.01],
    [1.01, 1, 1.02],
    [0.99995, 0.9999, 1],
    [1.004, 1, 1.01]
  ],
  'SPY call': option,
  '/ES call': option,
  // one tick at every price
  '/ES': [[6850, 6849.75, 6850.25], [6850.1, 6850, 6850.25]],
  '/RTY': [[2550, 2549.9, 2550.1]],
  '/CL': [[68.5, 68.49, 68.51]],
  '/GC': [[4150, 4149.9, 4150.1]],
  '/ZB': [[117.5, 117.46875, 117.53125], [117.53125, 117.5, 117.5625]]
}

const drags: Record<string, readonly (readonly [from: number, finger: number, to: number])[]> = {
  SPY: [
    [1.01, 0.99984, 0.9998],
    [0.9999, 1.004, 1],
    [0.99, 1.006, 1.01],
    [1.05, 0.99996, 1]
  ],
  'SPY call': [
    [3.05, 2.98, 2.98],
    [2.95, 3.04, 3.05],
    [2.95, 2.996, 3],
    [3.1, 3.02, 3],
    [3, 2.994, 2.99],
    [0.05, -0.02, 0]
  ],
  '/ES call': [[3.05, 2.98, 2.98], [2.95, 3.04, 3.05]],
  '/ES': [[6850, 6849.6, 6849.5]],
  '/RTY': [[2550, 2550.27, 2550.3]],
  '/CL': [[68.5, 68.456, 68.46]],
  '/GC': [[4150, 4148.88, 4148.9]],
  '/ZB': [[117.5, 117.54, 117.53125]]
}

const cases = <T,>(table: Record<string, readonly T[]>) => Object.entries(table).flatMap(([name, rows]) => rows.map((r) => [name, r] as const))
/** The price a review of it says the server will send. */
const reviewed = (name: string, price: number) =>
  intentPrice(
    intentOf({
      operation: 'replace',
      request: toApiOrder({ orderType: 'Limit', timeInForce: 'Day', price, priceEffect: 'Debit', legs: [{ instrumentType: inst[name].instrumentType, symbol: inst[name].symbol, quantity: 1, action: 'Buy' }] })
    })
  )

describe('price steps', () => {
  it.each(cases(steps))('%s: a step says how far its tap goes, and goes there %j', (name, [from, down, up]) => {
    for (const [dir, to] of [[-1, down], [1, up]] as const) {
      const step = stepOf(inst[name], from, dir)
      expect(step?.to).toBe(to)
      if (!step) continue
      expect(from + dir * step.by).toBeCloseTo(step.to, 9)
      expect(reviewed(name, step.to)).toBe(step.to)
      // a valid price where it lands: the nearest one to it is itself
      expect(stepPrice(inst[name], step.to, 0)).toBe(step.to)
    }
  })

  it.each(cases(drags))('%s: a dragged line is drawn, shown and reviewed at one price %j', (name, [from, finger, to]) => {
    const chart = new ChartEngine({ symbol: name, interval: '1m' })
    chart.resize(390, 600)
    const p = { background: new RecordingPainter(2), main: new RecordingPainter(2), overlay: new RecordingPainter(2) }
    const drawn = (layer: 'main' | 'overlay') => {
      chart.render(p)
      return Number(p[layer].texts().find((t) => t.startsWith('BUY 1 LMT'))?.split('  ')[1])
    }
    chart.render(p)
    const room = 2 * Math.abs(finger - from)
    Object.assign(chart.mainScale, { autoScale: false, min: Math.min(from, finger) - room, max: Math.max(from, finger) + room })
    expect(snapLines(chart, inst[name])).toBe(true)
    // the other line has another tick, and no say in this one
    const other = { price: from + 100, quantity: 1, side: 'sell' as const, draggable: true }
    chart.setOrders([{ id: 'other', ...other }, { id: 'o1', price: from, quantity: 1, side: 'buy', label: 'LMT', draggable: true, cancellable: false }])
    const dropped = vi.fn()
    chart.on({ onOrderDrag: dropped })
    drawn('main')

    const touch = (type: 'pointer-down' | 'pointer-move' | 'pointer-up', price: number, time: number) => chart.handleGesture({ type, x: 120, y: chart.mainScale.toY(price), pointer: 'touch', time })
    touch('pointer-down', from, 0)
    touch('pointer-move', finger, 120)
    expect(drawn('overlay')).toBe(to)
    touch('pointer-up', finger, 240)
    expect(drawn('main')).toBe(to)
    expect(dropped.mock.calls).toEqual([['o1', to, ['o1']]])
    expect(reviewed(name, dropped.mock.calls[0][1])).toBe(to)
  })

  it('every price a step or a drag gives is on the tick of its own tier', () => {
    const units = (name: string, p: number) => p / tickFor(inst[name], p)
    for (const [name, around] of [['SPY', 1], ['SPY call', 3], ['/ES call', 3], ['/ZB', 117.5]] as const)
      for (let i = -400; i <= 400; i++) {
        const raw = around + i * 0.00037
        const [below, near, above] = ([-1, 0, 1] as const).map((d) => stepPrice(inst[name], raw, d)!)
        for (const p of [below, near, above]) expect(Math.abs(units(name, p) - Math.round(units(name, p)))).toBeLessThan(1e-6)
        expect(below).toBeLessThan(raw)
        expect(above).toBeGreaterThan(raw)
        // nothing valid lies between: the nearest is `raw` itself or one of the two
        if (Math.abs(near - raw) > 1e-9) expect([below, above]).toContain(near)
      }
  })
})

describe('learning a tick', () => {
  // a watchlist item, an order or a position comes without it
  const call = { symbol: 'SPY   261224C00600000', instrumentType: 'Equity Option' as const, streamerSymbol: 'C' }
  const tickSizes = [{ threshold: 3, value: 0.01 }, { value: 0.05 }]
  beforeEach(() => {
    clearTicks()
    vi.useFakeTimers()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('steps by what the server says, and never by a guess', async () => {
    expect(stepPrice(call, 4, 0)).toBeUndefined()
    expect(stepOf(call, 4, 1)).toBeUndefined()
    expect(stepOf(call, 4, -1)).toBeUndefined()
    const chart = new ChartEngine()
    expect(snapLines(chart, call)).toBe(false)
    await learnTick(call, async () => ({ ...call, tickSizes }))
    expect(stepOf(call, 4, 1)).toEqual({ to: 4.05, by: 0.05 })
    expect(snapLines(chart, call)).toBe(true)
    // a server this phone has left says nothing about the next one's
    clearTicks()
    expect(tickAt(call, 4)).toBeUndefined()
  })

  it('leaves it unknown when the server does not know, and asks again', async () => {
    let asked = 0
    const answer = (x: object) => async () => (asked++, { ...call, ...x })
    await learnTick(call, answer({}))
    await learnTick(call, answer({ tickSizes: [] }))
    // the answer is for another contract
    await learnTick(call, answer({ symbol: 'SPY', tickSize: 0.01 }))
    expect(tickAt(call, 4)).toBeUndefined()
    await learnTick(call, answer({ tickSizes }))
    expect(tickAt(call, 4)).toBe(0.05)
    expect(asked).toBe(4)
    // known now, or from the start: nothing to ask
    await learnTick(call, answer({}))
    await learnTick({ symbol: '/ES', tickSize: 0.25 }, answer({}))
    expect(asked).toBe(4)
  })

  it('asks again by itself after a failed lookup, ever more slowly, until it is known', async () => {
    const resolve = vi
      .fn(async () => ({ ...call, tickSizes }) as Instrument)
      .mockRejectedValueOnce(new Error('brokerage'))
      .mockResolvedValueOnce(call) // the server could not get the table
    keepLearning(call, resolve)
    await vi.advanceTimersByTimeAsync(1_999)
    expect(resolve).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(resolve).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(3_999)
    expect(resolve).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(tickAt(call, 4)).toBe(0.05)
    await vi.advanceTimersByTimeAsync(600_000)
    expect(resolve).toHaveBeenCalledTimes(3)
  })

  it('goes on at most once a minute, and stops when it is no longer shown or connected', async () => {
    const resolve = vi.fn(async (): Promise<Instrument> => Promise.reject(new Error('brokerage')))
    const stop = keepLearning(call, resolve)
    await vi.advanceTimersByTimeAsync(62_000) // 0, 2, 6, 14, 30, 62 s
    expect(resolve).toHaveBeenCalledTimes(6)
    await vi.advanceTimersByTimeAsync(600_000)
    expect(resolve).toHaveBeenCalledTimes(16)
    stop()
    await vi.advanceTimersByTimeAsync(600_000)
    expect(resolve).toHaveBeenCalledTimes(16)
    // stopped while an answer is on its way
    let fail!: (e: Error) => void
    const slow = vi.fn(() => new Promise<Instrument>((_, no) => (fail = no)))
    const stopSlow = keepLearning(call, slow)
    stopSlow()
    fail(new Error('brokerage'))
    await vi.advanceTimersByTimeAsync(600_000)
    expect(slow).toHaveBeenCalledTimes(1)
  })
})
