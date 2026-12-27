import { ChartEngine, type Bar, type Drawing } from '@tasty-desk/charts'
import { beforeEach, expect, it, vi } from 'vitest'
import { ChartPanel } from '../app/ChartPanel'
import { setInterval } from '../lib/intervals'
import { ui } from '../lib/state'
import { mount, type El } from './hooks'

const world = vi.hoisted(() => ({
  engines: [] as unknown[],
  cached: undefined as unknown,
  candles: (_: unknown[], _snapshot: boolean) => {},
  save: vi.fn()
}))
vi.mock('react', async (real) => ({ ...(await real<object>()), ...(await import('./hooks')).hooks }))
vi.mock('one', () => ({ One: { Storage: {} }, useIsFocused: () => true }))
vi.mock('one/ui', () => ({ Sheet: { Root: 'section', Viewport: 'div', Popup: 'div' }, Scroll: 'div', Canvas: 'canvas', Drawing: {} }))
vi.mock('one/gestures', () => ({ Gestures: {}, useGesture: () => null }))
vi.mock('@tasty-desk/charts/skia', () => ({
  chartGesturePlan: () => null,
  SkiaChartSurface: class {
    constructor(readonly engine: ChartEngine) {
      world.engines.push(engine)
      engine.resize(400, 300)
    }
    start() {}
    stop() {}
    dispose() {}
  }
}))
vi.mock('../lib/persist', () => ({ readJson: () => undefined, writeJson: () => {}, stored: (k: string) => k }))
vi.mock('../lib/store', async (real) => ({ ...(await real<object>()), useStore: (s: { get(): unknown }, select = (x: unknown) => x) => select(s.get()) }))
vi.mock('../lib/conn', () => ({ conn: { get: () => ({ state: 'ready', device: { permissions: [] } }) } }))
vi.mock('../lib/cache', () => ({ cachedBars: () => world.cached, rememberBars: () => {} }))
vi.mock('../lib/drawings', () => ({ bindDrawings: () => ({ save: world.save, stop() {} }) }))
vi.mock('../lib/haptics', () => ({ haptic: { select() {}, tap() {}, error() {}, success() {} } }))
vi.mock('../lib/quotes', () => ({}))
vi.mock('../lib/orderSheet', () => ({ orderSheet: { get: () => null } }))
vi.mock('../lib/orderEntry', () => ({ changePrice() {}, openPosition() {} }))
vi.mock('../lib/settling', () => ({ useSettling: () => undefined, SETTLING_WORDS: {} }))
vi.mock('../lib/useOrders', () => ({ useOrders: () => ({ working: [] }) }))
vi.mock('../lib/subs', () => ({ useTicks: () => new Map(), useQuoteSubs() {}, useCandles: (_s: string, _p: string, _t: number, on: typeof world.candles) => void (world.candles = on) }))
vi.mock('../lib/textScale', () => ({ barText: () => 1, pt: (n: number) => n, useTextScale: () => 1 }))
vi.mock('../app/size', () => ({ useSize: () => ({ w: 400, h: 300 }) }))
vi.mock('../app/theme', () => ({ useDark: () => true }))
vi.mock('../app/SheetBody', () => ({ SheetBody: 'div', SheetTitle: 'h2', TallSheet: 'section' }))

const engine = () => world.engines.at(-1) as ChartEngine
const START = 1_700_000_000
/** 5 minute bars from bar number `from` up to `to`; a bar's price is its number */
const bars = (from: number, to: number): Bar[] =>
  Array.from({ length: to - from }, (_, k) => ({ time: START + (from + k) * 300, open: from + k, high: from + k, low: from + k, close: from + k, volume: 1 }))
/** the number of the bar at the right edge */
const edge = () => {
  engine().frame()
  const { series, timeScale } = engine()
  return series.time[0]! / 300 - START / 300 + timeScale.rightIndex
}
const scrollBack = (n: number) => {
  engine().frame()
  engine().timeScale.scrollBy(n * engine().timeScale.barSpacing)
}
const choose = (symbol: string) => ui.set((s) => ({ ...s, symbol: { symbol, streamerSymbol: symbol, instrumentType: 'Equity' } as never }))
const CLEAR = { top: 0, right: 0, bottom: 0, left: 0 }
const open = (p: Partial<Parameters<typeof ChartPanel>[0]> = {}) => {
  const panel = mount(ChartPanel, { clear: CLEAR, ...p })
  panel.render()
  return panel
}

let last = 0
beforeEach(() => {
  world.engines.length = 0
  world.cached = undefined
  world.save.mockClear()
  choose(`S${++last}`)
})

it('new snapshots leave a chart that was scrolled back where it is, also when they start elsewhere', () => {
  open()
  world.candles(bars(0, 1000), true)
  expect(edge()).toBe(1004)
  scrollBack(300)
  const { barSpacing } = engine().timeScale
  const at = edge()
  expect(at).toBeCloseTo(704)
  world.candles(bars(0, 1010), true)
  expect(edge()).toBeCloseTo(at)
  world.candles(bars(200, 1020), true)
  expect(edge()).toBeCloseTo(at)
  // one that has not got that far back yet, and then the whole
  world.candles(bars(900, 1020), true)
  expect(edge()).toBe(1024)
  world.candles(bars(0, 1020), true)
  expect(edge()).toBeCloseTo(at)
  expect(engine().timeScale.barSpacing).toBe(barSpacing)
})

it('a chart at the latest bar stays there', () => {
  open()
  world.candles(bars(0, 1000), true)
  edge()
  world.candles(bars(0, 1010), true)
  expect(edge()).toBe(1014)
  scrollBack(300)
  scrollBack(-300)
  world.candles(bars(0, 1020), true)
  expect(edge()).toBe(1024)
})

it('full screen, folding and opening the Duo keep the place; the kept bars may not reach it', () => {
  const small = open({ clear: { ...CLEAR, right: 84 } })
  world.candles(bars(0, 1000), true)
  scrollBack(300)
  const at = edge()
  // half open and turned: the same chart, now compact or no longer
  world.cached = bars(600, 1000)
  small.render({ clear: CLEAR })
  expect(edge()).toBeCloseTo(at)
  small.unmount()
  // in the kept bars
  const full = open()
  expect(edge()).toBeCloseTo(at)
  full.unmount()
  // before the kept bars, and gone again before the server has answered
  world.cached = bars(900, 1000)
  open().unmount()
  const back = open()
  world.candles(bars(0, 1001), true)
  expect(edge()).toBeCloseTo(at)
  back.unmount()
  // another symbol, and another interval, open at the latest bar
  world.cached = undefined
  const symbol = ui.get().symbol.symbol
  choose('OTHER')
  const other = open()
  world.candles(bars(0, 1000), true)
  expect(edge()).toBe(1004)
  other.unmount()
  choose(symbol)
  const again = open()
  world.candles(bars(0, 1000), true)
  expect(edge()).toBe(1004)
  scrollBack(300)
  setInterval(symbol, '1h')
  again.render()
  world.candles(bars(0, 1000), true)
  expect(edge()).toBe(1004)
})

it('a chart that opens before the last one of the symbol has gone takes its place, and the latest bar too', () => {
  const first = open()
  world.candles(bars(0, 1000), true)
  const one = engine()
  scrollBack(300)
  const at = edge()
  world.cached = bars(0, 1000)
  const second = open()
  expect(edge()).toBeCloseTo(at)
  first.unmount()
  expect(edge()).toBeCloseTo(at)
  // scrolled on over there: the first one, when it comes back, is where the second was
  scrollBack(-300)
  edge()
  second.unmount()
  open()
  edge()
  expect(one).not.toBe(engine())
  expect(edge()).toBe(1004)
})

const line = (id: string): Drawing => ({ id, type: 'hline', points: [{ time: START, price: 100 }] })
const tools = (e: El) => e.props.title === 'Drawing tools'
const text = (x: unknown): string => (Array.isArray(x) ? x.map(text).join('') : typeof x === 'object' && x && 'props' in x ? text((x as El).props.children) : typeof x === 'string' || typeof x === 'number' ? String(x) : '')

it('removing every drawing asks first, names how many, and removes those only', () => {
  const panel = open()
  const row = () => panel.find(tools)!.props.options.find((o: { id: string }) => o.id === '__clear')
  // nothing to remove
  expect(row()).toBeUndefined()
  engine().setDrawings([line('a'), line('b')])
  panel.render()
  expect(row()).toMatchObject({ danger: true })
  panel.find(tools)!.props.onPick('__clear')
  expect(engine().getDrawings()).toHaveLength(2)
  expect(world.save).not.toHaveBeenCalled()
  panel.render()
  const ask = panel.find((e) => (e.type as { name?: string }).name === 'ClearSheet')!
  const sheet = mount(ask.type as (p: unknown) => unknown, ask.props)
  sheet.render()
  expect(sheet.shown.map((e) => text(e))).toContain(`Remove all 2 drawings on ${ui.get().symbol.symbol}?`)
  const press = (id: string) => sheet.find((e) => e.props['data-testid'] === id)!.props.onClick()
  // the tap that opened it, made twice
  press('drawings-clear-confirm')
  expect(engine().getDrawings()).toHaveLength(2)
  // one drawn on the Mac meanwhile was not asked about
  engine().addDrawing(line('c'))
  vi.useFakeTimers({ now: Date.now() + 1000 })
  press('drawings-clear-confirm')
  vi.useRealTimers()
  expect(engine().getDrawings().map((d) => d.id)).toEqual(['c'])
  expect(world.save).toHaveBeenCalled()
  panel.render()
  expect(panel.find((e) => (e.type as { name?: string }).name === 'ClearSheet')).toBeUndefined()
})
