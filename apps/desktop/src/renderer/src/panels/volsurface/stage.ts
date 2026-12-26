import { onDensity } from '../../components/canvasGrid'
import { bindCanvasPress } from '../../components/canvasPress'
import { lookBox } from '../../look'
import { windowVisibleBox } from '../../store/app'
import type { PointRef, SurfaceModel } from './model'

/** One drawing of the model. Views keep their own camera or zoom; the stage owns the canvas. */
export interface View {
  draw(ctx: CanvasRenderingContext2D, w: number, h: number, stage: Stage): void
  /** the quoted point under the pointer; without a strike, only its expiration */
  pick(x: number, y: number): { key: string; strike?: number } | undefined
  /** a click chooses the expiration and leaves the strike as it is */
  readonly expiryOnly?: boolean
  /** dragging, in CSS pixels; views without it treat a drag as a click */
  drag?(dx: number, dy: number): void
  /** true when the wheel was used */
  wheel?(delta: number, x: number, y: number): boolean
  /** arrow keys with shift */
  turn?(dx: number, dy: number): void
  reset?(): void
}

/**
 * A canvas that draws only when something changed and only while it can be
 * seen. Changes are coalesced to one draw per frame; a hidden stage remembers
 * that it is out of date and draws when it is shown again.
 */
export class Stage {
  /** draws so far (tests check that an idle or hidden stage makes none) */
  frames = 0
  lastDrawMs = 0
  private ctx: CanvasRenderingContext2D
  private host: HTMLElement
  private raf = 0
  private w = 0
  private h = 0
  private dpr = 0
  private onScreen = false
  private paused = false
  private dirty = true
  private down?: { x: number; y: number; moved: boolean; id: number }
  private cleanup: (() => void)[] = []

  constructor(
    readonly canvas: HTMLCanvasElement,
    readonly model: SurfaceModel,
    private view: View
  ) {
    this.ctx = canvas.getContext('2d', { alpha: false })!
    this.host = canvas.parentElement!
    ;(canvas as unknown as { __stage: Stage }).__stage = this

    const size = () => this.resize() && this.shown && this.drawNow()
    const ro = new ResizeObserver(size)
    ro.observe(this.host)
    const io = new IntersectionObserver((e) => {
      this.onScreen = e[e.length - 1].isIntersecting
      this.wake()
    })
    io.observe(this.host)
    const onVisible = () => this.wake()
    document.addEventListener('visibilitychange', onVisible)
    this.cleanup.push(
      () => ro.disconnect(),
      onDensity(size),
      () => io.disconnect(),
      () => document.removeEventListener('visibilitychange', onVisible),
      windowVisibleBox.subscribe(onVisible),
      lookBox.subscribe(() => this.invalidate()),
      model.subscribe(() => this.invalidate())
    )
    this.listen()
  }

  get current(): View {
    return this.view
  }

  setView(v: View) {
    this.view = v
    this.invalidate()
  }

  /** Stop drawing while the desk is locked (it is hidden, but still on screen to the browser). */
  setPaused(p: boolean) {
    this.paused = p
    this.wake()
  }

  private get shown() {
    return this.onScreen && !this.paused && windowVisibleBox.get() && !document.hidden && this.w > 0 && this.h > 0
  }

  private wake() {
    if (this.dirty && this.shown) this.invalidate()
  }

  invalidate = () => {
    this.dirty = true
    if (!this.raf && this.shown) this.raf = requestAnimationFrame(this.drawNow)
  }

  /** Match the canvas to its host; false when nothing changed. */
  private resize(): boolean {
    const w = this.host.clientWidth
    const h = this.host.clientHeight
    const dpr = window.devicePixelRatio || 1
    if (w === this.w && h === this.h && dpr === this.dpr) return false
    this.w = w
    this.h = h
    this.dpr = dpr
    this.canvas.width = Math.max(1, Math.round(w * dpr))
    this.canvas.height = Math.max(1, Math.round(h * dpr))
    this.dirty = true
    return true
  }

  private drawNow = () => {
    if (this.raf) cancelAnimationFrame(this.raf)
    this.raf = 0
    if (!this.shown) return
    if (this.dpr !== window.devicePixelRatio) this.resize()
    this.dirty = false
    const t = performance.now()
    this.ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0)
    this.view.draw(this.ctx, this.w, this.h, this)
    this.lastDrawMs = performance.now() - t
    this.frames++
  }

  private listen() {
    const c = this.canvas
    const on = <K extends keyof HTMLElementEventMap>(type: K, fn: (e: HTMLElementEventMap[K]) => void, opts?: AddEventListenerOptions) => {
      c.addEventListener(type, fn, opts)
      this.cleanup.push(() => c.removeEventListener(type, fn, opts))
    }
    const quoted = (p: { key: string; strike?: number } | undefined): PointRef | undefined => (p?.strike === undefined ? undefined : { key: p.key, strike: p.strike })
    let last: { x: number; y: number } | undefined
    on('pointerdown', (e) => {
      // with Control held, a Mac's click is a right-click: its menu gets the drag and the release
      if (e.button !== 0 || e.ctrlKey || !e.isPrimary) return
      c.setPointerCapture(e.pointerId)
      this.down = { x: e.offsetX, y: e.offsetY, moved: false, id: e.pointerId }
      last = { x: e.offsetX, y: e.offsetY }
    })
    on('pointermove', (e) => {
      const d = this.down
      if (d && this.view.drag) {
        if (!d.moved && Math.hypot(e.offsetX - d.x, e.offsetY - d.y) < 4) return
        if (!d.moved) {
          d.moved = true
          this.model.setHover(undefined)
          c.classList.add('dragging')
        }
        this.view.drag(e.offsetX - last!.x, e.offsetY - last!.y)
        last = { x: e.offsetX, y: e.offsetY }
        this.invalidate()
        return
      }
      this.model.setHover(quoted(this.view.pick(e.offsetX, e.offsetY)))
    })
    const pick = (e: MouseEvent) => {
      if (this.down?.moved) return
      const p = this.view.pick(e.offsetX, e.offsetY)
      if (!p) return
      const compare = e.shiftKey || e.metaKey || e.ctrlKey
      return {
        key: JSON.stringify([this.model.symbol, p.key, p.strike, compare]),
        act: () => compare ? this.model.toggleCompare(p.key) : this.model.pick(this.view.expiryOnly ? { key: p.key } : p)
      }
    }
    this.cleanup.push(bindCanvasPress(c, pick, () => this.model.setHover(undefined)))
    const release = (e: PointerEvent) => {
      if (this.down?.id !== e.pointerId) return
      this.down = undefined
      c.classList.remove('dragging')
    }
    on('pointerup', release)
    on('pointercancel', release)
    on('pointerleave', () => !this.down && this.model.setHover(undefined))
    on(
      'wheel',
      (e) => {
        const unit = e.deltaMode === 1 ? 16 : 1
        if (!this.view.wheel?.(e.deltaY * unit, e.offsetX, e.offsetY)) return
        e.preventDefault()
        this.invalidate()
      },
      { passive: false }
    )
    on('dblclick', () => this.reset())
    on('keydown', (e) => {
      const dx = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0
      const dy = e.key === 'ArrowUp' ? 1 : e.key === 'ArrowDown' ? -1 : 0
      if (dx || dy) {
        if (e.shiftKey && this.view.turn) {
          this.view.turn(dx, dy)
          this.invalidate()
        } else this.model.step(dx, dy)
      } else if (e.key === 'Home') this.model.atTheMoney()
      else if (e.key === '0' && !e.metaKey && !e.ctrlKey) this.reset()
      else return
      e.preventDefault()
    })
  }

  reset() {
    this.view.reset?.()
    this.invalidate()
  }

  destroy() {
    if (this.raf) cancelAnimationFrame(this.raf)
    this.raf = 0
    this.onScreen = false
    for (const f of this.cleanup) f()
    this.cleanup = []
  }
}
