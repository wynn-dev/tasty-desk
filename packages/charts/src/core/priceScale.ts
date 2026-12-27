/**
 * Vertical scale of one pane. Prices are mapped through a mode transform (linear, log10
 * or percent-from-base) into "scale space", where the visible range is [min, max].
 */
export type PriceScaleMode = 'normal' | 'log' | 'percent'

/** A log range whose top is less than 1.4 times its bottom. */
const LOG_NARROW = Math.log10(1.4)

export class PriceScale {
  mode: PriceScaleMode = 'normal'
  autoScale = true
  inverted = false
  /** Fractions of the pane height kept empty above and below the data in auto-scale. */
  marginTop = 0.1
  marginBottom = 0.08
  /** Pane geometry in media px. */
  top = 0
  height = 1
  /** Visible range in scale space. */
  min = 0
  max = 1
  /** Percent mode base price (first visible close). */
  base = 1
  /** Fixed range (e.g. RSI 0–100); disables auto-scale when set. */
  fixed: [number, number] | null = null

  /** Prices of evenly spaced rows, one after another: a price stands at its row, or between two. Overrules the mode. */
  rows: readonly number[] | null = null

  transform(p: number): number {
    return this.rows ? -rowOf(this.rows, p) : this.ofPrice(p)
  }

  untransform(v: number): number {
    return this.rows ? priceOfRow(this.rows, -v) : this.toPrice(v)
  }

  /** A price in the mode's scale space, also while rows are followed. */
  ofPrice(p: number): number {
    switch (this.mode) {
      case 'log':
        return Math.log10(p > 1e-12 ? p : 1e-12)
      case 'percent':
        return (p / this.base - 1) * 100
      default:
        return p
    }
  }

  toPrice(v: number): number {
    switch (this.mode) {
      case 'log':
        return Math.pow(10, v)
      case 'percent':
        return (v / 100 + 1) * this.base
      default:
        return v
    }
  }

  /** Scale-space value → y (media px, absolute in the chart). */
  yOf(v: number): number {
    const span = this.max - this.min || 1
    const f = (v - this.min) / span
    return this.top + (this.inverted ? f : 1 - f) * this.height
  }

  valueAt(y: number): number {
    const f = (y - this.top) / this.height
    return this.min + (this.inverted ? f : 1 - f) * (this.max - this.min)
  }

  toY(price: number): number {
    return this.yOf(this.transform(price))
  }

  fromY(y: number): number {
    return this.untransform(this.valueAt(y))
  }

  /** Fit a price range (in price space) with the auto-scale margins. */
  fit(lo: number, hi: number): void {
    if (this.fixed) {
      this.min = this.fixed[0]
      this.max = this.fixed[1]
      return
    }
    if (!(lo <= hi) || !Number.isFinite(lo) || !Number.isFinite(hi)) return
    let a = this.transform(lo)
    let b = this.transform(hi)
    if (b - a < 1e-12) {
      const pad = Math.abs(a) * 0.005 || 0.5
      a -= pad
      b += pad
    }
    const inner = 1 - this.marginTop - this.marginBottom
    const span = (b - a) / inner
    this.min = a - span * this.marginBottom
    this.max = b + span * this.marginTop
  }

  /** Vertical zoom around a y coordinate; factor > 1 zooms in. Disables auto-scale. */
  zoom(factor: number, anchorY: number): void {
    const anchor = this.valueAt(anchorY)
    this.min = anchor - (anchor - this.min) / factor
    this.max = anchor + (this.max - anchor) / factor
    this.autoScale = false
  }

  /** Vertical pan by dy media px. Disables auto-scale. */
  pan(dy: number): void {
    const dv = (dy / this.height) * (this.max - this.min) * (this.inverted ? -1 : 1)
    this.min += dv
    this.max += dv
    this.autoScale = false
  }

  /**
   * Fill `out` with tick values (scale space) at least `minSpacing` px apart, returning
   * the count. Log mode places ticks at rounded prices. When they are all close together it
   * uses the steps of a normal scale instead, up to about a sixth closer at the top.
   */
  ticks(out: Float64Array, minSpacing: number): number {
    const span = this.max - this.min
    if (!(span > 0) || this.height <= 0) return 0
    const target = Math.max(2, Math.floor(this.height / minSpacing))
    if (this.mode === 'log') {
      let n = 0
      // Two digits say too little here: from 681 to 689 there is no such price.
      if (span < LOG_NARROW) {
        const lo = Math.pow(10, this.min)
        const hi = Math.pow(10, this.max)
        const step = niceStep((hi - lo) / target)
        for (let k = Math.ceil(lo / step - 1e-9); k * step <= hi + step * 1e-9 && n < out.length; k++) out[n++] = Math.log10(k * step)
        return n
      }
      let lastY = Infinity
      const step = span / target
      for (let v = Math.floor(this.min / step) * step; v <= this.max && n < out.length; v += step) {
        const p = roundSignificant(Math.pow(10, v), 2)
        const tv = Math.log10(p)
        if (tv < this.min || tv > this.max) continue
        const y = this.yOf(tv)
        if (Math.abs(y - lastY) < minSpacing) continue
        if (n > 0 && out[n - 1] === tv) continue
        out[n++] = tv
        lastY = y
      }
      return n
    }
    const step = niceStep(span / target)
    let n = 0
    const first = Math.ceil(this.min / step) * step
    for (let v = first; v <= this.max + step * 1e-9 && n < out.length; v += step) out[n++] = Math.abs(v) < step * 1e-9 ? 0 : v
    return n
  }

  /** Step between adjacent ticks in scale space (for choosing label precision). */
  tickStep(minSpacing: number): number {
    const target = Math.max(2, Math.floor(this.height / minSpacing))
    return niceStep((this.max - this.min) / target)
  }
}

/** How many rows down `price` stands, linear between two and by the end's own step past the first and the last. */
function rowOf(rows: readonly number[], price: number): number {
  const down = rows[1]! < rows[0]!
  let lo = 0, hi = rows.length - 1
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1
    if (down ? price <= rows[mid]! : price >= rows[mid]!) lo = mid
    else hi = mid
  }
  return lo + (price - rows[lo]!) / (rows[hi]! - rows[lo]!)
}

function priceOfRow(rows: readonly number[], row: number): number {
  const lo = Math.max(0, Math.min(rows.length - 2, Math.floor(row)))
  return rows[lo]! + (row - lo) * (rows[lo + 1]! - rows[lo]!)
}

export function niceStep(raw: number): number {
  if (!(raw > 0)) return 1
  const mag = Math.pow(10, Math.floor(Math.log10(raw)))
  const norm = raw / mag
  const n = norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 2.5 ? 2.5 : norm <= 5 ? 5 : 10
  return n * mag
}

export function roundSignificant(v: number, digits: number): number {
  if (v === 0 || !Number.isFinite(v)) return v
  const mag = Math.pow(10, Math.floor(Math.log10(Math.abs(v))) - digits + 1)
  return Math.round(v / mag) * mag
}

/** Decimal places needed to print a step without losing digits (max 8). */
export function decimalsFor(step: number): number {
  for (let d = 0; d < 8; d++) {
    const s = step * Math.pow(10, d)
    if (Math.abs(s - Math.round(s)) < 1e-7 * Math.max(1, s)) return d
  }
  return 8
}

export function formatVolume(v: number): string {
  const a = Math.abs(v)
  if (a >= 1e9) return (v / 1e9).toFixed(a >= 1e10 ? 1 : 2) + 'B'
  if (a >= 1e6) return (v / 1e6).toFixed(a >= 1e7 ? 1 : 2) + 'M'
  if (a >= 1e3) return (v / 1e3).toFixed(a >= 1e4 ? 1 : 2) + 'K'
  return String(Math.round(v))
}
