/**
 * A Painter that records a render list instead of drawing. Used by tests (assert what was
 * drawn), the benchmark (measure engine cost without a rasterizer), and as a reference for
 * shipping a frame to another thread/process.
 */
import type { Painter, TextAlign, TextBaseline } from './painter.ts'

export type RenderOp =
  | { op: 'fillRect'; x: number; y: number; w: number; h: number; color: string }
  | { op: 'fill'; color: string; segments: number }
  | { op: 'stroke'; color: string; width: number; dash: readonly number[]; segments: number }
  | { op: 'text'; text: string; x: number; y: number; align: TextAlign; baseline: TextBaseline; color: string; size: number }
  | { op: 'clip' | 'clipOut'; x: number; y: number; w: number; h: number }
  | { op: 'save' }
  | { op: 'restore' }

export class RecordingPainter implements Painter {
  ops: RenderOp[] = []
  private fillColor = '#000'
  private strokeColor = '#000'
  private width = 1
  private dash: readonly number[] = []
  private size = 11
  private segments = 0
  private stack: [string, string, number, readonly number[], number][] = []

  readonly pixelRatio: number
  /** Average glyph advance relative to the font size, for measureText. */
  readonly advance: number

  constructor(pixelRatio = 1, advance = 0.6) {
    this.pixelRatio = pixelRatio
    this.advance = advance
  }

  beginFrame(): void {
    this.ops = []
  }
  endFrame(): void {}
  save(): void {
    this.stack.push([this.fillColor, this.strokeColor, this.width, this.dash, this.size])
    this.ops.push({ op: 'save' })
  }
  restore(): void {
    const s = this.stack.pop()
    if (s) [this.fillColor, this.strokeColor, this.width, this.dash, this.size] = s
    this.ops.push({ op: 'restore' })
  }
  translate(): void {}
  clipRect(x: number, y: number, w: number, h: number): void {
    this.ops.push({ op: 'clip', x, y, w, h })
  }
  clipOutRect(x: number, y: number, w: number, h: number): void {
    this.ops.push({ op: 'clipOut', x, y, w, h })
  }
  setFillColor(c: string): void {
    this.fillColor = c
  }
  setFillLinearGradient(_x0: number, _y0: number, _x1: number, _y1: number, c0: string): void {
    this.fillColor = c0
  }
  setStrokeColor(c: string): void {
    this.strokeColor = c
  }
  setLineWidth(w: number): void {
    this.width = w
  }
  setLineDash(d: readonly number[]): void {
    this.dash = d
  }
  setAlpha(): void {}
  beginPath(): void {
    this.segments = 0
  }
  moveTo(): void {
    this.segments++
  }
  lineTo(): void {
    this.segments++
  }
  rect(): void {
    this.segments += 4
  }
  arc(): void {
    this.segments += 8
  }
  closePath(): void {}
  fill(): void {
    this.ops.push({ op: 'fill', color: this.fillColor, segments: this.segments })
  }
  stroke(): void {
    this.ops.push({ op: 'stroke', color: this.strokeColor, width: this.width, dash: this.dash, segments: this.segments })
  }
  fillRect(x: number, y: number, w: number, h: number): void {
    this.ops.push({ op: 'fillRect', x, y, w, h, color: this.fillColor })
  }
  setFont(size: number): void {
    this.size = size
  }
  measureText(text: string): number {
    return text.length * this.size * this.advance
  }
  fillText(text: string, x: number, y: number, align: TextAlign, baseline: TextBaseline): void {
    this.ops.push({ op: 'text', text, x, y, align, baseline, color: this.fillColor, size: this.size })
  }

  texts(): string[] {
    return this.ops.flatMap((o) => (o.op === 'text' ? [o.text] : []))
  }
}

/** Does nothing; counts path vertices. For measuring the engine's own CPU cost. */
export class NullPainter implements Painter {
  vertices = 0
  texts = 0
  readonly pixelRatio: number
  constructor(pixelRatio = 2) {
    this.pixelRatio = pixelRatio
  }
  beginFrame(): void {}
  endFrame(): void {}
  save(): void {}
  restore(): void {}
  translate(): void {}
  clipRect(): void {}
  clipOutRect(): void {}
  setFillColor(): void {}
  setFillLinearGradient(): void {}
  setStrokeColor(): void {}
  setLineWidth(): void {}
  setLineDash(): void {}
  setAlpha(): void {}
  beginPath(): void {}
  moveTo(): void {
    this.vertices++
  }
  lineTo(): void {
    this.vertices++
  }
  rect(): void {
    this.vertices += 4
  }
  arc(): void {}
  closePath(): void {}
  fill(): void {}
  stroke(): void {}
  fillRect(): void {}
  setFont(): void {}
  measureText(text: string): number {
    return text.length * 6.5
  }
  fillText(): void {
    this.texts++
  }
}
