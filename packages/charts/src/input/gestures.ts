/**
 * Abstract input. Hosts translate platform events (DOM pointer/wheel, One gestures,
 * UIKit recognizers) into these and call `chart.handleGesture(e)`. Coordinates are media
 * units relative to the chart's top-left corner.
 */
export type PointerKind = 'mouse' | 'touch' | 'pen'

export interface Modifiers {
  shift?: boolean
  alt?: boolean
  meta?: boolean
  ctrl?: boolean
}

export type GestureEvent =
  | ({ type: 'pointer-down'; x: number; y: number; pointer: PointerKind; button?: number; time: number } & Modifiers)
  | ({ type: 'pointer-move'; x: number; y: number; pointer: PointerKind; time: number } & Modifiers)
  | ({ type: 'pointer-up'; x: number; y: number; pointer: PointerKind; time: number } & Modifiers)
  /** The pointer left the chart (mouse) or the gesture was cancelled. */
  | { type: 'pointer-leave' }
  /**
   * Wheel / trackpad scroll. `pinch` marks a trackpad pinch (ctrlKey wheel on macOS
   * browsers). Deltas in px.
   */
  | ({ type: 'wheel'; x: number; y: number; deltaX: number; deltaY: number; pinch?: boolean } & Modifiers)
  /** Two-finger pinch. `scale` is cumulative since 'start' (1 at start). */
  | { type: 'pinch'; phase: 'start' | 'change' | 'end'; scale: number; focalX: number; focalY: number }
  /** Two fingers held still, and then wherever they move until one is lifted. */
  | { type: 'measure'; phase: 'start' | 'change'; a: { x: number; y: number }; b: { x: number; y: number } }
  | { type: 'measure'; phase: 'end' }
  | { type: 'long-press'; x: number; y: number }
  | { type: 'double-tap'; x: number; y: number }

export type Cursor = 'default' | 'crosshair' | 'pointer' | 'move' | 'grabbing' | 'ns-resize' | 'ew-resize' | 'row-resize'
