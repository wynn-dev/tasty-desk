// The way out of full screen is a button on every tab, not a gesture one has to know.
import { beforeEach, expect, it, vi } from 'vitest'
import { BarItems } from '../app/header'
import { chartHere } from '../lib/chartHere'
import { ui } from '../lib/state'

vi.mock('one', () => ({ Stack: Object.assign(() => null, { Screen: 'screen' }) }))
vi.mock('../lib/store', async (real) => ({ ...(await real<object>()), useStore: (s: { get(): unknown }, select = (x: unknown) => x) => select(s.get()) }))
vi.mock('../lib/persist', () => ({ readJson: () => undefined, writeJson() {}, stored: (k: string) => k }))
vi.mock('../lib/haptics', () => ({ haptic: { tap() {} } }))
const bars = vi.hoisted(() => ({ rail: false }))
vi.mock('../app/Page', () => ({ useRail: () => bars.rail }))
vi.mock('../app/reserve', () => ({ windowShape: { get: () => null } }))

interface Item {
  label: string
  identifier: string
  onClick(): void
}
const own = [{ type: 'button' as const, label: 'Settings', identifier: 'open-settings', onClick() {} }]
const shown = () => (BarItems({ options: { unstable_headerLeftItems: () => own, unstable_headerRightItems: () => own } }) as unknown as { props: { options: Record<string, () => Item[]> } }).props.options
const labels = () => ['Left', 'Right'].map((at) => shown()[`unstable_header${at}Items`]!().map((i) => i.label))
const full = (on: boolean) => ui.set((s) => ({ ...s, chartFullscreen: on }))

beforeEach(() => {
  full(false)
  bars.rail = false
  chartHere.set(null)
})

it('a tab has its own buttons, and in full screen the chart’s and the way out', () => {
  expect(labels()).toEqual([['Settings'], ['Settings']])
  chartHere.set({ drawing: false, openIndicators() {}, draw() {} } as never)
  full(true)
  expect(labels()).toEqual([[], ['Leave full screen', 'Indicators', 'Draw']])
  bars.rail = true
  // the other two stay where they were: a rail grows at its foot
  expect(labels()).toEqual([[], ['Indicators', 'Draw', 'Leave full screen']])
  shown()
    .unstable_headerRightItems!()
    .find((i) => i.identifier === 'chart-full-leave')!
    .onClick()
  expect(ui.get().chartFullscreen).toBe(false)
  expect(labels()).toEqual([['Settings'], ['Settings']])
})

it('the way out is there before any chart is', () => {
  full(true)
  expect(labels()).toEqual([[], ['Leave full screen']])
})
