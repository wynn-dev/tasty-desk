/** Plots narrower than this (px) have no room for the usual right margin and full legend. */
export const NARROW_PLOT = 120

/**
 * Horizontal scale. Bars sit at integer logical indexes; `rightIndex` is the (fractional)
 * logical index at the right edge of the plot. x(i) = width - (rightIndex - i + 0.5) * spacing.
 * With `followLatest`, appending a bar keeps the same right margin, so the chart scrolls.
 */
export class TimeScale {
  width = 1
  barSpacing = 7
  minBarSpacing = 0.5
  maxBarSpacing = 80
  /** Empty bars kept to the right of the last bar when following. */
  rightMargin = 5
  rightIndex = 0
  followLatest = true
  private lastIndex = -1

  /** `rightIndex`, but a plot too narrow for its right margin still shows the latest bars. */
  private get right(): number {
    if (this.width >= NARROW_PLOT || !this.followLatest) return this.rightIndex
    return Math.min(this.rightIndex, this.lastIndex + (this.width * 0.2) / this.barSpacing)
  }

  /** Keep the view consistent when the data length changes. */
  setLastIndex(last: number): void {
    const prev = this.lastIndex
    this.lastIndex = last
    if (prev < 0 || last < prev) this.rightIndex = last + this.rightMargin
    else if (this.followLatest) this.rightIndex += last - prev
  }

  x(i: number): number {
    return this.width - (this.right - i + 0.5) * this.barSpacing
  }

  indexAt(x: number): number {
    return this.right + 0.5 - (this.width - x) / this.barSpacing
  }

  /** First and last visible integer index, clamped to [0, last]; returns false if none. */
  visibleRange(out: Int32Array): boolean {
    const from = Math.max(0, Math.floor(this.indexAt(0)))
    const to = Math.min(this.lastIndex, Math.ceil(this.indexAt(this.width)))
    out[0] = from
    out[1] = to
    return to >= from
  }

  /** Keep bars in place as the axis moves, stopping before it covers the live bar. */
  moveRightEdge(dx: number): void {
    this.rightIndex = Math.max(this.followLatest ? this.lastIndex : 1, this.rightIndex + dx / this.barSpacing)
  }

  /** The latest bar is followed: a plot that got narrower, or was moved, still has it. */
  keepLatest(): void {
    if (this.followLatest && this.lastIndex >= 0 && this.x(this.lastIndex) < 0) this.rightIndex = this.lastIndex + Math.min(this.rightMargin, this.visibleBars / 2)
  }

  /** Pan by dx media px (positive = drag right = look into the past). */
  scrollBy(dx: number): void {
    this.rightIndex = this.right - dx / this.barSpacing
    this.clamp()
  }

  /** Zoom around a pixel; factor > 1 widens bars. */
  zoomAt(x: number, factor: number): void {
    const anchor = this.indexAt(x)
    const next = Math.min(this.maxBarSpacing, Math.max(this.minBarSpacing, this.barSpacing * factor))
    if (next === this.barSpacing) return
    this.barSpacing = next
    // keep `anchor` under x: x = width - (r - anchor + 0.5) * s
    this.rightIndex = anchor - 0.5 + (this.width - x) / next
    this.clamp()
  }

  /** Show a logical index range (inclusive) across the width. */
  setVisibleRange(from: number, to: number): void {
    const bars = Math.max(1, to - from + 1)
    this.barSpacing = Math.min(this.maxBarSpacing, Math.max(this.minBarSpacing, this.width / bars))
    this.rightIndex = to
    this.followLatest = to >= this.lastIndex
    this.clamp()
  }

  scrollToLatest(): void {
    this.followLatest = true
    this.rightIndex = this.lastIndex + this.rightMargin
  }

  get visibleBars(): number {
    return this.width / this.barSpacing
  }

  private clamp(): void {
    const bars = this.visibleBars
    // at least 2 bars of data on screen
    const min = 1
    const max = this.lastIndex - 1 + bars
    if (this.rightIndex < min) this.rightIndex = min
    if (this.rightIndex > max) this.rightIndex = max
    // the newest bar is on screen: keep it there as bars arrive (offset is preserved)
    this.followLatest = this.rightIndex >= this.lastIndex
  }
}

/**
 * Kinetic scrolling: tracks recent pointer positions and decays the release velocity.
 * Fixed-size ring buffer, no allocation per sample.
 */
export class Kinetic {
  private readonly xs = new Float64Array(6)
  private readonly ts = new Float64Array(6)
  private n = 0
  private head = 0
  velocity = 0 // px per ms
  private lastT = 0
  active = false
  /** Velocity half-life in ms. */
  halfLife = 325
  minVelocity = 0.02

  reset(): void {
    this.n = 0
    this.head = 0
    this.active = false
    this.velocity = 0
  }

  sample(x: number, t: number): void {
    this.xs[this.head] = x
    this.ts[this.head] = t
    this.head = (this.head + 1) % this.xs.length
    if (this.n < this.xs.length) this.n++
  }

  /** Start coasting from the samples; returns true if fast enough. */
  release(t: number): boolean {
    if (this.n < 2) return false
    const newest = (this.head - 1 + this.xs.length) % this.xs.length
    let oldest = newest
    for (let k = 1; k < this.n; k++) {
      const j = (newest - k + this.xs.length) % this.xs.length
      if (t - this.ts[j]! > 120) break
      oldest = j
    }
    const dt = this.ts[newest]! - this.ts[oldest]!
    if (dt <= 0 || t - this.ts[newest]! > 80) return false
    this.velocity = (this.xs[newest]! - this.xs[oldest]!) / dt
    this.lastT = t
    this.active = Math.abs(this.velocity) > this.minVelocity * 4
    return this.active
  }

  /** Advance to time t; returns the px delta to scroll by. */
  step(t: number): number {
    if (!this.active) return 0
    const dt = Math.min(64, t - this.lastT)
    this.lastT = t
    const dx = this.velocity * dt
    this.velocity *= Math.pow(0.5, dt / this.halfLife)
    if (Math.abs(this.velocity) < this.minVelocity) this.active = false
    return dx
  }
}
