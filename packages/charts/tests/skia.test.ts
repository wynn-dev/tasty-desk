import { describe, expect, it } from 'vitest'
import { SkiaChartSurface, SkiaPainter } from '../src/adapters/skia/index.ts'
import type { OneDrawing, SkCanvas } from '../src/adapters/skia/oneDrawing.ts'
import { ChartEngine } from '../src/chart/chart.ts'
import { randomBars } from './helpers.ts'

/** Mock of One's UI.Drawing that logs what reaches "Skia". */
function mockDrawing(badSvg = false) {
  const log: string[] = []
  let live = 0
  const disposable = (name: string) => {
    live++
    return { dispose: () => (live--, log.push(`dispose ${name}`)) }
  }
  const paint = () => ({
    ...disposable('paint'),
    setColor: (c: Float32Array) => log.push(`color ${Array.from(c).join(',')}`),
    setAlphaf: () => {},
    setAntiAlias: () => {},
    setStyle: () => {},
    setStrokeWidth: (w: number) => log.push(`width ${w}`),
    setStrokeCap: () => {},
    setStrokeJoin: () => {},
    setShader: () => {}
  })
  const canvas = (): SkCanvas => ({
    save: () => 0,
    restore: () => {},
    translate: () => {},
    clipRect: (_, op) => log.push(op === 0 ? 'exclude' : 'clip'),
    clear: () => log.push('clear'),
    drawRect: () => log.push('drawRect'),
    drawPath: () => log.push('drawPath'),
    drawPicture: () => log.push('drawPicture')
  })
  const D: OneDrawing = {
    Color: (c) => new Float32Array([c === '#ff0000' ? 1 : 0.5, 0, 0, 1]),
    XYWHRect: (x, y, width, height) => ({ x, y, width, height }),
    Paint: paint,
    PictureRecorder: () => ({ ...disposable('recorder'), beginRecording: () => (log.push('beginRecording'), canvas()), finishRecordingAsPicture: () => disposable('picture') }),
    PathBuilder: {
      Make: () => {
        const b = {
          ...disposable('builder'),
          moveTo: (x: number, y: number) => (log.push(`M${x},${y}`), b),
          lineTo: (x: number, y: number) => (log.push(`L${x},${y}`), b),
          arcToOval: () => (log.push('arc'), b),
          close: () => (log.push('Z'), b),
          build: () => disposable('path')
        }
        return b
      }
    },
    Path: { MakeFromSVGString: (d) => (log.push(`svg ${d}`), badSvg ? null : disposable('path')) },
    ParagraphBuilder: {
      Make: () => {
        let text = ''
        const b = {
          ...disposable('pbuilder'),
          pushStyle: () => b,
          pop: () => b,
          addText: (t: string) => ((text = t), b),
          build: () => ({
            ...disposable('paragraph'),
            layout: () => {},
            paint: () => log.push(`text ${text}`),
            getHeight: () => 14,
            getMaxIntrinsicWidth: () => text.length * 7
          })
        }
        return b
      }
    },
    Shader: { MakeLinearGradient: () => disposable('shader') },
    PaintStyle: { Fill: 0, Stroke: 1 },
    StrokeJoin: { Round: 1 },
    StrokeCap: { Butt: 0 },
    ClipOp: { Intersect: 1, Difference: 0 },
    TileMode: { Clamp: 0 }
  }
  return { D, log, canvas, live: () => live }
}

describe('SkiaPainter', () => {
  it('excludes the floating axes from the candle layer', () => {
    const { D, log, canvas } = mockDrawing()
    const engine = new ChartEngine({ insets: { right: 12, bottom: 80 }, volumeOverlay: true })
    engine.setBars(randomBars(100))
    const surface = new SkiaChartSurface(engine, D)
    surface.draw(canvas(), 466, 678)
    expect(log).not.toContain('exclude')
    engine.setAutoScale(false)
    engine.timeScale.scrollBy(180)
    surface.draw(canvas(), 466, 678)
    expect(log.filter((op) => op === 'exclude')).toHaveLength(2)
    surface.dispose()
  })
  it('sends each path as one string and splits dashed strokes into segments', () => {
    const { D, log, canvas } = mockDrawing()
    const p = new SkiaPainter(D, { pixelRatio: 2 }).bind(canvas())
    p.beginFrame()
    p.setStrokeColor('#ff0000')
    p.setLineDash([4, 4])
    p.beginPath()
    p.moveTo(0, 0)
    p.lineTo(20, 0)
    p.stroke()
    expect(log).toContain('svg M0 0L4 0M8 0L12 0M16 0L20 0')
    expect(log).toContain('color 1,0,0,1')
    log.length = 0
    p.setLineDash([])
    p.setFillColor('#00ff00')
    p.beginPath()
    p.rect(1, 2, 3, 4)
    p.fill()
    expect(log.slice(0, 2)).toEqual(['svg M1 2L4 2L4 6L1 6Z', 'color 0.5,0,0,1'])
  })
  it('keeps open and closed subpaths, and never writes an exponent', () => {
    const { D, log, canvas } = mockDrawing()
    const p = new SkiaPainter(D).bind(canvas())
    p.beginPath()
    p.moveTo(-1e-9, 5e-7)
    p.lineTo(100 / 3, -12.3456789)
    p.closePath()
    p.moveTo(1e7, 0.00001)
    p.lineTo(5, 6)
    p.stroke()
    expect(log).toContain('svg M0 0L33.33333 -12.34568ZM10000000 0.00001L5 6')
  })
  it('builds a path point by point when a string cannot carry it', () => {
    const draw = (shape: (p: SkiaPainter) => void, badSvg = false) => {
      const { D, log, canvas, live } = mockDrawing(badSvg)
      const p = new SkiaPainter(D).bind(canvas())
      const before = live()
      p.beginPath()
      shape(p)
      p.stroke()
      expect(live()).toBe(before) // every native path and builder is freed
      expect(log.filter((l) => l === 'drawPath')).toHaveLength(1)
      return log.filter((l) => /^(svg|M|L|Z|arc)/.test(l))
    }
    const line = (x: number, y: number) => (p: SkiaPainter) => (p.moveTo(1, 2), p.lineTo(x, y))
    expect(draw(line(3, 4))).toEqual(['svg M1 2L3 4'])
    expect(draw(line(3, 4), true)).toEqual(['svg M1 2L3 4', 'M1,2', 'L3,4']) // not a path to the parser
    expect(draw(line(NaN, 4))).toEqual(['M1,2', 'LNaN,4'])
    expect(draw(line(3, -Infinity))).toEqual(['M1,2', 'L3,-Infinity'])
    expect(draw(line(1e21, 4))).toEqual(['M1,2', 'L1e+21,4'])
    expect(draw((p) => p.lineTo(3, 4))).toEqual(['L3,4']) // no move first
    expect(draw((p) => p.closePath())).toEqual(['Z'])
    expect(draw((p) => (p.moveTo(1, 2), p.arc(5, 5, 3, 0, 1)))).toEqual(['M1,2', 'arc'])
    expect(draw((p) => (p.setLineDash([4, 4]), p.moveTo(1, 2), p.lineTo(1, 2)))).toEqual([]) // no dash at all
  })
  it('caches paragraphs and measures with intrinsic width', () => {
    const { D, log, canvas } = mockDrawing()
    const p = new SkiaPainter(D).bind(canvas())
    p.beginFrame()
    p.setFont(11, 400)
    expect(p.measureText('123.45')).toBe(42)
    p.fillText('123.45', 100, 50, 'right', 'middle')
    p.fillText('123.45', 100, 50, 'right', 'middle')
    expect(log.filter((l) => l === 'text 123.45')).toHaveLength(2)
  })
})

describe('SkiaChartSurface', () => {
  it('records each layer into a picture and re-records only dirty layers', () => {
    const { D, log, canvas } = mockDrawing()
    const engine = new ChartEngine({ interval: '1m', symbol: 'ES', showCountdown: false })
    engine.setBars(randomBars(300, 5))
    const surface = new SkiaChartSurface(engine, D, { pixelRatio: 3 })
    let redraws = 0
    surface.signal.subscribe(() => redraws++)
    surface.draw(canvas(), 390, 600, 0)
    expect(log.filter((l) => l === 'drawPicture')).toHaveLength(3)
    // no clear inside layer pictures: replaying it would wipe the layers below
    expect(log.filter((l) => l === 'clear')).toHaveLength(0)
    const recordings = () => log.filter((l) => l === 'beginRecording').length
    expect(recordings()).toBe(3)
    log.length = 0
    engine.handleGesture({ type: 'pointer-move', x: 100, y: 100, pointer: 'mouse', time: 0 })
    expect(redraws).toBeGreaterThan(0)
    surface.draw(canvas(), 390, 600, 0)
    expect(recordings()).toBe(1) // only the overlay re-recorded
    expect(log.filter((l) => l === 'drawPicture')).toHaveLength(3)
    surface.dispose()
  })
  it('makes one native path call per shape, not one per point', () => {
    const { D, log, canvas, live } = mockDrawing()
    const engine = new ChartEngine({ interval: '1m', symbol: 'ES', showCountdown: false })
    engine.setBars(randomBars(500, 5))
    engine.setState({ timeScale: { barSpacing: 0.6, rightOffset: 0, followLatest: true } }) // all 500 on screen
    for (const type of ['ema', 'vwap', 'bb', 'rsi', 'macd', 'ichimoku']) engine.addIndicator(type)
    const surface = new SkiaChartSurface(engine, D, { pixelRatio: 3 })
    surface.draw(canvas(), 390, 600, 0)
    const shapes = log.filter((l) => l === 'drawPath').length
    const svg = log.filter((l) => l.startsWith('svg '))
    expect(shapes).toBeGreaterThan(10)
    expect(svg.join('').match(/[ML]/g)!.length).toBeGreaterThan(5000)
    expect(log.filter((l) => /^(svg|M|L|Z|arc)/.test(l))).toHaveLength(shapes)
    surface.dispose()
    expect(live()).toBe(0)
  })
})
