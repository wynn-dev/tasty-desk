// The indicators' list never moves under the finger, whatever goes on or off.
import { readFileSync } from 'node:fs'
import { ChartEngine } from '@tasty-desk/charts'
import { beforeEach, expect, it, vi } from 'vitest'
import { All } from '../app/Indicators'
import { INDICATORS } from '../lib/indicatorWords'
import { elements, mount, type El } from './hooks'

const text = vi.hoisted(() => ({ scale: 1 }))
vi.mock('react', async (real) => ({ ...(await real<object>()), ...(await import('./hooks')).hooks }))
vi.mock('one', () => ({}))
vi.mock('one/ios', () => ({ iOS: { Image: 'i' } }))
vi.mock('one/ui', () => ({ Sheet: { Title: 'h2' }, Scroll: 'scroll' }))
vi.mock('../lib/haptics', () => ({ haptic: { select() {} } }))
vi.mock('../lib/textScale', () => ({ barText: () => 1, pt: (n: number) => n, useTextScale: () => text.scale }))
vi.mock('../lib/keyboard', () => ({ useKeyboardHeight: () => 0 }))
vi.mock('../app/reserve', () => ({ windowShape: { get: () => null } }))
vi.mock('../app/theme', () => ({ useDark: () => true }))
vi.mock('../app/SheetBody', () => ({ SheetBody: 'div' }))

const css = readFileSync(new URL('../app/chart.css', import.meta.url), 'utf8')
const rule = (of: string) => css.split(`\n${of} {`)[1]!.split('}')[0]!
const drawn = (e: El) => (e.type as (p: unknown) => El)(e.props)

/** What the list and what stands over it are laid out from, without what is on. */
const layout = (panel: ReturnType<typeof mount>) => {
  const page = panel.shown[0]!.props.children as El[]
  const over = page.slice(0, page.findIndex((e) => e.props.className === 'indAll'))
  return {
    over: over.map((e) => [e.type, e.props.className, e.props.style]),
    choices: panel.shown.filter((e) => /^ind-(?!chip)/.test(e.props.testID ?? '')).map((e) => elements(drawn(e)).flatMap((x) => (x.type === 'span' ? [[x.props.className, typeof x.props.children === 'string' ? x.props.children : '']] : [])))
  }
}

beforeEach(() => vi.stubGlobal('requestAnimationFrame', (f: () => void) => (f(), 0)).stubGlobal('cancelAnimationFrame', () => {}))

it.each([1, 2])('nothing in the list moves as indicators go on and off, at %s times the text', (scale) => {
  text.scale = scale
  const engine = new ChartEngine({ symbol: 'SPY', interval: '1D' })
  engine.setShowVolume(false)
  const panel = mount(All, { engine })
  panel.render()
  const first = layout(panel)
  expect(first.choices).toHaveLength(INDICATORS.length + 1)
  const tap = (id: string) => {
    panel.find((e) => e.props.testID === id)!.props.onClick()
    panel.render()
  }
  for (const [type] of [...INDICATORS, ['volume']]) {
    tap(`ind-${type}`)
    expect(layout(panel)).toEqual(first)
  }
  expect(engine.getIndicators()).toHaveLength(INDICATORS.length)
  // the chips are in one row, however many
  expect(panel.find((e) => e.type === 'scroll')!.props.axis).toBe('x')
  for (const [type] of INDICATORS) tap(`ind-${type}`)
  expect(layout(panel)).toEqual(first)
})

it('the styles keep the chips in one row, and a name as wide on as off', () => {
  expect(rule('.indChips')).not.toContain('wrap')
  expect(rule('.indChips')).toContain('height:')
  expect(rule('.indChoice.accent')).not.toMatch(/font|padding|gap/)
})
