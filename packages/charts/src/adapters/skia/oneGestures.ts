/**
 * Maps One's `one/gestures` recognizers onto the engine's abstract gestures.
 * Types mirror one 3.18 (packages/one/src/platform/gesturePlan.d.ts). Not yet exercised
 * on a device: see README "iOS integration" for the status.
 *
 *   import { Gestures, useGesture } from 'one/gestures'
 *   const ref = useGesture(chartGesturePlan(engine, Gestures))
 *   <div ref={ref} style={{ touchAction: 'none' }}><UI.Canvas … /></div>
 */
import type { ChartEngine } from '../../chart/chart.ts'
import type { PointerKind } from '../../input/gestures.ts'

export interface OneGestureEvent {
  x: number
  y: number
  translation: { x: number; y: number }
  focal: { x: number; y: number }
  scale: number
  pointers: number
  source: 'touch' | 'pointer' | 'wheel'
}

export interface OnePointerBatch {
  phase: 'down' | 'move' | 'up' | 'cancel'
  pointers: { id: number; x: number; y: number }[]
}

interface Handlers {
  onStart?(e: OneGestureEvent): void
  onChange?(e: OneGestureEvent): void
  onEnd?(e: OneGestureEvent, success: boolean): void
}

/** The `Gestures` export of `one/gestures` (subset). */
export interface OneGesturesLike<Plan = unknown> {
  pan(o: Handlers & { maxPointers?: number; hitSlop?: { left?: number }; manualActivation?: boolean; cancelsWhenOutside?: boolean; onPointers?(e: OnePointerBatch): void; onPointersBeforeStart?(e: OnePointerBatch): void }): Plan
  pinch(o: Handlers & { wheel?: boolean }): Plan
  tap(o: Handlers & { taps?: number; maxDelayMs?: number; maxDist?: number }): Plan
  longPress(o: Handlers & { minDurationMs?: number }): Plan
  hover(o: Handlers): Plan
  simultaneous(...members: [Plan, ...Plan[]]): Plan
  exclusive(...members: [Plan, ...Plan[]]): Plan
}

/** Two fingers that both stay put this long, within this many points, measure; any that move sooner pinch. */
const STILL_MS = 250
const STILL = 6

/** A finger that went further than this was moving the chart or a line: letting go is no tap. */
const TAP = 10

/** The second of two taps lands where a thumb happens to: this far from the first, and this long after it. A single tap waits as long. */
const AGAIN = { maxDist: 45, maxDelayMs: 300 }

const kind = (e: OneGestureEvent): PointerKind => (e.source === 'touch' ? 'touch' : 'mouse')

/** Watches the fingers beside the recognizers, and never takes them. */
function measuring(engine: ChartEngine): (e: OnePointerBatch) => void {
  let from: OnePointerBatch['pointers'] = []
  let now = from
  let timer: ReturnType<typeof setTimeout> | undefined
  let on = false
  const tell = (phase: 'start' | 'change') => engine.handleGesture({ type: 'measure', phase, a: now[0]!, b: now[1]! })
  const stop = () => {
    clearTimeout(timer)
    timer = undefined
    if (on) engine.handleGesture({ type: 'measure', phase: 'end' })
    on = false
  }
  return ({ phase, pointers }) => {
    if (phase !== 'move') stop()
    if (phase === 'up' || phase === 'cancel' || pointers.length !== 2) return
    now = [...pointers].sort((a, b) => a.id - b.id)
    if (on) return tell('change')
    if (phase === 'down') {
      from = now
      timer = setTimeout(() => {
        timer = undefined
        on = true
        tell('start')
      }, STILL_MS)
    } else if (timer && now.some((p, i) => Math.hypot(p.x - from[i]!.x, p.y - from[i]!.y) > STILL)) stop()
  }
}

/** `edge`: points at the left the chart leaves to the system's back swipe. `onPlotDoubleTap`: two taps anywhere the chart itself does nothing with them. */
export function chartGesturePlan<Plan>(
  engine: ChartEngine,
  G: OneGesturesLike<Plan>,
  now: () => number = () => performance.now(),
  { edge = 0, onPlotDoubleTap }: { edge?: number; onPlotDoubleTap?: () => void } = {}
): Plan {
  let panning = false
  /** when the last two fingers came down, and when one last began to move the chart */
  let downs = [Infinity, Infinity]
  let moved = -Infinity
  const pan = G.pan({
    maxPointers: 1,
    ...(edge ? { hitSlop: { left: -edge } } : null),
    onStart(e) {
      panning = true
      moved = now()
      const pointer = kind(e)
      engine.handleGesture({ type: 'pointer-down', x: e.x - e.translation.x, y: e.y - e.translation.y, pointer, time: now() })
      engine.handleGesture({ type: 'pointer-move', x: e.x, y: e.y, pointer, time: now() })
    },
    onChange(e) {
      engine.handleGesture({ type: 'pointer-move', x: e.x, y: e.y, pointer: kind(e), time: now() })
    },
    onEnd(e) {
      panning = false
      engine.handleGesture({ type: 'pointer-up', x: e.x, y: e.y, pointer: kind(e), time: now() })
    }
  })
  const pinch = G.pinch({
    wheel: true,
    onStart(e) {
      engine.handleGesture({ type: 'pinch', phase: 'start', scale: 1, focalX: e.focal.x, focalY: e.focal.y })
    },
    onChange(e) {
      engine.handleGesture({ type: 'pinch', phase: 'change', scale: e.scale, focalX: e.focal.x, focalY: e.focal.y })
    },
    onEnd(e) {
      engine.handleGesture({ type: 'pinch', phase: 'end', scale: e.scale, focalX: e.focal.x, focalY: e.focal.y })
    }
  })
  /** Two taps there mean nothing to the chart: on its bars, a drawing with no words, or under the system's bars. */
  const idle = (x: number, y: number) => {
    const hit = engine.hitTest(x, y)
    return hit.kind === 'pane' || hit.kind === 'none' || (hit.kind === 'drawing' && engine.getDrawings().find((d) => d.id === hit.id)?.type !== 'text')
  }
  const doubleTap = G.tap({
    taps: 2,
    ...AGAIN,
    onEnd(e, ok) {
      // two short flicks are no two taps
      if (!ok || moved >= downs[0]!) return
      if (onPlotDoubleTap && !engine.drawingTool && idle(e.x, e.y)) onPlotDoubleTap()
      else engine.handleGesture({ type: 'double-tap', x: e.x, y: e.y })
    }
  })
  const tap = G.tap({
    maxDist: TAP,
    onEnd(e, ok) {
      if (!ok) return
      const pointer = kind(e)
      engine.handleGesture({ type: 'pointer-down', x: e.x, y: e.y, pointer, time: now() })
      engine.handleGesture({ type: 'pointer-up', x: e.x, y: e.y, pointer, time: now() })
    }
  })
  const longPress = G.longPress({
    minDurationMs: 400,
    onStart(e) {
      engine.handleGesture({ type: 'long-press', x: e.x, y: e.y })
    },
    // lifted without moving: the crosshair stays, and the next touch is a new one
    onEnd(e) {
      if (!panning) engine.handleGesture({ type: 'pointer-up', x: e.x, y: e.y, pointer: 'touch', time: now() })
    }
  })
  const hover = G.hover({
    onChange(e) {
      engine.handleGesture({ type: 'pointer-move', x: e.x, y: e.y, pointer: 'mouse', time: now() })
    },
    onEnd() {
      engine.handleGesture({ type: 'pointer-leave' })
    }
  })
  if (engine.phone) {
    const measure = measuring(engine)
    const watch = (e: OnePointerBatch) => {
      if (e.phase === 'down') downs = [downs[1]!, now()]
      measure(e)
    }
    const fingers = G.pan({ manualActivation: true, cancelsWhenOutside: false, onPointers: watch, onPointersBeforeStart: watch })
    return G.simultaneous(pan, pinch, G.exclusive(doubleTap, tap), longPress, hover, fingers)
  }
  return G.simultaneous(pan, pinch, G.exclusive(doubleTap, tap), longPress, hover)
}
