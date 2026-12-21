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
  const bgCanvas = document.createElement('canvas')
  const mainCanvas = document.createElement('canvas')
  const overlayCanvas = document.createElement('canvas')
  for (const c of [bgCanvas, mainCanvas, overlayCanvas]) {
    Object.assign(c.style, { position: 'absolute', left: '0', top: '0', width: '100%', height: '100%', pointerEvents: 'none' })
    root.appendChild(c)
  }
  overlayCanvas.style.display = 'none'
  container.appendChild(root)
  const family = engine.theme.fontFamily
  const bgPainter = new CanvasPainter(bgCanvas.getContext('2d', { alpha: false }) as CanvasRenderingContext2D, 1, family)
  bgPainter.clearOnBegin = false
  const mainPainter = new CanvasPainter(mainCanvas.getContext('2d', { alpha: true }) as CanvasRenderingContext2D, 1, family)
  const overlayPainter = new CanvasPainter(overlayCanvas.getContext('2d', { alpha: true }) as CanvasRenderingContext2D, 1, family)
  let dpr = window.devicePixelRatio || 1
  let cssW = 1
  let cssH = 1
  let overlayActive = false
  let raf = 0
  let destroyed = false

  const setOverlayActive = (active: boolean) => {
    overlayActive = active
    if (active) {
      overlayCanvas.width = Math.round(cssW * dpr)
      overlayCanvas.height = Math.round(cssH * dpr)
      overlayPainter.pixelRatio = dpr
      overlayCanvas.style.display = ''
    } else {
      overlayCanvas.width = 0
      overlayCanvas.height = 0
      overlayCanvas.style.display = 'none'
    }
  }

  const paint = () => {
    raf = 0
    if (destroyed) return
    let mask = engine.frame(performance.now() + performance.timeOrigin)
    if (mask & LAYER_BACKGROUND) engine.paint(LAYER_BACKGROUND, bgPainter)
    const interactive = engine.hasActiveOverlay
    if (interactive) {
      if (!overlayActive) {
        setOverlayActive(true)
        mask |= LAYER_MAIN | LAYER_OVERLAY
      }
      if (mask & LAYER_MAIN) {
        mainPainter.clearOnBegin = true
        engine.paint(LAYER_MAIN, mainPainter)
      }
      if (mask & LAYER_OVERLAY) engine.paint(LAYER_OVERLAY, overlayPainter)
    } else {
      if (overlayActive) {
        setOverlayActive(false)
        mask |= LAYER_MAIN | LAYER_OVERLAY
      }
      if (mask & (LAYER_MAIN | LAYER_OVERLAY)) {
        mainPainter.clearOnBegin = true
        engine.paint(LAYER_MAIN, mainPainter)
        mainPainter.clearOnBegin = false
        engine.paint(LAYER_OVERLAY, mainPainter)
      }
    }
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
    cssW = Math.max(1, Math.round(r.width))
    cssH = Math.max(1, Math.round(r.height))
    const pw = Math.round(cssW * dpr)
    const ph = Math.round(cssH * dpr)
    bgCanvas.width = pw
    bgCanvas.height = ph
    bgPainter.pixelRatio = dpr
    mainCanvas.width = pw
    mainCanvas.height = ph
    mainPainter.pixelRatio = dpr
    if (overlayActive) {
      overlayCanvas.width = pw
      overlayCanvas.height = ph
      overlayPainter.pixelRatio = dpr
    }
    engine.resize(cssW, cssH)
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
    root.focus({ preventScroll: true })
    root.setPointerCapture(e.pointerId)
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
    engine.handleGesture({ type: 'pointer-down', x, y, pointer: kind(e), button: e.button, time: e.timeStamp, shift: e.shiftKey, alt: e.altKey, meta: e.metaKey, ctrl: e.ctrlKey })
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
