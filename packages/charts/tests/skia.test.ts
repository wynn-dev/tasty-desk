import { describe, expect, it } from 'vitest'
import { SkiaChartSurface, SkiaPainter } from '../src/adapters/skia/index.ts'
import type { OneDrawing, SkCanvas } from '../src/adapters/skia/oneDrawing.ts'
import { ChartEngine } from '../src/chart/chart.ts'
import { randomBars } from './helpers.ts'

/** Mock of One's UI.Drawing that logs what reaches "Skia". */
function mockDrawing() {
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
    clipRect: () => log.push('clip'),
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
    ClipOp: { Intersect: 1 },
    TileMode: { Clamp: 0 }
  }
  return { D, log, canvas, live: () => live }
}

describe('SkiaPainter', () => {
  it('replays paths and splits dashed strokes into segments', () => {
    const { D, log, canvas } = mockDrawing()
    const p = new SkiaPainter(D, { pixelRatio: 2 }).bind(canvas())
    p.beginFrame()
    p.setStrokeColor('#ff0000')
    p.setLineDash([4, 4])
    p.beginPath()
    p.moveTo(0, 0)
    p.lineTo(20, 0)
    p.stroke()
    expect(log.filter((l) => l.startsWith('M'))).toEqual(['M0,0', 'M8,0', 'M16,0'])
    expect(log).toContain('L4,0')
    expect(log).toContain('color 1,0,0,1')
    log.length = 0
    p.setLineDash([])
    p.setFillColor('#00ff00')
    p.beginPath()
    p.rect(1, 2, 3, 4)
    p.fill()
    expect(log.slice(0, 6)).toEqual(['M1,2', 'L4,2', 'L4,6', 'L1,6', 'Z', 'color 0.5,0,0,1'])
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
})
