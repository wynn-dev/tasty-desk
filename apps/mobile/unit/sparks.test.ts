import { afterEach, expect, it, vi } from 'vitest'
import { candleKey } from '@tasty-desk/core/quoteCodec'
import { MINUTES } from '../lib/minuteLine'
import { ensureSparks, sparklines } from '../lib/sparks'

type Bar = { time: number; close: number }
const mock = vi.hoisted(() => ({
  client: { state: 'ready', subscribeCandles: vi.fn(), unsubscribeCandles: vi.fn() },
  held: vi.fn(),
  left: () => {},
  candles: (_u: { key: string; snapshot: boolean; candles: Bar[] }) => {}
}))
vi.mock('../lib/conn', () => ({
  getClient: () => mock.client,
  onServer: (name: 'candles' | 'left', fn: () => void) => { mock[name] = fn }
}))
vi.mock('../lib/subs', () => ({ heldBars: mock.held }))
vi.mock('../lib/persist', () => ({ readJson() {}, writeJson() {} }))

const bars = Array.from({ length: MINUTES }, (_, i) => ({ time: i * 60, close: 100 + i }))
const key = (s: string) => candleKey(s, '1m', false)

afterEach(() => {
  mock.left()
  vi.useRealTimers()
  vi.resetAllMocks()
})

it('uses a full chart history once and releases only the subscriptions it took', () => {
  vi.useFakeTimers()
  mock.held.mockImplementation((k: string) => k === key('ABC') ? bars : bars.slice(-2))
  ensureSparks(['ABC', 'XYZ'], 0)
  expect(mock.client.subscribeCandles.mock.calls.map(args => args[0])).toEqual(['XYZ'])
  mock.candles({ key: key('XYZ'), snapshot: false, candles: bars.slice(-1) })
  expect(mock.client.unsubscribeCandles).not.toHaveBeenCalled()
  mock.candles({ key: key('XYZ'), snapshot: true, candles: bars })
  expect(mock.client.unsubscribeCandles).toHaveBeenCalledExactlyOnceWith('XYZ', '1m', false)
  expect(sparklines.get().size).toBe(0)
  vi.advanceTimersByTime(100)
  expect([...sparklines.get().keys()]).toEqual(['ABC', 'XYZ'])
  vi.advanceTimersByTime(8000)
  expect(mock.client.unsubscribeCandles).toHaveBeenCalledTimes(1)
})

it('a short refresh advances the minutes, an empty one keeps the last session and leaving drops it', () => {
  vi.useFakeTimers()
  for (const candles of [bars, [...bars, { time: MINUTES * 60, close: 42 }], []]) {
    ensureSparks(['ABC'], 0)
    if (candles !== bars) expect(mock.client.subscribeCandles).toHaveBeenLastCalledWith('ABC', '1m', Date.now() - (MINUTES + 1) * 60_000, false)
    mock.candles({ key: key('ABC'), snapshot: true, candles })
    vi.advanceTimersByTime(60_000)
    expect(sparklines.get().get('ABC')?.line.at(-1)).toBe(candles === bars ? 100 + MINUTES - 1 : 42)
  }
  mock.left()
  expect(sparklines.get().size).toBe(0)
})
