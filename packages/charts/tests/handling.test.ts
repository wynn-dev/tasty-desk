import { describe, expect, it, vi } from 'vitest'
import { ChartEngine } from '../src/chart/chart.ts'
import { LAYER_OVERLAY, type ChartOptions, type CrosshairInfo } from '../src/chart/types.ts'
import { CME_SESSION, US_EQUITY_SESSION } from '../src/core/time.ts'
import type { Drawing } from '../src/drawings/types.ts'
import { RecordingPainter } from '../src/render/recording.ts'
import { randomBars } from './helpers.ts'

const T0 = Date.UTC(2026, 2, 2, 14, 30) / 1000 // Monday 09:30 in New York

function makeChart(opts: ChartOptions = {}, bars = randomBars(500, 3, T0, 60)) {
  const chart = new ChartEngine({ interval: '1m', symbol: 'SPY', now: () => (T0 + 499 * 60 + 15) * 1000, ...opts })
  chart.setBars(bars)
  chart.resize(1000, 600)
  const p = { background: new RecordingPainter(2), main: new RecordingPainter(2), overlay: new RecordingPainter(2) }
  chart.render(p)
  return { chart, p }
}
const ev = (type: 'pointer-down' | 'pointer-move' | 'pointer-up', x: number, y: number) => ({ type, x, y, pointer: 'mouse' as const, time: 0 })
const press = (chart: ChartEngine, from: [number, number], to = from) => {
  chart.handleGesture(ev('pointer-down', ...from))
  if (to !== from) chart.handleGesture(ev('pointer-move', ...to))
  chart.handleGesture(ev('pointer-up', ...to))
}
const line = (id: string, price: number): Drawing => ({ id, type: 'hline', points: [{ time: T0, price }] })
const ids = (chart: ChartEngine) => chart.getDrawings().map((d) => d.id)
const midPrice = (chart: ChartEngine) => chart.mainScale.fromY(chart.mainPane.top + chart.mainPane.height / 2)

describe('undo and redo of drawings', () => {
  it('takes back an added, changed, moved and removed drawing, one at a time, and brings each back', () => {
    const { chart, p } = makeChart()
    const y = chart.mainPane.top + chart.mainPane.height / 2
    const states = [chart.getDrawings()]
    const did = () => states.push(chart.getDrawings())
    chart.setDrawingTool('hline')
    press(chart, [400, y])
    did()
    chart.updateDrawing(ids(chart)[0]!, { locked: false, style: { color: '#fff' } } as Partial<Drawing>)
    did()
    chart.render(p)
    press(chart, [300, y], [300, y + 60])
    did()
    chart.addDrawing(line('b', 1))
    did()
    chart.removeDrawing(ids(chart)[0]!)
    did()
    expect(new Set(states.map((s) => JSON.stringify(s))).size).toBe(6)
    for (const s of states.slice(0, -1).reverse()) {
      expect(chart.undo()).toBe(true)
      expect(chart.getDrawings()).toEqual(s)
    }
    expect(chart.undo()).toBe(false)
    for (const s of states.slice(1)) {
      expect(chart.redo()).toBe(true)
      expect(chart.getDrawings()).toEqual(s)
    }
    expect(chart.redo()).toBe(false)
  })
  it('removing all is one step, and brings them back in their order', () => {
    const { chart } = makeChart()
    for (const id of ['a', 'b', 'c']) chart.addDrawing(line(id, 100))
    chart.clearDrawings()
    expect(ids(chart)).toEqual([])
    chart.undo()
    expect(ids(chart)).toEqual(['a', 'b', 'c'])
    chart.redo()
    expect(ids(chart)).toEqual([])
  })
  it('removes only the ones named, as one step', () => {
    const { chart } = makeChart()
    for (const id of ['a', 'b', 'c']) chart.addDrawing(line(id, 100))
    chart.clearDrawings(['a', 'c', 'gone'])
    expect(ids(chart)).toEqual(['b'])
    chart.undo()
    expect(ids(chart)).toEqual(['a', 'b', 'c'])
  })
  it('a new edit ends redo; an edit that changed nothing is no step', () => {
    const { chart } = makeChart()
    chart.addDrawing(line('a', 100))
    chart.undo()
    chart.addDrawing(line('b', 100))
    expect(chart.redo()).toBe(false)
    chart.updateDrawing('b', { points: [{ time: T0, price: 100 }] })
    chart.undo()
    expect(ids(chart)).toEqual([])
  })
  it('a new note and its words are one step', () => {
    const { chart } = makeChart()
    chart.addDrawing({ id: 't', type: 'text', text: 'Note', points: [{ time: T0, price: 100 }] })
    chart.updateDrawing('t', { text: 'Support' }, { sameStep: true })
    chart.updateDrawing('t', { text: 'Resistance' })
    chart.undo()
    expect(chart.getDrawings()[0]!.text).toBe('Support')
    chart.undo()
    expect(ids(chart)).toEqual([])
    chart.redo()
    expect(chart.getDrawings()[0]!.text).toBe('Support')
  })
  it('leaves what another device drew or changed since, and goes on to the edit before', () => {
    const { chart } = makeChart()
    chart.addDrawing(line('a', 100))
    chart.addDrawing(line('b', 100))
    chart.setDrawings([line('a', 100), line('b', 105), line('phone', 90)]) // the phone moved b and drew one
    expect(chart.undo()).toBe(true)
    expect(ids(chart)).toEqual(['b', 'phone'])
    expect(chart.getDrawings()[0]!.points[0]!.price).toBe(105)
    expect(chart.undo()).toBe(false)
  })
  it('belongs to the symbol, and never touches order lines', () => {
    const onStateChange = vi.fn(), onOrderDrag = vi.fn(), onOrderCancel = vi.fn()
    const { chart, p } = makeChart({ onStateChange, onOrderDrag, onOrderCancel })
    const price = midPrice(chart)
    chart.setOrders([{ id: 'o', price, quantity: 1, side: 'buy', label: 'LMT', draggable: true, cancellable: true }])
    chart.render(p)
    const y = chart.mainScale.toY(price)
    press(chart, [100, y], [100, y + 40])
    expect(onOrderDrag).toHaveBeenCalledOnce()
    onStateChange.mockClear()
    expect(chart.undo()).toBe(false)
    expect(onOrderDrag).toHaveBeenCalledOnce()
    expect(onOrderCancel).not.toHaveBeenCalled()
    chart.addDrawing(line('a', 100))
    expect(onStateChange).toHaveBeenCalledOnce()
    chart.undo() // saved like any other edit
    expect(onStateChange).toHaveBeenCalledTimes(2)
    chart.redo()
    chart.setSymbol('QQQ')
    chart.setDrawings([line('a', 100)])
    expect(chart.undo()).toBe(false)
    expect(ids(chart)).toEqual(['a'])
  })
  it('half placed, the drawing goes and the tool stays; during a drag it waits', () => {
    const { chart, p } = makeChart()
    chart.addDrawing(line('a', midPrice(chart)))
    chart.setDrawingTool('trend')
    press(chart, [300, 200])
    expect(chart.undo()).toBe(true)
    expect(ids(chart)).toEqual(['a'])
    expect(chart.drawingTool).toBe('trend')
    chart.setDrawingTool(null)
    chart.render(p)
    const y = chart.mainScale.toY(chart.getDrawings()[0]!.points[0]!.price)
    chart.handleGesture(ev('pointer-down', 300, y))
    chart.handleGesture(ev('pointer-move', 300, y + 30))
    expect(chart.undo()).toBe(false)
    chart.handleGesture(ev('pointer-up', 300, y + 30))
    chart.undo()
    expect(ids(chart)).toEqual(['a'])
    expect(chart.mainScale.toY(chart.getDrawings()[0]!.points[0]!.price)).toBeCloseTo(y, 6)
  })
})

describe('keys', () => {
  it('arrows scroll by whole bars, and to the right end at the latest bar', () => {
    const { chart, p } = makeChart()
    const ts = chart.timeScale
    const right = ts.rightIndex
    chart.handleKey('ArrowRight')
    expect(ts.rightIndex).toBe(right)
    chart.handleKey('ArrowLeft')
    chart.render(p)
    const step = right - ts.rightIndex
    expect(step).toBeGreaterThanOrEqual(1)
    expect(step).toBeCloseTo(Math.round(step), 9)
    for (let i = 0; i < 40; i++) chart.handleKey('ArrowLeft')
    for (let i = 0; i < 80; i++) chart.handleKey('ArrowRight')
    expect(ts.rightIndex).toBeCloseTo(right, 9)
    expect(ts.followLatest).toBe(true)
  })
  it('up and down zoom about the latest bar while it is in view, and End goes there from the past with the same zoom', () => {
    const inView: boolean[] = []
    const { chart, p } = makeChart({ onLatestInView: (v) => inView.push(v) })
    const ts = chart.timeScale
    const x = ts.x(499), spacing = ts.barSpacing
    chart.handleKey('ArrowUp')
    expect(ts.barSpacing).toBeGreaterThan(spacing)
    expect(ts.x(499)).toBeCloseTo(x, 6)
    chart.handleKey('ArrowDown')
    expect(ts.barSpacing).toBeCloseTo(spacing, 9)
    chart.render(p)
    expect(inView).toEqual([])
    for (let i = 0; i < 30; i++) chart.handleKey('ArrowLeft')
    chart.render(p)
    expect(inView).toEqual([false])
    const mid = ts.indexAt(chart.plotWidth / 2)
    chart.handleKey('ArrowUp')
    expect(ts.indexAt(chart.plotWidth / 2)).toBeCloseTo(mid, 6)
    const zoom = ts.barSpacing
    expect(chart.handleKey('End')).toBe(true)
    chart.render(p)
    expect(inView).toEqual([false, true])
    expect(ts.barSpacing).toBe(zoom)
  })
})

describe('shared crosshair', () => {
  const texts = (p: { overlay: RecordingPainter }) => p.overlay.texts()
  const day = (y: number, m: number, d: number, h = 0, min = 0) => Date.UTC(y, m - 1, d, h, min) / 1000

  it('repaints only the overlay, shows the bar and price, and gives way to the pointer', () => {
    const { chart, p } = makeChart({ session: US_EQUITY_SESSION })
    const price = midPrice(chart)
    chart.setSharedCrosshair({ time: T0 + 450 * 60, daily: false, price })
    expect(chart.frame()).toBe(LAYER_OVERLAY)
    chart.render(p)
    expect(texts(p)).toContain(chart.formatPrice(price))
    expect(texts(p)).toContain(chart.formatPrice(chart.series.open[450]!))
    chart.setSharedCrosshair({ time: T0 + 450 * 60, daily: false, price })
    expect(chart.frame()).toBe(0)
    chart.handleGesture(ev('pointer-move', chart.timeScale.x(480), 100))
    chart.render(p)
    expect(texts(p)).toContain(chart.formatPrice(chart.series.open[480]!))
    chart.setSharedCrosshair({ time: T0 + 460 * 60, daily: false, price })
    expect(chart.frame()).toBe(0)
  })
  it('is not drawn for a bar outside the view or the data', () => {
    const { chart, p } = makeChart({ session: US_EQUITY_SESSION })
    const plain = (chart.render(p), texts(p))
    for (const time of [T0 - 3600, T0]) {
      chart.setSharedCrosshair({ time, daily: false, price: 100 })
      chart.render(p)
      expect(texts(p)).toEqual(plain)
    }
  })
  /** The time label a chart of `bars` shows for another chart's crosshair. */
  const shown = (interval: string, bars: ReturnType<typeof randomBars>, at: { time: number; daily: boolean }, session = US_EQUITY_SESSION) => {
    const { chart, p } = makeChart({ interval, session }, bars)
    const before = new Set(texts(p))
    chart.setSharedCrosshair(at)
    chart.render(p)
    const told = p.overlay.ops.filter((o) => o.op === 'text' && o.y > 576).map((o) => (o as { text: string }).text)
    return told.find((x) => !before.has(x))
  }
  it('finds the bar that holds the time between minutes, hours, days and weeks', () => {
    const hours = randomBars(60, 1, day(2026, 3, 2, 5), 3600)
    const days = randomBars(60, 1, day(2026, 2, 2), 86400)
    const weeks = randomBars(12, 1, day(2026, 1, 5), 7 * 86400)
    expect(shown('1h', hours, { time: day(2026, 3, 3, 15, 37), daily: false })).toMatch(/ 3 Mar.*10:00/)
    expect(shown('1d', days, { time: day(2026, 3, 4, 1), daily: false })).toMatch(/ 3 Mar/) // 20:00 in New York
    expect(shown('1w', weeks, { time: day(2026, 3, 4, 15), daily: false })).toMatch(/ 2 Mar/)
    expect(shown('1w', weeks, { time: day(2026, 3, 4), daily: true })).toMatch(/ 2 Mar/)
    expect(shown('1h', hours, { time: day(2026, 3, 3), daily: true })).toMatch(/ 3 Mar.*00:00/)
    expect(shown('1h', hours, { time: day(2026, 2, 3), daily: true })).toBeUndefined()
    // a futures evening is the next date
    expect(shown('1d', days, { time: day(2026, 3, 4, 1), daily: false }, CME_SESSION)).toMatch(/ 4 Mar/)
    expect(shown('1h', hours, { time: day(2026, 3, 4), daily: true }, CME_SESSION)).toMatch(/ 3 Mar.*18:00/)
  })
  it('tells the pointer again when the bars move under it', () => {
    const seen: (CrosshairInfo | null)[] = []
    const { chart, p } = makeChart({ onCrosshairMove: (i) => seen.push(i) })
    chart.handleGesture(ev('pointer-move', 500, 200))
    expect(seen).toHaveLength(1)
    chart.render(p)
    expect(seen).toHaveLength(1)
    chart.handleKey('ArrowLeft')
    chart.render(p)
    expect(seen).toHaveLength(2)
    expect(seen[1]!.time).toBeLessThan(seen[0]!.time)
    chart.setMagnet('strong')
    chart.handleGesture(ev('pointer-move', 500, 260))
    const at = seen.at(-1)!
    const s = chart.series
    expect([s.open, s.high, s.low, s.close].some((v) => Math.abs(v[at.index]! - at.line) < 1e-9)).toBe(true)
  })
})
