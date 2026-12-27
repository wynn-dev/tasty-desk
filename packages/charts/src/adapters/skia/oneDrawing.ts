/**
 * Structural copy of the subset of One's `UI.Drawing` contract this adapter uses
 * (one 3.18: packages/one/src/ui/drawing/contract.d.ts and Drawing.d.ts). Declared here
 * so the charts package has no dependency on `one`; pass the real `UI.Drawing` object.
 */
export type SkColor = Float32Array

export interface SkRect {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

export interface SkDisposable {
  dispose(): void
}

export interface SkPaint extends SkDisposable {
  setColor(color: SkColor): void
  setAlphaf(alpha: number): void
  setAntiAlias(antiAlias: boolean): void
  setStyle(style: number): void
  setStrokeWidth(width: number): void
  setStrokeCap(cap: number): void
  setStrokeJoin(join: number): void
  setShader(shader: SkDisposable | null): void
}

export interface SkPath extends SkDisposable {}

export interface SkPathBuilder extends SkDisposable {
  moveTo(x: number, y: number): SkPathBuilder
  lineTo(x: number, y: number): SkPathBuilder
  arcToOval(oval: SkRect, startAngleInDegrees: number, sweepAngleInDegrees: number, forceMoveTo: boolean): SkPathBuilder
  close(): SkPathBuilder
  build(): SkPath
}

export interface SkParagraph extends SkDisposable {
  layout(width: number): void
  paint(context: SkCanvas, x: number, y: number): void
  getHeight(): number
  getMaxIntrinsicWidth(): number
}

export interface SkParagraphBuilder extends SkDisposable {
  pushStyle(style: SkTextStyle): SkParagraphBuilder
  pop(): SkParagraphBuilder
  addText(text: string): SkParagraphBuilder
  build(): SkParagraph
}

export interface SkTextStyle {
  color: SkColor
  fontFamilies?: string[]
  fontSize?: number
  fontStyle?: { weight?: number; slant?: number }
}

export interface SkPicture extends SkDisposable {}

export interface SkPictureRecorder extends SkDisposable {
  beginRecording(bounds?: SkRect): SkCanvas
  finishRecordingAsPicture(): SkPicture
}

/** One's `DrawingContext`. */
export interface SkCanvas {
  save(): number
  restore(): void
  translate(dx: number, dy: number): void
  clipRect(rect: SkRect, op: number, antiAlias: boolean): void
  clear(color: SkColor): void
  drawRect(rect: SkRect, paint: SkPaint): void
  drawPath(path: SkPath, paint: SkPaint): void
  drawPicture(picture: SkPicture): void
}

/** The `UI.Drawing` namespace object. */
export interface OneDrawing {
  Color(color: string | number | SkColor): SkColor
  XYWHRect(x: number, y: number, width: number, height: number): SkRect
  Paint(): SkPaint
  PictureRecorder(): SkPictureRecorder
  PathBuilder: { Make(): SkPathBuilder }
  /** Null when the string is not a path. */
  Path: { MakeFromSVGString(svg: string): SkPath | null }
  ParagraphBuilder: { Make(style: { textStyle: SkTextStyle; maxLines?: number }): SkParagraphBuilder }
  Shader: {
    MakeLinearGradient(start: { x: number; y: number }, end: { x: number; y: number }, stops: SkColor[], positions: number[] | null, mode: number): SkDisposable
  }
  PaintStyle: { readonly Fill: number; readonly Stroke: number }
  StrokeJoin: { readonly Round: number }
  StrokeCap: { readonly Butt: number }
  ClipOp: { readonly Intersect: number; readonly Difference: number }
  TileMode: { readonly Clamp: number }
}

/** One's `DrawingSignal` (first form): what `UI.Canvas` `signals` accepts. */
export interface DrawingSignalLike {
  subscribe(listener: () => void): () => void
}
