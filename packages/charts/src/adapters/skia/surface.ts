/**
 * Runs a ChartEngine inside a single One `UI.Canvas`. Each of the three layers is
 * recorded into a Skia Picture and replayed until it is invalidated, so a crosshair move
 * re-records only the overlay and replays the cached grid and candles (on iOS/macOS One
 * replays pictures on the GPU off the main thread).
 *
 *   const surface = new SkiaChartSurface(engine, UI.Drawing, { pixelRatio })
 *   <UI.Canvas width={w} height={h} signals={[surface.signal]} draw={(c) => surface.draw(c, w, h)} />
 */
import type { ChartEngine } from '../../chart/chart.ts'
import { LAYER_BACKGROUND, LAYER_MAIN, LAYER_OVERLAY, type LayerId } from '../../chart/types.ts'
import type { DrawingSignalLike, OneDrawing, SkCanvas, SkPicture } from './oneDrawing.ts'
import { SkiaPainter, type SkiaPainterOptions } from './skiaPainter.ts'

const LAYERS: LayerId[] = [LAYER_BACKGROUND, LAYER_MAIN, LAYER_OVERLAY]

export class SkiaChartSurface {
  readonly painter: SkiaPainter
  readonly signal: DrawingSignalLike
  private readonly listeners = new Set<() => void>()
  private readonly pictures: (SkPicture | null)[] = [null, null, null]
  private timer: ReturnType<typeof setInterval> | null = null
  private w = 0
  private h = 0

  readonly engine: ChartEngine
  private readonly D: OneDrawing

  constructor(engine: ChartEngine, D: OneDrawing, opts: SkiaPainterOptions = {}) {
    this.engine = engine
    this.D = D
    // Layers are separate pictures replayed in order; a clear recorded in one would
    // erase the layers under it on replay (found running in One 3.18 on macOS).
    this.painter = new SkiaPainter(D, { ...opts, clearOnBegin: false })
    this.signal = {
      subscribe: (listener) => {
        this.listeners.add(listener)
        return () => this.listeners.delete(listener)
      }
    }
    engine.on({ onRequestRender: () => this.requestRender() })
  }

  /** Ask UI.Canvas for another draw on the next frame. */
  requestRender(): void {
    for (const l of this.listeners) l()
  }

  /** Tick once a second so the bar-close countdown advances. */
  start(): void {
    this.stop()
    this.timer = setInterval(() => this.requestRender(), 1000)
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  /** The UI.Canvas `draw` callback. */
  draw(canvas: SkCanvas, width: number, height: number, now = Date.now()): void {
    if (width !== this.w || height !== this.h) {
      this.w = width
      this.h = height
      this.engine.resize(width, height)
    }
    const mask = this.engine.frame(now)
    for (let k = 0; k < 3; k++) {
      const layer = LAYERS[k]!
      if (!(mask & layer) && this.pictures[k]) continue
      const rec = this.D.PictureRecorder()
      const ctx = rec.beginRecording(this.D.XYWHRect(0, 0, width, height))
      this.engine.paint(layer, this.painter.bind(ctx))
      this.pictures[k]?.dispose()
      this.pictures[k] = rec.finishRecordingAsPicture()
      rec.dispose()
    }
    for (const pic of this.pictures) if (pic) canvas.drawPicture(pic)
    if (this.engine.animating) this.requestRender()
  }

  dispose(): void {
    this.stop()
    for (const p of this.pictures) p?.dispose()
    this.pictures.fill(null)
    this.painter.dispose()
  }
}
