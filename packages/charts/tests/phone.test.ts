import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { chartGesturePlan } from '../src/adapters/skia/oneGestures.ts'
import { ChartEngine } from '../src/chart/chart.ts'
import type { ChartOptions } from '../src/chart/types.ts'
import { paintLines } from '../src/chart/phoneLook.ts'
import { RecordingPainter } from '../src/render/recording.ts'
import { randomBars } from './helpers.ts'

const T0 = Date.UTC(2026, 2, 2, 14, 30) / 1000
// the folded Duo: controls float at the right and over the bottom
const INSETS = { top: 14, right: 84, bottom: 84, left: 0 }

function phone(opts: ChartOptions = {}) {
  const chart = new ChartEngine({ interval: '1m', symbol: 'SPY', look: 'phone', insets: INSETS, volumeOverlay: true, showVolume: true, now: () => (T0 + 499 * 60 + 15) * 1000, ...opts })
  chart.setBars(randomBars(500, 3, T0, 60))
  chart.resize(466, 678)
  const p = { background: new RecordingPainter(3), main: new RecordingPainter(3), overlay: new RecordingPainter(3) }
  const paint = () => {
    chart.render(p)
    return { left: p.main.texts(), right: p.overlay.texts() }
  }
  paint()
  return { chart, p, paint, at: (d: number) => Math.round((chart.series.close[499]! + d) * 100) / 100 }
}
let clock = 0
const press = (chart: ChartEngine, x: number, y: number) => {
  chart.handleGesture({ type: 'pointer-down', x, y, pointer: 'touch', time: (clock += 1000) })
  chart.handleGesture({ type: 'pointer-up', x, y, pointer: 'touch', time: clock })
}
const drag = (chart: ChartEngine, x: number, from: number, to: number) => {
  chart.handleGesture({ type: 'pointer-down', x, y: from, pointer: 'touch', time: (clock += 1000) })
  chart.handleGesture({ type: 'pointer-move', x, y: (from + to) / 2, pointer: 'touch', time: clock + 20 })
  chart.handleGesture({ type: 'pointer-move', x, y: to, pointer: 'touch', time: clock + 40 })
  chart.handleGesture({ type: 'pointer-up', x, y: to, pointer: 'touch', time: clock + 60 })
}
const stop = (price: number) => ({ id: 's', price, side: 'sell' as const, quantity: 100, name: 'Stop', tone: 'down' as const, words: (at: number) => `Stop 100 at ${at.toFixed(1)}` })

describe('the phone look', () => {
  it('keeps the latest bars when the Duo folds and its pane and what covers it change at once', () => {
    for (const first of ['insets', 'size']) {
      const { chart, p, paint } = phone({ insets: { ...INSETS, right: 480 } })
      chart.resize(951, 669)
      paint()
      const gap = chart.timeScale.rightIndex
      let now = (T0 + 499 * 60 + 15) * 1000
      const run = () => {
        for (let k = 0; k < 6; k++) chart.render(p, (now += 100))
      }
      if (first === 'insets') {
        chart.setInsets({ top: 14 })
        chart.render(p, now)
        chart.render(p, (now += 100))
        chart.resize(455, 669)
      } else {
        chart.resize(455, 669)
        chart.render(p, now)
        chart.setInsets({ top: 14 })
      }
      run()
      expect(chart.animating).toBe(false)
      const x = chart.timeScale.x(499)
      expect(x).toBeGreaterThan(0)
      expect(x).toBeLessThan(chart.plotWidth)
      if (first === 'insets') expect(chart.timeScale.rightIndex).toBeCloseTo(gap, 6)
    }
  })

  it('gives the bars at least 466 of the folded Duo’s 678 points', () => {
    const { chart } = phone()
    expect(chart.mainPane.height).toBeGreaterThanOrEqual(466)
  })

  it('keeps every bar in view between the legend and the time axis', () => {
    const { chart } = phone()
    const range = new Int32Array(2)
    expect(chart.timeScale.visibleRange(range)).toBe(true)
    for (let i = range[0]!; i <= range[1]!; i++) {
      expect(chart.mainScale.toY(chart.series.high[i]!)).toBeGreaterThanOrEqual(chart.mainPane.top)
      expect(chart.mainScale.toY(chart.series.low[i]!)).toBeLessThanOrEqual(chart.mainPane.bottom)
    }
  })

  it('says what a line is at the left and its price at the right', () => {
    const { chart, paint, at } = phone()
    chart.setPositions([{ id: 'p', price: at(-0.4), quantity: 100, words: () => '100 at 99.60 +$40', note: { text: 'No exits' } }])
    chart.setOrders([stop(at(-1))])
    const { left, right } = paint()
    expect(left).toEqual(expect.arrayContaining(['100 at 99.60 +$40', 'No exits', `Stop 100 at ${(at(-1)).toFixed(1)}`]))
    expect(right).toEqual(expect.arrayContaining([(at(-0.4)).toFixed(2), (at(-1)).toFixed(2)]))
  })

  it('names a stop and a target out of view at the edge they are past, and a tap there brings them in', () => {
    const { chart, paint, at } = phone()
    chart.setMotion(false)
    chart.setOrders([stop(at(-60)), { ...stop(at(80)), id: 't', name: 'Target', tone: 'up' }])
    const { left, right } = paint()
    expect(left.filter((t) => t.startsWith('Stop'))).toEqual([])
    expect(right).toEqual(expect.arrayContaining([`Stop ${(at(-60)).toFixed(2)} ↓`, `Target ${(at(80)).toFixed(2)} ↑`]))
    const tapped = vi.fn()
    chart.on({ onTap: tapped })
    press(chart, chart.plotWidth, chart.mainPane.bottom - 10)
    expect(tapped).toHaveBeenCalledWith(expect.objectContaining({ kind: 'edge', ids: ['s'] }))
    expect(paint().left.filter((t) => t.startsWith('Stop'))).toHaveLength(2)
  })

  it('keeps the tags at the edge clear of what floats over the plot, and moves nothing else', () => {
    const { chart, p, paint, at } = phone()
    chart.setMotion(false)
    chart.setOrders([stop(at(-60)), { ...stop(at(-70)), id: 's2', name: 'Low' }, { ...stop(at(80)), id: 't', name: 'Target', tone: 'up' }])
    const tag = (word: string) => {
      paint()
      const t = p.overlay.ops.find((o) => o.op === 'text' && o.text.startsWith(word))!
      return 'y' in t ? t.y : NaN
    }
    const [low, further, high] = [tag('Stop'), tag('Low'), tag('Target')]
    const { top, bottom } = chart.mainPane
    const range = [chart.mainScale.fromY(top), chart.mainScale.fromY(bottom)]
    const strip = { x0: 8, x1: 458, y0: bottom - 40, y1: bottom + 16 }
    chart.setOver(strip)
    expect(tag('Stop')).toBeLessThan(strip.y0 - 9)
    expect(tag('Stop') - tag('Low')).toBeCloseTo(low - further, 6)
    expect(tag('Target')).toBe(high)
    expect([chart.mainPane.top, chart.mainPane.bottom, chart.mainScale.fromY(top), chart.mainScale.fromY(bottom)]).toEqual([top, bottom, ...range])
    // at the top, while a sheet has the bottom
    chart.setOver({ ...strip, y0: high - 20, y1: high + 36 })
    expect(tag('Target')).toBeGreaterThan(high + 36 + 9)
    expect(tag('Stop')).toBe(low)
    // it ends before the tags, or it is gone: they are where they were
    chart.setOver({ ...strip, x1: 200 })
    expect(tag('Stop')).toBe(low)
    chart.setOver(strip)
    chart.setOver()
    expect([tag('Stop'), tag('Target')]).toEqual([low, high])
    // a tap finds it where it is; it brings the line into view, so it comes last
    chart.setOver(strip)
    const tapped = vi.fn()
    chart.on({ onTap: tapped })
    press(chart, chart.plotWidth, tag('Stop'))
    expect(tapped).toHaveBeenCalledWith(expect.objectContaining({ kind: 'edge', ids: ['s'] }))
  })

  it('names a line that would run under the legend at the edge below it, and has no tap for it there', () => {
    const { chart, p, paint } = phone()
    const under = chart.mainScale.fromY(14 + 10)
    chart.setPositions([{ id: 'p', price: under, quantity: -50, words: () => '50 short', note: { text: 'No exits' } }])
    chart.setAlerts([{ id: 'a', price: under }])
    const { left, right } = paint()
    expect(left).not.toContain('50 short')
    expect(left).not.toContain('Alert')
    expect(right).toEqual(expect.arrayContaining(['50 short ↑', 'O']))
    expect(right).not.toContain(chart.formatPrice(under))
    const tag = p.overlay.ops.find((o) => o.op === 'text' && o.text === '50 short ↑')!
    expect('y' in tag && tag.y).toBeGreaterThan(14 + 32)
    press(chart, 300, 14 + 10)
    expect(chart.selectedLine).toBeNull()
    // without a legend it stands at its price
    chart.setLegend('crosshair')
    expect(paint().left).toContain('50 short')
  })

  it('puts such a tag below the buttons beside the legend where they reach further down', () => {
    // the iPhone 18 Pro in full screen
    const { chart, p, paint } = phone({ insets: { top: 58, right: 0, bottom: 0, left: 0 } })
    chart.resize(402, 874)
    chart.setPositions([{ id: 'p', price: chart.mainScale.fromY(-40), quantity: -50, words: () => '50 short' }])
    const tag = () => {
      paint()
      const op = p.overlay.ops.find((o) => o.op === 'text' && o.text === '50 short ↑')!
      return 'y' in op ? op.y : 0
    }
    expect(tag()).toBeLessThan(116)
    const prices = () => p.background.ops.filter((o) => o.op === 'text' && o.x > chart.plotWidth && o.y < 116)
    expect(prices()).not.toHaveLength(0)
    chart.setLegendRoom(124, 116)
    expect(tag()).toBeGreaterThan(116)
    // nor does a price of the axis show beside them
    expect(prices()).toHaveLength(0)
  })

  it('takes the legend away while a line in hand is where it stands', () => {
    const { chart, paint, at } = phone()
    chart.setOrders([stop(at(-0.5))])
    const y = chart.mainScale.toY(at(-0.5))
    press(chart, 200, y)
    expect(paint().right).toContain('O')
    chart.handleGesture({ type: 'pointer-down', x: 200, y, pointer: 'touch', time: (clock += 1000) })
    chart.handleGesture({ type: 'pointer-move', x: 200, y: y - 60, pointer: 'touch', time: clock + 20 })
    chart.handleGesture({ type: 'pointer-move', x: 200, y: 14 + 12, pointer: 'touch', time: clock + 40 })
    const { right } = paint()
    expect(right.some((t) => t.startsWith('Stop 100 at'))).toBe(true)
    expect(right).not.toContain('O')
    chart.handleGesture({ type: 'pointer-move', x: 200, y, pointer: 'touch', time: clock + 60 })
    expect(paint().right).toContain('O')
  })

  it('counts lines past an edge that has no room to name them all', () => {
    const { chart, paint, at } = phone()
    chart.setOrders([1, 2, 3, 4, 5].map((n) => ({ ...stop(at(-50 - n)), id: `s${n}` })))
    const { right } = paint()
    expect(right.filter((t) => t.startsWith('Stop'))).toHaveLength(2)
    expect(right).toContain('3 more ↓')
  })

  it('moves an order’s line only once it was tapped: a finger on it otherwise pans', () => {
    const { chart, at } = phone()
    const dragged = vi.fn()
    chart.on({ onOrderDrag: dragged })
    chart.setOrders([stop(at(-0.5))])
    const y = chart.mainScale.toY(at(-0.5))
    drag(chart, 200, y, y + 60)
    expect(dragged).not.toHaveBeenCalled()
    press(chart, 200, y)
    expect(chart.selectedLine).toBe('s')
    drag(chart, 200, y, y + 60)
    expect(dragged).toHaveBeenCalledTimes(1)
    const [id, price] = dragged.mock.calls[0]!
    expect([id, price < at(-0.5)]).toEqual(['s', true])
  })

  it('never takes a line that may not move, tapped or not', () => {
    const { chart, at } = phone()
    const dragged = vi.fn()
    chart.on({ onOrderDrag: dragged })
    chart.setOrders([{ ...stop(at(-0.5)), draggable: false }])
    const y = chart.mainScale.toY(at(-0.5))
    press(chart, 200, y)
    drag(chart, 200, y, y + 60)
    expect(dragged).not.toHaveBeenCalled()
  })

  it('a line of the order being written moves at the first touch', () => {
    const { chart, at } = phone()
    const dragged = vi.fn()
    chart.on({ onOrderDrag: dragged })
    chart.setOrders([{ ...stop(at(-0.5)), draft: true }])
    const y = chart.mainScale.toY(at(-0.5))
    drag(chart, 200, y, y + 60)
    expect(dragged).toHaveBeenCalledTimes(1)
  })

  it('shows two study panes at a time and turns to the others', () => {
    const { chart, paint } = phone()
    const main = chart.mainPane.height
    for (const type of ['rsi', 'macd', 'atr']) chart.addIndicator(type)
    const first = paint().right
    expect(chart.mainPane.height).toBeGreaterThan(main * 0.66)
    expect(first).toContain('1 of 2')
    press(chart, chart.plotWidth - 20, chart.mainPane.bottom + 9)
    expect(paint().right).toContain('2 of 2')
  })

  it('writes nothing under the controls at the right, and draws no grid past the prices', () => {
    const { chart, p, at } = phone({ legendTag: 'SIM' })
    chart.addIndicator('bb')
    chart.setOrders([stop(at(-0.5))])
    chart.render(p)
    for (const o of [...p.background.ops, ...p.main.ops, ...p.overlay.ops]) if (o.op === 'text') expect(o.x, o.text).toBeLessThanOrEqual(466 - INSETS.right)
    expect(p.overlay.texts()).toContain('SIM')
  })

  it('says beside an old price, alone on the screen, why it is old', () => {
    const { chart, paint } = phone({ legendTag: 'SIM' })
    chart.setTitled(true)
    expect(paint().right).not.toContain('Offline since 17:09')
    chart.setTitled(true, 'Offline since 17:09')
    expect(paint().right).toContain('Offline since 17:09')
    // where a bar says it, the legend does not
    chart.setTitled(false, 'Offline since 17:09')
    expect(paint().right).not.toContain('Offline since 17:09')
  })

  it('stands every price at its row while it follows a table, and gives the drag up or down to it', () => {
    const { chart, p, paint } = phone()
    const { min, max } = chart.mainScale
    chart.setAutoScale(false)
    const kept = chart.getState().priceScale
    chart.addIndicator('rsi')
    const prices = [170, 165, 162.5, 160, 155, 150, 145, 140]
    chart.followRows({ prices, rowHeight: 44, offset: 30 })
    paint()
    prices.forEach((price, i) => expect(chart.mainScale.toY(price)).toBeCloseTo(30 + (i + 0.5) * 44))
    // between two rows and past the last one
    expect(chart.mainScale.toY(152.5)).toBeCloseTo(30 + 5 * 44)
    expect(chart.mainScale.toY(135)).toBeCloseTo(30 + 8.5 * 44)
    expect(chart.mainScale.fromY(30 + 5 * 44)).toBeCloseTo(152.5)
    expect(chart.plotWidth).toBe(466 - INSETS.right)
    expect(chart.mainPane.bottom).toBe(678 - INSETS.bottom - 24)
    expect(p.background.texts().filter((t) => /^\d+(\.\d+)?$/.test(t))).toEqual([])
    expect(chart.getState().priceScale).toEqual(kept)

    const moved: number[] = []
    const ended = vi.fn()
    chart.on({ onRowsDrag: (dy) => moved.push(dy), onRowsDragEnd: ended })
    const at = chart.timeScale.rightIndex
    drag(chart, 200, 300, 240)
    expect(moved.reduce((a, b) => a + b, 0)).toBe(-60)
    expect(ended.mock.calls[0]![0]).toBeLessThan(-500)
    expect(chart.timeScale.rightIndex).toBe(at)
    expect(chart.mainScale.toY(170)).toBeCloseTo(52)

    chart.followRows({ prices, rowHeight: 44, offset: -14 })
    paint()
    expect(chart.mainScale.toY(170)).toBeCloseTo(8)
    chart.followRows(null)
    paint()
    expect([chart.mainScale.min, chart.mainScale.max]).toEqual([min, max])
  })

  it('draws bands behind the bars and named levels over them, where their prices are', () => {
    const { chart, p, at, paint } = phone()
    chart.setZones([{ from: at(-1), to: at(1), color: 'band' }, { to: at(-3), color: 'low' }])
    chart.setLevels([{ price: at(-2), text: 'Break-even', color: 'mark' }])
    expect(paint().left).toContain('Break-even')
    const y = (d: number) => chart.mainScale.toY(at(d))
    const bands = p.main.ops.flatMap((o) => (o.op === 'fillRect' && ['band', 'low'].includes(o.color as string) ? [[o.y, o.y + o.h]] : []))
    expect(bands).toEqual([[y(1), y(-1)], [y(-3), chart.mainPane.bottom]])
  })

  it('a level has its name on a ground of the panel, under its line where another is, and none in the legend', () => {
    const { chart, p, at, paint } = phone()
    chart.setLevels([{ price: at(0), text: 'One', color: 'mark' }, { price: at(0.01), text: 'Two', color: 'mark' }, { price: at(0), text: 'Three', color: 'mark' }])
    const { left } = paint()
    expect(left).toEqual(expect.arrayContaining(['One', 'Two']))
    expect(left).not.toContain('Three')
    const line = chart.mainScale.toY(at(0))
    const grounds = p.main.ops.flatMap((o) => (o.op === 'fillRect' && o.color === chart.theme.background ? [[o.y, o.y + o.h]] : []))
    expect(grounds[0]![1]).toBeLessThan(line)
    expect(grounds[1]![0]).toBeGreaterThan(chart.mainScale.toY(at(0.01)))
    // beside the legend's second line
    chart.setLevels([{ price: chart.mainScale.fromY(14 + 30), text: 'One', color: 'mark' }])
    expect(paint().left).not.toContain('One')
    chart.setLegend('crosshair')
    expect(paint().left).toContain('One')
  })

  it('gives the legend a ground only where a level runs through it', () => {
    const { chart, p, paint } = phone()
    const grounds = () => p.overlay.ops.filter((o) => o.op === 'fillRect' && o.color === chart.theme.background && o.y < 14 + 32).length
    chart.setLevels([{ price: chart.mainScale.fromY(300), text: 'One', color: 'mark' }])
    paint()
    expect(grounds()).toBe(0)
    chart.setLevels([{ price: chart.mainScale.fromY(14 + 8), text: 'One', color: 'mark' }])
    paint()
    expect(grounds()).toBeGreaterThanOrEqual(4)
  })

  it('wraps the legend before the buttons that stand over the plot', () => {
    // the iPhone 18 Pro
    const { chart, p, paint } = phone({ insets: { top: 76, right: 0, bottom: 142, left: 0 } })
    chart.resize(402, 874)
    chart.addIndicator('ema')
    const words = () => p.overlay.ops.flatMap((o) => (o.op === 'text' && o.y < 76 + 48 ? [{ text: o.text, x: o.x, y: o.y }] : []))
    chart.handleGesture({ type: 'long-press', x: 150, y: 400 })
    paint()
    expect(Math.max(...words().map((w) => w.x))).toBeGreaterThan(402 - 200)
    chart.setLegendRoom(200)
    paint()
    expect(words().map((w) => w.text)).toContain('Vol')
    for (const w of words()) expect(w.x, w.text).toBeLessThan(402 - 200)
  })

  const hold = (chart: ChartEngine, x: number, y: number, to = y) => {
    chart.handleGesture({ type: 'long-press', x, y })
    if (to !== y) chart.handleGesture({ type: 'pointer-move', x, y: to, pointer: 'touch', time: (clock += 20) })
    chart.handleGesture({ type: 'pointer-up', x, y: to, pointer: 'touch', time: (clock += 20) })
  }

  it('a finger that held the bars and was lifted leaves the price an order can have, where the crosshair says it', () => {
    const { chart, paint, at } = phone()
    const held = vi.fn()
    chart.on({ onHold: held })
    const y = chart.mainScale.toY(at(0.5)) + 0.4
    hold(chart, 200, y - 80, y)
    expect(held).toHaveBeenCalledTimes(1)
    const got = held.mock.calls[0]![0]
    expect(got.price).toBeCloseTo(Math.round(chart.mainScale.fromY(y) * 100) / 100, 6)
    expect(paint().right).toContain(got.price.toFixed(2))
    // bars that change the range under it leave the price it stands at
    chart.updateBar({ time: T0 + 500 * 60, open: at(0), high: at(6), low: at(-6), close: at(0), volume: 1 })
    expect(paint().right).toContain(got.price.toFixed(2))
    chart.endHold()
    expect(held).toHaveBeenLastCalledWith(null)
    expect(paint().right).not.toContain(got.price.toFixed(2))
  })

  it('a finger that rests on the line in hand still drags it, and asks nothing when it is lifted', () => {
    const { chart, paint, at } = phone()
    const [held, dragged] = [vi.fn(), vi.fn()]
    chart.on({ onHold: held, onOrderDrag: dragged })
    chart.setOrders([stop(at(-0.5))])
    paint()
    const y = chart.mainScale.toY(at(-0.5))
    press(chart, 60, y)
    hold(chart, 200, y)
    expect(held).not.toHaveBeenCalled()
    chart.handleGesture({ type: 'long-press', x: 200, y })
    drag(chart, 200, y, y + 40)
    expect(held).not.toHaveBeenCalled()
    expect(dragged).toHaveBeenCalledTimes(1)
    expect(dragged.mock.calls[0]![1]).toBeLessThan(at(-0.5))
  })

  it('draws no bars right of the prices when scrolled back', () => {
    const { chart, p, paint } = phone()
    drag(chart, 100, 300, 300)
    chart.handleGesture({ type: 'pointer-down', x: 40, y: 300, pointer: 'touch', time: (clock += 1000) })
    chart.handleGesture({ type: 'pointer-move', x: 340, y: 300, pointer: 'touch', time: clock + 20 })
    paint()
    expect(chart.timeScale.x(499)).toBeGreaterThan(466 - INSETS.right)
    expect(p.main.ops.find((o) => o.op === 'clip')).toMatchObject({ x: 0, w: chart.plotWidth })
  })

  it('gives the study panes’ room to the bars where a sheet leaves the plot low', () => {
    const { chart, paint } = phone()
    chart.addIndicator('rsi')
    paint()
    const full = chart.mainPane.bottom
    expect(full).toBeLessThan(500)
    chart.resize(466, 380)
    paint()
    expect(chart.mainPane.bottom).toBe(380 - INSETS.bottom - 24)
    chart.resize(466, 678)
    paint()
    expect(chart.mainPane.bottom).toBe(full)
  })

  it('puts the handle beside the words where they stand in the middle', () => {
    const place = { left: 0, width: 466, plotW: 382, axisW: 50, top: 14, tagsFrom: 0, bottom: 570, ground: '#000' }
    const line = { id: 's', kind: 'order' as const, y: 300, text: 'A tag as wide as half of the plot', price: '1', color: 'c', fill: 'c', ink: 'i', dash: [], active: true, handle: true }
    const boxes = paintLines(new RecordingPainter(3), place, [line, { ...line, id: 't', y: 306, text: 'Next', active: false, handle: false }], 1)
    const handle = boxes.find((b) => b.kind === 'handle')!
    expect(boxes.filter((b) => b.kind === 'order' && b.x0 < handle.x1 && b.x1 > handle.x0)).toEqual([])
    expect(handle.x1).toBeLessThanOrEqual(382)
  })

  it('a tap or a pinch takes the held price away, and one on a study pane gives none', () => {
    const { chart, paint } = phone()
    const held = vi.fn()
    chart.on({ onHold: held })
    hold(chart, 200, 300)
    press(chart, 100, 200)
    expect(held).toHaveBeenLastCalledWith(null)
    hold(chart, 200, 300)
    chart.handleGesture({ type: 'pinch', phase: 'start', scale: 1, focalX: 200, focalY: 300 })
    expect(held).toHaveBeenLastCalledWith(null)
    chart.handleGesture({ type: 'pinch', phase: 'end', scale: 1, focalX: 200, focalY: 300 })
    expect(held).toHaveBeenCalledTimes(4)
    chart.addIndicator('rsi')
    paint()
    hold(chart, 200, chart.mainPane.bottom + 30)
    expect(held).toHaveBeenCalledTimes(4)
  })

  it('two fingers measure from the close of one bar to that of the other, whichever came first', () => {
    const { chart, paint } = phone()
    const said = vi.fn()
    chart.on({ onMeasure: said })
    const [i, j] = [450, 485]
    const f = (k: number) => ({ x: chart.timeScale.x(k), y: 300 })
    chart.handleGesture({ type: 'measure', phase: 'start', a: f(j), b: f(i) })
    const { close } = chart.series
    const change = close[j]! - close[i]!
    expect(said.mock.calls[0]![0]).toMatchObject({ bars: 35, seconds: 35 * 60 })
    expect(said.mock.calls[0]![0].change).toBeCloseTo(change)
    expect(paint().right).toEqual(expect.arrayContaining([`${change < 0 ? '−' : '+'}${Math.abs(change).toFixed(2)}`, '35m']))
    const right = chart.timeScale.rightIndex
    // what the same fingers do to other recognizers meanwhile is nothing
    drag(chart, 200, 300, 400)
    chart.handleGesture({ type: 'pinch', phase: 'change', scale: 3, focalX: 200, focalY: 300 })
    expect(chart.timeScale.rightIndex).toBe(right)
    chart.handleGesture({ type: 'measure', phase: 'change', a: f(j - 1), b: f(i) })
    expect(said).toHaveBeenLastCalledWith(expect.objectContaining({ bars: 34 }))
    chart.handleGesture({ type: 'measure', phase: 'end' })
    expect(said).toHaveBeenLastCalledWith(null)
    expect(paint().right).not.toContain('34m')
  })

  it('a point being drawn catches a high or low near the finger, tells it once, and is placed as it lifts', () => {
    const { chart } = phone()
    const caught = vi.fn()
    chart.on({ onSnap: caught })
    const x = chart.timeScale.x(470)
    const high = chart.series.high[470]!
    const y = chart.mainScale.toY(high) - 5
    chart.setDrawingTool('hline')
    chart.handleGesture({ type: 'pointer-down', x, y: y - 100, pointer: 'touch', time: 0 })
    chart.handleGesture({ type: 'pointer-move', x, y: y - 1, pointer: 'touch', time: 10 })
    expect(chart.getDrawings()).toEqual([])
    chart.handleGesture({ type: 'pointer-move', x, y, pointer: 'touch', time: 20 })
    chart.handleGesture({ type: 'pointer-up', x, y, pointer: 'touch', time: 30 })
    expect(caught).toHaveBeenCalledTimes(1)
    expect(chart.getDrawings()[0]!.points[0]!.price).toBe(high)
  })

  it('draws from point to point with one drag or two taps, and undo takes back the last point', () => {
    const { chart } = phone()
    chart.setDrawingTool('trend', true)
    drag(chart, 100, 200, 300)
    expect(chart.getDrawings()).toHaveLength(1)
    press(chart, 120, 220)
    expect(chart.getDrawings()).toHaveLength(1)
    press(chart, 220, 260)
    expect(chart.getDrawings()).toHaveLength(2)
    chart.setDrawingTool('channel')
    press(chart, 120, 220)
    press(chart, 220, 260)
    expect(chart.undo()).toBe(true)
    press(chart, 200, 300)
    press(chart, 200, 340)
    const [a, b] = chart.getDrawings().at(-1)!.points
    expect(chart.getDrawings()).toHaveLength(3)
    expect(Math.round(chart.timeScale.x(chart.series.lowerBound(b!.time)) / 10) * 10).toBe(200)
    expect(a!.time).toBeLessThan(b!.time)
  })

  it('takes a drawing’s handle from further off than a mouse does', () => {
    const reach = (look?: 'phone') => {
      const { chart } = phone({ look })
      const x = chart.timeScale.x(470), y = 300
      chart.addDrawing({ id: 'd', type: 'trend', points: [470, 490].map((i) => ({ time: chart.series.time[i]!, price: chart.mainScale.fromY(y) })) })
      chart.select('d')
      return chart.hitTest(x - 18, y - 18)
    }
    expect(reach('phone')).toMatchObject({ kind: 'drawing', handle: 0 })
    expect(reach(undefined).kind).toBe('pane')
  })

  it('tells the price of an alert under the finger', () => {
    const { chart, at } = phone()
    const [shown, done] = [vi.fn(), vi.fn()]
    chart.on({ onAlertDragPreview: shown, onAlertDrag: done })
    chart.setAlerts([{ id: 'a', price: at(0.5) }])
    const y = chart.mainScale.toY(at(0.5))
    press(chart, 200, y)
    drag(chart, 200, y, y + 40)
    expect(shown.mock.lastCall).toEqual(done.mock.calls[0])
  })

  it('makes up no prices, names or lines where there are no bars', () => {
    const { chart, p, paint, at } = phone()
    chart.addIndicator('ema')
    chart.setPositions([{ id: 'p', price: at(1), quantity: 1, words: () => '1 at 100' }])
    paint()
    const width = chart.plotWidth
    chart.setBars([])
    const { left, right } = paint()
    expect([...p.background.texts(), ...left, ...right]).toEqual([])
    // the plot keeps its width for the bars that come
    expect(chart.plotWidth).toBe(width)
  })

  it('behind another symbol’s chart that waits, only its bars stay, where they were, and no touch reaches it', () => {
    const { chart, p, paint, at } = phone()
    chart.addIndicator('rsi')
    chart.addIndicator('ema')
    chart.setTitled(true)
    chart.setPositions([{ id: 'p', price: at(-2), quantity: -50, words: () => '50 short at 690.00' }])
    chart.setOrders([stop(at(-0.5)), { ...stop(at(80)), id: 't', name: 'Target' }])
    chart.setAlerts([{ id: 'a', price: at(0.5) }])
    chart.setLevels([{ price: at(0), text: 'Break-even', color: 'mark' }])
    chart.addDrawing({ id: 'd', type: 'hline', points: [{ time: chart.series.time[480]!, price: at(-1) }] })
    paint()
    const words = () => [...p.background.texts(), ...p.main.texts(), ...p.overlay.texts()]
    const stood = () => [chart.plotWidth, chart.mainScale.toY(at(0)), chart.timeScale.x(499)]
    const before = stood()
    expect(words()).toEqual(expect.arrayContaining(['50 short at 690.00', 'Alert', 'Break-even', 'SPY']))
    // a finger holds it as it goes
    const heard = { onHold: vi.fn(), onOrderDrag: vi.fn(), onOrderDragPreview: vi.fn(), onAlertDrag: vi.fn(), onAlertDragPreview: vi.fn(), onTap: vi.fn(), onCrosshairMove: vi.fn(), onDrawingsChange: vi.fn(), onMeasure: vi.fn() }
    chart.on(heard)
    chart.handleGesture({ type: 'long-press', x: 200, y: 200 })
    expect(heard.onCrosshairMove).toHaveBeenLastCalledWith(expect.objectContaining({ x: 200 }))
    const next = phone({ symbol: 'AMZN', interval: '5m' }).chart
    next.setBars([])
    chart.asBackdrop(next)
    paint()
    expect(heard.onCrosshairMove).toHaveBeenLastCalledWith(null)
    expect(words()).toEqual([])
    // pale: the ground over all of it
    expect(p.overlay.ops.filter((o) => o.op !== 'save' && o.op !== 'restore')).toEqual([expect.objectContaining({ op: 'fillRect', x: 0, y: 0, w: 466, h: 678, color: chart.theme.background })])
    // the bars, up and down, and nothing else in any colour
    expect(new Set(p.main.ops.flatMap((o) => ('color' in o ? [o.color] : [])))).toEqual(new Set([chart.theme.up, chart.theme.down]))
    expect(stood()).toEqual(before)
    // the finger lifts, and others come
    for (const f of Object.values(heard)) f.mockClear()
    chart.handleGesture({ type: 'pointer-up', x: 200, y: 200, pointer: 'touch', time: clock })
    chart.handleGesture({ type: 'long-press', x: 200, y: 300 })
    chart.handleGesture({ type: 'pointer-up', x: 200, y: 300, pointer: 'touch', time: clock })
    drag(chart, 200, chart.mainScale.toY(at(0.5)), 300)
    press(chart, chart.plotWidth, chart.mainPane.top + 50)
    chart.handleGesture({ type: 'measure', phase: 'start', a: { x: 100, y: 200 }, b: { x: 200, y: 200 } })
    for (const f of Object.values(heard)) expect(f).not.toHaveBeenCalled()
    expect(stood()).toEqual(before)
    paint()
    expect(words()).toEqual([])
  })

  it('alone on the screen it says the symbol that waits: its name, interval and SIM at once, its price when it has a quote', () => {
    const { chart, p, paint } = phone({ legendTag: 'SIM' })
    chart.setTitled(true)
    expect(paint().right).toContain('SPY')
    // the next chart is never painted itself
    const next = new ChartEngine({ look: 'phone', symbol: 'AMZN', interval: '1h', insets: { ...INSETS, top: 40 }, legendTag: 'SIM' })
    next.setTitled(true)
    chart.asBackdrop(next)
    expect(paint().right).toEqual(['AMZN', '1h', 'SIM'])
    // at full strength over the pale bars
    const steps: unknown[] = []
    vi.spyOn(p.overlay, 'setAlpha').mockImplementation(((a: number) => void steps.push(a)) as never)
    vi.spyOn(p.overlay, 'fillRect').mockImplementation(() => void steps.push('ground'))
    vi.spyOn(p.overlay, 'fillText').mockImplementation((text) => void steps.push(text))
    chart.invalidate(7)
    paint()
    expect(steps).toEqual([0.68, 'ground', 1, 'AMZN', '1h', 'SIM'])
    vi.restoreAllMocks()
    expect(p.overlay.ops.every((o) => o.op !== 'text' || o.y > 40)).toBe(true)
    // it is painted anew for a quote
    const drawn = vi.fn()
    chart.on({ onRequestRender: drawn })
    next.setTitled(true, undefined, 236.81)
    expect(drawn).toHaveBeenCalled()
    expect(paint().right).toEqual(['AMZN', '236.81', '1h', 'SIM'])
    // under a bar that says it, nothing
    next.setTitled(false)
    next.setLegendTag(undefined)
    expect(paint().right).toEqual([])
    // its own bars bring their price
    next.setTitled(true, undefined, 236.81)
    next.setBars(randomBars(50, 3, T0, 3600))
    next.resize(466, 678)
    const own = { background: new RecordingPainter(3), main: new RecordingPainter(3), overlay: new RecordingPainter(3) }
    next.render(own)
    expect(own.overlay.texts()).toContain(next.formatPrice(next.series.close[49]!))
    expect(own.overlay.texts()).not.toContain('236.81')
  })

  it('opens on its latest bars also when the history comes as updates, after the live bar', () => {
    const bars = randomBars(400, 3, T0, 60)
    const { chart, paint } = phone()
    const usual = () => {
      paint()
      const { barSpacing, rightIndex } = chart.timeScale
      return [barSpacing, rightIndex - chart.series.length, chart.timeScale.x(chart.series.length - 1)]
    }
    chart.setBars(bars)
    chart.showLast(90)
    const whole = usual()
    chart.setBars(bars.slice(-1))
    chart.showLast(90)
    paint()
    // the live bar alone is a bar like others, at the right
    expect(chart.timeScale.barSpacing).toBeLessThan(20)
    expect(chart.timeScale.x(0)).toBeGreaterThan(chart.plotWidth / 2)
    for (const b of bars.slice(0, -1)) chart.updateBar(b)
    expect(usual()).toEqual(whole)
    // a chart that has what it asked for is not opened again
    for (const phase of ['start', 'change', 'end'] as const) chart.handleGesture({ type: 'pinch', phase, scale: phase === 'start' ? 1 : 2, focalX: 200, focalY: 200 })
    const wide = usual()
    chart.updateBar({ ...bars[0]!, time: bars[0]!.time - 60 })
    expect(usual()[0]).toBe(wide[0])
  })

  it('draws nothing below the times when the prices are stretched', () => {
    const { chart, p, paint } = phone()
    chart.mainScale.autoScale = false
    chart.invalidate(7)
    paint()
    expect(p.main.ops.flatMap((o) => (o.op === 'clip' ? [o.y + o.h] : [])).filter((y) => y > chart.mainPane.bottom)).toEqual([])
  })

  it('reads no price off a chart whose bars are not there yet: nothing is held, dragged or drawn', () => {
    const { chart, at } = phone()
    const price = at(0)
    const bars = randomBars(500, 3, T0, 60)
    chart.setBars([])
    chart.setOrders([{ ...stop(price), draft: true }])
    chart.setAlerts([{ id: 'a', price }])
    const heard = { onHold: vi.fn(), onOrderDrag: vi.fn(), onOrderDragPreview: vi.fn(), onAlertDrag: vi.fn(), onCrosshairMove: vi.fn(), onDrawingsChange: vi.fn() }
    chart.on(heard)
    const hold = () => {
      chart.handleGesture({ type: 'pointer-down', x: 200, y: 300, pointer: 'touch', time: (clock += 1000) })
      chart.handleGesture({ type: 'long-press', x: 200, y: 300 })
      chart.handleGesture({ type: 'pointer-up', x: 200, y: 300, pointer: 'touch', time: clock + 500 })
    }
    hold()
    for (let y = 60; y < 560; y += 20) drag(chart, 200, y, y + 30)
    chart.setDrawingTool('hline')
    press(chart, 200, 300)
    chart.setDrawingTool(null)
    for (const f of Object.values(heard)) expect(f).not.toHaveBeenCalled()
    chart.setBars(bars)
    hold()
    expect(heard.onHold).toHaveBeenCalledOnce()
  })

  it('ends drawings below the legend, and gives its words a ground where one is being drawn', () => {
    const { chart, p, paint } = phone()
    chart.addDrawing({ id: 'd', type: 'vline', points: [{ time: chart.series.time[470]!, price: 100 }] })
    const clips = () => {
      paint()
      return p.main.ops.flatMap((o) => (o.op === 'clip' ? [o.y] : []))
    }
    const words = () => p.overlay.ops.flatMap((o) => (o.op === 'text' && o.y < 14 + 40 ? [o.y + o.size / 2] : []))
    const [, from] = clips()
    expect(from).toBeGreaterThanOrEqual(Math.max(...words()))
    expect(words()).not.toHaveLength(0)
    // below the buttons too, where they reach further down
    chart.setLegendRoom(124, 80)
    expect(clips()[1]).toBe(80)
    // with no legend there is nothing to stay clear of
    chart.setLegend('crosshair')
    expect(clips()[1]).toBe(chart.mainPane.top)
    chart.handleGesture({ type: 'long-press', x: 200, y: 300 })
    paint()
    expect(p.overlay.ops.some((o) => o.op === 'fillRect' && o.color === chart.theme.background && o.y < 14 + 32)).toBe(true)
    // any other chart draws them as before
    const mac = phone({ look: undefined })
    mac.chart.addDrawing({ id: 'd', type: 'vline', points: [{ time: mac.chart.series.time[470]!, price: 100 }] })
    mac.paint()
    expect(mac.p.main.ops.flatMap((o) => (o.op === 'clip' ? [o.y] : []))).toEqual([0, mac.chart.mainPane.top])
  })

  it('a price stands on its line, and the tag of a position out of view makes way for it', () => {
    const { chart, p, paint } = phone()
    const tapped = vi.fn()
    chart.on({ onTap: tapped })
    chart.setPositions([{ id: 'p', price: chart.mainScale.fromY(-60), quantity: -50, words: () => '50 short at 690.00' }])
    const texts = () => {
      paint()
      return p.overlay.ops.flatMap((o) => (o.op === 'text' ? [o] : []))
    }
    const pinned = () => texts().find((o) => o.text.startsWith('50 short'))!
    const alone = pinned()
    for (const dy of [-8, 0, 8]) {
      const y = alone.y + dy
      const price = Math.round(chart.mainScale.fromY(y) * 100) / 100
      chart.setAlerts([{ id: 'a', price }])
      const own = texts().find((o) => o.text === chart.formatPrice(price))!
      expect(Math.abs(own.y - chart.mainScale.toY(price))).toBeLessThanOrEqual(1.5)
      const { x, y: at, text, size } = pinned()
      expect(at).toBe(alone.y)
      expect(x + text.length * size * 0.6).toBeLessThan(own.x - 6)
      expect(x).toBeGreaterThan(0)
      // each answers where it is seen
      press(chart, x + 10, at)
      expect(tapped).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'edge', ids: ['p'] }))
      press(chart, own.x + 10, own.y)
      expect(tapped).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'alert', ids: ['a'] }))
      chart.selectLine(null)
    }
    chart.setAlerts([{ id: 'a', price: chart.mainScale.fromY(300) }])
    expect(pinned().x).toBe(alone.x)
  })

  it('is off unless asked for', () => {
    const chart = new ChartEngine({ interval: '1m' })
    expect(chart.phone).toBe(false)
  })
})

describe('two fingers on the phone', () => {
  type Batch = { phase: 'down' | 'move' | 'up'; pointers: { id: number; x: number; y: number }[] }
  const fingers = () => {
    const { chart } = phone()
    let watch = (_: Batch): void => {}
    const none = () => null
    const G = { pan: (o: { manualActivation?: boolean; onPointers?(e: Batch): void }) => (o.manualActivation && (watch = o.onPointers!), null), pinch: none, tap: none, longPress: none, hover: none, simultaneous: none, exclusive: none }
    chartGesturePlan(chart, G as never)
    const said = vi.fn()
    chart.on({ onMeasure: said })
    const at = (dx = 0) => [{ id: 1, x: 100, y: 300 }, { id: 2, x: 200 + dx, y: 300 }]
    return { said, tell: (phase: Batch['phase'], pointers: Batch['pointers']) => watch({ phase, pointers }), at }
  }
  beforeEach(() => void vi.useFakeTimers())
  afterEach(() => void vi.useRealTimers())

  it('held still they measure, and go on where they move', () => {
    const { said, tell, at } = fingers()
    tell('down', at().slice(0, 1))
    tell('down', at())
    tell('move', at(3))
    vi.advanceTimersByTime(240)
    expect(said).not.toHaveBeenCalled()
    vi.advanceTimersByTime(20)
    expect(said).toHaveBeenCalledTimes(1)
    tell('move', at(40))
    expect(said).toHaveBeenCalledTimes(2)
    tell('up', at().slice(0, 1))
    expect(said).toHaveBeenLastCalledWith(null)
  })

  it('moving sooner they pinch, however long they stay', () => {
    const { said, tell, at } = fingers()
    tell('down', at())
    tell('move', at(8))
    vi.advanceTimersByTime(2000)
    tell('move', at(9))
    expect(said).not.toHaveBeenCalled()
  })
})

it('a finger that moved is no tap when it lifts', () => {
  const taps: { taps?: number; maxDist?: number }[] = []
  const none = () => null
  const G = { pan: none, pinch: none, tap: (o: { maxDist?: number }) => (taps.push(o), null), longPress: none, hover: none, simultaneous: none, exclusive: none }
  chartGesturePlan(phone().chart, G as never)
  expect(taps.find((t) => !t.taps)?.maxDist).toBe(10)
})

describe('two taps', () => {
  /** What they do at a place, after the fingers `before` them came down. */
  const plot = (chart = phone().chart) => {
    let t = 0
    const made: Record<string, ((e: unknown, ok?: boolean) => void) & { maxDist?: number }>[] = []
    const none = () => null
    const keep = (o: never) => (made.push(o), null)
    const G = { pan: keep, pinch: none, tap: keep, longPress: none, hover: none, simultaneous: none, exclusive: none }
    const full = vi.fn()
    chartGesturePlan(chart, G as never, () => (t += 50), { onPlotDoubleTap: full })
    const pan = made.find((o) => o.onStart)!
    const twice = made.find((o) => o.taps)!
    const down = made.find((o) => o.onPointers)!.onPointers!
    const at = (x: number, y: number) => ({ x, y, translation: { x: 0, y: 0 }, source: 'touch' })
    const finger = (moves = false) => {
      down({ phase: 'down', pointers: [{ id: 0, x: 200, y: 300 }] })
      if (moves) (pan.onStart!(at(200, 300)), pan.onEnd!(at(230, 300)))
      down({ phase: 'up', pointers: [] })
    }
    return { full, twice, finger, end: (x = 200, y = 300) => twice.onEnd!(at(x, y), true) }
  }

  it('may land as far apart as a thumb does on a large display', () => {
    const { twice } = plot()
    expect(twice.maxDist as unknown).toBeGreaterThanOrEqual(40)
  })

  it('count after the chart was moved, but two short flicks are none', () => {
    const { full, finger, end } = plot()
    finger(true)
    finger()
    finger()
    end()
    expect(full).toHaveBeenCalledTimes(1)
    finger()
    finger(true)
    end()
    finger(true)
    finger()
    end()
    expect(full).toHaveBeenCalledTimes(1)
  })

  it('count on a line drawn there and beneath the bars of the system, and are the chart\u2019s own on its prices and on a note', () => {
    const { chart } = phone()
    const price = chart.series.close[499]!
    const y = chart.mainScale.toY(price)
    const { full, end } = plot(chart)
    chart.setDrawings([{ id: 'l', type: 'hline', points: [{ time: T0, price }] }])
    expect(chart.hitTest(200, y).kind).toBe('drawing')
    end(200, y)
    expect(full).toHaveBeenCalledTimes(1)
    expect(chart.hitTest(200, 4).kind).toBe('none')
    end(200, 4)
    expect(full).toHaveBeenCalledTimes(2)
    expect(chart.hitTest(chart.plotWidth + 4, 300).kind).toBe('price-axis')
    end(chart.plotWidth + 4, 300)
    const hit = vi.spyOn(chart, 'hitTest').mockReturnValue({ kind: 'drawing', id: 'n', handle: -1 } as never)
    vi.spyOn(chart, 'getDrawings').mockReturnValue([{ id: 'n', type: 'text', points: [] }])
    end(200, y)
    expect(full).toHaveBeenCalledTimes(2)
    hit.mockRestore()
  })
})
