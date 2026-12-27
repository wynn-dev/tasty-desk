// Names that are known in the workspace's other packages, but not in an iPhone app. Types only: nothing here runs.

// Unit tests compare this app with the desktop's code, which finds its own types through paths of its tsconfig.
declare module '@shared/types' {
  export type Candle = import('../desktop/src/shared/types').Candle
  export type Order = import('../desktop/src/shared/types').Order
}
declare module '@shared/desktop' {
  export type UserStateEntry = import('../desktop/src/shared/desktop').UserStateEntry
}

// The chart package's index also exports the painter for browsers. The app never uses it, so only what that painter
// calls is named here. The browser's whole library ("lib": ["DOM"]) would also let the app call what iOS doesn't have.
type CanvasTextAlign = 'start' | 'end' | 'left' | 'right' | 'center'
type CanvasTextBaseline = 'top' | 'hanging' | 'middle' | 'alphabetic' | 'ideographic' | 'bottom'
interface CanvasGradient {
  addColorStop(offset: number, color: string): void
}
interface CanvasRenderingContext2D {
  readonly canvas: { width: number; height: number }
  fillStyle: string | CanvasGradient
  strokeStyle: string | CanvasGradient
  lineWidth: number
  lineJoin: 'bevel' | 'miter' | 'round'
  lineCap: 'butt' | 'round' | 'square'
  globalAlpha: number
  font: string
  textAlign: CanvasTextAlign
  textBaseline: CanvasTextBaseline
  save(): void
  restore(): void
  translate(x: number, y: number): void
  setTransform(a: number, b: number, c: number, d: number, e: number, f: number): void
  beginPath(): void
  closePath(): void
  moveTo(x: number, y: number): void
  lineTo(x: number, y: number): void
  rect(x: number, y: number, width: number, height: number): void
  arc(x: number, y: number, radius: number, startAngle: number, endAngle: number): void
  clip(rule?: 'nonzero' | 'evenodd'): void
  fill(): void
  stroke(): void
  fillRect(x: number, y: number, width: number, height: number): void
  clearRect(x: number, y: number, width: number, height: number): void
  fillText(text: string, x: number, y: number): void
  measureText(text: string): { width: number }
  getLineDash(): number[]
  setLineDash(segments: number[]): void
  createLinearGradient(x0: number, y0: number, x1: number, y1: number): CanvasGradient
}
type OffscreenCanvasRenderingContext2D = CanvasRenderingContext2D
