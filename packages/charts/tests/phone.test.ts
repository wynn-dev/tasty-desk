import { describe, expect, it, vi } from 'vitest'
import { ChartEngine } from '../src/chart/chart.ts'
import type { ChartOptions } from '../src/chart/types.ts'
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

  it('is off unless asked for', () => {
    const chart = new ChartEngine({ interval: '1m' })
    expect(chart.phone).toBe(false)
  })
})
