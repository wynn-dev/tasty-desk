import { ChartEngine, RecordingPainter, type Bar, type ChartCallbacks, type Drawing } from '@tasty-desk/charts'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ChartPanel } from '../app/ChartPanel'
import type { RowItem } from '../app/GlassRow'
import { moveAlert, removeAlerts } from '../lib/alerts'
import { barTakes, firstTake, sayInBar } from '../lib/barTakes'
import { chartHere } from '../lib/chartHere'
import { barSheet, ticketOpen } from '../lib/nav'
import { dragged } from '../lib/draggedOrder'
import { draftLines, moveDraftLine } from '../lib/draftLines'
import { setInterval } from '../lib/intervals'
import { ui } from '../lib/state'
import { elements, mount, type El } from './hooks'

const world = vi.hoisted(() => ({
  engines: [] as unknown[],
  cached: undefined as unknown,
  candles: (_: unknown[], _snapshot: boolean) => {},
  asked: [] as (string | undefined)[],
  held: undefined as unknown,
  remember: vi.fn(),
  save: vi.fn(),
  alert: vi.fn(),
  copy: vi.fn(),
  changePrice: vi.fn(),
  openTrade: vi.fn(),
  setAlert: vi.fn(),
  conn: { state: 'ready', features: ['alerts'], device: { permissions: ['orders.modify', 'preview'] } } as Record<string, unknown>,
  working: [] as unknown[],
  quotes: {} as Record<string, { last: number }>
}))
vi.mock('react', async (real) => ({ ...(await real<object>()), ...(await import('./hooks')).hooks }))
vi.mock('one', () => ({ One: { Storage: {}, Clipboard: { setString: world.copy } }, useHeaderHeight: () => 0, useIsFocused: () => true, useReducedMotion: () => false }))
vi.mock('one/ios', () => ({ iOS: { presentAlert: world.alert, Image: 'i' } }))
vi.mock('one/ui', () => ({
  Sheet: { Root: 'section', Viewport: 'div', Popup: 'div', Title: 'h2' },
  Menu: { Root: 'menu', Trigger: 'button', Popup: 'div', Item: 'button', ItemIcon: 'i', SubmenuRoot: 'menu', SubmenuTrigger: 'button' },
  Glass: 'div',
  Scroll: 'div',
  Canvas: 'canvas',
  Drawing: {}
}))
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
vi.mock('../lib/conn', () => ({ conn: { get: () => world.conn, subscribe: () => () => {} } }))
vi.mock('../lib/alerts', () => ({ alertsLocked: () => null, alertsOn: () => [], useAlerts: () => [], setAlert: world.setAlert, moveAlert: vi.fn(), removeAlerts: vi.fn(async () => {}) }))
vi.mock('../lib/cache', () => ({ cachedBars: () => world.cached, rememberBars: world.remember }))
vi.mock('../lib/drawings', () => ({ bindDrawings: () => ({ save: world.save, stop() {} }) }))
vi.mock('../lib/haptics', () => ({ haptic: { select() {}, tap() {}, warn() {}, error() {}, success() {} } }))
vi.mock('../lib/quotes', () => ({ useQuote: (s?: string) => (s ? world.quotes[s] : undefined), useFresh: (s?: string) => !!s && !!world.quotes[s] }))
vi.mock('../lib/orderSheet', () => ({ orderSheet: { get: () => null } }))
vi.mock('../lib/orderEntry', () => ({ changePrice: world.changePrice, openTrade: world.openTrade, openPosition() {}, cancelOrder() {} }))
vi.mock('../lib/draggedOrder', async () => {
  const dragged = (await import('../lib/store')).createStore<unknown>(null)
  return { dragged, dropDragged: () => dragged.set(null) }
})
vi.mock('../lib/draftLines', async () => ({ draftLines: (await import('../lib/store')).createStore<unknown[]>([]), moveDraftLine: vi.fn() }))
vi.mock('../lib/settling', () => ({ useSettling: () => undefined, SETTLING_WORDS: {} }))
vi.mock('../lib/useOrders', () => ({ useOrders: () => ({ working: world.working }) }))
vi.mock('../lib/subs', () => ({ heldBars: () => world.held, useTicks: () => new Map(), useQuoteSubs() {}, useCandles: (s: string | undefined, _p: string, _t: number, on: typeof world.candles) => void (world.asked.push(s), (world.candles = on)) }))
vi.mock('../lib/textScale', () => ({ barText: () => 1, pt: (n: number) => n, useTextScale: () => 1 }))
vi.mock('../app/size', () => ({ useSize: () => ({ w: 400, h: 300 }) }))
vi.mock('../app/Page', () => ({ useRail: () => true }))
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
  vi.clearAllMocks()
  barTakes.set({})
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

it('a history that comes as updates, after the live bar, opens the chart as usual and is what the next launch shows', () => {
  open()
  world.candles(bars(0, 1000), true)
  edge()
  const { barSpacing } = engine().timeScale
  choose(`S${++last}`)
  open()
  world.candles(bars(999, 1000), true)
  edge()
  world.held = bars(0, 1000)
  world.candles(bars(0, 1000), false)
  expect(edge()).toBe(1004)
  expect(engine().timeScale.barSpacing).toBe(barSpacing)
  expect(world.remember).toHaveBeenLastCalledWith(expect.any(String), world.held)
  world.remember.mockClear()
  world.candles(bars(1000, 1001), false)
  expect(world.remember).not.toHaveBeenCalled()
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
const byId = (id: string) => (e: El) => e.props['data-testid'] === id
/** What a glass row over the chart offers. */
const offers = (panel: ReturnType<typeof open>): RowItem[] => panel.find((e) => (e.type as { name?: string }).name === 'GlassRow')?.props.items ?? []
/** What the bar shows in place of its own controls, as its elements. */
const inBar = () => {
  const e = firstTake(barTakes.get()) as El
  return elements((e.type as (p: unknown) => unknown)(e.props))
}
const reports = () => (engine() as unknown as { opts: ChartCallbacks }).opts
const held = (panel: ReturnType<typeof open>, price: number) => {
  // as the engine reports a finger that held the bars and was lifted
  reports().onHold!({ x: 100, y: 100, price, time: START })
  panel.render()
}

it('removing every drawing asks first, names how many, and removes those only', async () => {
  const panel = open()
  chartHere.get()!.draw()
  panel.render()
  const clear = () => inBar().find(byId('draw-clear'))
  // nothing to remove
  expect(clear()).toBeUndefined()
  engine().setDrawings([line('a'), line('b')])
  engine().addDrawing(line('d'))
  world.save.mockClear()
  panel.render()
  expect(clear()!.props.destructive).toBe(true)
  // the tap that opened it, made twice
  world.alert.mockResolvedValueOnce(['remove'])
  clear()!.props.onClick()
  expect(world.alert.mock.calls[0]![0].title).toBe(`Remove all 3 drawings on ${ui.get().symbol.symbol}?`)
  await Promise.resolve()
  expect(engine().getDrawings()).toHaveLength(3)
  // kept
  vi.useFakeTimers()
  const answer = async (id: string) => {
    let say!: (a: [string]) => void
    world.alert.mockReturnValueOnce(new Promise((ok) => (say = ok)))
    clear()!.props.onClick()
    // one drawn on the Mac meanwhile was not asked about
    if (id === 'remove') engine().addDrawing(line('c'))
    vi.advanceTimersByTime(1000)
    say([id])
    await vi.runAllTimersAsync()
  }
  await answer('keep')
  expect(engine().getDrawings()).toHaveLength(3)
  world.save.mockClear()
  await answer('remove')
  vi.useRealTimers()
  expect(engine().getDrawings().map((d) => d.id)).toEqual(['c'])
  expect(world.save).toHaveBeenCalled()
})

it('a price held offers an order below or above the last one, an alert, a line and the price', () => {
  const panel = open()
  world.candles(bars(0, 100), true)
  panel.render()
  held(panel, 90)
  expect(offers(panel).map((i) => i.label)).toEqual(['Buy limit', 'Alert', 'Line', 'Copy'])
  offers(panel)[0]!.onClick()
  // the ticket is opened, and nothing else happens
  expect(world.openTrade).toHaveBeenCalledWith(ui.get().symbol, { side: 'buy', price: 90 })
  expect(world.changePrice).not.toHaveBeenCalled()
  held(panel, 110)
  expect(offers(panel)[0]!.label).toBe('Sell limit')
  offers(panel)[2]!.onClick()
  expect(engine().getDrawings()).toMatchObject([{ type: 'hline', points: [{ time: START, price: 110 }] }])
  offers(panel)[3]!.onClick()
  expect(world.copy).toHaveBeenCalledWith('110.00')
})

it('offline, read-only and cancel access without preview offer no order', () => {
  const panel = open()
  world.candles(bars(0, 100), true)
  for (const c of [{ state: 'offline' }, { status: { readOnly: true } }, { device: { permissions: ['read', 'modify'] } }]) {
    const was = world.conn
    world.conn = { ...was, ...c }
    panel.render()
    held(panel, 90)
    expect(offers(panel).map((i) => i.id)).not.toContain('order')
    world.conn = was
  }
})

it('an alert set where the finger held is said in the bar and can be taken back', async () => {
  world.setAlert.mockResolvedValue({ id: 'n1', price: 90 })
  const panel = open()
  world.candles(bars(0, 100), true)
  panel.render()
  held(panel, 90)
  offers(panel).find((i) => i.id === 'alert')!.onClick()
  await Promise.resolve()
  await Promise.resolve()
  panel.render()
  expect(world.setAlert).toHaveBeenCalledWith(ui.get().symbol, 90)
  expect(inBar().map((e) => e.props.children)).toContain('Alert set at 90.00')
  inBar().find(byId('alert-undo'))!.props.onClick()
  expect(removeAlerts).toHaveBeenCalledWith(['n1'])
  panel.render()
  expect(firstTake(barTakes.get())).toBeUndefined()
})

describe('what was said in the bar', () => {
  const words = () => barTakes.get().alert
  const set = async (panel: ReturnType<typeof open>) => {
    world.setAlert.mockResolvedValue({ id: 'n1', price: 90 })
    world.candles(bars(0, 100), true)
    panel.render()
    held(panel, 90)
    offers(panel).find((i) => i.id === 'alert')!.onClick()
    await Promise.resolve()
    await Promise.resolve()
  }
  /** The stores tell of a change a moment later. */
  const on = async (tab: 'chart' | 'options') => {
    ui.set((s) => ({ ...s, tab }))
    await Promise.resolve()
  }
  beforeEach(async () => {
    vi.useFakeTimers()
    await on('chart')
  })
  afterEach(() => {
    vi.useRealTimers()
    sayInBar(null)
  })

  it('runs out by the clock, also while its chart is not up', async () => {
    const panel = open()
    await set(panel)
    expect(words()).toBeTruthy()
    // a tab that is left keeps its state and runs none of its effects
    vi.advanceTimersByTime(3000)
    panel.unmount()
    vi.advanceTimersByTime(1900)
    expect(words()).toBeTruthy()
    vi.advanceTimersByTime(200)
    expect(words()).toBeUndefined()
    panel.render()
    expect(words()).toBeUndefined()
  })

  it('ends with the tab and the symbol it was said on, and never comes back', async () => {
    const panel = open()
    await set(panel)
    await on('options')
    expect(words()).toBeUndefined()
    await on('chart')
    panel.render()
    expect(words()).toBeUndefined()
    await set(panel)
    expect(words()).toBeTruthy()
    choose('OTHER')
    await Promise.resolve()
    expect(words()).toBeUndefined()
  })

  it('is not said when the server answers after the person has gone elsewhere', async () => {
    const panel = open()
    let answer!: (a: unknown) => void
    world.candles(bars(0, 100), true)
    panel.render()
    held(panel, 90)
    world.setAlert.mockReturnValue(new Promise((ok) => (answer = ok)))
    offers(panel).find((i) => i.id === 'alert')!.onClick()
    on('options')
    answer({ id: 'n1', price: 90 })
    await Promise.resolve()
    await Promise.resolve()
    expect(words()).toBeUndefined()
  })
})

it('while a ticket has the bar away the tools and an alert that was set stand on the chart, and the picked legs do not', () => {
  const panel = open()
  const strip = () => panel.find(byId('chart-strip'))?.props.children
  chartHere.get()!.draw()
  panel.render()
  // the bar has them
  expect(barTakes.get().drawing).toBeTruthy()
  expect(strip()).toBeUndefined()
  for (const full of [false, true]) {
    ticketOpen.set(true)
    ui.set((s) => ({ ...s, chartFullscreen: full }))
    panel.render()
    expect(strip()).toBe(barTakes.get().drawing)
  }
  chartHere.get()!.draw()
  panel.render()
  barTakes.set({ legs: 'legs' })
  panel.render()
  expect(strip()).toBeUndefined()
  barTakes.set({ legs: 'legs', alert: 'set' })
  panel.render()
  expect(strip()).toBe('set')
  // full screen with no ticket says all the bar would
  ticketOpen.set(false)
  barTakes.set({ legs: 'legs' })
  panel.render()
  expect(strip()).toBe('legs')
  ui.set((s) => ({ ...s, chartFullscreen: false }))
  panel.render()
  expect(strip()).toBeUndefined()
})

it('a draft line dragged moves the price in the ticket, and never opens a change', () => {
  draftLines.set([{ id: 'stop', price: 95, label: 'Stop -$390', draggable: true }])
  const panel = open()
  world.candles(bars(0, 100), true)
  reports().onOrderDragPreview!('draft:stop', 94)
  expect(moveDraftLine).toHaveBeenLastCalledWith('stop', 94)
  reports().onOrderDrag!('draft:stop', 93, ['draft:stop'])
  expect(moveDraftLine).toHaveBeenLastCalledWith('stop', 93)
  expect(world.changePrice).not.toHaveBeenCalled()
  panel.unmount()
  draftLines.set([])
})

it('a working order dragged fills in a change at that price, and the chart sends nothing', () => {
  const symbol = ui.get().symbol.symbol
  world.working = [
    {
      id: 'w1', accountNumber: 'A', underlying: symbol, status: 'Live', orderType: 'Limit', timeInForce: 'GTC', price: 90, editable: true, cancellable: true,
      legs: [{ symbol, instrumentType: 'Equity', action: 'Buy to Open', quantity: 100, remainingQuantity: 100, fills: [] }]
    }
  ]
  const panel = open()
  world.candles(bars(0, 100), true)
  reports().onOrderDragPreview!('w1', 89)
  expect(world.changePrice).not.toHaveBeenCalled()
  reports().onOrderDrag!('w1', 88, ['w1'])
  expect(world.changePrice).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 'w1', price: 90 }), 88)
  expect(world.openTrade).not.toHaveBeenCalled()
  // it stands there while the change waits for its review, also when the account is read again
  const at = () => (engine() as unknown as { orders: { id: string; price: number }[] }).orders.map((o) => [o.id, o.price])
  dragged.set({ order: world.working[0] as never, price: 88 })
  for (let i = 0; i < 2; i++) {
    panel.render()
    expect(at()).toEqual([['w1', 88]])
    world.working = [...world.working]
  }
  // the line still in hand keeps it, a tap elsewhere drops it
  reports().onLineSelect!('w1')
  expect(dragged.get()).not.toBeNull()
  reports().onLineSelect!(null)
  expect(dragged.get()).toBeNull()
  panel.render()
  expect(at()).toEqual([['w1', 90]])
  world.working = []
})

it('while the ticket is open a working order stays where it is, and only the lines of the draft can be dragged', () => {
  const symbol = ui.get().symbol.symbol
  const order = (id: string) => ({
    id, accountNumber: 'A', underlying: symbol, status: 'Live', orderType: 'Limit', timeInForce: 'GTC', price: 90, editable: true, cancellable: true,
    legs: [{ symbol, instrumentType: 'Equity', action: 'Buy to Open', quantity: 100, remainingQuantity: 100, fills: [] }]
  })
  world.working = [order('w1'), order('w2')]
  // a phone that may change orders, and price steps that are known: without either nothing can be dragged
  const was = world.conn
  world.conn = { ...was, pairing: {}, tradeKey: 'ready', device: { permissions: ['modify'] } }
  ui.set((s) => ({ ...s, symbol: { ...s.symbol, tickSize: 0.01 } }))
  const lines = () => (engine() as unknown as { orders: { id: string; draggable?: boolean }[] }).orders.map((o) => [o.id, o.draggable])
  const panel = open()
  const twice = () => (panel.render(), panel.render())
  world.candles(bars(0, 100), true)
  twice()
  expect(lines()).toEqual([['w1', true], ['w2', true]])
  engine().selectLine('w1')
  // it opens, over the chart or beside it
  ticketOpen.set(true)
  draftLines.set([{ id: 'target', price: 91, label: 'Target +$11', draggable: true }])
  twice()
  expect(lines()).toEqual([['w1', false], ['w2', false], ['draft:target', true]])
  expect(engine().selectedLine).toBeNull()
  // one that was in the finger as it opened, of one order and of two in one place
  reports().onOrderDrag!('w1', 88, ['w1'])
  reports().onOrderDrag!('w1', 88, ['w1', 'w2'])
  expect(world.changePrice).not.toHaveBeenCalled()
  expect(world.alert).not.toHaveBeenCalled()
  reports().onOrderDrag!('draft:target', 92, ['draft:target'])
  expect(moveDraftLine).toHaveBeenLastCalledWith('target', 92)
  // and once it is gone the order can be dragged again
  draftLines.set([])
  ticketOpen.set(false)
  twice()
  expect(lines()).toEqual([['w1', true], ['w2', true]])
  reports().onOrderDrag!('w1', 88, ['w1'])
  expect(world.changePrice).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 'w1' }), 88)
  panel.unmount()
  world.working = []
  world.conn = was
})

it('says when there are no bars, and when the server says nothing, and asks again', () => {
  vi.useFakeTimers()
  const panel = open()
  expect(panel.find(byId('chart-none'))).toBeUndefined()
  vi.advanceTimersByTime(12_000)
  panel.render()
  expect(panel.find(byId('chart-again'))).toBeDefined()
  world.asked.length = 0
  panel.find(byId('chart-again'))!.props.onClick()
  for (let i = 0; i < 3; i++) panel.render()
  // let go of once and asked for again
  expect(world.asked).toEqual([undefined, ui.get().symbol.symbol, ui.get().symbol.symbol])
  world.candles([], true)
  panel.render()
  expect(elements(panel.find(byId('chart-none'))).map((e) => e.props.children)).toContain('No data for this interval')
  world.candles(bars(0, 10), true)
  panel.render()
  expect(panel.find(byId('chart-none'))).toBeUndefined()
  vi.useRealTimers()
})

it('the chart before stays drawn, pale, until the next one has bars', () => {
  const panel = open()
  world.candles(bars(0, 100), true)
  panel.render()
  const pale = () => panel.find(byId('chart-plot'))!.props.className.includes('plotWaits')
  expect(pale()).toBe(false)
  setInterval(ui.get().symbol.symbol, '1h')
  panel.render()
  expect(pale()).toBe(true)
  world.candles(bars(0, 100), true)
  panel.render()
  expect(pale()).toBe(false)
})

describe('until the next chart has bars', () => {
  const words = (e: ChartEngine) => {
    const p = { background: new RecordingPainter(3), main: new RecordingPainter(3), overlay: new RecordingPainter(3) }
    e.invalidate(7)
    e.render(p)
    return { all: Object.values(p).flatMap((l) => l.texts()), bars: p.main.ops.some((o) => o.op !== 'save' && o.op !== 'restore' && o.op !== 'clip') }
  }
  const touch = (e: ChartEngine) => {
    e.handleGesture({ type: 'pointer-down', x: 150, y: 150, pointer: 'touch', time: 0 })
    e.handleGesture({ type: 'long-press', x: 150, y: 150 })
    e.handleGesture({ type: 'pointer-up', x: 150, y: 150, pointer: 'touch', time: 600 })
  }
  /** A chart with an alert of its own, a drawing, and a price held on it. */
  const first = () => {
    const panel = open()
    world.candles(bars(0, 100), true)
    panel.render()
    const was = engine()
    was.setDrawings([line('d')])
    touch(was)
    panel.render()
    expect(offers(panel).map((i) => i.id)).toContain('order')
    was.setAlerts([{ id: 'a', price: 95 }])
    expect(words(was).all).toEqual(expect.arrayContaining(['Alert', '95.00']))
    return { panel, was }
  }

  it('another symbol takes away all that is of the one before but its bars, and no price of it reaches the ticket or an alert', () => {
    const { panel, was } = first()
    choose('AMZN')
    panel.render()
    // in the very render that names the new one
    expect(offers(panel)).toEqual([])
    expect(words(was)).toEqual({ all: [], bars: true })
    // the chart itself makes the bars pale, so that what it says over them is not
    expect(panel.find(byId('chart-plot'))!.props.className).toBe('plot')
    const next = engine()
    expect(next).not.toBe(was)
    for (const e of [was, next]) {
      touch(e)
      panel.render()
      expect(offers(panel)).toEqual([])
    }
    // and on to a third while it waits
    choose('TSLA')
    panel.render()
    expect(words(was)).toEqual({ all: [], bars: true })
    // the finger that held the first one says nothing of it here
    ;(was as unknown as { opts: ChartCallbacks }).opts.onHold!({ x: 1, y: 1, price: 95, time: START })
    ;(was as unknown as { opts: ChartCallbacks }).opts.onAlertDrag!('a', 95)
    panel.render()
    expect(offers(panel)).toEqual([])
    expect(world.setAlert).not.toHaveBeenCalled()
    expect(moveAlert).not.toHaveBeenCalled()
    // its own bars, and it can be held
    world.candles(bars(200, 300), true)
    panel.render()
    touch(engine())
    panel.render()
    offers(panel)[0]!.onClick()
    expect(world.openTrade).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ symbol: 'TSLA' }), { side: expect.any(String), price: expect.any(Number) })
    expect(world.openTrade.mock.calls[0]![1].price).toBeGreaterThan(150)
  })

  it('in full screen the top line names the new symbol at once, and its own price once it has a quote', () => {
    const conn = world.conn
    world.conn = { ...conn, status: { env: 'mock', marketData: 'connected' } }
    ui.set((s) => ({ ...s, chartFullscreen: true }))
    const { panel, was } = first()
    choose('AMZN')
    panel.render()
    const interval = expect.stringMatching(/^\d+[mhD]$/)
    expect(words(was)).toEqual({ all: ['AMZN', interval, 'SIM'], bars: true })
    world.quotes = { AMZN: { last: 236.81 } }
    panel.render()
    expect(words(was).all).toEqual(['AMZN', '236.81', interval, 'SIM'])
    // on to one that has none yet
    choose('TSLA')
    panel.render()
    expect(words(was).all).toEqual(['TSLA', interval, 'SIM'])
    ui.set((s) => ({ ...s, chartFullscreen: false }))
    world.conn = conn
    world.quotes = {}
  })

  it('another interval keeps the tags, and is held only once its bars are in', () => {
    const { panel, was } = first()
    setInterval(ui.get().symbol.symbol, '1h')
    panel.render()
    expect(engine()).not.toBe(was)
    expect(words(was).all).toEqual(expect.arrayContaining(['Alert', '95.00']))
    touch(engine())
    panel.render()
    expect(offers(panel)).toEqual([])
    world.candles(bars(0, 100), true)
    panel.render()
    touch(engine())
    panel.render()
    expect(offers(panel).map((i) => i.id)).toContain('order')
  })
})

it('an indicator tapped lets go of the line in hand, and the simulator is named where there is no bar to say it', () => {
  world.conn = { ...world.conn, status: { env: 'mock' } }
  const panel = open()
  world.candles(bars(0, 100), true)
  const tag = () => (engine() as unknown as { opts: { legendTag?: string } }).opts.legendTag
  expect(tag()).toBeUndefined()
  ui.set((s) => ({ ...s, chartFullscreen: true }))
  panel.render()
  expect(tag()).toBe('SIM')
  ui.set((s) => ({ ...s, chartFullscreen: false }))
  const { onTap } = reports()
  const select = vi.spyOn(engine(), 'selectLine')
  onTap!({ kind: 'alert', ids: ['a'], x: 10, y: 10, again: false })
  expect(select).not.toHaveBeenCalled()
  onTap!({ kind: 'indicator', ids: [engine().getIndicators()[0]!.id], x: 10, y: 10, again: false })
  expect(select).toHaveBeenCalledWith(null)
  panel.render()
  expect(offers(panel).map((i) => i.label)).toEqual(['Hide', 'Settings', 'Remove'])
  // the button in the navigation bar opens the indicators and closes them
  const sheet = () => panel.find((e) => (e.type as { name?: string }).name === 'Indicators')!.props.open
  for (const to of [true, false]) {
    chartHere.get()!.openIndicators()
    panel.render()
    expect(sheet()).toBe(to)
    // the bar makes way for it
    expect(barSheet.get()).toBe(to ? 'indicators' : null)
  }
})
