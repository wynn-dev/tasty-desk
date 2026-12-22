import {
  earningsDays,
  fitSlice,
  isQuoted,
  ivRange,
  resolveSelection,
  stableScale,
  toSlices,
  type Scale,
  type Slice,
  type SlicePoint,
  type SurfaceAxis,
  type SurfaceSelection,
  type SviFit
} from '@shared/options'
import type { MarketMetrics, VolSurface } from '@shared/types'

export type ViewId = 'surface' | 'smile' | 'term' | 'skew' | 'heatmap'

/** A quoted point: an expiration (slice key) and one of its strikes. */
export interface PointRef {
  key: string
  strike: number
}

export interface Earnings {
  days: number
  date: string
  when?: string
  estimated?: boolean
}

export const MAX_COMPARE = 3

/**
 * What one Vol Surface panel shows: the live data, the linked selection and
 * the point under the pointer. Every view of the panel draws from it, outside
 * React; `version` moves on any change.
 */
export class SurfaceModel {
  version = 0
  /** moves only when the data changes, for views that cache geometry */
  dataVersion = 0
  /** underlying the selection belongs to */
  symbol?: string
  slices: readonly Slice[] = []
  spot?: number
  asOf = 0
  /** IV scale of the panel: height in 3D and colour everywhere */
  scale?: Scale
  earnings?: Earnings
  axis: SurfaceAxis = 'delta'
  sel: SurfaceSelection = {}
  compare: readonly string[] = []
  hover?: PointRef
  /** told about selections made in the panel, to store them */
  onSelect?: (sel: SurfaceSelection, compare: readonly string[]) => void

  private subs = new Set<() => void>()
  private report?: MarketMetrics['earnings']
  private fits = new WeakMap<Slice, SviFit | null>()
  private resolved?: { version: number; at: { slice: Slice; point?: SlicePoint } | undefined }

  subscribe = (l: () => void) => {
    this.subs.add(l)
    return () => void this.subs.delete(l)
  }
  getVersion = () => this.version

  private changed() {
    this.version++
    for (const l of this.subs) l()
  }

  setData(s: VolSurface | undefined) {
    this.slices = s ? toSlices(s) : []
    this.spot = s?.spot
    this.asOf = s?.asOf ?? 0
    const r = ivRange(this.slices)
    this.scale = r && stableScale(s ? this.scale : undefined, r[0], r[1])
    if (this.hover && !this.at(this.hover)) this.hover = undefined
    this.placeEarnings()
    this.dataVersion++
    this.changed()
  }

  /** Start over for another symbol. */
  clear() {
    this.scale = undefined
    this.hover = undefined
    this.report = undefined
    this.setData(undefined)
  }

  setEarnings(e: MarketMetrics['earnings']) {
    this.report = e
    this.placeEarnings()
    this.changed()
  }

  private placeEarnings() {
    const e = this.report
    this.earnings = undefined
    if (!e?.date || !this.asOf) return
    const days = earningsDays(e.date, e.timeOfDay, this.asOf)
    if (days > 0) this.earnings = { days, date: e.date, when: e.timeOfDay, estimated: e.estimated }
  }

  setAxis(axis: SurfaceAxis) {
    if (axis === this.axis) return
    this.axis = axis
    this.changed()
  }

  setSelection(sel: SurfaceSelection, compare: readonly string[] = this.compare) {
    this.sel = sel
    this.compare = compare
    this.changed()
  }

  setHover(ref: PointRef | undefined) {
    if (ref?.key === this.hover?.key && ref?.strike === this.hover?.strike) return
    this.hover = ref
    this.changed()
  }

  slice(key: string | undefined): Slice | undefined {
    return key === undefined ? undefined : this.slices.find((s) => s.key === key)
  }

  at(ref: PointRef): { slice: Slice; point: SlicePoint } | undefined {
    const slice = this.slice(ref.key)
    const point = slice?.pts.find((p) => p.strike === ref.strike)
    return slice && point ? { slice, point } : undefined
  }

  /** The selected expiration and its quoted point in the current data. */
  selected(): { slice: Slice; point?: SlicePoint } | undefined {
    if (this.resolved?.version !== this.version) this.resolved = { version: this.version, at: resolveSelection(this.slices, this.sel) }
    return this.resolved.at
  }

  /** Strike the selection follows across expirations (the spot while at the money). */
  selectedStrike(): number | undefined {
    return this.sel.strike ?? this.spot
  }

  compared(): Slice[] {
    const on = this.selected()?.slice.key
    return this.compare.flatMap((k) => (k === on ? [] : (this.slice(k) ?? [])))
  }

  fit(s: Slice): SviFit | undefined {
    let f = this.fits.get(s)
    if (f === undefined) this.fits.set(s, (f = fitSlice(s) ?? null))
    return f ?? undefined
  }

  private choose(sel: SurfaceSelection, compare = this.compare) {
    this.setSelection(sel, compare)
    this.onSelect?.(sel, compare)
  }

  /** Select a point; only the expiration when it has no strike. */
  pick(ref: { key: string; strike?: number }) {
    this.choose({ expiry: ref.key, strike: ref.strike ?? this.sel.strike }, this.compare.filter((k) => k !== ref.key))
  }

  /** Add an expiration to the smile, or take it out. */
  toggleCompare(key: string) {
    const on = this.selected()?.slice.key
    if (key === on) {
      // taking out the selected one promotes the first comparison
      const [next, ...rest] = this.compare.filter((k) => k !== key)
      if (next) this.choose({ ...this.sel, expiry: next }, rest)
      return
    }
    const next = this.compare.includes(key) ? this.compare.filter((k) => k !== key) : [...this.compare, key].slice(-MAX_COMPARE)
    this.choose({ expiry: on, strike: this.sel.strike }, next)
  }

  atTheMoney() {
    this.choose({ expiry: this.selected()?.slice.key, strike: undefined })
  }

  /** Keyboard: next quoted strike, or the same strike in the next quoted expiration. */
  step(strikes: number, expiries: number) {
    const cur = this.selected()
    if (!cur) return
    if (expiries) {
      const list = this.slices.filter((s) => s.state !== 'empty')
      const next = list[Math.min(list.length - 1, Math.max(0, list.indexOf(cur.slice) + expiries))]
      if (next) this.pick({ key: next.key })
    } else {
      const pts = cur.slice.pts.filter((p) => isQuoted(p.flag))
      const next = pts[Math.min(pts.length - 1, Math.max(0, pts.indexOf(cur.point!) + strikes))]
      if (next) this.pick({ key: cur.slice.key, strike: next.strike })
    }
  }
}
