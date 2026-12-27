import { describe, expect, it, vi } from 'vitest'
import { ChartEngine } from '../src/chart/chart.ts'
import { LAYER_ALL, LAYER_BACKGROUND, LAYER_MAIN, LAYER_OVERLAY, type ChartOptions } from '../src/chart/types.ts'
import { DRAWING_TYPES, POINT_COUNT, type Drawing } from '../src/drawings/types.ts'
import { HIT_BODY, HIT_NONE, hitTestDrawing, riskReward, fibPrice } from '../src/drawings/tools.ts'
import type { Painter } from '../src/render/painter.ts'
import { RecordingPainter } from '../src/render/recording.ts'
import { randomBars } from './helpers.ts'

const T0 = Date.UTC(2026, 2, 2, 14, 30) / 1000

function makeChart(opts: ChartOptions = {}) {
  const chart = new ChartEngine({ interval: '1m', symbol: 'SPY', now: () => (T0 + 499 * 60 + 15) * 1000, ...opts })
  chart.setBars(randomBars(500, 3, T0, 60))
  chart.resize(1000, 600)
  const p = { background: new RecordingPainter(2), main: new RecordingPainter(2), overlay: new RecordingPainter(2) }
  chart.render(p)
  return { chart, p }
}

const down = (x: number, y: number, pointer: 'mouse' | 'touch' = 'mouse', time = 0) => ({ type: 'pointer-down' as const, x, y, pointer, time })
const move = (x: number, y: number, pointer: 'mouse' | 'touch' = 'mouse', time = 0) => ({ type: 'pointer-move' as const, x, y, pointer, time })
const up = (x: number, y: number, pointer: 'mouse' | 'touch' = 'mouse', time = 0) => ({ type: 'pointer-up' as const, x, y, pointer, time })

describe('ChartEngine rendering', () => {
  it('paints all layers, then only what is invalidated', () => {
    const { chart, p } = makeChart()
    expect(p.background.texts().length).toBeGreaterThan(5) // axis labels
    expect(p.main.ops.some((o) => o.op === 'fill')).toBe(true) // candles
    expect(p.overlay.texts()).toContain('SPY')
    chart.handleGesture(move(500, 200))
    expect(chart.frame()).toBe(LAYER_OVERLAY)
    chart.updateBar({ ...chart.series.bar(499), close: chart.series.close[499]! + 0.01 })
    expect(chart.frame() & LAYER_MAIN).toBeTruthy()
  })
  it('a narrow chart wraps its legend instead of running it over the price axis', () => {
    const { chart, p } = makeChart()
    chart.addIndicator('bb')
    for (const width of [1000, 420, 260, 180]) {
      chart.resize(width, 600)
      chart.render(p)
      const texts = p.overlay.ops.flatMap((o) => (o.op === 'text' ? [o] : []))
      const bb = texts.find((o) => o.text === 'BB 20 2')!
      const legend = texts.slice(texts.findIndex((o) => o.text === 'SPY'), texts.indexOf(bb)) // before it: the price tag, on the axis
      for (const o of legend) {
        expect(o.x + o.text.length * o.size * p.overlay.advance, `${o.text} at ${width}`).toBeLessThanOrEqual(chart.plotWidth)
        expect(o.y).toBeLessThan(bb.y) // the indicator rows move down with it
      }
      // Every value is still there.
      expect(legend.map((o) => o.text)).toEqual(expect.arrayContaining(['SPY', 'O ', 'H ', 'L ', 'C ', 'Vol ']))
    }
  })
  it('the narrowest chart keeps its bars in view: a short legend, the whole bar under the crosshair', () => {
    const { chart, p } = makeChart()
    const legend = (width: number) => {
      chart.resize(width, 300)
      chart.render(p)
      const texts = p.overlay.ops.flatMap((o) => (o.op === 'text' ? [o] : []))
      const own = texts.slice(texts.findIndex((o) => o.text === 'SPY'))
      for (const o of own) if (o.x < chart.plotWidth) expect(o.x + o.text.length * o.size * p.overlay.advance, `${o.text} at ${width}`).toBeLessThanOrEqual(chart.plotWidth)
      return own.map((o) => o.text)
    }
    const small = legend(160)
    expect(small).toContain('C ')
    for (const k of ['O ', 'H ', 'L ', 'Vol ']) expect(small).not.toContain(k)
    legend(107) // and nothing over the axis in an even narrower one
    chart.resize(160, 300)
    chart.handleGesture(move(50, 100))
    chart.render(p)
    expect(p.overlay.texts()).toEqual(expect.arrayContaining(['O ', 'H ', 'L ', 'C ', 'Vol ']))
  })
  it('keeps the entry line but leaves profit unknown without a contract size', () => {
    const { chart, p } = makeChart()
    const price = chart.series.close[499]! - 0.15
    chart.setPositions([{ id: 'p', price, quantity: 2, label: 'SPY' }])
    chart.render(p)
    expect(p.main.texts()).toContain('SPY   —')
    chart.setPositions([{ id: 'p', price, quantity: 2, label: 'SPY', multiplier: 100 }])
    chart.render(p)
    expect(p.main.texts()).toContain('SPY   +30.00')
  })
  it('draws a position that is not known to be current without the colour of its direction', () => {
    const { chart, p } = makeChart()
    const t = chart.theme
    const colors = (stale?: boolean) => {
      chart.setPositions([{ id: 'p', price: chart.series.close[499]!, quantity: 100, stale }])
      chart.render(p)
      const at = p.main.ops.findIndex((o) => o.op === 'text' && o.text.startsWith('LONG 100'))
      return p.main.ops.slice(0, at).filter((o) => o.op === 'fillRect').map((o) => (o as { color: string }).color).at(-1)
    }
    expect([colors(), colors(true)]).toEqual([t.up, t.text])
  })
  it('no price tag on the axis covers another, whatever is near the last price', () => {
    const { chart, p } = makeChart()
    const last = chart.series.close[499]!
    chart.setPositions([{ id: 'p', price: last + 0.01, quantity: 100 }])
    chart.setOrders([
      { id: 'a', price: last, side: 'buy', quantity: 1 },
      { id: 'b', price: last - 0.02, side: 'sell', quantity: 1 },
      { id: 'c', price: last - 0.02, side: 'sell', quantity: 2 }
    ])
    chart.setAlerts([{ id: 'x', price: last + 0.02 }])
    chart.render(p)
    expect(p.main.ops.filter((o) => o.op === 'fillRect' && o.x === chart.plotWidth)).toEqual([])
    const tags = p.overlay.ops.flatMap((o) => (o.op === 'fillRect' && o.x === chart.plotWidth ? [o] : [])).sort((a, b) => a.y - b.y)
    expect(tags.length).toBe(5) // two orders at one price share a tag
    for (let i = 1; i < tags.length; i++) expect(tags[i]!.y).toBeGreaterThanOrEqual(tags[i - 1]!.y + tags[i - 1]!.h)
    // the last price stays at its price
    expect(tags.some((g) => g.h === 30 && g.y === Math.round(chart.mainScale.toY(last) - 9))).toBe(true)
  })
  it('a price pane too low for every tag never puts the last price on the pane below', () => {
    const { chart, p } = makeChart()
    chart.resize(330, 210)
    chart.addIndicator('rsi')
    const last = chart.series.close[499]!
    chart.setPositions([{ id: 'p', price: last + 0.02, quantity: 100 }])
    chart.setOrders([{ id: 'a', price: last + 0.01, side: 'sell', quantity: 1 }])
    chart.render(p)
    const y = chart.mainPane.bottom
    chart.handleGesture(down(100, y))
    chart.handleGesture(move(100, 5))
    chart.handleGesture(up(100, 5))
    chart.render(p)
    expect(chart.mainPane.height).toBeLessThanOrEqual(40)
    const tags = p.overlay.ops.flatMap((o) => (o.op === 'fillRect' && o.x === chart.plotWidth ? [o] : []))
    expect(tags.map((g) => g.h)).toEqual([30]) // the last price with its countdown
    expect(tags[0]!.y).toBeGreaterThanOrEqual(chart.mainPane.top)
    expect(tags[0]!.y + 30).toBeLessThanOrEqual(chart.mainPane.bottom)
  })
  it('batches candles into one fill per color', () => {
    const { p } = makeChart()
    const fills = p.main.ops.filter((o) => o.op === 'fill')
    expect(fills.filter((f) => f.op === 'fill' && (f.color === '#26b67c' || f.color === '#f0444f')).length).toBe(2)
  })
  it('autoscale fits visible bars', () => {
    const { chart } = makeChart()
    const sc = chart.mainScale
    const s = chart.series
    let lo = Infinity, hi = -Infinity
    const vis = Math.ceil(chart.timeScale.visibleBars)
    for (let i = s.length - vis; i < s.length; i++) {
      lo = Math.min(lo, s.low[i]!)
      hi = Math.max(hi, s.high[i]!)
    }
    expect(sc.toY(hi)).toBeGreaterThanOrEqual(chart.mainPane.top)
    expect(sc.toY(lo)).toBeLessThanOrEqual(chart.mainPane.bottom)
  })
  it('renders every series type', () => {
    const { chart, p } = makeChart()
    for (const t of ['candles', 'hollow', 'heikin-ashi', 'bars', 'line', 'area', 'baseline'] as const) {
      chart.setSeriesType(t)
      chart.render(p)
      expect(p.main.ops.length).toBeGreaterThan(3)
    }
  })
  it('indicator panes and legends', () => {
    const { chart, p } = makeChart()
    const rsi = chart.addIndicator('rsi')
    chart.addIndicator('macd')
    chart.addIndicator('bb')
    chart.addIndicator('vprofile')
    expect(chart.panes.length).toBe(3)
    chart.render(p)
    const legend = p.overlay.texts()
    expect(legend).toContain('RSI 14')
    expect(legend).toContain('BB 20 2')
    chart.removeIndicator(rsi)
    expect(chart.panes.length).toBe(2)
    const vals = chart.getIndicatorValues(chart.getIndicators()[0]!.id)!
    expect(vals[0]!.length).toBe(500)
  })
  it('a small plot keeps its legend for the crosshair', () => {
    const { chart, p } = makeChart()
    chart.addIndicator('rsi')
    chart.addIndicator('bb')
    const legend = () => {
      chart.render(p)
      const t = p.overlay.texts()
      return { bar: t.includes('SPY'), overlay: t.includes('BB 20 2'), pane: t.includes('RSI 14') }
    }
    expect(legend()).toEqual({ bar: true, overlay: true, pane: true })
    chart.setLegend('crosshair')
    expect(legend()).toEqual({ bar: false, overlay: false, pane: true })
    chart.handleGesture({ type: 'long-press', x: 400, y: 200 })
    expect(legend()).toEqual({ bar: true, overlay: true, pane: true })
  })

  it('last price tag shows a bar-close countdown', () => {
    const { p } = makeChart()
    expect(p.overlay.texts()).toContain('00:45')
  })
  it('compare overlay switches to percent scale', () => {
    const { chart, p } = makeChart()
    chart.setCompare(randomBars(500, 9, T0, 60), { symbol: 'QQQ' })
    chart.render(p)
    expect(chart.mainScale.mode).toBe('percent')
    expect(p.background.texts().some((t) => t.endsWith('%'))).toBe(true)
    expect(p.overlay.texts()).toContain('QQQ  ')
    chart.setCompare(null)
    expect(chart.mainScale.mode).toBe('normal')
  })
})

describe('floating bars', () => {
  const insets = { top: 88, right: 12, bottom: 92, left: 18 }

  it('keeps the original band by default and gives overlay volume the same scale as hidden volume', () => {
    const original = makeChart()
    const off = makeChart({ volumeOverlay: false, insets: {} })
    for (const layer of ['background', 'main', 'overlay'] as const) expect(off.p[layer].ops).toEqual(original.p[layer].ops)
    expect(original.chart.mainScale.marginBottom).toBe(0.2)
    const { chart, p } = makeChart({ volumeOverlay: true })
    expect(chart.mainScale).toEqual(makeChart({ showVolume: false }).chart.mainScale)
    const alpha = vi.spyOn(p.main, 'setAlpha')
    const fill = vi.spyOn(p.main, 'fill')
    chart.invalidate(LAYER_MAIN)
    chart.render(p)
    expect(alpha.mock.calls).toEqual([[0.5], [1]])
    // Both volume paths are faint, both candle paths are at full strength.
    expect(alpha.mock.invocationCallOrder[0]).toBeLessThan(fill.mock.invocationCallOrder[0]!)
    expect(alpha.mock.invocationCallOrder[1]).toBeGreaterThan(fill.mock.invocationCallOrder[1]!)
    expect(alpha.mock.invocationCallOrder[1]).toBeLessThan(fill.mock.invocationCallOrder[2]!)
  })

  it('fits price, axis labels, the legend and tags inside the bars while painting through to the edges', () => {
    const { chart, p } = makeChart({ insets, volumeOverlay: true })
    chart.resize(466, 678)
    const ema = chart.addIndicator('ema')
    chart.render(p)
    expect(chart.mainPane.height).toBe(474)
    expect(chart.hitTest(200, 574)).toEqual({ kind: 'time-axis' })
    expect(chart.hitTest(399, 300)).toEqual({ kind: 'price-axis', pane: 0 })
    for (let i = Math.ceil(chart.timeScale.indexAt(0)); i < chart.series.length; i++) {
      expect(chart.mainScale.toY(chart.series.high[i]!)).toBeGreaterThan(insets.top)
      expect(chart.mainScale.toY(chart.series.low[i]!)).toBeLessThan(562)
    }
    expect(p.overlay.texts()).toContain('00:45')
    for (const op of [...p.background.ops, ...p.overlay.ops]) {
      if (op.op !== 'text') continue
      const w = op.text.length * op.size * p.background.advance
      const x = op.align === 'center' ? op.x - w / 2 : op.x
      expect(x).toBeGreaterThanOrEqual(insets.left)
      expect(x + w).toBeLessThanOrEqual(466 - insets.right)
      expect(op.y - op.size / 2).toBeGreaterThanOrEqual(insets.top)
      expect(op.y + op.size / 2).toBeLessThanOrEqual(678 - insets.bottom)
      if (op.text.startsWith('EMA')) expect(chart.indicatorAt(op.x, op.y)).toBe(ema)
    }
    chart.setAutoScale(false)
    chart.timeScale.scrollBy(180)
    chart.render(p)
    expect(p.main.ops).toContainEqual({ op: 'clip', x: 0, y: 0, w: 466, h: 678 })
    expect(p.main.ops).toContainEqual({ op: 'clipOut', x: 0, y: 562, w: 466, h: 24 })
  })

  it('keeps time fixed through an interrupted transition, eases autoscale and leaves manual prices alone', () => {
    const { chart, p } = makeChart()
    chart.timeScale.scrollBy(180)
    chart.invalidate(LAYER_ALL)
    chart.render(p)
    const x = chart.timeScale.x(420)
    const y = () => chart.mainScale.toY(chart.series.high[420]!)
    const start = y()
    chart.setInsets(insets)
    chart.render(p, 0)
    expect(y()).toBe(start)
    chart.render(p, 100)
    const mid = y()
    expect(mid).not.toBe(start)
    expect(chart.timeScale.x(420)).toBeCloseTo(x, 9)
    chart.setInsets({})
    chart.render(p, 110)
    expect(y()).toBe(mid)
    chart.render(p, 310)
    expect(y()).toBeCloseTo(start)
    expect(chart.animating).toBe(false)
    chart.setAutoScale(false)
    chart.setInsets(insets)
    chart.render(p, 400)
    chart.render(p, 600)
    expect(chart.mainPane.top).toBe(insets.top)
    expect(y()).toBe(start)
    expect(chart.timeScale.x(420)).toBeCloseTo(x, 9)
  })

  it('keeps new bars visible when controls return and follows a pan into the space they free', () => {
    const onLatestInView = vi.fn()
    const { chart, p } = makeChart({ onLatestInView })
    chart.resize(466, 678)
    chart.render(p)
    const ts = chart.timeScale
    const append = (now: number) => {
      const last = chart.series.bar(chart.series.length - 1)
      chart.updateBar({ ...last, time: last.time + 60 })
      chart.render(p, now)
    }
    chart.setInsets({ right: 84 })
    for (const now of [0, 100, 200]) {
      append(now)
      expect(ts.x(chart.series.length - 1) + ts.barSpacing / 2).toBeLessThanOrEqual(chart.plotWidth)
    }
    expect(onLatestInView).not.toHaveBeenCalledWith(false)
    chart.scrollToLatest()
    chart.render(p, 250)
    const x = ts.x(chart.series.length - 1)
    chart.setInsets({})
    chart.render(p, 300)
    chart.render(p, 500)
    expect(ts.x(chart.series.length - 1)).toBeCloseTo(x)
    ts.scrollBy(70)
    append(600)
    expect(ts.followLatest).toBe(true)
    expect(ts.x(chart.series.length - 1)).toBeCloseTo(x + 70)
    chart.setInsets({ right: 84 })
    chart.render(p, 700)
    chart.resize(951, 669)
    chart.render(p, 900)
    expect(ts.width).toBe(chart.plotWidth)
  })

  it('continues indicators, fills, comparison and baseline past the floating price axis', () => {
    const { chart, p } = makeChart({ insets })
    chart.resize(466, 678)
    chart.addIndicator('bb')
    chart.setCompare(randomBars(500, 7, T0, 60))
    chart.timeScale.scrollBy(180)
    const line = vi.spyOn(p.main as Painter, 'lineTo')
    chart.render(p)
    // Upper, middle and lower bands, both sides of their fill and the comparison.
    const edge = chart.timeScale.x(Math.ceil(chart.timeScale.indexAt(chart.width)))
    expect(line.mock.calls.filter(([x]) => x === edge)).toHaveLength(6)
    chart.setSeriesType('baseline')
    chart.render(p)
    expect(p.main.ops.filter((op) => op.op === 'clip' && op.w === chart.plotWidth)).toHaveLength(0)
  })

  it('keeps the position badge inside the left inset', () => {
    const { chart, p } = makeChart({ insets })
    chart.setPositions([{ id: 'p', price: chart.series.close[499]!, quantity: 10 }])
    chart.render(p)
    expect(p.main.ops).toContainEqual(expect.objectContaining({ op: 'fillRect', x: insets.left + 8 }))
  })

  it('uses the same screen coordinates for pan, pinch, crosshair, drawings and order drags', () => {
    const onCrosshairMove = vi.fn(), onOrderDrag = vi.fn()
    const { chart, p } = makeChart({ insets, volumeOverlay: true, onCrosshairMove, onOrderDrag })
    chart.resize(402, 874)
    chart.render(p)
    const ts = chart.timeScale
    const x = ts.x(470)
    chart.handleGesture(down(x, 350, 'touch'))
    chart.handleGesture(move(x + 35, 350, 'touch'))
    chart.handleGesture(up(x + 35, 350, 'touch'))
    expect(ts.x(470)).toBeCloseTo(x + 35)
    for (const phase of ['start', 'change', 'end'] as const) {
      chart.handleGesture({ type: 'pinch', phase, scale: phase === 'start' ? 1 : 1.5, focalX: x + 35, focalY: 350 })
    }
    chart.render(p)
    const bar = chart.series.bar(470)
    const at = x + 35, y = chart.coords.y(bar.close)
    expect(chart.coords.x(bar.time)).toBeCloseTo(at)
    chart.handleGesture(move(at, y))
    expect(onCrosshairMove).toHaveBeenLastCalledWith(expect.objectContaining({ time: bar.time, price: expect.closeTo(bar.close, 8) }))
    chart.setDrawingTool('trend')
    chart.handleGesture(down(at, y, 'touch'))
    chart.handleGesture(move(at + 42, y - 50, 'touch'))
    chart.handleGesture(up(at + 42, y - 50, 'touch'))
    expect(chart.getDrawings()[0]!.points[0]).toMatchObject({ time: bar.time, price: expect.closeTo(bar.close, 8) })
    chart.setOrders([{ id: 'buy', price: chart.mainScale.fromY(500), quantity: 1, side: 'buy' }])
    chart.render(p)
    chart.handleGesture(down(55, 500, 'touch'))
    chart.handleGesture(move(55, y, 'touch'))
    chart.handleGesture(up(55, y, 'touch'))
    expect(onOrderDrag).toHaveBeenCalledWith('buy', expect.closeTo(Math.round(bar.close * 100) / 100, 8), ['buy'])
  })
})

describe('interaction', () => {
  it('wheel zooms anchored at the cursor; drag pans', () => {
    const { chart, p } = makeChart()
    const ts = chart.timeScale
    const idx = ts.indexAt(300)
    chart.handleGesture({ type: 'wheel', x: 300, y: 200, deltaX: 0, deltaY: -100 })
    expect(ts.indexAt(300)).toBeCloseTo(idx, 6)
    const r = ts.rightIndex
    chart.handleGesture(down(400, 200))
    chart.handleGesture(move(500, 200))
    chart.handleGesture(up(500, 200))
    expect(ts.rightIndex).toBeLessThan(r)
    chart.render(p)
  })
  it('pinch zooms', () => {
    const { chart } = makeChart()
    const s0 = chart.timeScale.barSpacing
    chart.handleGesture({ type: 'pinch', phase: 'start', scale: 1, focalX: 400, focalY: 200 })
    chart.handleGesture({ type: 'pinch', phase: 'change', scale: 2, focalX: 400, focalY: 200 })
    chart.handleGesture({ type: 'pinch', phase: 'end', scale: 2, focalX: 400, focalY: 200 })
    expect(chart.timeScale.barSpacing).toBeCloseTo(s0 * 2, 6)
  })
  it('creates a trend line by drag and by click-click, then persists JSON', () => {
    const onDrawingsChange = vi.fn()
    const onToolDone = vi.fn()
    const { chart } = makeChart({ onDrawingsChange, onToolDone })
    chart.setDrawingTool('trend')
    chart.handleGesture(down(200, 150))
    chart.handleGesture(move(400, 250))
    chart.handleGesture(up(400, 250))
    expect(onToolDone).toHaveBeenCalledWith('trend')
    let ds = chart.getDrawings()
    expect(ds).toHaveLength(1)
    expect(ds[0]!.points[1]!.time).toBeGreaterThan(ds[0]!.points[0]!.time)
    chart.setDrawingTool('rect')
    chart.handleGesture(down(100, 100))
    chart.handleGesture(up(100, 100))
    chart.handleGesture(move(300, 300))
    chart.handleGesture(down(300, 300))
    chart.handleGesture(up(300, 300))
    ds = chart.getDrawings()
    expect(ds).toHaveLength(2)
    expect(JSON.parse(JSON.stringify(ds))).toEqual(ds)
    expect(onDrawingsChange).toHaveBeenCalled()
  })
  it('creates every tool type', () => {
    const { chart, p } = makeChart()
    for (const type of DRAWING_TYPES) {
      chart.setDrawingTool(type)
      for (let k = 0; k < POINT_COUNT[type]; k++) {
        chart.handleGesture(down(200 + k * 80, 150 + k * 40))
        chart.handleGesture(move(240 + k * 80, 170 + k * 40))
        chart.handleGesture(up(240 + k * 80, 170 + k * 40))
        if (!chart.drawingTool) break
      }
      expect(chart.drawingTool).toBeNull()
    }
    expect(chart.getDrawings().map((d) => d.type)).toEqual(DRAWING_TYPES)
    chart.render(p)
  })
  it('says so when a new list of drawings has lost the selected one', () => {
    const onSelectionChange = vi.fn()
    const { chart } = makeChart({ onSelectionChange })
    const note: Drawing = { id: 'n', type: 'text', points: [{ time: T0 + 60, price: 100 }], text: 'Alert' }
    chart.setDrawings([note])
    chart.select('n')
    chart.setDrawings([{ ...note, text: 'Moved' }])
    expect(onSelectionChange.mock.calls).toEqual([['n']])
    chart.setDrawings([])
    expect(onSelectionChange.mock.calls).toEqual([['n'], [null]])
    expect(chart.selectedDrawing).toBe(null)
  })
  it('selects, moves by body and deletes a drawing', () => {
    const { chart } = makeChart()
    chart.setDrawingTool('hline')
    chart.handleGesture(down(300, 200))
    chart.handleGesture(up(300, 200))
    const id = chart.getDrawings()[0]!.id
    const before = chart.getDrawings()[0]!.points[0]!.price
    chart.select(null)
    chart.handleGesture(down(500, 200))
    expect(chart.selectedDrawing).toBe(id)
    chart.handleGesture(move(500, 260))
    chart.handleGesture(up(500, 260))
    expect(chart.getDrawings()[0]!.points[0]!.price).toBeLessThan(before)
    expect(chart.handleKey('Delete')).toBe(true)
    expect(chart.getDrawings()).toHaveLength(0)
  })
  it('order drag reports the new price, snapped to tick, and never mutates the order itself', () => {
    const onOrderDrag = vi.fn()
    const { chart, p } = makeChart({ onOrderDrag, tickSize: 0.05 })
    const price = chart.series.close[499]! - 1
    chart.setOrders([{ id: 'o1', price, quantity: 2, side: 'buy', label: 'LMT' }])
    chart.render(p)
    const y = chart.mainScale.toY(price)
    expect(chart.hitTest(300, y)).toEqual({ kind: 'order', id: 'o1', ids: ['o1'] })
    chart.handleGesture(down(300, y))
    chart.handleGesture(move(300, y - 40))
    chart.render(p)
    chart.handleGesture(up(300, y - 40))
    expect(onOrderDrag).toHaveBeenCalledTimes(1)
    const [id, newPrice] = onOrderDrag.mock.calls[0]!
    expect(id).toBe('o1')
    expect(newPrice).toBeGreaterThan(price)
    expect(Math.abs(newPrice / 0.05 - Math.round(newPrice / 0.05))).toBeLessThan(1e-9)
  })
  it('a dragged alert waits where it was dropped until the app says where it is', () => {
    const onAlertDrag = vi.fn()
    const { chart, p } = makeChart({ onAlertDrag })
    const price = Number((chart.series.close[499]! - 1).toFixed(2))
    chart.setAlerts([{ id: 'a', price }])
    chart.render(p)
    const y = chart.mainScale.toY(price)
    chart.handleGesture(down(300, y))
    chart.handleGesture(move(300, y - 60))
    // news of another alert does not take it out of the hand
    chart.setAlerts([{ id: 'a', price }, { id: 'b', price: price * 3 }])
    chart.handleGesture(up(300, y - 60))
    const [id, dropped] = onAlertDrag.mock.calls[0]!
    expect([onAlertDrag.mock.calls.length, id, dropped > price]).toEqual([1, 'a', true])
    expect(chart.hitTest(300, y - 60).kind).toBe('alert')
    // refused: the app gives the price back
    chart.setAlerts([{ id: 'a', price }])
    expect([chart.hitTest(300, y - 60).kind === 'alert', chart.hitTest(300, y).kind]).toEqual([false, 'alert'])
  })
  /** Drag a line and compare what is drawn on the way, and after the drop, with what is reported. */
  function dragTo(chart: ChartEngine, p: ReturnType<typeof makeChart>['p'], from: number, to: number) {
    const onOrderDrag = vi.fn()
    chart.on({ onOrderDrag })
    chart.setOrders([{ id: 'o1', price: from, quantity: 2, side: 'buy', label: 'LMT' }])
    const room = 2 * Math.abs(to - from)
    Object.assign(chart.mainScale, { autoScale: false, min: Math.min(from, to) - room, max: Math.max(from, to) + room })
    const drawn = (layer: 'main' | 'overlay') => {
      chart.render(p)
      return p[layer].texts().find((t) => t.startsWith('BUY 2 LMT'))!.split('  ')[1]!
    }
    drawn('main')
    chart.handleGesture(down(300, chart.mainScale.toY(from)))
    chart.handleGesture(move(300, chart.mainScale.toY(to)))
    const during = drawn('overlay')
    chart.handleGesture(up(300, chart.mainScale.toY(to)))
    expect(onOrderDrag).toHaveBeenCalledTimes(1)
    return { during, after: drawn('main'), reported: Number(onOrderDrag.mock.calls[0]![1].toFixed(8)) }
  }
  // the desktop's charts have one tick, and review the reported price as it is
  it.each([
    [0.01, 412.5, 413.237, '413.24'],
    [0.25, 6850, 6850.6, '6850.50'],
    [1, 44000, 44000.7, '44001'],
    [1 / 32, 117.5, 117.54, '117.53125'],
    [1 / 64, 110.5, 110.52, '110.515625'],
    [0.00005, 1.1, 1.10012, '1.10010']
  ])('with a tick of %d a line is drawn at the price it reports', (tickSize, from, to, text) => {
    const { chart, p } = makeChart({ tickSize })
    expect(dragTo(chart, p, from, to)).toEqual({ during: text, after: text, reported: Number(text) })
  })
  it('a line goes where the app says, drawn with every decimal of that price', () => {
    const { chart, p } = makeChart({ tickSize: 0.1 })
    chart.setPriceSnap((x) => (x < 3 ? Math.round(x / 0.05) * 0.05 : Math.round(x / 0.1) * 0.1))
    expect(dragTo(chart, p, 3.1, 2.94)).toEqual({ during: '2.95', after: '2.95', reported: 2.95 })
    expect(dragTo(chart, p, 2.95, 3.16)).toEqual({ during: '3.2', after: '3.2', reported: 3.2 })
    // an order's own price too, whatever the axis shows
    chart.setOrders([{ id: 'o2', price: 3.03125, quantity: 2, side: 'buy', label: 'LMT' }])
    chart.render(p)
    expect(p.main.texts()).toContain('BUY 2 LMT  3.03125')
    chart.setPriceSnap(null)
    expect(dragTo(chart, p, 3.1, 2.94).reported).toBe(2.9)
  })
  describe('orders at one price', () => {
    /** Orders drawn `at` px from one another, painted in this order (the last on top), and where each × is drawn. */
    const stacked = (lines: { id: string; order?: string; label?: string; unconfirmed?: boolean; quantity?: number; at?: number; draggable?: boolean; cancellable?: boolean }[]) => {
      const onOrderCancel = vi.fn()
      const onOrderDrag = vi.fn()
      const { chart, p } = makeChart({ onOrderCancel, onOrderDrag })
      let y = 0
      const set = (list: typeof lines) => {
        y = chart.mainScale.toY(chart.series.close[499]! - 1)
        chart.setOrders(list.map(({ at = 0, ...o }) => ({ price: chart.mainScale.fromY(y + at), quantity: 1, side: 'buy', label: 'LMT', ...o })))
        chart.render(p)
      }
      set(lines)
      const cross = p.main.ops.flatMap((o) => (o.op === 'text' && o.text === '×' ? [{ x: o.x, y: o.y }] : []))
      const click = (from: { x: number; y: number }, to = from) => {
        chart.handleGesture(down(from.x, from.y))
        chart.handleGesture(up(to.x, to.y))
      }
      const drag = (from: number, pointer: 'mouse' | 'touch' = 'mouse') => {
        chart.handleGesture(down(300, y + from, pointer))
        chart.handleGesture(move(300, y + from - 40, pointer))
        chart.handleGesture(up(300, y + from - 40, pointer))
      }
      return { chart, p, set, cross, click, drag, onOrderCancel, onOrderDrag }
    }
    it('the × names every order there, the one painted on top first', () => {
      const { cross, click, onOrderCancel } = stacked([{ id: 'day' }, { id: 'gtc' }])
      expect(cross).toHaveLength(1)
      click(cross[0]!)
      expect(onOrderCancel.mock.calls).toEqual([[['gtc', 'day']]])
    })
    it('a × painted alone names its own order, wherever its line was before', () => {
      const { set, p, click, onOrderCancel } = stacked([{ id: 'a' }, { id: 'b' }])
      set([{ id: 'b' }, { id: 'a', at: 60 }])
      const at = p.main.ops.flatMap((o) => (o.op === 'text' && o.text === '×' ? [{ x: o.x, y: o.y }] : []))
      click(at[0]!)
      click(at[1]!)
      expect(onOrderCancel.mock.calls).toEqual([[['b']], [['a']]])
    })
    it('a × beside an order that has none names only the others', () => {
      const { cross, click, onOrderCancel } = stacked([{ id: 'under' }, { id: 'top', cancellable: false }])
      expect(cross).toHaveLength(1)
      click(cross[0]!)
      expect(onOrderCancel.mock.calls).toEqual([[['under']]])
    })
    /** The boxes painted under the orders' labels and ×. */
    const labels = (p: { main: RecordingPainter }) => {
      const { ops } = p.main
      return ops.flatMap((o, i) => {
        const box = ops[i - 1]
        return o.op === 'text' && box?.op === 'fillRect' && /^(BUY|SELL|B|S) |^×$|^\d+( orders)?$/.test(o.text) ? [{ text: o.text, x: box.x, y: box.y, w: box.w, h: box.h }] : []
      })
    }
    it.each([0, 5, 12, 17, 19, 40])('two orders %d px apart each have their own label, none over another', (at) => {
      const { chart, p } = stacked([{ id: 'a' }, { id: 'b', at }])
      const all = labels(p)
      expect(all.filter((l) => l.text.startsWith('BUY'))).toHaveLength(2)
      expect(all.filter((l) => l.text === '×')).toHaveLength(at < 18 ? 1 : 2)
      for (const [i, m] of all.entries()) {
        expect(m.x).toBeGreaterThanOrEqual(0)
        expect(m.x + m.w).toBeLessThanOrEqual(chart.plotWidth)
        for (const n of all.slice(i + 1)) expect(m.x < n.x + n.w && n.x < m.x + m.w && m.y < n.y + n.h && n.y < m.y + m.h, `${m.text} over ${n.text}`).toBe(false)
      }
    })
    it.each(['mouse', 'touch'] as const)('%s: a drag by a label moves the order it names, also over another line', (pointer) => {
      const { chart, p, onOrderDrag } = stacked([{ id: 'a' }, { id: 'b' }, { id: 'fixed', draggable: false }])
      const own = labels(p).filter((l) => l.text.startsWith('BUY'))
      expect(own).toHaveLength(3)
      for (const l of own) {
        const [x, y] = [l.x + l.w / 2, l.y + l.h / 2]
        chart.handleGesture(down(x, y, pointer))
        chart.handleGesture(move(x, y - 40, pointer))
        chart.handleGesture(up(x, y - 40, pointer))
      }
      expect(onOrderDrag.mock.calls.map((c) => [c[0], c[2]]).sort()).toEqual([['a', ['a']], ['b', ['b']]])
    })
    it('a chart too narrow for labels side by side says how many orders there are', () => {
      const { chart, p, click, onOrderCancel } = stacked([{ id: 'a' }, { id: 'b' }])
      chart.resize(260, 600)
      chart.render(p)
      const [cross, count, ...more] = labels(p)
      expect([cross!.text, count!.text, more.length]).toEqual(['×', '2 orders', 0])
      expect(count!.x).toBeGreaterThan(0)
      click({ x: cross!.x + 5, y: cross!.y + 5 })
      expect(onOrderCancel.mock.calls).toEqual([[['b', 'a']]])
    })
    const narrow = (lines: Parameters<typeof stacked>[0], width: number) => {
      const it = stacked(lines)
      it.chart.resize(width, 600)
      it.chart.render(it.p)
      // the prices have another scale now: as far apart as asked again
      it.set(lines)
      return it
    }
    it('counts orders, not lines: a stop-limit with its trigger beside it is one', () => {
      const stopLimit = [{ id: 'a', label: 'STP LMT', draggable: false }, { id: 'a:stop', order: 'a', label: 'STP', at: 3, draggable: false, cancellable: false }]
      expect(labels(narrow(stopLimit, 260).p).map((l) => l.text)).toEqual(['×', expect.stringMatching(/^BUY 1 STP LMT/)])
      expect(labels(narrow([...stopLimit, { id: 'b', at: 6 }], 260).p).map((l) => l.text)).toEqual(['×', '2 orders'])
    })
    it('a short order label keeps the warning when the type no longer fits', () => {
      const order = { id: 'a', label: 'LMT, unconfirmed', unconfirmed: true }
      expect(labels(narrow([order], 128).p).map((l) => l.text)).toEqual(['×', expect.stringMatching(/1\?$/)])
    })
    it('at any width the labels are whole, with the quantity or the count, and ten of them end', () => {
      for (let width = 124; width <= 420; width += 4)
        for (const lines of [[{ id: 'a' }], [{ id: 'a', quantity: 100 }], Array.from({ length: 10 }, (_, i) => ({ id: `${i}` }))]) {
          const all = labels(narrow(lines, width).p).filter((l) => l.text !== '×')
          expect(all.length, `${lines.length} at ${width}`).toBeGreaterThan(0)
          for (const l of all) expect(l.x, `${l.text} at ${width}`).toBeGreaterThanOrEqual(0)
        }
      expect(labels(narrow([{ id: 'a' }], 128).p).map((l) => l.text)).toEqual(['×', 'BUY 1'])
      expect(labels(narrow([{ id: 'a' }], 260).p).map((l) => l.text)).toEqual(['×', expect.stringMatching(/^BUY 1 LMT  \d/)])
    })
    it.each([1.5, 1.234567, 1.23456789, 100.12345678, 1_000_000])('at the least width %d shares keep their side and quantity, clear of a × that works', (quantity) => {
      // alone, two apart, close to the bottom, and near one another
      for (const lines of [[{ id: 'a', quantity }], [{ id: 'a', quantity }, { id: 'b', at: 60 }], [{ id: 'a', quantity }, { id: 'b', at: 30 }]]) {
        for (const low of [false, true]) {
          const { chart, p, click, onOrderCancel } = narrow(lines, 128)
          if (low) {
            const at = (l: { at?: number }) => 564 - ((lines.at(-1) as { at?: number }).at ?? 0) + (l.at ?? 0)
            chart.setOrders(lines.map((l: { id: string; quantity?: number; at?: number }) => ({ id: l.id, side: 'buy', quantity: l.quantity ?? 1, price: chart.mainScale.fromY(at(l)) })))
            chart.render(p)
          }
          const all = labels(p)
          const texts = all.map((l) => l.text).filter((t) => t !== '×')
          if (texts.includes('2 orders')) expect(texts).toEqual(['2 orders'])
          else {
            const own = texts.find((t) => t !== 'BUY 1')!
            expect(own).toMatch(quantity === 1_000_000 ? /^1000000$/ : /^B(UY)? \d+\.\d+…?$/)
            expect(`${quantity}`.startsWith(own.replace(/^\D+|…$/g, ''))).toBe(true)
          }
          for (const [i, m] of all.entries()) {
            expect(m.x).toBeGreaterThanOrEqual(0)
            for (const n of all.slice(i + 1)) expect(m.x < n.x + n.w && n.x < m.x + m.w && m.y < n.y + n.h && n.y < m.y + m.h, `${m.text} over ${n.text}`).toBe(false)
          }
          const crosses = all.filter((l) => l.text === '×')
          for (const c of crosses) {
            expect(c.y + c.h).toBeLessThanOrEqual(600 - 24)
            click({ x: c.x + c.w / 2, y: c.y + c.h / 2 })
          }
          expect(onOrderCancel.mock.calls.flatMap(([ids]) => ids).sort()).toEqual(lines.map((l) => l.id))
        }
      }
    })
    it.each([63, 80, 120, 200])('a chart %d px high keeps every label and a × that works, wherever the line is', (height) => {
      const { chart, p } = stacked([])
      for (const indicators of [0, 2]) {
        if (indicators) (chart.addIndicator('rsi'), chart.addIndicator('macd'))
        chart.resize(128, height)
        chart.render(p)
        const { top, bottom } = chart.mainPane
        for (const quantity of [1, 1.234567, 1.23456789, 100.12345678, 1_000_000])
          for (const gap of [0, 20])
            for (let y = top + 1; y + gap < bottom; y += 2) {
              const orders = gap ? ['a', 'b'] : ['a']
              chart.setOrders(orders.map((id, i) => ({ id, side: 'buy', quantity, price: chart.mainScale.fromY(y + i * gap) })))
              chart.render(p)
              const what = `${quantity} at ${y} of ${bottom}, ${gap} apart`
              const boxes = p.main.ops.flatMap((o, i) => {
                const box = p.main.ops[i - 1]
                return o.op === 'text' && box?.op === 'fillRect' && /^B|^\d|^×$/.test(o.text) ? [{ text: o.text, x: box.x, top: Math.max(top, box.y), bottom: Math.min(bottom, box.y + box.h) }] : []
              })
              expect(boxes.some((b) => b.text !== '×'), what).toBe(true)
              // at least half of each shows, as the line itself does
              for (const b of boxes) expect([b.x >= 0, b.bottom - b.top >= 8], `${b.text}: ${what}`).toEqual([true, true])
              const cancels = new Set<string>()
              for (let cy = top; cy < bottom; cy++) {
                const hit = chart.hitTest(chart.plotWidth - 16, cy)
                if (hit.kind === 'order-cancel') for (const id of hit.ids) cancels.add(id)
              }
              expect([...cancels].sort(), what).toEqual(orders)
            }
      }
    })
    it.each([0, 6, 12].flatMap((gap) => (['mouse', 'touch'] as const).map((pointer) => [gap, pointer] as const)))('a drag by “2 orders”, %d px apart, by %s, asks which one', (gap, pointer) => {
      const dragCount = (fixed: boolean) => {
        const { chart, p, onOrderDrag } = narrow([{ id: 'day', draggable: !fixed }, { id: 'gtc', at: gap }], 260)
        const l = labels(p).find((o) => o.text === '2 orders')!
        for (const y of [l.y + 1, l.y + l.h / 2, l.y + l.h - 1]) {
          chart.handleGesture(down(l.x + 9, y, pointer))
          chart.handleGesture(move(l.x + 9, y - 40, pointer))
          chart.handleGesture(up(l.x + 9, y - 40, pointer))
          chart.render(p)
        }
        return onOrderDrag.mock.calls.map((c) => c[2])
      }
      expect(dragCount(false)).toEqual(Array(3).fill(['gtc', 'day']))
      // only one of them can move: the label doesn't say which, so it moves neither
      expect(dragCount(true)).toEqual([])
    })
    it('the × acts on release, and only on the order it was pressed on', () => {
      const { chart, set, cross, click, onOrderCancel } = stacked([{ id: 'a' }, { id: 'b', at: 60 }])
      chart.handleGesture(down(cross[0]!.x, cross[0]!.y))
      expect(onOrderCancel).not.toHaveBeenCalled()
      chart.handleGesture(up(cross[0]!.x, cross[0]!.y))
      expect(onOrderCancel.mock.calls).toEqual([[['a']]])
      onOrderCancel.mockClear()
      // let go beside it, or on another one
      click(cross[0]!, { x: 300, y: cross[0]!.y })
      click(cross[0]!, cross[1])
      // the pointer is taken away, or a second finger makes it a pinch
      chart.handleGesture(down(cross[0]!.x, cross[0]!.y))
      chart.handleGesture({ type: 'pointer-leave' })
      chart.handleGesture(up(cross[0]!.x, cross[0]!.y))
      chart.handleGesture(down(cross[0]!.x, cross[0]!.y, 'touch'))
      chart.handleGesture({ type: 'pinch', phase: 'start', scale: 1, focalX: 300, focalY: 200 })
      chart.handleGesture(up(cross[0]!.x, cross[0]!.y, 'touch'))
      // the order moved, ended, or another came to the same price meanwhile
      for (const next of [[{ id: 'a', at: 30 }], [{ id: 'b', at: 60 }], [{ id: 'a' }, { id: 'c' }]]) {
        set([{ id: 'a' }, { id: 'b', at: 60 }])
        chart.handleGesture(down(cross[0]!.x, cross[0]!.y))
        set(next)
        chart.handleGesture(up(cross[0]!.x, cross[0]!.y))
      }
      expect(onOrderCancel).not.toHaveBeenCalled()
    })
    it.each(['mouse', 'touch'] as const)('%s: a drag names every order drawn there, the one on top first', (pointer) => {
      const { chart, drag, onOrderDrag } = stacked([{ id: 'day' }, { id: 'gtc' }, { id: 'far', at: 60 }])
      drag(0, pointer)
      expect(onOrderDrag.mock.calls.map((c) => [c[0], c[2]])).toEqual([['gtc', ['gtc', 'day']]])
      // which one moves is not known, and may never be: none is drawn at a price it does not have
      expect(chart.hitTest(300, chart.mainScale.toY(onOrderDrag.mock.calls[0]![1])).kind).not.toBe('order')
      expect(chart.hitTest(300, chart.mainScale.toY(chart.series.close[499]! - 1))).toMatchObject({ kind: 'order', ids: ['gtc', 'day'] })
    })
    it.each(['mouse', 'touch'] as const)('%s: two lines apart are told apart by which is nearer', (pointer) => {
      const { drag, onOrderDrag } = stacked([{ id: 'a' }, { id: 'b', at: 4 }])
      drag(1, pointer)
      expect(onOrderDrag.mock.calls.map((c) => [c[0], c[2]])).toEqual([['a', ['a']]])
    })
    it.each(['mouse', 'touch'] as const)('%s: an order that may not be moved is not dragged by the one hidden under it', (pointer) => {
      const { drag, onOrderDrag } = stacked([{ id: 'under' }, { id: 'top', draggable: false }])
      drag(0, pointer)
      expect(onOrderDrag).not.toHaveBeenCalled()
    })
  })
  it('touch: long-press shows the crosshair, tap hides it', () => {
    const { chart } = makeChart()
    const onMove = vi.fn()
    chart.on({ onCrosshairMove: onMove })
    chart.handleGesture(down(300, 200, 'touch'))
    chart.handleGesture({ type: 'long-press', x: 300, y: 200 })
    chart.handleGesture(move(320, 210, 'touch'))
    chart.handleGesture(up(320, 210, 'touch'))
    expect(onMove.mock.calls.at(-1)![0]).not.toBeNull()
    chart.handleGesture(down(320, 210, 'touch'))
    chart.handleGesture(up(320, 210, 'touch'))
    expect(onMove.mock.calls.at(-1)![0]).toBeNull()
  })
  describe('touch: an order line fits a finger', () => {
    const line = (pointer: 'touch' | 'mouse', from: number, dx: number, dy: number, setup?: (chart: ChartEngine) => void) => {
      const onOrderDrag = vi.fn()
      const { chart, p } = makeChart({ onOrderDrag, tickSize: 0.05 })
      const price = chart.series.close[499]! - 1
      chart.setOrders([{ id: 'o1', price, quantity: 2, side: 'buy', label: 'LMT' }])
      chart.render(p)
      setup?.(chart)
      const y = chart.mainScale.toY(price) + from
      const left = chart.timeScale.indexAt(0)
      chart.handleGesture(down(300, y, pointer))
      for (let k = 1; k <= 10; k++) chart.handleGesture(move(300 + (dx * k) / 10, y + (dy * k) / 10, pointer))
      chart.handleGesture(up(300 + dx, y + dy, pointer))
      return { onOrderDrag, chart, price, panned: Math.abs(chart.timeScale.indexAt(0) - left) > 0.5 }
    }
    it.each([
      // pointer, down at (pt from the line), finger moves by, takes the line, pans
      ['touch', 0, 0, -60, true, false],
      ['touch', 20, 0, -60, true, false],
      ['touch', -20, 0, 60, true, false],
      ['touch', 20, 12, 60, true, false],
      ['touch', 24, 0, -60, false, false],
      ['touch', 0, 60, 6, false, true],
      ['touch', 15, 60, 6, false, true],
      ['touch', 0, 0, 0, false, false],
      ['mouse', 4, 0, -60, true, false],
      ['mouse', 6, 0, -60, false, false],
      ['mouse', 20, 0, -60, false, false]
    ] as const)('%s down %d pt from the line, moved (%d, %d): line %s, pan %s', (pointer, from, dx, dy, takes, pans) => {
      const { onOrderDrag, panned } = line(pointer, from, dx, dy)
      expect(onOrderDrag).toHaveBeenCalledTimes(takes ? 1 : 0)
      expect(panned).toBe(pans)
    })
    it('moves the line as far as the finger moved, to a valid price', () => {
      const { onOrderDrag, chart, price } = line('touch', 18, 0, -60)
      const reported = onOrderDrag.mock.calls[0]![1] as number
      expect(reported).toBeCloseTo(Math.round(chart.mainScale.fromY(chart.mainScale.toY(price) - 60) / 0.05) * 0.05, 8)
    })
    it('leaves a line that may not be moved alone', () => {
      const { onOrderDrag } = line('touch', 0, 0, -60, (chart) => chart.setOrders([{ id: 'o1', price: chart.series.close[499]! - 1, quantity: 2, side: 'buy', label: 'LMT', draggable: false }]))
      expect(onOrderDrag).not.toHaveBeenCalled()
    })
    it('takes the nearer of two lines, and a drawing next to a line keeps its touch', () => {
      const onOrderDrag = vi.fn()
      const { chart, p } = makeChart({ onOrderDrag })
      const price = chart.series.close[499]! - 1
      const y = chart.mainScale.toY(price)
      const order = (id: string, at: number) => ({ id, price: chart.mainScale.fromY(at), quantity: 1, side: 'buy' as const, label: 'LMT' })
      chart.setOrders([order('a', y), order('b', y + 20)])
      chart.render(p)
      chart.handleGesture(down(300, y + 7, 'touch'))
      chart.handleGesture(move(300, y - 40, 'touch'))
      chart.handleGesture(up(300, y - 40, 'touch'))
      expect(onOrderDrag.mock.calls.map((c) => c[0])).toEqual(['a'])
      chart.setOrders([order('a', y)])
      chart.addDrawing({ id: 'h', type: 'hline', points: [{ time: T0 + 400 * 60, price: chart.mainScale.fromY(y + 14) }] })
      const before = chart.getDrawings()[0]!.points[0]!.price
      chart.handleGesture(down(300, y + 14, 'touch'))
      chart.handleGesture(move(300, y + 60, 'touch'))
      chart.handleGesture(up(300, y + 60, 'touch'))
      expect(chart.getDrawings()[0]!.points[0]!.price).toBeLessThan(before)
      expect(onOrderDrag).toHaveBeenCalledTimes(1)
    })
    it('a long press next to a line shows the crosshair, and moving it never takes the line', () => {
      const onOrderDrag = vi.fn()
      const { chart, p } = makeChart({ onOrderDrag })
      const price = chart.series.close[499]! - 1
      chart.setOrders([{ id: 'o1', price, quantity: 2, side: 'buy', label: 'LMT' }])
      chart.render(p)
      const y = chart.mainScale.toY(price)
      const crosshair = vi.fn()
      chart.on({ onCrosshairMove: crosshair })
      chart.handleGesture({ type: 'long-press', x: 300, y })
      chart.handleGesture(down(300, y, 'touch'))
      chart.handleGesture(move(300, y - 40, 'touch'))
      expect(crosshair.mock.calls.at(-1)![0]).toMatchObject({ y: y - 40 })
      chart.handleGesture(up(300, y - 40, 'touch'))
      expect(onOrderDrag).not.toHaveBeenCalled()
      // lifted: the next touch takes the line
      chart.handleGesture(down(300, y, 'touch'))
      chart.handleGesture(move(300, y - 40, 'touch'))
      chart.handleGesture(up(300, y - 40, 'touch'))
      expect(onOrderDrag).toHaveBeenCalledTimes(1)
    })
  })
  it.each(['mouse', 'touch'] as const)('dragging the price axis up stretches the prices, down squeezes them (%s), as TradingView does', (pointer) => {
    const span = (c: ChartEngine) => c.mainScale.max - c.mainScale.min
    const drag = (from: number, ...to: number[]) => {
      const { chart } = makeChart()
      const pane = chart.panes[0]!
      const before = span(chart), middle = (chart.mainScale.max + chart.mainScale.min) / 2
      const y = (f: number) => pane.top + pane.height * f
      chart.handleGesture(down(980, y(from), pointer))
      for (const f of to) chart.handleGesture(move(980, y(f), pointer))
      chart.handleGesture(up(980, y(to.at(-1)!), pointer))
      expect(chart.mainScale.autoScale).toBe(false)
      expect((chart.mainScale.max + chart.mainScale.min) / 2).toBeCloseTo(middle, 6)
      return span(chart) / before
    }
    expect(drag(0.5, 0.2)).toBeCloseTo(0.7 / 1, 6) // up: fewer prices, further apart
    expect(drag(0.5, 0.8)).toBeCloseTo(0.7 / 0.4, 6) // down: more prices, closer together
    expect(drag(0.5, 0.4, 0.3, 0.2)).toBeCloseTo(drag(0.5, 0.2), 6) // however many steps it came in
    expect(drag(0.5, 0.2, 1.5, 0.5)).toBeCloseTo(1, 6) // and back again, past the bottom too
  })
  it('price axis double-tap restores auto-scale', () => {
    const { chart } = makeChart()
    chart.handleGesture({ type: 'wheel', x: 980, y: 200, deltaX: 0, deltaY: 100 })
    expect(chart.mainScale.autoScale).toBe(false)
    chart.handleGesture({ type: 'double-tap', x: 980, y: 200 })
    expect(chart.mainScale.autoScale).toBe(true)
  })
})

describe('what a menu opened on the chart is about', () => {
  it('names an order by its line or label, also when it can be neither moved nor cancelled, and a stop-limit once', () => {
    const { chart, p } = makeChart()
    const last = chart.series.close[499]!
    chart.setOrders([
      { id: 'fixed', price: last - 1, quantity: 2, side: 'buy', label: 'LMT', draggable: false, cancellable: false },
      { id: 'sl', price: last + 1, quantity: 1, side: 'sell', label: 'STP LMT' },
      { id: 'sl:stop', price: last + 1, quantity: 1, side: 'sell', label: 'STP', order: 'sl', cancellable: false }
    ])
    chart.render(p)
    const y = chart.mainScale.toY(last - 1)
    expect(chart.hitTest(300, y).kind).toBe('pane')
    expect(chart.ordersAt(300, y)).toEqual(['fixed'])
    expect(chart.ordersAt(chart.plotWidth - 20, y)).toEqual(['fixed'])
    expect(chart.ordersAt(300, chart.mainScale.toY(last + 1))).toEqual(['sl'])
    expect(chart.ordersAt(300, y + 14)).toEqual([])
    expect(chart.ordersAt(chart.plotWidth + 5, y)).toEqual([])
  })
  it('finds an indicator by its row in the legend, its line, or its own pane', () => {
    const { chart, p } = makeChart()
    const ema = chart.addIndicator('ema', { length: 50 })
    const rsi = chart.addIndicator('rsi')
    chart.render(p)
    const row = p.overlay.ops.flatMap((o) => (o.op === 'text' && o.text === 'EMA 50' ? [o] : []))[0]!
    expect(chart.indicatorAt(row.x + 5, row.y)).toBe(ema)
    const x = 500
    const at = Math.round(chart.timeScale.indexAt(x))
    const y = chart.mainScale.toY(chart.getIndicatorValues(ema)![0]![at]!)
    expect(chart.indicatorAt(x, y)).toBe(ema)
    expect(chart.indicatorAt(x, y + 40)).toBeUndefined()
    expect(chart.indicatorAt(x, chart.panes[1]!.top + 20)).toBe(rsi)
    chart.setIndicatorHidden(ema, true)
    chart.render(p)
    expect(chart.indicatorAt(x, y)).toBeUndefined()
    // hidden, it can still be brought back from its row
    expect(chart.indicatorAt(row.x + 5, row.y)).toBe(ema)
  })
})

describe('state', () => {
  it('round-trips through JSON', () => {
    const { chart } = makeChart()
    chart.setSeriesType('hollow')
    chart.addIndicator('ema', { length: 50 })
    chart.addIndicator('rsi', { length: 9 })
    chart.setPriceScaleMode('log')
    chart.addDrawing({ id: 'x', type: 'trend', points: [{ time: T0, price: 100 }, { time: T0 + 6000, price: 101 }] })
    const json = JSON.stringify(chart.getState())
    const { chart: other } = makeChart()
    other.setState(JSON.parse(json))
    const a = chart.getState(), b = other.getState()
    expect(b.seriesType).toBe('hollow')
    expect(b.priceScale.mode).toBe('log')
    expect(b.indicators).toEqual(a.indicators)
    expect(b.drawings).toEqual(a.drawings)
    expect(other.panes.length).toBe(2)
  })
  it('emits onRequestRender once per batch of invalidations', () => {
    const onRequestRender = vi.fn()
    const { chart, p } = makeChart({ onRequestRender })
    onRequestRender.mockClear()
    chart.invalidate(LAYER_OVERLAY)
    chart.invalidate(LAYER_OVERLAY)
    expect(onRequestRender).toHaveBeenCalledTimes(1)
    chart.render(p)
    chart.invalidate(LAYER_BACKGROUND)
    expect(onRequestRender).toHaveBeenCalledTimes(2)
    expect(LAYER_ALL).toBe(7)
  })
})

describe('drawing geometry', () => {
  const coords = {
    x: (t: number) => t,
    y: (p: number) => 500 - p,
    bars: (a: number, b: number) => b - a,
    left: 0,
    right: 800,
    top: 0,
    bottom: 500,
    axisLeft: 800,
    axisWidth: 60,
    formatPrice: (p: number) => p.toFixed(2)
  }
  it('hit tests lines, rays and handles', () => {
    const d: Drawing = { id: 'a', type: 'ray', points: [{ time: 100, price: 100 }, { time: 200, price: 200 }] }
    expect(hitTestDrawing(d, coords, 150, 350, false)).toBe(HIT_BODY)
    expect(hitTestDrawing(d, coords, 400, 100, false)).toBe(HIT_BODY) // beyond p1: ray extends
    expect(hitTestDrawing(d, coords, 50, 450, false)).toBe(HIT_NONE) // before p0
    expect(hitTestDrawing(d, coords, 200, 300, true)).toBe(1)
  })
  it('fib levels and R:R', () => {
    const fib: Drawing = { id: 'f', type: 'fib-retracement', points: [{ time: 0, price: 100 }, { time: 10, price: 200 }] }
    expect(fibPrice(fib, 0)).toBe(200)
    expect(fibPrice(fib, 1)).toBe(100)
    expect(fibPrice(fib, 0.618)).toBeCloseTo(138.2, 9)
    const ext: Drawing = { id: 'e', type: 'fib-extension', points: [{ time: 0, price: 100 }, { time: 10, price: 150 }, { time: 20, price: 120 }] }
    expect(fibPrice(ext, 1.618)).toBeCloseTo(120 + 50 * 1.618, 9)
    const long: Drawing = { id: 'l', type: 'long', points: [{ time: 0, price: 100 }, { time: 10, price: 106 }, { time: 10, price: 98 }] }
    expect(riskReward(long)).toBe(3)
  })
})

describe('input before the first frame', () => {
  it('lays out before hit testing, so a click right after new data lands where it is drawn', () => {
    const e = new ChartEngine({ interval: '5m', now: () => T0 * 1000 })
    e.resize(800, 400)
    e.setBars(randomBars(300, 3, T0, 300))
    // no frame() yet: the host has not painted since the data arrived
    e.setDrawingTool('hline')
    e.handleGesture(down(300, 120))
    e.handleGesture(up(300, 120))
    const d = e.getDrawings()
    expect(d).toHaveLength(1)
    expect(e.mainScale.toY(d[0]!.points[0]!.price)).toBeCloseTo(120, 0)
    expect(e.hitTest(300, 120).kind).toBe('drawing')
  })
})
