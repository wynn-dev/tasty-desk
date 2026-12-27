// The chart's small parts: what a drag feels like, the tools in the bar, the
// words of an indicator, and where a row of glass stands.
import { darkTheme } from '@tasty-desk/charts'
import { beforeEach, expect, it, vi } from 'vitest'
import { PART, rowPlace } from '../app/GlassRow'
import { TOOL_LABEL } from '../lib/chartWords'
import { dragFeel, ticker } from '../lib/dragFeel'
import { TOOL_GROUPS, TOOL_ICON, lastTool, toolSlots, usedTool } from '../lib/drawTools'
import { INDICATORS, indicatorColor, indicatorName, indicatorSetting, settingOf } from '../lib/indicatorWords'

const felt = vi.hoisted(() => [] as string[])
const kept = vi.hoisted(() => ({ value: undefined as unknown }))
vi.mock('../lib/haptics', () => ({ haptic: { select: () => felt.push('tick'), tap: (how: string) => felt.push(how) } }))
vi.mock('../lib/persist', () => ({ readJson: () => kept.value, writeJson: (_: string, v: unknown) => (kept.value = v) }))
vi.mock('one/ui', () => ({}))
vi.mock('one/ios', () => ({ iOS: {} }))
vi.mock('../app/theme', () => ({ useDark: () => true }))
vi.mock('../lib/textScale', () => ({ barText: () => 1, useTextScale: () => 1 }))

beforeEach(() => {
  felt.length = 0
  kept.value = undefined
})

it('a dragged line ticks at round prices, once in 40 ms at most, and knocks at the last price', () => {
  let t = 0
  const { moved, end } = dragFeel(() => t)
  // steps of 1 at a price of 190
  moved(190.4, 193.5)
  moved(190.6, 193.5)
  expect(felt).toEqual([])
  t = 100
  moved(191.1, 193.5)
  t = 120
  moved(192.2, 193.5)
  expect(felt).toEqual(['tick'])
  t = 200
  moved(193.6, 193.5)
  expect(felt).toEqual(['tick', 'rigid'])
  // let go, and another one taken far from it: nothing was crossed
  end()
  moved(150, 193.5)
  expect(felt).toHaveLength(2)
})

it('ticks no faster than one in 40 ms', () => {
  let t = 0
  const tick = ticker(() => t)
  for (; t <= 120; t += 10) tick()
  expect(felt).toHaveLength(4)
})

it('every drawing tool is in the menu once and has a symbol', () => {
  const all = TOOL_GROUPS.flatMap((g) => g.tools)
  expect([...all].sort()).toEqual(Object.keys(TOOL_LABEL).sort())
  expect(Object.keys(TOOL_ICON).sort()).toEqual([...all].sort())
})

it('the bar has the tool used last first, and never one twice', () => {
  expect(lastTool()).toBe('trend')
  usedTool('hline')
  expect(lastTool()).toBe('hline')
  for (const t of ['hline', 'long'] as const) {
    const slots = toolSlots(t)
    expect(slots[0]).toBe(t)
    expect(new Set(slots).size).toBe(6)
  }
  // kept by a version that had another tool
  kept.value = 'lasso'
  expect(lastTool()).toBe('trend')
})

it('indicators have their names, numbers and colour', () => {
  expect(INDICATORS).toHaveLength(18)
  expect(indicatorName('bb')).toBe('Bollinger Bands')
  expect(indicatorSetting({ type: 'ema', params: { length: 21 } })).toBe('21')
  expect(indicatorSetting({ type: 'macd', params: {} })).toBe('12 26 9')
  expect(indicatorSetting({ type: 'vwap', params: {} })).toBe('Session')
  expect(indicatorColor({ id: 'e', type: 'ema', params: { length: 21 }, style: { ma: { color: '#123456' } } } as never, darkTheme)).toBe('#123456')
})

it('a typed setting is held to what the indicator can have', () => {
  const length = { kind: 'int', min: 1, max: 500 }
  expect(settingOf('21', length)).toBe(21)
  expect(settingOf('9999', length)).toBe(500)
  expect(settingOf('0', length)).toBe(1)
  expect(settingOf('2,5', { kind: 'float', min: 0 })).toBe(2.5)
  expect(settingOf('', length)).toBeUndefined()
  expect(settingOf('abc', length)).toBeUndefined()
})

it('the glass stands over what was touched, under it at the top, and inside what is clear', () => {
  const size = { w: 466, h: 678 }
  const clear = { top: 14, right: 84, bottom: 80, left: 0 }
  const over = rowPlace({ x: 200, y: 300 }, 4, size, clear)
  expect(over).toEqual({ left: 200 - 2 * PART.w, top: 300 - 16 - PART.h, width: 4 * PART.w, height: PART.h })
  expect(rowPlace({ x: 200, y: 30 }, 3, size, clear).top).toBe(62)
  expect(rowPlace({ x: 0, y: 300 }, 4, size, clear).left).toBe(8)
  const right = rowPlace({ x: 460, y: 300 }, 4, size, clear)
  expect(right.left + right.width).toBe(466 - 84 - 8)
  // large words on a narrow phone
  expect(rowPlace({ x: 100, y: 300 }, 4, { w: 320, h: 600 }, { top: 0, right: 0, bottom: 0, left: 0 }, 1.3).width).toBe(304)
})
