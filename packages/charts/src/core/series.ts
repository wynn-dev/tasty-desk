/**
 * Column-oriented OHLCV storage in typed arrays. Bars are addressed by index; the time
 * axis is index based (like TradingView), so overnight/weekend gaps collapse. Streaming
 * is `update(bar)`: same time as the last bar replaces it, a later time appends, an
 * earlier time is merged in place (backfill). `dirtyFrom` tracks the earliest index that
 * changed since the last `markClean()`, which is what incremental indicators recompute.
 */
import { boundaryWeight, FLAG_RTH, FLAG_SESSION_START, type SessionSpec, TimeZone } from './time.ts'

export interface Bar {
  time: number
  open: number
  high: number
  low: number
  close: number
  volume?: number
}

export interface BarColumns {
  readonly time: Float64Array
  readonly open: Float64Array
  readonly high: Float64Array
  readonly low: Float64Array
  readonly close: Float64Array
  readonly volume: Float64Array
  readonly length: number
}

export type UpdateResult = 'append' | 'update' | 'insert' | 'ignored'

export class BarSeries implements BarColumns {
  time = new Float64Array(0)
  open = new Float64Array(0)
  high = new Float64Array(0)
  low = new Float64Array(0)
  close = new Float64Array(0)
  volume = new Float64Array(0)
  /** FLAG_RTH | FLAG_SESSION_START per bar (see computeMeta). */
  flags = new Uint8Array(0)
  /** Time-axis boundary weight between bar i-1 and i (see time.ts). */
  weight = new Uint8Array(0)
  length = 0
  /** Earliest index changed since markClean(); === length when clean. */
  dirtyFrom = 0
  /** Bumped on every mutation. */
  version = 0
  /** Bumped when storage is reallocated (consumers re-fetch array references). */
  capacityVersion = 0
  private metaFrom = 0

  get capacity(): number {
    return this.time.length
  }

  get lastIndex(): number {
    return this.length - 1
  }

  reserve(cap: number): void {
    if (cap <= this.time.length) return
    const n = Math.max(cap, Math.ceil(this.time.length * 1.5), 256)
    const grow = <T extends Float64Array | Uint8Array>(a: T, ctor: new (n: number) => T): T => {
      const b = new ctor(n)
      b.set(a.subarray(0, this.length))
      return b
    }
    this.time = grow(this.time, Float64Array)
    this.open = grow(this.open, Float64Array)
    this.high = grow(this.high, Float64Array)
    this.low = grow(this.low, Float64Array)
    this.close = grow(this.close, Float64Array)
    this.volume = grow(this.volume, Float64Array)
    this.flags = grow(this.flags, Uint8Array)
    this.weight = grow(this.weight, Uint8Array)
    this.capacityVersion++
  }

  clear(): void {
    this.length = 0
    this.dirtyFrom = 0
    this.metaFrom = 0
    this.version++
  }

  /** Replace all bars. Input must be sorted by time; duplicates keep the last. */
  setBars(bars: ArrayLike<Bar>): void {
    this.length = 0
    this.reserve(bars.length)
    for (let k = 0; k < bars.length; k++) {
      const b = bars[k]!
      if (this.length > 0 && b.time <= this.time[this.length - 1]!) {
        if (b.time === this.time[this.length - 1]) this.write(this.length - 1, b)
        continue
      }
      this.write(this.length++, b)
    }
    this.dirtyFrom = 0
    this.metaFrom = 0
    this.version++
  }

  /** Stream one bar. */
  update(b: Bar): UpdateResult {
    const n = this.length
    if (n === 0 || b.time > this.time[n - 1]!) {
      this.reserve(n + 1)
      this.write(n, b)
      this.length = n + 1
      this.touch(n)
      return 'append'
    }
    if (b.time === this.time[n - 1]) {
      this.write(n - 1, b)
      this.touch(n - 1)
      return 'update'
    }
    const i = this.lowerBound(b.time)
    if (this.time[i] === b.time) {
      this.write(i, b)
      this.touch(i)
      return 'update'
    }
    this.reserve(n + 1)
    for (const a of [this.time, this.open, this.high, this.low, this.close, this.volume]) a.copyWithin(i + 1, i, n)
    this.write(i, b)
    this.length = n + 1
    this.touch(i)
    return 'insert'
  }

  /** Merge many bars (backfill after a reconnect). */
  merge(bars: ArrayLike<Bar>): void {
    for (let k = 0; k < bars.length; k++) this.update(bars[k]!)
  }

  markClean(): void {
    this.dirtyFrom = this.length
  }

  bar(i: number): Bar {
    return { time: this.time[i]!, open: this.open[i]!, high: this.high[i]!, low: this.low[i]!, close: this.close[i]!, volume: this.volume[i]! }
  }

  /** First index with time >= t (length if none). */
  lowerBound(t: number): number {
    let lo = 0
    let hi = this.length
    const a = this.time
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (a[mid]! < t) lo = mid + 1
      else hi = mid
    }
    return lo
  }

  /** Index of the bar containing time t (last bar with time <= t), or -1. */
  indexAtOrBefore(t: number): number {
    const i = this.lowerBound(t)
    if (i < this.length && this.time[i] === t) return i
    return i - 1
  }

  /**
   * Fractional logical index for a time. Inside the data it interpolates between bars,
   * outside it extrapolates with the interval, so drawings anchored in the future work.
   */
  timeToIndex(t: number, step: number): number {
    const n = this.length
    if (n === 0) return 0
    const last = this.time[n - 1]!
    if (t >= last) return n - 1 + (t - last) / step
    const first = this.time[0]!
    if (t <= first) return (t - first) / step
    const i = this.lowerBound(t)
    const t1 = this.time[i]!
    if (t1 === t) return i
    const t0 = this.time[i - 1]!
    return i - 1 + (t - t0) / (t1 - t0)
  }

  /** Inverse of timeToIndex. */
  indexToTime(x: number, step: number): number {
    const n = this.length
    if (n === 0) return x * step
    if (x >= n - 1) return this.time[n - 1]! + (x - (n - 1)) * step
    if (x <= 0) return this.time[0]! + x * step
    const i = Math.floor(x)
    const f = x - i
    return this.time[i]! + f * (this.time[i + 1]! - this.time[i]!)
  }

  /** Recompute session flags and axis weights from the earliest unprocessed index. */
  computeMeta(tz: TimeZone, session: SessionSpec | null, force = false): void {
    let from = force ? 0 : Math.min(this.metaFrom, this.dirtyFrom)
    if (from > 0) from-- // the boundary into the first changed bar depends on its predecessor
    const rth = session?.rth
    const dayStart = (session?.dayStart ?? 0) * 60
    let prevLocal = from > 0 ? tz.local(this.time[from - 1]!) : NaN
    for (let i = from; i < this.length; i++) {
      const local = tz.local(this.time[i]!)
      const sod = ((local % 86400) + 86400) % 86400
      let f = 0
      if (rth && sod >= rth.start * 60 && sod < rth.end * 60) f |= FLAG_RTH
      if (i === 0 || Math.floor((prevLocal - dayStart) / 86400) !== Math.floor((local - dayStart) / 86400)) f |= FLAG_SESSION_START
      this.flags[i] = f
      this.weight[i] = i === 0 ? 0 : boundaryWeight(prevLocal, local)
      prevLocal = local
    }
    this.metaFrom = this.length
  }

  private write(i: number, b: Bar): void {
    this.time[i] = b.time
    this.open[i] = b.open
    this.high[i] = b.high
    this.low[i] = b.low
    this.close[i] = b.close
    this.volume[i] = b.volume ?? 0
  }

  private touch(i: number): void {
    if (i < this.dirtyFrom) this.dirtyFrom = i
    if (i < this.metaFrom) this.metaFrom = i
    this.version++
  }
}

/**
 * Heikin Ashi transform, incremental from `from`. `dst` mirrors `src` index for index.
 */
export function heikinAshi(src: BarColumns, dst: BarSeries, from: number): void {
  const n = src.length
  dst.reserve(n)
  for (let i = from; i < n; i++) {
    const o = src.open[i]!, h = src.high[i]!, l = src.low[i]!, c = src.close[i]!
    const hc = (o + h + l + c) / 4
    const ho = i === 0 ? (o + c) / 2 : (dst.open[i - 1]! + dst.close[i - 1]!) / 2
    dst.time[i] = src.time[i]!
    dst.open[i] = ho
    dst.close[i] = hc
    dst.high[i] = Math.max(h, ho, hc)
    dst.low[i] = Math.min(l, ho, hc)
    dst.volume[i] = src.volume[i]!
  }
  dst.length = n
  dst.version++
}
