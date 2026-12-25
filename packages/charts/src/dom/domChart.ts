/**
 * Browser/Electron host: three stacked canvases (one per layer), devicePixelRatio aware,
 * repainting only dirty layers on requestAnimationFrame, with DOM input mapped onto the
 * engine's abstract gestures (mouse, trackpad wheel/pinch, touch pan/pinch/long-press).
 */
import { CanvasPainter } from '../adapters/canvas/canvasPainter.ts'
import { ChartEngine } from '../chart/chart.ts'
import { type ChartOptions, LAYER_BACKGROUND, LAYER_MAIN, LAYER_OVERLAY } from '../chart/types.ts'
import type { PointerKind } from '../input/gestures.ts'

export interface DomChart {
  readonly engine: ChartEngine
  readonly element: HTMLDivElement
  /** Repaint synchronously (tests, screenshots). */
  flush(): void
  destroy(): void
}

const LONG_PRESS_MS = 450

export function createDomChart(container: HTMLElement, options: ChartOptions = {}): DomChart {
  const engine = new ChartEngine(options)
  const root = document.createElement('div')
  root.className = 'tdc-chart'
  root.tabIndex = 0
  Object.assign(root.style, { position: 'relative', width: '100%', height: '100%', overflow: 'hidden', outline: 'none', touchAction: 'none', userSelect: 'none' })
  const canvases = [0, 1, 2].map(() => {
    const c = document.createElement('canvas')
    Object.assign(c.style, { position: 'absolute', left: '0', top: '0', width: '100%', height: '100%', pointerEvents: 'none' })
    root.appendChild(c)
    return c
  })
  container.appendChild(root)
  const ctx = (c: HTMLCanvasElement) => c.getContext('2d', { alpha: true }) as CanvasRenderingContext2D
  const painters = canvases.map((c) => new CanvasPainter(ctx(c), 1, engine.theme.fontFamily))
  let dpr = window.devicePixelRatio || 1
  let raf = 0
  let destroyed = false

  const paint = () => {
    raf = 0
    if (destroyed) return
    const mask = engine.frame(performance.now() + performance.timeOrigin)
    for (const p of painters) p.setFontFamily(engine.theme.fontFamily)
    if (mask & LAYER_BACKGROUND) engine.paint(LAYER_BACKGROUND, painters[0]!)
    if (mask & LAYER_MAIN) engine.paint(LAYER_MAIN, painters[1]!)
    if (mask & LAYER_OVERLAY) engine.paint(LAYER_OVERLAY, painters[2]!)
    root.style.cursor = engine.cursor
    if (engine.animating) schedule()
  }
  const schedule = () => {
    if (!raf && !destroyed) raf = requestAnimationFrame(paint)
  }
  engine.on({ onRequestRender: schedule })

  const resize = () => {
    const r = root.getBoundingClientRect()
    dpr = window.devicePixelRatio || 1
    const w = Math.max(1, Math.round(r.width)), h = Math.max(1, Math.round(r.height))
    for (let k = 0; k < 3; k++) {
      const c = canvases[k]!
      c.width = Math.round(w * dpr)
      c.height = Math.round(h * dpr)
      painters[k]!.pixelRatio = dpr
    }
    engine.resize(w, h)
    engine.invalidate(7)
  }
  const ro = new ResizeObserver(resize)
  ro.observe(root)
  let mq = matchMedia(`(resolution: ${dpr}dppx)`)
  const onDpr = () => {
    resize()
    mq.removeEventListener('change', onDpr)
    mq = matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`)
    mq.addEventListener('change', onDpr)
  }
  mq.addEventListener('change', onDpr)
  const clock = setInterval(schedule, 1000) // bar-close countdown

  // ---- input --------------------------------------------------------------
  const local = (e: { clientX: number; clientY: number }) => {
    const r = root.getBoundingClientRect()
    return [e.clientX - r.left, e.clientY - r.top] as const
  }
  const touches = new Map<number, { x: number; y: number }>()
  let pinchStart = 0
  let pressTimer: ReturnType<typeof setTimeout> | null = null
  let pressOrigin: { x: number; y: number } | null = null
  const cancelPress = () => {
    if (pressTimer) clearTimeout(pressTimer)
    pressTimer = null
    pressOrigin = null
  }
  const kind = (e: PointerEvent): PointerKind => (e.pointerType === 'touch' ? 'touch' : e.pointerType === 'pen' ? 'pen' : 'mouse')
  const pinchGeom = () => {
    const [a, b] = [...touches.values()] as [{ x: number; y: number }, { x: number; y: number }]
    return { d: Math.hypot(a.x - b.x, a.y - b.y), fx: (a.x + b.x) / 2, fy: (a.y + b.y) / 2 }
  }

  const onDown = (e: PointerEvent) => {
    // Text placement opens an editor on pointerdown. Suppress the subsequent
    // native mousedown that would focus the chart again and close the editor.
    if (engine.drawingTool === 'text') e.preventDefault()
    root.focus({ preventScroll: true })
    // A right-click, on a Mac also a click with Control held, opens a menu: it takes hold of nothing, and lets the menu have the pointer.
    const button = e.button === 0 && e.ctrlKey ? 2 : e.button
    if (button !== 2) root.setPointerCapture(e.pointerId)
    const [x, y] = local(e)
    if (e.pointerType === 'touch') {
      touches.set(e.pointerId, { x, y })
      if (touches.size === 2) {
        cancelPress()
        engine.handleGesture({ type: 'pointer-leave' })
        const g = pinchGeom()
        pinchStart = g.d
        engine.handleGesture({ type: 'pinch', phase: 'start', scale: 1, focalX: g.fx, focalY: g.fy })
        return
      }
      if (touches.size > 2) return
      pressOrigin = { x, y }
      pressTimer = setTimeout(() => {
        if (pressOrigin) engine.handleGesture({ type: 'long-press', x: pressOrigin.x, y: pressOrigin.y })
        pressTimer = null
      }, LONG_PRESS_MS)
    }
    engine.handleGesture({ type: 'pointer-down', x, y, pointer: kind(e), button, time: e.timeStamp, shift: e.shiftKey, alt: e.altKey, meta: e.metaKey, ctrl: e.ctrlKey })
    schedule()
  }
  const onMove = (e: PointerEvent) => {
    const [x, y] = local(e)
    if (e.pointerType === 'touch') {
      if (!touches.has(e.pointerId)) return
      touches.set(e.pointerId, { x, y })
      if (pressOrigin && Math.hypot(x - pressOrigin.x, y - pressOrigin.y) > 6) cancelPress()
      if (touches.size === 2) {
        const g = pinchGeom()
        engine.handleGesture({ type: 'pinch', phase: 'change', scale: pinchStart > 0 ? g.d / pinchStart : 1, focalX: g.fx, focalY: g.fy })
        return
      }
      if (touches.size > 2) return
    }
    engine.handleGesture({ type: 'pointer-move', x, y, pointer: kind(e), time: e.timeStamp, shift: e.shiftKey })
    root.style.cursor = engine.cursor
  }
  const onUp = (e: PointerEvent) => {
    const [x, y] = local(e)
    if (root.hasPointerCapture(e.pointerId)) root.releasePointerCapture(e.pointerId)
    if (e.pointerType === 'touch') {
      cancelPress()
      const wasPinch = touches.size === 2
      touches.delete(e.pointerId)
      if (wasPinch) {
        engine.handleGesture({ type: 'pinch', phase: 'end', scale: 1, focalX: x, focalY: y })
        return
      }
      if (touches.size > 0) return
    }
    engine.handleGesture({ type: 'pointer-up', x, y, pointer: kind(e), time: e.timeStamp })
    root.style.cursor = engine.cursor
  }
  const onCancel = (e: PointerEvent) => {
    touches.delete(e.pointerId)
    cancelPress()
    engine.handleGesture({ type: 'pointer-leave' })
  }
  const onLeave = (e: PointerEvent) => {
    if (e.pointerType === 'mouse' && !root.hasPointerCapture(e.pointerId)) engine.handleGesture({ type: 'pointer-leave' })
  }
  const onWheel = (e: WheelEvent) => {
    e.preventDefault()
    const [x, y] = local(e)
    const scale = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1
    engine.handleGesture({ type: 'wheel', x, y, deltaX: e.deltaX * scale, deltaY: e.deltaY * scale, pinch: e.ctrlKey, shift: e.shiftKey })
  }
  const onDbl = (e: MouseEvent) => {
    const [x, y] = local(e)
    engine.handleGesture({ type: 'double-tap', x, y })
  }
  const onKey = (e: KeyboardEvent) => {
    // with a modifier an arrow is someone else's shortcut
    if (/^(Arrow|End)/.test(e.key) && (e.metaKey || e.ctrlKey || e.altKey)) return
    if (engine.handleKey(e.key)) e.preventDefault()
  }

  root.addEventListener('pointerdown', onDown)
  root.addEventListener('pointermove', onMove)
  root.addEventListener('pointerup', onUp)
  root.addEventListener('pointercancel', onCancel)
  root.addEventListener('pointerleave', onLeave)
  root.addEventListener('wheel', onWheel, { passive: false })
  root.addEventListener('dblclick', onDbl)
  root.addEventListener('keydown', onKey)
  root.addEventListener('contextmenu', (e) => e.preventDefault())

  resize()

  return {
    engine,
    element: root,
    flush() {
      if (raf) cancelAnimationFrame(raf)
      paint()
    },
    destroy() {
      destroyed = true
      if (raf) cancelAnimationFrame(raf)
      clearInterval(clock)
      cancelPress()
      ro.disconnect()
      mq.removeEventListener('change', onDpr)
      root.remove()
    }
  }
}
