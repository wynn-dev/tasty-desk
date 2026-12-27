import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { candleKey } from '@tasty-desk/core/quoteCodec'
import type { Candle } from '@tasty-desk/core/types'

const mock = vi.hoisted(() => ({ now: null as unknown, on: {} as Record<string, (u?: unknown) => void> }))
vi.mock('../lib/conn', () => ({
  call: vi.fn(),
  conn: {},
  clientRef: { get: () => mock.now },
  onServer: (name: string, fn: (u?: unknown) => void) => void (mock.on[name] = fn)
}))
vi.mock('../lib/quotes', () => ({}))
vi.mock('../lib/ticks', () => ({}))
vi.mock('../lib/pricing', () => ({}))
const { heldBars, holdCandles, LINGER_MS } = await import('../lib/subs')

const server = () => ({ subscribeCandles: vi.fn(), unsubscribeCandles: vi.fn() })
type Server = ReturnType<typeof server>
const key = candleKey('SPY', '5m', false)
const bar = { time: 300, open: 1, high: 1, low: 1, close: 1, volume: 1 } as Candle
const hold = (c: Server) => holdCandles(c as never, 'SPY', '5m', 0)
const come = (candles: Candle[], snapshot = true) => mock.on.candles({ key, snapshot, candles })

let c: Server
beforeEach(() => {
  vi.useFakeTimers()
  mock.now = c = server()
})
afterEach(() => {
  vi.runAllTimers()
  vi.useRealTimers()
})

it('the next tab has the bars of the one that let go, new ones too, and the server is not left between them', () => {
  const first = hold(c)
  expect(first.bars).toBeNull()
  come([bar])
  first.release()
  come([{ ...bar, time: 600 }], false)
  const second = hold(c)
  expect(second.bars?.map((b) => b.time)).toEqual([300, 600])
  vi.advanceTimersByTime(LINGER_MS)
  // one of the two is still held
  expect(c.unsubscribeCandles).toHaveBeenCalledTimes(1)
  expect(heldBars(key)).toHaveLength(2)
  second.release()
  vi.advanceTimersByTime(LINGER_MS)
  expect(c.unsubscribeCandles).toHaveBeenCalledTimes(2)
  expect(heldBars(key)).toBeUndefined()
})

it('a chart that got nothing lets go at once, so that trying again asks again', () => {
  hold(c).release()
  expect(c.unsubscribeCandles).toHaveBeenCalledTimes(1)
})

it('never shows the bars of the server before', () => {
  const old = hold(c)
  come([bar])
  old.release()
  mock.on.left()
  const next = hold((mock.now = server()) as Server)
  expect(next.bars).toBeNull()
  come([bar])
  // the old one's end takes nothing from the new one
  vi.advanceTimersByTime(LINGER_MS)
  expect(heldBars(key)).toHaveLength(1)
})

it('lets go of a connection that is gone at once', () => {
  const h = hold(c)
  come([bar])
  mock.now = null
  h.release()
  expect(c.unsubscribeCandles).toHaveBeenCalledTimes(1)
})
