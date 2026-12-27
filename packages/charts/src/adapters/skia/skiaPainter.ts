/**
 * Painter over One's `UI.Drawing` (Skia on iOS/macOS/Android, Canvas 2D on web).
 *
 * Mapping notes (One 3.18 contract):
 * - No dash path effect exists in the contract, so dashed strokes are split into
 *   segments here before they reach Skia.
 * - Text uses the paragraph API (there is no drawText). Paragraphs are cached by
 *   font + color + text in a bounded LRU and disposed on eviction.
 * - Paths are recorded into a flat command buffer and handed over on fill()/stroke()
 *   as one SVG path string: a native call per point costs more than the drawing. Paths
 *   a string can't carry (arcs, NaN) are replayed into a fresh PathBuilder, so
 *   fill-then-stroke of the same path works no matter whether `build()` resets it.
 * - Rects are emitted as move/line/close (no per-rect Rect object allocation).
 * - Coordinates are points; `pixelRatio` (PixelRatio of the screen) is used only for
 *   device-pixel snapping by the engine.
 */
import type { Painter, TextAlign, TextBaseline } from '../../render/painter.ts'
import type { OneDrawing, SkCanvas, SkColor, SkDisposable, SkPaint, SkParagraph, SkPath, SkPathBuilder } from './oneDrawing.ts'

const OP_MOVE = 0
const OP_LINE = 1
const OP_CLOSE = 2
const OP_ARC = 3

/** What a recorded path is replayed into. */
interface PathSink {
  moveTo(x: number, y: number): unknown
  lineTo(x: number, y: number): unknown
  close(): unknown
  arcToOval(...arc: Parameters<SkPathBuilder['arcToOval']>): unknown
}

/** Takes the same calls as a PathBuilder and writes them as one SVG path string. */
class SvgPath implements PathSink {
  private d = ''
  private ok = true

  /** The string, or '' when there is nothing in it or it can't stand for the path. */
  get text(): string {
    return this.ok ? this.d : ''
  }

  private point(op: string, x: number, y: number): void {
    // NaN and infinity have no SVG form, and huge numbers print with an exponent
    if (!(Math.abs(x) < 1e20 && Math.abs(y) < 1e20)) this.ok = false
    // Five decimals look the same as the exact numbers (three do not: a steep line's
    // joins move) and never print with an exponent.
    else this.d += `${op}${Math.round(x * 1e5) / 1e5} ${Math.round(y * 1e5) / 1e5}`
  }

  moveTo(x: number, y: number): void {
    this.point('M', x, y)
  }

  lineTo(x: number, y: number): void {
    // SVG has to start with a move; a PathBuilder starts at 0,0 by itself
    if (!this.d) this.ok = false
    this.point('L', x, y)
  }

  close(): void {
    if (!this.d) this.ok = false
    this.d += 'Z'
  }

  arcToOval(): void {
    this.ok = false
  }
}

interface PaintState {
  fill: string
  gradientKey: string
  stroke: string
  width: number
  dash: readonly number[]
  alpha: number
  fontSize: number
  fontWeight: number
}

export interface SkiaPainterOptions {
  pixelRatio?: number
  fontFamilies?: string[]
  /** Max cached paragraphs (each holds a native object). */
  paragraphCache?: number
  /**
   * Clear the target at beginFrame (default true). Must be false when the target is a
   * PictureRecorder canvas whose pictures are layered: a recorded clear() replays as a
   * full clear and wipes every layer drawn before it.
   */
  clearOnBegin?: boolean
}

export class SkiaPainter implements Painter {
  pixelRatio: number
  private canvas: SkCanvas | null = null
  private readonly D: OneDrawing
  private readonly fillPaint: SkPaint
  private readonly strokePaint: SkPaint
  private readonly gradPaint: SkPaint
  private readonly colors = new Map<string, SkColor>()
  private readonly gradients = new Map<string, SkDisposable>()
  private readonly paragraphs = new Map<string, SkParagraph>()
  private readonly widths = new Map<string, number>()
  private readonly fontFamilies: string[]
  private readonly maxParagraphs: number
  private readonly clearOnBegin: boolean
  private readonly transparent = new Float32Array(4)
  private st: PaintState
  private readonly stack: PaintState[] = []
  private depth = 0
  private cmd = new Float64Array(1024)
  private n = 0

  constructor(drawing: OneDrawing, opts: SkiaPainterOptions = {}) {
    this.D = drawing
    this.pixelRatio = opts.pixelRatio ?? 3
    this.fontFamilies = opts.fontFamilies ?? ['SF Pro Text', 'Helvetica Neue', 'Helvetica', 'sans-serif']
    this.maxParagraphs = opts.paragraphCache ?? 600
    this.clearOnBegin = opts.clearOnBegin ?? true
    this.fillPaint = drawing.Paint()
    this.fillPaint.setStyle(drawing.PaintStyle.Fill)
    this.fillPaint.setAntiAlias(true)
    this.strokePaint = drawing.Paint()
    this.strokePaint.setStyle(drawing.PaintStyle.Stroke)
    this.strokePaint.setAntiAlias(true)
    this.strokePaint.setStrokeJoin(drawing.StrokeJoin.Round)
    this.strokePaint.setStrokeCap(drawing.StrokeCap.Butt)
    this.gradPaint = drawing.Paint()
    this.gradPaint.setStyle(drawing.PaintStyle.Fill)
    this.gradPaint.setAntiAlias(true)
    this.st = this.freshState()
  }

  /** Target a DrawingContext (the `draw` argument, or a PictureRecorder canvas). */
  bind(canvas: SkCanvas): this {
    this.canvas = canvas
    return this
  }

  dispose(): void {
    this.fillPaint.dispose()
    this.strokePaint.dispose()
    this.gradPaint.dispose()
    for (const g of this.gradients.values()) g.dispose()
    for (const p of this.paragraphs.values()) p.dispose()
    this.gradients.clear()
    this.paragraphs.clear()
  }

  private freshState(): PaintState {
    return { fill: '#000', gradientKey: '', stroke: '#000', width: 1, dash: [], alpha: 1, fontSize: 11, fontWeight: 400 }
  }

  private color(c: string): SkColor {
    let v = this.colors.get(c)
    if (!v) {
      v = this.D.Color(c)
      if (this.colors.size > 512) this.colors.clear()
      this.colors.set(c, v)
    }
    return v
  }

  private applyColor(paint: SkPaint, c: string): void {
    const v = this.color(c)
    paint.setColor(v)
    if (this.st.alpha !== 1) paint.setAlphaf((v[3] ?? 1) * this.st.alpha)
  }

  private get c(): SkCanvas {
    if (!this.canvas) throw new Error('SkiaPainter: call bind(canvas) first')
    return this.canvas
  }

  beginFrame(): void {
    this.depth = 0
    this.st = this.freshState()
    if (this.clearOnBegin) this.c.clear(this.transparent)
  }

  endFrame(): void {
    while (this.depth > 0) this.restore()
  }

  save(): void {
    const s = this.st
    const copy = this.stack[this.depth] ?? (this.stack[this.depth] = this.freshState())
    Object.assign(copy, s)
    this.depth++
    this.c.save()
  }

  restore(): void {
    if (this.depth === 0) return
    this.depth--
    Object.assign(this.st, this.stack[this.depth]!)
    this.c.restore()
  }

  translate(x: number, y: number): void {
    this.c.translate(x, y)
  }

  clipRect(x: number, y: number, w: number, h: number): void {
    this.c.clipRect(this.D.XYWHRect(x, y, w, h), this.D.ClipOp.Intersect, false)
  }

  clipOutRect(x: number, y: number, w: number, h: number): void {
    this.c.clipRect(this.D.XYWHRect(x, y, w, h), this.D.ClipOp.Difference, false)
  }

  setFillColor(color: string): void {
    this.st.fill = color
    this.st.gradientKey = ''
  }

  setFillLinearGradient(x0: number, y0: number, x1: number, y1: number, c0: string, c1: string): void {
    const key = `${x0},${y0},${x1},${y1},${c0},${c1}`
    if (!this.gradients.has(key)) {
      if (this.gradients.size > 16) {
        for (const g of this.gradients.values()) g.dispose()
        this.gradients.clear()
      }
      this.gradients.set(key, this.D.Shader.MakeLinearGradient({ x: x0, y: y0 }, { x: x1, y: y1 }, [this.color(c0), this.color(c1)], null, this.D.TileMode.Clamp))
    }
    this.st.gradientKey = key
  }

  setStrokeColor(color: string): void {
    this.st.stroke = color
  }

  setLineWidth(width: number): void {
    this.st.width = width
  }

  setLineDash(dash: readonly number[]): void {
    this.st.dash = dash
  }

  setAlpha(alpha: number): void {
    this.st.alpha = alpha
  }

  // -- path recording ------------------------------------------------------

  private push(a: number, b: number, c: number): void {
    if (this.n + 6 > this.cmd.length) {
      const next = new Float64Array(this.cmd.length * 2)
      next.set(this.cmd)
      this.cmd = next
    }
    this.cmd[this.n++] = a
    this.cmd[this.n++] = b
    this.cmd[this.n++] = c
  }

  beginPath(): void {
    this.n = 0
  }

  moveTo(x: number, y: number): void {
    this.push(OP_MOVE, x, y)
  }

  lineTo(x: number, y: number): void {
    this.push(OP_LINE, x, y)
  }

  rect(x: number, y: number, w: number, h: number): void {
    this.push(OP_MOVE, x, y)
    this.push(OP_LINE, x + w, y)
    this.push(OP_LINE, x + w, y + h)
    this.push(OP_LINE, x, y + h)
    this.push(OP_CLOSE, 0, 0)
  }

  arc(cx: number, cy: number, r: number, start: number, end: number): void {
    this.push(OP_ARC, cx, cy)
    this.push(r, start, end)
  }

  closePath(): void {
    this.push(OP_CLOSE, 0, 0)
  }

  private replay(b: PathSink): void {
    const cmd = this.cmd
    for (let i = 0; i < this.n; ) {
      const op = cmd[i]!
      if (op === OP_MOVE) b.moveTo(cmd[i + 1]!, cmd[i + 2]!)
      else if (op === OP_LINE) b.lineTo(cmd[i + 1]!, cmd[i + 2]!)
      else if (op === OP_CLOSE) b.close()
      else {
        const cx = cmd[i + 1]!, cy = cmd[i + 2]!, r = cmd[i + 3]!, s = cmd[i + 4]!, e = cmd[i + 5]!
        b.arcToOval(this.D.XYWHRect(cx - r, cy - r, 2 * r, 2 * r), (s * 180) / Math.PI, ((e - s) * 180) / Math.PI, false)
        i += 3
      }
      i += 3
    }
  }

  /** Replay with the dash pattern applied (lines only; arcs stay solid). */
  private replayDashed(b: PathSink, dash: readonly number[]): void {
    const cmd = this.cmd
    let px = 0, py = 0, sx = 0, sy = 0
    let k = 0
    let left = dash[0]!
    let on = true
    const seg = (x0: number, y0: number, x1: number, y1: number) => {
      const len = Math.hypot(x1 - x0, y1 - y0)
      if (len === 0) return
      let t = 0
      while (t < len) {
        const d = Math.min(left, len - t)
        if (on) {
          b.moveTo(x0 + ((x1 - x0) * t) / len, y0 + ((y1 - y0) * t) / len)
          b.lineTo(x0 + ((x1 - x0) * (t + d)) / len, y0 + ((y1 - y0) * (t + d)) / len)
        }
        t += d
        left -= d
        if (left <= 1e-9) {
          k = (k + 1) % dash.length
          left = dash[k]!
          on = !on
        }
      }
    }
    for (let i = 0; i < this.n; ) {
      const op = cmd[i]!
      if (op === OP_MOVE) {
        px = sx = cmd[i + 1]!
        py = sy = cmd[i + 2]!
        k = 0
        left = dash[0]!
        on = true
      } else if (op === OP_LINE) {
        seg(px, py, cmd[i + 1]!, cmd[i + 2]!)
        px = cmd[i + 1]!
        py = cmd[i + 2]!
      } else if (op === OP_CLOSE) {
        seg(px, py, sx, sy)
        px = sx
        py = sy
      } else i += 3
      i += 3
    }
  }

  /** The recorded path as a native one; the caller disposes it. */
  private nativePath(dash?: readonly number[]): SkPath {
    const svg = new SvgPath()
    if (dash) this.replayDashed(svg, dash)
    else this.replay(svg)
    const path = svg.text ? this.D.Path.MakeFromSVGString(svg.text) : null
    if (path) return path
    const b = this.D.PathBuilder.Make()
    if (dash) this.replayDashed(b, dash)
    else this.replay(b)
    const built = b.build()
    b.dispose()
    return built
  }

  fill(): void {
    if (this.n === 0) return
    const path = this.nativePath()
    let paint = this.fillPaint
    if (this.st.gradientKey) {
      paint = this.gradPaint
      paint.setShader(this.gradients.get(this.st.gradientKey) ?? null)
      paint.setAlphaf(this.st.alpha)
    } else this.applyColor(paint, this.st.fill)
    this.c.drawPath(path, paint)
    path.dispose()
  }

  stroke(): void {
    if (this.n === 0) return
    const path = this.nativePath(this.st.dash.length >= 2 ? this.st.dash : undefined)
    this.strokePaint.setStrokeWidth(this.st.width)
    this.applyColor(this.strokePaint, this.st.stroke)
    this.c.drawPath(path, this.strokePaint)
    path.dispose()
  }

  fillRect(x: number, y: number, w: number, h: number): void {
    let paint = this.fillPaint
    if (this.st.gradientKey) {
      paint = this.gradPaint
      paint.setShader(this.gradients.get(this.st.gradientKey) ?? null)
    } else this.applyColor(paint, this.st.fill)
    this.c.drawRect(this.D.XYWHRect(x, y, w, h), paint)
  }

  // -- text ------------------------------------------------------------------

  setFont(size: number, weight = 400): void {
    this.st.fontSize = size
    this.st.fontWeight = weight
  }

  private paragraph(text: string, color: string): SkParagraph {
    const key = `${this.st.fontSize}|${this.st.fontWeight}|${color}|${text}`
    let p = this.paragraphs.get(key)
    if (p) {
      // LRU: move to the newest end
      this.paragraphs.delete(key)
      this.paragraphs.set(key, p)
      return p
    }
    const builder = this.D.ParagraphBuilder.Make({
      textStyle: { color: this.color(color), fontFamilies: this.fontFamilies, fontSize: this.st.fontSize, fontStyle: { weight: this.st.fontWeight } },
      maxLines: 1
    })
    builder.addText(text)
    p = builder.build()
    builder.dispose()
    p.layout(100000)
    if (this.paragraphs.size >= this.maxParagraphs) {
      const oldest = this.paragraphs.keys().next().value as string
      this.paragraphs.get(oldest)?.dispose()
      this.paragraphs.delete(oldest)
    }
    this.paragraphs.set(key, p)
    return p
  }

  measureText(text: string): number {
    const key = `${this.st.fontSize}|${this.st.fontWeight}|${text}`
    let w = this.widths.get(key)
    if (w === undefined) {
      w = this.paragraph(text, '#000').getMaxIntrinsicWidth()
      if (this.widths.size > 4000) this.widths.clear()
      this.widths.set(key, w)
    }
    return w
  }

  fillText(text: string, x: number, y: number, align: TextAlign, baseline: TextBaseline): void {
    const p = this.paragraph(text, this.st.fill)
    const w = p.getMaxIntrinsicWidth()
    const h = p.getHeight()
    const px = align === 'left' ? x : align === 'right' ? x - w : x - w / 2
    const py = baseline === 'top' ? y : baseline === 'bottom' ? y - h : y - h / 2
    this.c.save()
    this.c.translate(Math.round(px * this.pixelRatio) / this.pixelRatio, Math.round(py * this.pixelRatio) / this.pixelRatio)
    p.paint(this.c, 0, 0)
    this.c.restore()
  }
}
