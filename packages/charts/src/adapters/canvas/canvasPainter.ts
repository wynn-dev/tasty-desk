/**
 * Painter over CanvasRenderingContext2D. The host sizes the canvas backing store to
 * `cssSize * pixelRatio`; drawing happens in CSS px under a `pixelRatio` transform.
 * State changes are skipped when unchanged and text widths are cached, so a frame does
 * not allocate except for label strings.
 */
import type { Painter, TextAlign, TextBaseline } from '../../render/painter.ts'

type Ctx = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D

export class CanvasPainter implements Painter {
  pixelRatio: number
  clearOnBegin = true
  private fontSize = 11
  private fontWeight = 400
  private fontKey = ''
  private readonly fonts = new Map<number, string>()
  private readonly widths = new Map<string, Map<string, number>>()
  private readonly gradients = new Map<string, CanvasGradient>()
  private align: CanvasTextAlign | '' = ''
  private baseline: CanvasTextBaseline | '' = ''
  private dash: readonly number[] = []

  readonly ctx: Ctx
  private fontFamily: string

  constructor(ctx: Ctx, pixelRatio = 1, fontFamily = "-apple-system, BlinkMacSystemFont, 'SF Pro Text', 'Helvetica Neue', sans-serif") {
    this.ctx = ctx
    this.pixelRatio = pixelRatio
    this.fontFamily = fontFamily
  }

  /** Another font: what was set and measured in the old one is of no use. */
  setFontFamily(family: string): void {
    if (family === this.fontFamily) return
    this.fontFamily = family
    this.fontKey = ''
    this.fonts.clear()
    this.widths.clear()
  }

  beginFrame(width: number, height: number): void {
    const c = this.ctx
    c.setTransform(this.pixelRatio, 0, 0, this.pixelRatio, 0, 0)
    if (this.clearOnBegin) c.clearRect(0, 0, width, height)
    c.globalAlpha = 1
    c.setLineDash([])
    this.dash = []
    c.lineJoin = 'round'
    c.lineCap = 'butt'
    this.align = ''
    this.baseline = ''
    this.fontKey = ''
    this.setFont(this.fontSize, this.fontWeight)
  }

  endFrame(): void {}

  save(): void {
    this.ctx.save()
  }

  restore(): void {
    this.ctx.restore()
    // restored state may differ from our caches
    this.align = ''
    this.baseline = ''
    this.fontKey = ''
    this.dash = this.ctx.getLineDash()
  }

  translate(x: number, y: number): void {
    this.ctx.translate(x, y)
  }

  clipRect(x: number, y: number, w: number, h: number): void {
    const c = this.ctx
    c.beginPath()
    c.rect(x, y, w, h)
    c.clip()
  }

  clipOutRect(x: number, y: number, w: number, h: number): void {
    const c = this.ctx
    c.beginPath()
    c.rect(0, 0, c.canvas.width / this.pixelRatio, c.canvas.height / this.pixelRatio)
    c.rect(x, y, w, h)
    c.clip('evenodd')
  }

  setFillColor(color: string): void {
    this.ctx.fillStyle = color
  }

  setFillLinearGradient(x0: number, y0: number, x1: number, y1: number, c0: string, c1: string): void {
    const key = `${x0},${y0},${x1},${y1},${c0},${c1}`
    let g = this.gradients.get(key)
    if (!g) {
      if (this.gradients.size > 32) this.gradients.clear()
      g = this.ctx.createLinearGradient(x0, y0, x1, y1)
      g.addColorStop(0, c0)
      g.addColorStop(1, c1)
      this.gradients.set(key, g)
    }
    this.ctx.fillStyle = g
  }

  setStrokeColor(color: string): void {
    this.ctx.strokeStyle = color
  }

  setLineWidth(width: number): void {
    this.ctx.lineWidth = width
  }

  setLineDash(dash: readonly number[]): void {
    if (dash === this.dash) return
    this.dash = dash
    this.ctx.setLineDash(dash as number[])
  }

  setAlpha(alpha: number): void {
    this.ctx.globalAlpha = alpha
  }

  beginPath(): void {
    this.ctx.beginPath()
  }

  moveTo(x: number, y: number): void {
    this.ctx.moveTo(x, y)
  }

  lineTo(x: number, y: number): void {
    this.ctx.lineTo(x, y)
  }

  rect(x: number, y: number, w: number, h: number): void {
    this.ctx.rect(x, y, w, h)
  }

  arc(cx: number, cy: number, r: number, start: number, end: number): void {
    this.ctx.arc(cx, cy, r, start, end)
  }

  closePath(): void {
    this.ctx.closePath()
  }

  fill(): void {
    this.ctx.fill()
  }

  stroke(): void {
    this.ctx.stroke()
  }

  fillRect(x: number, y: number, w: number, h: number): void {
    this.ctx.fillRect(x, y, w, h)
  }

  setFont(size: number, weight = 400): void {
    this.fontSize = size
    this.fontWeight = weight
    const k = size * 1000 + weight
    let f = this.fonts.get(k)
    if (!f) {
      f = `${weight} ${size}px ${this.fontFamily}`
      this.fonts.set(k, f)
    }
    if (f !== this.fontKey) {
      this.fontKey = f
      this.ctx.font = f
    }
  }

  measureText(text: string): number {
    let m = this.widths.get(this.fontKey)
    if (!m) {
      m = new Map()
      this.widths.set(this.fontKey, m)
    }
    let w = m.get(text)
    if (w === undefined) {
      if (m.size > 4000) m.clear()
      w = this.ctx.measureText(text).width
      m.set(text, w)
    }
    return w
  }

  fillText(text: string, x: number, y: number, align: TextAlign, baseline: TextBaseline): void {
    const c = this.ctx
    if (this.align !== align) c.textAlign = this.align = align
    if (this.baseline !== baseline) c.textBaseline = this.baseline = baseline
    c.fillText(text, x, y)
  }
}
